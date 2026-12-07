// Controlled transport fixtures only. No provider calls or credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runPipeline, atomicJson, readState, triggerRequest, pollExistingSnapshot } from '../scripts/brightdata-pipeline.mjs';

const task = { taskId: 'acceptance:tiktok:one', type: 'tiktok_posts', datasetId: 'gd_lu702nij2f790tmv9h',
  inputKind: 'post_url', urls: ['https://www.tiktok.com/@twice_tiktok_official/video/7696816884532088084'], limit: 1 };
const snapshotId = 'sd_JOURNAL123';
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const progress = { snapshot_id: snapshotId, dataset_id: task.datasetId, status: 'ready' };
async function options(t, jobs = []) {
  const dir = await mkdtemp(join(tmpdir(), 'seoul-journal-'));
  t.after(() => {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    return rm(dir, { recursive: true, force: true });
  });
  const stateFile = join(dir, 'state.json');
  await atomicJson(stateFile, { schemaVersion: 1, jobs });
  return { stateFile, outputFile: join(dir, 'results.json'), apiKey: 'PRIVATE_FIXTURE_ONLY', maxPolls: 1,
    normalize: async row => ({ sourceUrl: row.url }) };
}
function transport(calls, rows = [{ url: task.urls[0] }]) {
  return async (url, init) => {
    calls.push({ method: init.method, path: new URL(url).pathname });
    if (init.method === 'POST') return json({ snapshot_id: snapshotId });
    if (url.includes('/progress/')) return json(progress);
    return json(rows);
  };
}

test('running/ready/settled state is atomically saved and remote hook awaited before each later HTTP', async t => {
  const opts = await options(t), events = [];
  let synchronized;
  const report = await runPipeline({ ...opts, resumeOnly: false, newTasks: [task], authorizeTrigger: async () => {},
    onStatePersisted: async state => {
      const disk = JSON.parse(await readFile(opts.stateFile, 'utf8'));
      assert.deepEqual(disk, state); // Callback only runs after the rename is visible.
      const job = state.jobs[0];
      await delay(5); // Ensures the caller actually waits for this asynchronous hook.
      synchronized = job.status;
      events.push(`hook:${job.status}`);
    },
    fetcher: async (url, init) => {
      if (init.method === 'POST') {
        assert.equal(synchronized, 'triggering'); events.push('HTTP:POST');
        return json({ snapshot_id: snapshotId });
      }
      const disk = await readState(opts.stateFile);
      assert.equal(disk.jobs[0].snapshotId, snapshotId);
      assert.equal(disk.jobs[0].id, task.taskId);
      if (url.includes('/progress/')) {
        assert.equal(synchronized, 'running'); assert.equal(disk.jobs[0].status, 'running');
        events.push('HTTP:GET:progress'); return json(progress);
      }
      assert.equal(synchronized, 'ready'); assert.equal(disk.jobs[0].status, 'ready');
      events.push('HTTP:GET:snapshot'); return json([{ url: task.urls[0] }]);
    },
  });
  assert.deepEqual(events, ['hook:triggering', 'HTTP:POST', 'hook:running', 'HTTP:GET:progress',
    'hook:ready', 'HTTP:GET:snapshot', 'hook:settled']);
  assert.equal(report.postRequests, 1); assert.equal(report.getRequests, 2);
  const job = (await readState(opts.stateFile)).jobs[0];
  assert.deepEqual(job.history.map(entry => entry.status), ['triggering', 'running', 'ready', 'settled']);
  assert.ok(job.history.every(entry => Number.isFinite(Date.parse(entry.at))));
  assert.equal(job.results.length, 1);
});

