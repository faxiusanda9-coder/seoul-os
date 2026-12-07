import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverReservations } from '../scripts/brightdata-tiktok/resume.mjs';
import { loadSocialAccounts } from '../scripts/social-sync/index.mjs';
import { selectLaunch } from '../scripts/brightdata-tiktok/launch.mjs';
import { syncBrightData } from '../scripts/brightdata-tiktok/sync.mjs';
import { mkdtemp, cp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { atomicJson } from '../scripts/brightdata-pipeline.mjs';
import { initializeBrightDataFixture } from './helpers/brightdata-fixture.mjs';
const accounts = await loadSocialAccounts();
const now = '2026-12-07T00:00:00.000Z';
const ledger = () => ({ schemaVersion: 1, accountFingerprint: 'a'.repeat(64), reservations: [{
  id: 'original-budget-reservation', artistId: 'nexz', slot: '2026-10-19T12:00:00.000Z', month: '2026-10',
  limit: 8, creditLimit: 8, purpose: 'scheduled-free-only', state: 'reserved',
  snapshotId: 'sd_EXISTING123', recordCount: null, createdAt: '2026-10-19T14:23:29.735Z', completedAt: null,
}] });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const provider = status => async (url, init) => {
  assert.equal(init.method, 'GET');
  return url.includes('/progress/') ? json({ snapshot_id: 'sd_EXISTING123', dataset_id: 'gd_lu702nij2f790tmv9h', status }) : json([]);
};
test('inspection reads the old job but never changes authoritative budget', async () => {
  const value = ledger(), before = structuredClone(value);
  const result = await recoverReservations({ ledger: value, accounts, token: 'FIXTURE', fetcher: provider('ready'), clock: () => now });
  assert.equal(result.requests, 2); assert.equal(result.postRequests, 0); assert.equal(result.settled, 1);
  assert.equal(result.jobs[0].applied, false); assert.deepEqual(value, before);
});
test('applying ready or terminal failure preserves original month, limit and credit reservation', async () => {
  for (const status of ['ready', 'failed', 'canceled']) {
    const value = ledger(); let saved;
    const result = await recoverReservations({ ledger: value, accounts, token: 'FIXTURE', fetcher: provider(status),
      clock: () => now, apply: true, persist: async () => { saved = structuredClone(value); } });
    assert.equal(result.jobs[0].applied, true); assert.equal(saved.reservations[0].month, '2026-10');
    assert.equal(saved.reservations[0].limit, 8); assert.equal(saved.reservations[0].creditLimit, 8);
    assert.equal(saved.reservations[0].state, status === 'ready' ? 'complete' : 'failed');
  }
});
test('404, running timeout and missing snapshot remain reserved without refund or POST', async () => {
  for (const state of ['404', 'running', 'missing']) {
    const value = ledger(); if (state === 'missing') value.reservations[0].snapshotId = null;
    const result = await recoverReservations({ ledger: value, accounts, token: 'FIXTURE', apply: true,
      maxPolls: 1, persist: () => assert.fail('ambiguous task cannot settle'),
      fetcher: state === '404' ? async () => json({}, 404) : provider('running') });
    assert.equal(result.unresolved, 1); assert.equal(result.postRequests, 0); assert.equal(value.reservations[0].state, 'reserved');
  }
});
test('failed durable update aborts recovery and restores in-memory reservation', async () => {
  const value = ledger(), before = structuredClone(value);
  await assert.rejects(() => recoverReservations({ ledger: value, accounts, token: 'FIXTURE', apply: true,
    fetcher: provider('ready'), persist: async () => { throw Error('PRIVATE_STORAGE_ERROR'); } }), /RESUME_BUDGET_PERSIST_FAILED/);
  assert.deepEqual(value, before);
});
test('branch resume is a manual read-only inspection; new live collection still requires main', () => {
  assert.equal(selectLaunch({ event: 'workflow_dispatch', requestedMode: 'resume', ref: 'refs/heads/fix/resume', defaultBranch: 'main' }).execute, true);
  assert.equal(selectLaunch({ event: 'workflow_dispatch', requestedMode: 'sync', ref: 'refs/heads/fix/resume', defaultBranch: 'main' }).execute, false);
  assert.equal(selectLaunch({ event: 'schedule', requestedMode: 'resume', ref: 'refs/heads/main', defaultBranch: 'main', scheduleEnabled: 'false' }).execute, false);
});
test('sync recovers before authorization for any new POST, and replays durable index after restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'seoul-brightdata-recovery-'));
  t.after(() => {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    return rm(dir, { recursive: true, force: true });
  });
  const root = join(dir, 'data');
  await cp(resolve('data'), root, { recursive: true });
  await initializeBrightDataFixture(root);
  await atomicJson(join(root, 'usage/brightdata-tiktok.json'), ledger());
  const account = accounts.find(a => a.artistId === 'nexz' && a.platform === 'tiktok');
  const videoId = '7686800836638330999';
  const row = { post_id: videoId, url: `${account.accountUrl}video/${videoId}`,
    account_id: account.handle, profile_username: 'NEXZ', profile_url: account.accountUrl,
    post_type: 'video', create_time: '2026-10-18T00:00:00.000Z' };
  const options = { root, mode: 'sync', artist: 'nexz', clock: () => now,
    env: { BRIGHT_DATA_API_KEY: 'FIXTURE', BRIGHTDATA_TIKTOK_ENABLED: 'true', BRIGHTDATA_TIKTOK_SCHEDULE_ENABLED: 'true' } };
  let calls = 0;
  const first = await syncBrightData({ ...options, fetcher: async (url, init) => {
    calls++; assert.equal(init.method, 'GET');
    return url.includes('/progress/') ? json({ snapshot_id: 'sd_EXISTING123', dataset_id: 'gd_lu702nij2f790tmv9h', status: 'ready' }) : json([row]);
  } });
  assert.equal(calls, 2); assert.equal(first.recovery.jobs[0].applied, true);
  const savedLedger = JSON.parse(await readFile(join(root, 'usage/brightdata-tiktok.json'), 'utf8'));
  assert.equal(savedLedger.reservations[0].recoveryReceipt.items[0].id, `tt-${videoId}`);
  const manifest = join(root, 'social/tiktok/items.json');
  assert.ok(JSON.parse(await readFile(manifest, 'utf8')).items.some(i => i.id === `tt-${videoId}`));
  // Simulate a crash losing the main index after the durable settlement.
  const withoutRecovered = JSON.parse(await readFile(manifest, 'utf8'));
  withoutRecovered.items = withoutRecovered.items.filter(i => i.id !== `tt-${videoId}`);
  await atomicJson(manifest, withoutRecovered);
  await syncBrightData({ ...options, fetcher: () => assert.fail('durable receipt needs no GET or POST') });
  assert.ok(JSON.parse(await readFile(manifest, 'utf8')).items.some(i => i.id === `tt-${videoId}`));
});
