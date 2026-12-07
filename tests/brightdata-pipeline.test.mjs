import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { runPipeline, readState, atomicJson, triggerRequest, pollExistingSnapshot,
  verifyMediaPlayable, providerClient } from '../scripts/brightdata-pipeline.mjs';

const datasetId = 'gd_lu702nij2f790tmv9h';
const task = { type: 'tiktok_posts', datasetId, urls: ['https://www.tiktok.com/@itzyofficial/'], limit: 1 };
const oldJob = () => ({ ...task, id: 'old-job', snapshotId: 'sd_EXISTING123', status: 'running' });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
async function files(t, jobs = [oldJob()]) {
  const dir = await mkdtemp(join(tmpdir(), 'seoul-pipeline-'));
  t.after(() => {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    return rm(dir, { recursive: true, force: true });
  });
  const stateFile = join(dir, 'jobs-state.json'), outputFile = join(dir, 'scraped-results.json');
  await atomicJson(stateFile, { schemaVersion: 1, jobs });
  return { stateFile, outputFile, apiKey: 'PRIVATE_FIXTURE_ONLY', maxPolls: 1 };
}
const ready = snapshot_id => ({ snapshot_id, dataset_id: datasetId, status: 'ready' });

test('resume only uses the existing snapshot and preserves results across reruns', async t => {
  const options = await files(t), calls = [];
  const fetcher = async (url, init) => {
    calls.push([url, init.method]);
    return url.includes('/progress/') ? json(ready('sd_EXISTING123')) : json([{ url: task.urls[0] }]);
  };
  const result = await runPipeline({ ...options, fetcher });
  assert.equal(result.postRequests, 0); assert.equal(result.resumed, 1);
  assert.deepEqual(calls.map(c => c[1]), ['GET', 'GET']);
  const before = await readFile(options.outputFile, 'utf8');
  await runPipeline({ ...options, fetcher: () => assert.fail('settled job must not request again') });
  assert.equal(await readFile(options.outputFile, 'utf8'), before);
});

test('all old recovery precedes new POST and trigger intent is durable before POST', async t => {
  const options = await files(t), calls = [];
  await runPipeline({ ...options, resumeOnly: false, newTasks: [task], authorizeTrigger: async () => {},
    fetcher: async (url, init) => {
      calls.push(init.method + ' ' + new URL(url).pathname);
      if (init.method === 'POST') {
        const state = await readState(options.stateFile);
        assert.equal(state.jobs.at(-1).status, 'triggering');
        assert.equal(state.jobs.at(-1).snapshotId, null);
        return json({ snapshot_id: 'sd_NEWJOB1234' });
      }
      if (url.includes('/progress/')) return json(ready(url.split('/').at(-1)));
      return json([{ url: task.urls[0] }]);
    },
  });
  assert.deepEqual(calls.slice(0, 3), [
    'GET /datasets/v3/progress/sd_EXISTING123', 'GET /datasets/v3/snapshot/sd_EXISTING123', 'POST /datasets/v3/trigger',
  ]);
});

test('404, timeout, wrong identity, oversized result and unknown state keep old job unresolved and block POST', async t => {
  for (const mode of ['404', 'running', 'identity', 'too-many', 'unknown']) {
    const options = await files(t);
    const report = await runPipeline({ ...options, resumeOnly: false, newTasks: [task],
      authorizeTrigger: async () => assert.fail('old task still unresolved'),
      fetcher: async (url, init) => {
        assert.equal(init.method, 'GET');
        if (mode === '404') return json({ error: 'PRIVATE_RESPONSE' }, 404);
        if (url.includes('/snapshot/')) return json([{}, {}]);
        return json({ snapshot_id: mode === 'identity' ? 'sd_WRONG1234' : 'sd_EXISTING123',
          dataset_id: datasetId, status: mode === 'running' ? 'running' : mode === 'unknown' ? 'expired' : 'ready' });
      },
    });
    assert.equal(report.unresolved, 1); assert.equal(report.postRequests, 0);
    assert.equal((await readState(options.stateFile)).jobs[0].status, mode === 'too-many' ? 'ready' : 'running');
    assert.ok(!JSON.stringify(report).includes('PRIVATE_RESPONSE'));
  }
});