test('stable taskId prevents any repeated trigger or download on a second non-resume-only call', async t => {
  const opts = await options(t), firstCalls = [];
  await runPipeline({ ...opts, resumeOnly: false, newTasks: [task], authorizeTrigger: async () => {}, fetcher: transport(firstCalls) });
  const before = await readFile(opts.outputFile, 'utf8');
  const repeated = await runPipeline({ ...opts, resumeOnly: false, newTasks: [task],
    authorizeTrigger: () => assert.fail('duplicate must not reserve again'),
    fetcher: () => assert.fail('settled duplicate must not use transport') });
  assert.equal(repeated.postRequests, 0); assert.equal(repeated.getRequests, 0);
  assert.equal(repeated.duplicatesSkipped, 1);
  assert.equal((await readState(opts.stateFile)).jobs.length, 1);
  assert.equal(await readFile(opts.outputFile, 'utf8'), before);
});

test('reusing a stable taskId for different valid input is rejected before any HTTP', async t => {
  const opts = await options(t);
  await runPipeline({ ...opts, resumeOnly: false, newTasks: [task], authorizeTrigger: async () => {}, fetcher: transport([]) });
  const changed = { ...task, urls: ['https://www.tiktok.com/@twice_tiktok_official/video/7696754928999517461'] };
  await assert.rejects(() => runPipeline({ ...opts, resumeOnly: false, newTasks: [changed],
    fetcher: () => assert.fail('identity mismatch must be local') }), /TASK_ID_INPUT_MISMATCH/);
  const differentRoute = { ...task, type: 'ins_posts', datasetId: 'gd_lk5ns7kz21pck8jpis',
    urls: ['https://www.instagram.com/p/CNfZNyLLFQC/'] };
  await assert.rejects(() => runPipeline({ ...opts, resumeOnly: false, newTasks: [differentRoute],
    fetcher: () => assert.fail('route identity mismatch must be local') }), /TASK_ID_INPUT_MISMATCH/);
});

test('duplicate taskIds in one batch produce one POST; conflicting batch identities fail before POST', async t => {
  const opts = await options(t), calls = [];
  const result = await runPipeline({ ...opts, resumeOnly: false, newTasks: [task, { ...task }],
    authorizeTrigger: async () => {}, fetcher: transport(calls) });
  assert.equal(result.postRequests, 1); assert.equal(result.duplicatesSkipped, 1);
  const other = await options(t);
  await assert.rejects(() => runPipeline({ ...other, resumeOnly: false, newTasks: [task,
    { ...task, urls: ['https://www.tiktok.com/@twice_tiktok_official/video/7696754928999517461'] }],
    fetcher: () => assert.fail('conflicting batch must not call transport') }), /TASK_ID_INPUT_MISMATCH/);
});

test('failed remote hook after POST preserves running snapshot and prevents any GET or another POST', async t => {
  const opts = await options(t), calls = [];
  await assert.rejects(() => runPipeline({ ...opts, resumeOnly: false, newTasks: [task],
    authorizeTrigger: async () => {}, fetcher: transport(calls),
    onStatePersisted: async state => { if (state.jobs[0].status === 'running') throw Error('PRIVATE_REMOTE_FAILURE'); },
  }), /STATE_PERSIST_HOOK_FAILED/);
  assert.deepEqual(calls.map(call => call.method), ['POST']);
  const pending = (await readState(opts.stateFile)).jobs[0];
  assert.equal(pending.snapshotId, snapshotId); assert.equal(pending.status, 'running');
  const resumedCalls = [];
  const resumed = await runPipeline({ ...opts, onStatePersisted: async () => {}, fetcher: transport(resumedCalls) });
  assert.equal(resumed.postRequests, 0); assert.equal(resumed.getRequests, 2);
  assert.ok(resumedCalls.every(call => call.method === 'GET'));
});

test('restart synchronization failure prevents even the first existing-snapshot GET', async t => {
  const opts = await options(t, [{ ...task, id: task.taskId, snapshotId, status: 'running' }]);
  await assert.rejects(() => runPipeline({ ...opts, onStatePersisted: async () => { throw Error('OFFLINE'); },
    fetcher: () => assert.fail('shared ledger hook must finish before GET') }), /STATE_PERSIST_HOOK_FAILED/);
});

