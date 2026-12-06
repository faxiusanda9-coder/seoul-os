import { readFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { atomicJson, triggerRequest, runPipeline, validateTask, PipelineError } from './brightdata-pipeline.mjs';
import { gitBudgetStore } from './brightdata-tiktok/budget-store.mjs';
import { recoverReservations } from './brightdata-tiktok/resume.mjs';
import { parseLedger, isPendingReservation, reservedThisMonth } from './brightdata-tiktok/budget.mjs';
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

async function gate3() {
  if (ledger.acceptance?.id !== acceptanceId || ['1', '2'].some(g => ledger.acceptance.gates[g]?.status !== 'PASS'))
    throw Error('GATE1_AND_GATE2_DURABLE_PASS_REQUIRED');
  const apiKey = process.env.BRIGHT_DATA_API_KEY;
  if (!apiKey?.trim()) throw Error('BRIGHTDATA_TOKEN_MISSING');
  const stateFile = resolve(dir, 'gate3-jobs-private.json');
  const outputFile = resolve(dir, 'gate3-results-private.json');
  const tasks = [
    { taskId: `${acceptanceId}-tiktok-1`, type: 'tiktok_posts', platform: 'tiktok', datasetId: 'gd_lu702nij2f790tmv9h',
      inputKind: 'post_url', urls: ['https://www.tiktok.com/@twice_tiktok_official/video/7696816884532088084'], limit: 1 },
    { taskId: `${acceptanceId}-instagram-1`, type: 'ins_reels', platform: 'instagram', datasetId: 'gd_lyclm20il4r5helnj',
      inputKind: 'post_url', urls: ['https://www.instagram.com/reel/DegKEZyhoe4/'], limit: 1 },
  ];
  const state = ledger.acceptance.jobsState ?? { schemaVersion: 1, jobs: [] };
  for (const reservation of ledger.reservations.filter(isPendingReservation))
    if (!tasks.some(t => t.taskId === reservation.id)) throw Error('UNRELATED_PENDING_JOB_BLOCKS_GATE3');
  await atomicJson(stateFile, state);
  const runningSnapshots = [];
  const canonical = value => { const u = new URL(value); u.search = ''; u.hash = ''; return u.href.replace(/\/$/, ''); };
  const quota = async () => {
    counters.GET++;
    const response = await fetch('https://api.brightdata.com/trials/free_tier', {
      redirect: 'error', signal: AbortSignal.timeout(30000), headers: { Authorization: `Bearer ${apiKey}` } });
    http.push({ method: 'GET', host: 'api.brightdata.com', path: '/trials/free_tier', status: response.status });
    if (response.status === 403) return { available: false, httpStatus: 403,
      reason: 'BILLING_READ_SCOPE_UNAVAILABLE', observedAt: new Date().toISOString(),
      freeTierApplied: null, actualCashSpendUsd: null };
    if (!response.ok) throw Error(`FREE_CREDITS_READ_HTTP_${response.status}`);
    const raw = await response.json();
    const credits = { available: true, is_enabled: raw.is_enabled, included_credits: raw.included_credits,
      used_credits: raw.used_credits, left_credits: raw.left_credits, observedAt: new Date().toISOString() };
    if (!Number.isFinite(credits.left_credits)) throw Error('FREE_CREDITS_RESPONSE_UNVERIFIED');
    return credits;
  };
  const beforeCredits = await quota();
  await atomicJson(resolve(dir, 'gate3-credits-before.json'), beforeCredits);
  const newTaskCount = tasks.filter(t => !state.jobs.some(j => j.taskId === t.taskId)).length;
  if (beforeCredits.available && (beforeCredits.is_enabled !== true || beforeCredits.left_credits < newTaskCount))
    throw Error('INSUFFICIENT_VERIFIED_FREE_CREDITS');
  const result = await runPipeline({ stateFile, outputFile, apiKey, resumeOnly: false, newTasks: tasks,
    rejectErrorRecords: true, maxPolls: 360,
    authorizeTrigger: async task => {
      validateTask(task);
      if (ledger.reservations.some(r => r.id === task.taskId)) throw Error('ACCEPTANCE_POST_ALREADY_RESERVED');
      if (reservedThisMonth(ledger, new Date().toISOString().slice(0, 7)) + 1 > 4000) throw Error('RECORD_BUDGET_EXHAUSTED');
      const createdAt = new Date().toISOString();
      ledger.reservations.push({ id: task.taskId, artistId: 'twice', platform: task.platform,
        datasetId: task.datasetId, taskType: task.type, inputUrl: task.urls[0],
        slot: `acceptance:${task.taskId}`, month: createdAt.slice(0, 7), limit: 1,
        state: 'reserved', status: 'authorized', snapshotId: null, recordCount: null, createdAt, completedAt: null,
        purpose: 'acceptance-direct-single-record', creditLimit: 1, maxPostRequests: 1,
        authorizationSource: 'explicit-user-five-gates-2026-12-07', authorizationEvidence: runUrl,
        billingVerified: false, actualCashSpendUsd: null });
      await save();
    },
    onStatePersisted: async current => {
      for (const job of current.jobs) {
        const reservation = ledger.reservations.find(r => r.id === job.id);
        if (!reservation) throw Error('ACCEPTANCE_JOURNAL_HAS_NO_RESERVATION');
        if (job.status === 'settled' && (!job.results?.length || job.results.some(r => r.error)))
          throw Error('GATE3_REQUIRES_REAL_CONTENT_RECORD');
        reservation.snapshotId = job.snapshotId;
        reservation.status = job.status;
        reservation.history = structuredClone(job.history ?? []);
        if (job.lastError) reservation.lastError = job.lastError;
        if (job.status === 'settled') {
          reservation.state = 'complete'; reservation.recordCount = job.results.length; reservation.completedAt = job.settledAt;
          reservation.acceptanceReceipt = job.results.map(({ sourceUrl, contentId, platform }) => ({ sourceUrl, contentId, platform }));
        } else if (job.status === 'failed') { reservation.state = 'failed'; reservation.completedAt = job.settledAt; }
        if (job.status === 'running' && !runningSnapshots.some(r => r.taskId === job.taskId)) {
          const disk = JSON.parse(await readFile(stateFile, 'utf8'));
          const actual = disk.jobs.find(j => j.id === job.id);
          if (actual?.snapshotId !== job.snapshotId || actual?.status !== 'running') throw Error('RUNNING_NOT_ATOMICALLY_PERSISTED');
          const file = `gate3-${job.platform}-running.json`;
          await atomicJson(resolve(dir, file), actual);
          runningSnapshots.push({ taskId: job.taskId, snapshotId: job.snapshotId, file,
            sha256: createHash('sha256').update(JSON.stringify(actual)).digest('hex') });
        }
      }
      // Signed CDN media URLs remain private to this runner/artifact, never in shared Git.
      ledger.acceptance.jobsState = { ...current, jobs: current.jobs.map(job => ({ ...job,
        ...(job.results ? { results: job.results.map(({ sourceUrl, contentId, platform }) => ({ sourceUrl, contentId, platform })) } : {}) })) };
      await save();
    },
    normalize: async (row, job) => {
      if (!row.url || canonical(row.url) !== canonical(job.urls[0])) throw new PipelineError('RETURNED_CONTENT_URL_MISMATCH');
      const contentId = new URL(job.urls[0]).pathname.split('/').filter(Boolean).at(-1);
      if (job.platform === 'tiktok' &&
          ((row.account_id !== undefined && row.account_id !== 'twice_tiktok_official') ||
           (row.profile_url !== undefined && canonical(row.profile_url) !== 'https://www.tiktok.com/@twice_tiktok_official') ||
           (row.post_id !== undefined && row.post_id !== contentId)))
        throw new PipelineError('RETURNED_TIKTOK_AUTHOR_OR_ID_MISMATCH');
      if (job.platform === 'instagram' &&
          ((row.user_posted !== undefined && row.user_posted !== 'twicetagram') ||
           (row.user_profile_url !== undefined && canonical(row.user_profile_url) !== 'https://www.instagram.com/twicetagram') ||
           (row.shortcode !== undefined && row.shortcode !== contentId)))
        throw new PipelineError('RETURNED_INSTAGRAM_AUTHOR_OR_ID_MISMATCH');
      const media = [row.video_url, row.cdn_url, row.cdn_link, ...(Array.isArray(row.videos) ? row.videos : [])]
        .flatMap(value => typeof value === 'string' ? [value] : value && typeof value.url === 'string' ? [value.url] : [])
        .filter(value => value.startsWith('https://'));
      return { platform: job.platform, sourceUrl: canonical(row.url),
        contentId, mediaUrl: media[0] ?? null, mediaUrls: [...new Set(media)] };
    },
    onRowsDownloaded: async (job, rows) => {
      await atomicJson(resolve(dir, `gate3-${job.platform}-raw-private.json`), rows);
    },
    fetcher: async (url, options) => {
      const parsed = new URL(url);
      if (options.method === 'POST') {
        if (counters.POST >= 2 || ledger.acceptance.gates['1']?.status !== 'PASS' || ledger.acceptance.gates['2']?.status !== 'PASS')
          throw Error('GATE3_POST_LIMIT_OR_PREREQUISITE');
        counters.POST++;
      } else counters.GET++;
      const response = await fetch(url, options);
      http.push({ method: options.method, host: parsed.hostname, path: parsed.pathname,
        datasetId: parsed.searchParams.get('dataset_id'), status: response.status, observedAt: new Date().toISOString() });
      return response;
    },
  });
  await atomicJson(resolve(dir, 'gate3-pipeline-report.json'), result);
  const finalState = JSON.parse(await readFile(stateFile, 'utf8'));
  if (result.unresolved || finalState.jobs.length !== 2 || finalState.jobs.some(j => j.status !== 'settled' || !j.results?.length || j.results.some(r => r.error)))
    throw Error('GATE3_CONTENT_NOT_SETTLED');
  const afterCredits = await quota();
  await atomicJson(resolve(dir, 'gate3-credits-after.json'), afterCredits);
  const beforeRepeat = JSON.stringify(ledger.reservations);
  const args = ['scripts/brightdata-pipeline.mjs', `--state=${stateFile}`, `--output=${outputFile}`];
  const repeat = spawnSync(process.execPath, args, { encoding: 'utf8' });
  const repeatReport = JSON.parse(repeat.stdout);
  if (repeat.status !== 0 || repeatReport.getRequests !== 0 || repeatReport.postRequests !== 0 || JSON.stringify(ledger.reservations) !== beforeRepeat)
    throw Error('GATE3_IDEMPOTENCE_FAILED');
  const proof = { gate: 3, status: 'PASS', runUrl, sourceCommit: process.env.GITHUB_SHA, counters, http,
    jobs: finalState.jobs.map(j => ({ taskId: j.taskId, platform: j.platform, snapshotId: j.snapshotId,
      status: j.status, history: j.history, recordCount: j.results.length,
      results: j.results.map(({ sourceUrl, contentId, platform }) => ({ sourceUrl, contentId, platform })) })),
    runningSnapshots, creditsBefore: beforeCredits, creditsAfter: afterCredits, billingVerified: false, actualCashSpendUsd: null,
    resumeOnly: { command: `node ${args.join(' ')}`, exitCode: repeat.status, stdout: repeatReport, ledgerUnchanged: true } };
  ledger.acceptance.gates['3'] = proof;
  await save();
  await atomicJson(resolve(dir, 'gate3.json'), proof);
  await atomicJson(resolve(dir, 'gate3-ledger-after.json'), ledger);
  return proof;
}

try {
  await mkdir(dir, { recursive: true });
  const selected = process.argv.find(a => a.startsWith('--gate='))?.slice(7);
  if (!['1', '2', '3'].includes(selected)) throw Error('GATE_NOT_IMPLEMENTED_OR_NOT_AUTHORIZED');
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch')
    throw Error('EXPLICIT_ACTIONS_DISPATCH_REQUIRED');
  const seed = parseLedger(JSON.parse(await readFile('data/usage/brightdata-tiktok.json', 'utf8')));
  ledger = await store.load(seed);
  const proof = await (selected === '1' ? gate1() : selected === '2' ? gate2() : gate3());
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