test('ambiguous POST is never repeated, even on a later invocation', async t => {
  const options = await files(t, []);
  const result = await runPipeline({ ...options, resumeOnly: false, newTasks: [task], authorizeTrigger: async () => {},
    fetcher: async () => { throw Error('NETWORK_MAY_HAVE_CREATED_JOB'); } });
  assert.equal(result.postRequests, 1); assert.equal(result.unresolved, 1);
  const again = await runPipeline({ ...options, resumeOnly: false, newTasks: [task],
    authorizeTrigger: async () => assert.fail('must not authorize another POST'), fetcher: () => assert.fail('unknown id') });
  assert.equal(again.postRequests, 0);
});

test('corrupt state is never treated as an empty ledger; new jobs require durable authorization', async t => {
  const options = await files(t);
  await writeFile(options.stateFile, 'broken');
  await assert.rejects(() => runPipeline({ ...options }), /INVALID_JOBS_STATE/);
  assert.equal(await readFile(options.stateFile, 'utf8'), 'broken');
  await atomicJson(options.stateFile, { schemaVersion: 1, jobs: [] });
  await assert.rejects(() => runPipeline({ ...options, resumeOnly: false, newTasks: [task] }), /DURABLE_TRIGGER_AUTHORIZATION_REQUIRED/);
});

test('platform routing rejects deceptive hosts, userinfo, wrong dataset and non-profile URLs', () => {
  for (const url of ['https://www.tiktok.com.evil.example/@itzyofficial/',
    'https://www.tiktok.com@evil.example/@itzyofficial/', 'https://www.instagram.com/itzy.all.in.us/',
    'http://www.tiktok.com/@itzyofficial/', 'https://www.tiktok.com/@itzyofficial/video/123'])
    assert.throws(() => triggerRequest({ ...task, urls: [url] }));
  assert.throws(() => triggerRequest({ ...task, datasetId: 'gd_l1villgoiiidt09ci' }));
});

test('confirmed failed/canceled settles once; unknown status never invents a terminal state', async () => {
  for (const status of ['failed', 'canceled']) {
    let terminal;
    await assert.rejects(() => pollExistingSnapshot({ snapshotId: 'sd_EXISTING123', datasetId, limit: 1,
      request: async () => ({ ...ready('sd_EXISTING123'), status }),
      onTerminal: async value => { terminal = value; },
    }));
    assert.equal(terminal, status);
  }
});

test('media GET is bounded/cancelled and absence of CORS never asserts a need for proxy/storage', async () => {
  let cancelled = false;
  const result = await verifyMediaPlayable('https://cdn.example/video.mp4', {
    allowedHosts: ['cdn.example'], siteOrigin: 'https://faxiusanda9-coder.github.io',
    fetcher: async (_url, init) => {
      assert.equal(init.headers.Range, 'bytes=0-1023');
      assert.equal(init.headers.Authorization, undefined);
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }),
        { status: 200, headers: { 'content-type': 'video/mp4' } });
    },
  });
  assert.equal(cancelled, true); assert.equal(result.accessible, true);
  assert.equal(result.corsAllowsFetch, false); assert.equal(result.playable, null); assert.equal(result.needProxyOrOss, false);
  assert.equal((await verifyMediaPlayable('https://127.0.0.1/video', { fetcher: () => assert.fail('private host') })).reason, 'MEDIA_HOST_NOT_ALLOWED');
});

test('provider redirects and raw failures are not followed or logged', async () => {
  const request = providerClient({ apiKey: 'PRIVATE_FIXTURE_ONLY', fetcher: async (_url, init) => {
    assert.equal(init.redirect, 'error'); return json({ error: 'SECRET_IN_RESPONSE' }, 403);
  } });
  await assert.rejects(() => request('/datasets/v3/progress/sd_EXISTING123'), error => error.message === 'BRIGHTDATA_HTTP_403');
});
