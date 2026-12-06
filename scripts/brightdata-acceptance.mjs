import { readFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { atomicJson, triggerRequest } from './brightdata-pipeline.mjs';
import { gitBudgetStore } from './brightdata-tiktok/budget-store.mjs';
import { recoverReservations } from './brightdata-tiktok/resume.mjs';
import { parseLedger, isPendingReservation } from './brightdata-tiktok/budget.mjs';
import { loadSocialAccounts } from './social-sync/index.mjs';

const dir = resolve('test-results/acceptance');
const target = 'sd_mvfch5uf1yyqezxnve';
const acceptanceId = 'pr10-five-gates-2026-12-07';
const counters = { GET: 0, POST: 0 };
const http = [];
const runUrl = process.env.GITHUB_RUN_ID
  ? `https://github.com/faxiusanda9-coder/seoul-os/actions/runs/${process.env.GITHUB_RUN_ID}` : 'local-engineering-test';
const store = gitBudgetStore();
let ledger;
const save = async () => {
  parseLedger(ledger);
  await store.save(ledger);
  await atomicJson(resolve('data/usage/brightdata-tiktok.json'), ledger);
};
async function gate1() {
  const before = structuredClone(ledger);
  await atomicJson(resolve(dir, 'gate1-ledger-before.json'), before);
  const original = ledger.reservations.find(r => r.snapshotId === target);
  if (!original) throw Error('EXPECTED_OLD_RESERVATION_MISSING');
  if (ledger.reservations.some(r => isPendingReservation(r) && r.snapshotId !== target))
    throw Error('UNEXPECTED_PENDING_RESERVATION_REQUIRES_REVIEW');
  const recovery = await recoverReservations({ ledger, accounts: await loadSocialAccounts(),
    token: process.env.BRIGHT_DATA_API_KEY, apply: true, persist: save,
    expire404: true, expirySnapshotIds: [target], expiryEvidence: `${runUrl} (explicit PR 10 Gate 1 operator instruction)`,
    fetcher: async (url, options) => {
      if (options.method !== 'GET') throw Error('GATE1_POST_FORBIDDEN');
      counters.GET++;
      const response = await fetch(url, options);
      http.push({ method: 'GET', path: new URL(url).pathname, status: response.status, observedAt: new Date().toISOString() });
      return response;
    },
  });
  const retired = ledger.reservations.find(r => r.snapshotId === target);
  if (retired.status !== 'expired_404' || retired.rawStatus !== 404 || isPendingReservation(retired))
    throw Error('EXPIRED_404_NOT_PERSISTED');
  if (recovery.unresolved || ledger.reservations.some(isPendingReservation)) throw Error('OLD_PENDING_RESERVATION_REMAINS');
  for (const field of ['id', 'snapshotId', 'month', 'limit', 'creditLimit', 'createdAt', 'recordCount'])
    if (retired[field] !== before.reservations.find(r => r.snapshotId === target)[field]) throw Error(`AUDIT_FIELD_CHANGED_${field}`);
  const stripDisposition = (value) => {
    const clone = structuredClone(value);
    for (const key of ['status', 'rawStatus', 'closedAt', 'expiryReason', 'expiryEvidence']) delete clone[key];
    return clone;
  };
  assert.deepEqual(stripDisposition(retired), stripDisposition(before.reservations.find(r => r.snapshotId === target)));
  const readBack = await gitBudgetStore().load(ledger);
  assert.deepEqual(readBack.reservations.find(r => r.snapshotId === target), retired);
  const mirrorBack = JSON.parse(await readFile('data/usage/brightdata-tiktok.json', 'utf8'));
  assert.deepEqual(mirrorBack.reservations.find(r => r.snapshotId === target), retired);
  const stateFile = resolve(dir, 'jobs-state.json');
  await atomicJson(stateFile, { schemaVersion: 1, jobs: [{ id: retired.id, snapshotId: retired.snapshotId,
    type: 'tiktok_posts', datasetId: 'gd_lu702nij2f790tmv9h', urls: ['https://www.tiktok.com/@nexz_official/'], limit: retired.limit,
    status: 'expired_404', rawStatus: retired.rawStatus, closedAt: retired.closedAt,
    expiryReason: retired.expiryReason, expiryEvidence: retired.expiryEvidence }] });
  const args = ['scripts/brightdata-pipeline.mjs', `--state=${stateFile}`, `--output=${resolve(dir, 'scraped-results.json')}`];
  const repeated = spawnSync(process.execPath, args, { encoding: 'utf8' });
  const resumeReport = JSON.parse(repeated.stdout);
  if (repeated.status !== 0 || resumeReport.postRequests !== 0 || resumeReport.getRequests !== 0 || counters.POST !== 0)
    throw Error('RESUME_ONLY_IDEMPOTENCE_FAILED');
  ledger.acceptance ??= { id: acceptanceId, gates: {} };
  if (ledger.acceptance.id !== acceptanceId) throw Error('ACCEPTANCE_ID_MISMATCH');
  const proof = { gate: 1, status: 'PASS', sourceCommit: process.env.GITHUB_SHA ?? null,
    runUrl, observedAt: new Date().toISOString(), counters, http, recovery,
    resumeOnly: { command: `node ${args.join(' ')}`, exitCode: repeated.status, stdout: resumeReport },
    reservation: structuredClone(retired), auditRecordsBefore: before.reservations.length,
    auditRecordsAfter: ledger.reservations.length, productionCompatibility: 'accounting state remains reserved; validated lifecycle status is expired_404' };
  proof.readBackVerified = { sharedLedger: true, atomicMirror: true };
  ledger.acceptance.gates['1'] = proof;
  await save();
  await atomicJson(resolve(dir, 'gate1-ledger-after.json'), ledger);
  await atomicJson(resolve(dir, 'gate1.json'), proof);
  return proof;
}

async function gate2() {
  if (ledger.acceptance?.id !== acceptanceId || ledger.acceptance.gates['1']?.status !== 'PASS')
    throw Error('GATE1_DURABLE_PASS_REQUIRED');
  const configs = [
    { type: 'tiktok_posts', datasetId: 'gd_lu702nij2f790tmv9h', inputKind: 'post_url', urls: ['https://www.tiktok.com/@twice_tiktok_official/video/7696816884532088084'], limit: 1 },
    { type: 'ins_posts', datasetId: 'gd_lk5ns7kz21pck8jpis', inputKind: 'post_url', urls: ['https://www.instagram.com/p/CNfZNyLLFQC/'], limit: 1 },
    { type: 'ins_reels', datasetId: 'gd_lyclm20il4r5helnj', inputKind: 'post_url', urls: ['https://www.instagram.com/reel/DegKEZyhoe4/'], limit: 1 },
  ];
  const schemas = [];
  for (const config of configs) {
    const url = `https://docs.brightdata.com/scrapers/${config.datasetId}.json`;
    counters.GET++;
    const response = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: 'error' });
    http.push({ method: 'GET', host: 'docs.brightdata.com', path: new URL(url).pathname, status: response.status });
    if (!response.ok) throw Error('OFFICIAL_DATASET_SCHEMA_UNAVAILABLE');
    const text = await response.text();
    const schema = JSON.parse(text);
    await atomicJson(resolve(dir, `${config.type}-official-schema.json`), schema);
    const request = triggerRequest(config);
    if (request.path.includes('discover_by') || request.path.includes('discover_new')) throw Error('DIRECT_ROUTE_USED_DISCOVERY');
    schemas.push({ type: config.type, datasetId: config.datasetId, url, sha256: createHash('sha256').update(text).digest('hex'), request });
  }
  const negatives = [
    { name: 'Instagram URL in TikTok channel', task: { ...configs[0], urls: configs[2].urls } },
    { name: 'TikTok Profile ID used for Posts', task: { ...configs[0], datasetId: 'gd_l1villgoiiidt09ci' } },
    { name: 'Instagram Profile ID used for Reels', task: { ...configs[2], datasetId: 'gd_l1vikfch901nx3by4' } },
    { name: 'Deceptive TikTok subdomain', task: { ...configs[0], urls: ['https://www.tiktok.com.evil.example/@x/video/7696816884532088084'] } },
  ];
  const rejected = negatives.map(({ name, task }) => {
    try { triggerRequest(task); } catch (error) { return { name, rejectedLocally: true, error: error.code ?? error.message, GET: 0, POST: 0 }; }
    throw Error('NEGATIVE_ROUTING_CASE_WAS_NOT_REJECTED');
  });
  const command = ['--test', 'tests/brightdata-routing.test.mjs'];
  const testRun = spawnSync(process.execPath, command, { encoding: 'utf8' });
  await atomicJson(resolve(dir, 'gate2-test-command.json'), { command: `node ${command.join(' ')}`, exitCode: testRun.status, stdout: testRun.stdout, stderr: testRun.stderr });
  if (testRun.status !== 0 || counters.POST !== 0) throw Error('GATE2_ROUTING_TEST_FAILED');
  const proof = { gate: 2, status: 'PASS', runUrl, sourceCommit: process.env.GITHUB_SHA, counters,
    providerGET: 0, providerPOST: 0, documentationGET: schemas.length, http, schemas, negativeTests: rejected,
    test: { command: `node ${command.join(' ')}`, exitCode: testRun.status, stdout: testRun.stdout } };
  ledger.acceptance.gates['2'] = proof;
  await save();
  await atomicJson(resolve(dir, 'gate2.json'), proof);
  await atomicJson(resolve(dir, 'gate2-ledger-after.json'), ledger);
  return proof;
}

try {
  await mkdir(dir, { recursive: true });
  const selected = process.argv.find(a => a.startsWith('--gate='))?.slice(7);
  if (!['1', '2'].includes(selected)) throw Error('GATE_NOT_IMPLEMENTED_OR_NOT_AUTHORIZED');
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch')
    throw Error('EXPLICIT_ACTIONS_DISPATCH_REQUIRED');
  const seed = parseLedger(JSON.parse(await readFile('data/usage/brightdata-tiktok.json', 'utf8')));
  ledger = await store.load(seed);
  const proof = await (selected === '1' ? gate1() : gate2());
  console.log(JSON.stringify(proof, null, 2));
  await atomicJson(resolve('test-results/brightdata-summary.json'), proof);
} catch (error) {
  const proof = { status: 'FAIL', error: /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'ACCEPTANCE_OPERATION_FAILED',
    counters, http, runUrl };
  await mkdir(dir, { recursive: true });
  await atomicJson(resolve(dir, 'failure.json'), proof);
  console.log(JSON.stringify(proof, null, 2));
  process.exitCode = 1;
}
