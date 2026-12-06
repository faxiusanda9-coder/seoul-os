// Gate 2 is local validation only: this file never uses a provider transport.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { validateTask, triggerRequest, readState, atomicJson, PipelineError } from '../scripts/brightdata-pipeline.mjs';

const tasks = {
  tiktok: { type: 'tiktok_posts', datasetId: 'gd_lu702nij2f790tmv9h', inputKind: 'post_url',
    limit: 1, urls: ['https://www.tiktok.com/@twice_tiktok_official/video/7696816884532088084'] },
  instagramPost: { type: 'ins_posts', datasetId: 'gd_lk5ns7kz21pck8jpis', inputKind: 'post_url',
    limit: 1, urls: ['https://www.instagram.com/p/CNfZNyLLFQC/'] },
  instagramReel: { type: 'ins_reels', datasetId: 'gd_lyclm20il4r5helnj', inputKind: 'post_url',
    limit: 1, urls: ['https://www.instagram.com/reel/DegKEZyhoe4/'] },
};
const transport = { GET: 0, POST: 0 };
const forbiddenTransport = () => { transport.POST++; assert.fail('Gate 2 must not invoke transport'); };

for (const [name, task] of Object.entries(tasks)) {
  test(`direct ${name} uses its content dataset, one result cap and no discovery query`, () => {
    assert.doesNotThrow(() => validateTask(task));
    const request = triggerRequest(task);
    const url = new URL(request.path, 'https://api.brightdata.com');
    assert.equal(url.searchParams.get('dataset_id'), task.datasetId);
    assert.equal(url.searchParams.get('limit_multiple_results'), '1');
    assert.equal(url.searchParams.has('type'), false);
    assert.equal(url.searchParams.has('discover_by'), false);
    assert.deepEqual(request.body, { input: [{ url: task.urls[0] }], limit_per_input: 1 });
    assert.deepEqual(transport, { GET: 0, POST: 0 });
  });
}

const invalidTasks = [
  ['Instagram URL in TikTok channel', { ...tasks.tiktok, urls: tasks.instagramReel.urls }, 'PLATFORM_URL_MISMATCH'],
  ['TikTok Profiles ID in Posts channel', { ...tasks.tiktok, datasetId: 'gd_l1villgoiiidt09ci' }, 'INVALID_DATASET_OR_TASK'],
  ['Instagram Profiles ID in Posts channel', { ...tasks.instagramPost, datasetId: 'gd_l1vikfch901nx3by4' }, 'INVALID_DATASET_OR_TASK'],
  ['Reel URL in Instagram Posts channel', { ...tasks.instagramPost, urls: tasks.instagramReel.urls }, 'CONTENT_URL_TYPE_MISMATCH'],
  ['Post URL in Instagram Reels channel', { ...tasks.instagramReel, urls: tasks.instagramPost.urls }, 'CONTENT_URL_TYPE_MISMATCH'],
  ['direct content through Profiles channel', { ...tasks.tiktok, type: 'tiktok_profile', datasetId: 'gd_l1villgoiiidt09ci' }, 'DIRECT_CONTENT_DATASET_REQUIRED'],
  ['direct collection exceeding one result', { ...tasks.tiktok, limit: 2 }, 'DIRECT_CONTENT_LIMIT_MUST_BE_ONE'],
  ['deceptive TikTok hostname', { ...tasks.tiktok, urls: ['https://www.tiktok.com.evil.example/@twice_tiktok_official/video/7696816884532088084'] }, 'PLATFORM_URL_MISMATCH'],
];
for (const [name, task, expected] of invalidTasks) {
  test(`local rejection: ${name}; GET=0 POST=0`, () => {
    assert.throws(() => {
      const request = triggerRequest(task);
      // A valid construction would reach this deliberately failing transport.
      forbiddenTransport(request);
    }, error => error instanceof PipelineError && error.code === expected);
    assert.deepEqual(transport, { GET: 0, POST: 0 });
    console.log(JSON.stringify({ case: name, exception: expected, GET: transport.GET, POST: transport.POST }));
  });
}

test('default profile discovery remains unchanged and direct URLs need explicit inputKind', () => {
  const request = triggerRequest({ type: 'tiktok_posts', datasetId: tasks.tiktok.datasetId,
    urls: ['https://www.tiktok.com/@twice_tiktok_official/'], limit: 8 });
  const query = new URL(request.path, 'https://api.brightdata.com').searchParams;
  assert.equal(query.get('type'), 'discover_new');
  assert.equal(query.get('discover_by'), 'profile_url');
  assert.equal(query.get('limit_multiple_results'), '8');
  assert.equal(request.body.limit_per_input, 8);
  assert.equal(request.body.input[0].num_of_posts, 8);
  const { inputKind: _direct, ...withoutKind } = tasks.tiktok;
  assert.throws(() => triggerRequest(withoutKind), /INVALID_PROFILE_URL/);
});

test('corrupt expiry metadata yields the explicit schema error before transport', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'seoul-routing-'));
  t.after(() => {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    return rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'state.json');
  for (const field of ['expiryReason', 'expiryEvidence', 'closedAt']) {
    const job = { ...tasks.tiktok, id: 'expired-metadata-check', snapshotId: 'sd_EXISTING123',
      status: 'expired_404', rawStatus: 404, expiryReason: 'Explicit operator archive',
      expiryEvidence: 'OFFLINE TEST', closedAt: '2026-12-07T00:00:00.000Z', [field]: 123 };
    await atomicJson(file, { schemaVersion: 1, jobs: [job] });
    await assert.rejects(() => readState(file), error => error instanceof PipelineError && error.code === 'INVALID_EXPIRED_404_EVIDENCE');
  }
  assert.deepEqual(transport, { GET: 0, POST: 0 });
});