test('ready callback completes before snapshot GET and error records remain ready when rejection enabled', async t => {
  const events = [];
  await pollExistingSnapshot({ snapshotId, datasetId: task.datasetId, limit: 1,
    onProgress: async state => { await delay(5); events.push(state); },
    request: async path => {
      if (path.includes('/progress/')) return progress;
      assert.deepEqual(events, ['ready']); return [];
    },
  });
  const opts = await options(t), calls = [];
  const report = await runPipeline({ ...opts, resumeOnly: false, newTasks: [task], rejectErrorRecords: true,
    authorizeTrigger: async () => {}, fetcher: transport(calls, [{ error_code: 'dead_page' }]),
    normalize: () => assert.fail('provider errors must not enter content normalization') });
  assert.equal(report.unresolved, 1); assert.equal(report.errors[0].error, 'PROVIDER_RECORD_ERROR');
  const job = (await readState(opts.stateFile)).jobs[0];
  assert.equal(job.status, 'ready'); assert.equal(job.results, undefined);
  assert.equal(job.history.at(-1).status, 'ready');
});

test('direct content sends both one-record query caps without discovery parameters', () => {
  const request = triggerRequest(task);
  const query = new URL(request.path, 'https://api.brightdata.com').searchParams;
  assert.equal(query.get('limit_per_input'), '1');
  assert.equal(query.get('limit_multiple_results'), '1');
  assert.equal(query.has('type'), false); assert.equal(query.has('discover_by'), false);
});

test('an ambiguous task with stable identity never triggers again', async t => {
  const opts = await options(t);
  const first = await runPipeline({ ...opts, resumeOnly: false, newTasks: [task],
    authorizeTrigger: async () => {}, fetcher: async () => { throw Error('POST_OUTCOME_UNKNOWN'); } });
  assert.equal(first.postRequests, 1); assert.equal(first.unresolved, 1);
  const repeated = await runPipeline({ ...opts, resumeOnly: false, newTasks: [task],
    authorizeTrigger: () => assert.fail('must not authorize the same ambiguous task again'),
    fetcher: () => assert.fail('no snapshot available; must not make transport call') });
  assert.equal(repeated.postRequests, 0); assert.equal(repeated.getRequests, 0); assert.equal(repeated.unresolved, 1);
});

test('downloaded rows hook is awaited before normalization and receives isolated bounded response copies', async t => {
  const opts = await options(t);
  let recorded = false;
  const raw = [{ url: task.urls[0], video_url: 'https://cdn.example/private-signed-video' }];
  const report = await runPipeline({ ...opts, resumeOnly: false, newTasks: [task],
    authorizeTrigger: async () => {}, fetcher: transport([], raw),
    onRowsDownloaded: async (job, rows) => {
      assert.equal(job.status, 'ready'); assert.equal(job.id, task.taskId); assert.equal(rows.length, 1);
      assert.deepEqual(rows, raw);
      rows[0].url = 'MUTATED_OBSERVER_COPY'; job.status = 'MUTATED_OBSERVER_COPY';
      await delay(5); recorded = true;
    },
    normalize: async row => {
      assert.equal(recorded, true); assert.equal(row.url, task.urls[0]);
      return { sourceUrl: row.url };
    },
  });
  assert.equal(report.unresolved, 0);
  assert.equal((await readState(opts.stateFile)).jobs[0].status, 'settled');
});

test('failed downloaded-row persistence leaves ready state and aborts before normalization or another POST', async t => {
  const opts = await options(t), calls = [];
  await assert.rejects(() => runPipeline({ ...opts, resumeOnly: false, newTasks: [task, { ...task, taskId: 'another:task' }],
    authorizeTrigger: async () => {}, fetcher: transport(calls),
    onRowsDownloaded: async () => { throw Error('PRIVATE_EVIDENCE_STORE_FAILURE'); },
    normalize: () => assert.fail('failed raw evidence persistence must precede normalization'),
  }), /ROWS_DOWNLOADED_HOOK_FAILED/);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  assert.equal((await readState(opts.stateFile)).jobs[0].status, 'ready');
  assert.equal((await readState(opts.stateFile)).jobs.length, 1);
});
