// Dependency-free ESM, Node 18+. Provider reads and media diagnostics never POST.
import { readFile, mkdir, open, rename, unlink } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

export class PipelineError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new PipelineError(code); };
export const safeError = (error) => error instanceof PipelineError ? error.code : 'PIPELINE_OPERATION_FAILED';
const snapshotPattern = /^s(?:d)?_[A-Za-z0-9]{5,80}$/;
const datasetPattern = /^gd_[A-Za-z0-9]{5,80}$/;
const apiOrigin = 'https://api.brightdata.com';
const routes = {
  tiktok_profile: ['gd_l1villgoiiidt09ci', 'www.tiktok.com', 'profile'],
  tiktok_posts: ['gd_lu702nij2f790tmv9h', 'www.tiktok.com', 'posts'],
  ins_profile: ['gd_l1vikfch901nx3by4', 'www.instagram.com', 'profile'],
  ins_posts: ['gd_lk5ns7kz21pck8jpis', 'www.instagram.com', 'posts'],
  ins_reels: ['gd_lyclm20il4r5helnj', 'www.instagram.com', 'reels'],
};

export function validateTask(task) {
  const route = routes[task?.type];
  if (!route || !Array.isArray(task.urls) || task.urls.length !== 1 ||
      !Number.isInteger(task.limit) || task.limit < 1 || task.limit > 8 ||
      task.datasetId !== route[0]) fail('INVALID_DATASET_OR_TASK');
  if (task.taskId !== undefined && (typeof task.taskId !== 'string' || !task.taskId.trim() ||
      task.taskId !== task.taskId.trim() || task.taskId.length > 200)) fail('INVALID_TASK_ID');
  if (task.inputKind !== undefined && !['profile_url', 'post_url'].includes(task.inputKind))
    fail('INVALID_INPUT_KIND');
  const direct = task.inputKind === 'post_url';
  if (direct && route[2] === 'profile') fail('DIRECT_CONTENT_DATASET_REQUIRED');
  if (direct && task.limit !== 1) fail('DIRECT_CONTENT_LIMIT_MUST_BE_ONE');
  for (const value of task.urls) {
    let url;
    try { url = new URL(value); } catch { fail('INVALID_SOURCE_URL'); }
    if (url.protocol !== 'https:' || url.hostname !== route[1] || url.port ||
        url.username || url.password || url.search || url.hash) fail('PLATFORM_URL_MISMATCH');
    if (direct) {
      const contentPath = task.type === 'tiktok_posts'
        ? /^\/@[A-Za-z0-9_.]{1,64}\/video\/\d{15,25}\/?$/
        : task.type === 'ins_posts'
          ? /^\/p\/[A-Za-z0-9_-]{5,40}\/?$/
          : /^\/reel\/[A-Za-z0-9_-]{5,40}\/?$/;
      if (!contentPath.test(url.pathname)) fail('CONTENT_URL_TYPE_MISMATCH');
    } else {
      const profile = route[1] === 'www.tiktok.com'
        ? /^\/@[A-Za-z0-9_.]{1,64}\/?$/
        : route[2] === 'reels' ? /^\/[A-Za-z0-9_.]{1,64}(?:\/reels)?\/?$/ : /^\/[A-Za-z0-9_.]{1,64}\/?$/;
      if (!profile.test(url.pathname)) fail('INVALID_PROFILE_URL');
    }
    if (route[2] === 'profile' && task.limit !== 1) fail('PROFILE_LIMIT_MUST_BE_ONE');
  }
  return route;
}

export function triggerRequest(task) {
  const route = validateTask(task);
  const query = new URLSearchParams({ dataset_id: task.datasetId, include_errors: 'true', format: 'json' });
  if (task.inputKind === 'post_url') {
    query.set('limit_multiple_results', '1');
    query.set('limit_per_input', '1');
    return {
      path: `/datasets/v3/trigger?${query}`,
      body: { input: task.urls.map(url => ({ url })), limit_per_input: 1 },
    };
  }
  if (route[2] !== 'profile') {
    query.set('type', 'discover_new');
    query.set('discover_by', task.type === 'tiktok_posts' ? 'profile_url' : 'url');
    query.set('limit_multiple_results', String(task.limit));
  }
  return {
    path: `/datasets/v3/trigger?${query}`,
    body: route[2] === 'profile'
      ? task.urls.map(url => ({ url }))
      : { input: task.urls.map(url => ({ url, num_of_posts: task.limit })), limit_per_input: task.limit },
  };
}

export function providerClient({ apiKey, fetcher = fetch, timeoutMs = 30000, maxBytes = 1024 * 1024 } = {}) {
  return async (path, { method = 'GET', body } = {}) => {
    if (!apiKey?.trim()) fail('BRIGHTDATA_TOKEN_MISSING');
    const url = new URL(path, apiOrigin);
    if (url.origin !== apiOrigin || !url.pathname.startsWith('/datasets/v3/')) fail('INVALID_PROVIDER_ENDPOINT');
    let response;
    try {
      response = await fetcher(url.href, {
        method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch { fail('PROVIDER_NETWORK_OR_TIMEOUT'); }
    if (!response.ok) {
      await response.body?.cancel();
      fail(`BRIGHTDATA_HTTP_${response.status}`);
    }
    if (!response.body) fail('INVALID_PROVIDER_JSON');
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > maxBytes) { await reader.cancel(); fail('PROVIDER_RESPONSE_TOO_LARGE'); }
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      if (error instanceof PipelineError) throw error;
      fail('INVALID_PROVIDER_JSON');
    }
  };
}

export async function pollExistingSnapshot({ snapshotId, datasetId, limit, request,
  maxPolls = 60, intervalMs = 3000, sleep = ms => new Promise(r => setTimeout(r, ms)),
  onProgress = async () => {}, onTerminal = async () => {} } = {}) {
  if (!snapshotPattern.test(snapshotId) || !datasetPattern.test(datasetId) ||
      !Number.isInteger(limit) || limit < 1 || limit > 8 ||
      !Number.isInteger(maxPolls) || maxPolls < 1 || maxPolls > 360) fail('INVALID_RESUME_OPTIONS');
  for (let attempt = 0; attempt < maxPolls; attempt++) {
    const progress = await request(`/datasets/v3/progress/${snapshotId}`);
    if (progress.snapshot_id !== snapshotId || progress.dataset_id !== datasetId) fail('SNAPSHOT_IDENTITY_MISMATCH');
    if (['failed', 'canceled'].includes(progress.status)) {
      await onTerminal(progress.status);
      fail(progress.status === 'failed' ? 'BRIGHTDATA_JOB_FAILED' : 'BRIGHTDATA_JOB_CANCELED');
    }
    if (progress.status === 'ready') {
      await onProgress('ready');
      const rows = await request(`/datasets/v3/snapshot/${snapshotId}?format=json`);
      if (!Array.isArray(rows) || rows.length > limit || rows.some(r => !r || typeof r !== 'object' || Array.isArray(r)))
        fail('RESULT_LIMIT_OR_FORMAT');
      return { snapshotId, rows };
    }
    if (!['starting', 'running'].includes(progress.status)) fail('UNKNOWN_PROVIDER_JOB_STATE');
    await onProgress(progress.status);
    if (attempt + 1 < maxPolls) await sleep(intervalMs);
  }
  fail('BRIGHTDATA_JOB_TIMEOUT');
}

export async function atomicJson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(value, null, 2) + '\n');
    await handle.sync();
    await handle.close(); handle = null;
    await rename(temp, file);
  } finally {
    await handle?.close();
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function readState(file) {
  let state;
  try { state = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { schemaVersion: 1, jobs: [] }; fail('INVALID_JOBS_STATE'); }
  if (state?.schemaVersion !== 1 || !Array.isArray(state.jobs)) fail('INVALID_JOBS_STATE');
  const seen = new Set();
  for (const job of state.jobs) {
    validateTask(job);
    if (typeof job.id !== 'string' || seen.has(job.id) ||
        !['triggering', 'triggered', 'running', 'ready', 'settled', 'failed', 'expired_404'].includes(job.status) ||
        !(job.snapshotId === null || snapshotPattern.test(job.snapshotId)) ||
        (job.status !== 'triggering' && !job.snapshotId) ||
        (job.status === 'settled' && !Array.isArray(job.results))) fail('INVALID_JOBS_STATE');
    if (job.taskId !== undefined && job.id !== job.taskId) fail('INVALID_TASK_ID');
    if (job.history !== undefined && (!Array.isArray(job.history) || job.history.some(entry =>
        !entry || !['triggering', 'triggered', 'running', 'ready', 'settled', 'failed', 'expired_404'].includes(entry.status) ||
        typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at))))) fail('INVALID_JOBS_HISTORY');
    if (job.status === 'expired_404' && (job.rawStatus !== 404 || !job.snapshotId ||
        typeof job.expiryReason !== 'string' || !job.expiryReason.trim() ||
        typeof job.expiryEvidence !== 'string' || !job.expiryEvidence.trim() ||
        typeof job.closedAt !== 'string' || !Number.isFinite(Date.parse(job.closedAt))))
      fail('INVALID_EXPIRED_404_EVIDENCE');
    seen.add(job.id);
  }
  return state;
}

// A Node GET is an accessibility diagnostic, never proof of browser playback.
export async function verifyMediaPlayable(mediaUrl, { fetcher = fetch, siteOrigin,
  allowedHosts = [], timeoutMs = 10000 } = {}) {
  const result = { httpStatus: null, contentType: null, playable: null,
    browserPlaybackVerified: false, accessible: false, corsHeader: null,
    corsAllowsFetch: null, needProxyOrOss: false, riskFlags: [], reason: null,
    suggestion: 'Verify actual playback in the browser before choosing a delivery change.' };
  if (!mediaUrl) return { ...result, reason: 'NO_MEDIA_URL',
    suggestion: 'No direct media URL was returned; verify the original platform player.' };
  let url;
  try { url = new URL(mediaUrl); } catch { return { ...result, reason: 'INVALID_MEDIA_URL' }; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !Array.isArray(allowedHosts) || !allowedHosts.includes(url.hostname))
    return { ...result, reason: 'MEDIA_HOST_NOT_ALLOWED' };
  let origin;
  if (siteOrigin) {
    try {
      const site = new URL(siteOrigin);
      if (!['https:', 'http:'].includes(site.protocol)) throw Error('INVALID_ORIGIN');
      origin = site.origin;
    } catch { return { ...result, reason: 'INVALID_SITE_ORIGIN' }; }
  }
  // Expose risk categories only. Signed URLs, query values and session tokens
  // must not be echoed into diagnostic reports or the public index.
  const names = [...url.searchParams.keys()].map(name => name.toLowerCase());
  const riskFlags = [];
  if (names.some(name => ['sig', 'signature', 'oh', 'x-signature', 'policy', 'key-pair-id'].includes(name) || name.startsWith('x-amz-')))
    riskFlags.push('SIGNED_URL');
  if (names.some(name => ['expire', 'expires', 'oe', 'x-expires', 'x-amz-expires'].includes(name)))
    riskFlags.push('EXPIRING_URL');
  if (names.some(name => ['session', 'sessionid', 'session_id', 'token', 'access_token', 'auth_token', 'mstoken', 'x-bogus', 'x-gnarly'].includes(name)))
    riskFlags.push('SESSION_BOUND_URL');
  const urlRisk = riskFlags.length > 0;
  const signedSuggestion = 'The URL may be short-lived or session-bound. Prefer the official embed or refresh the authorized URL; use an authorized backend/storage only if stable direct delivery is required.';
  let response;
  try {
    response = await fetcher(url.href, { method: 'GET', redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs), headers: { Range: 'bytes=0-1023', ...(origin ? { Origin: origin } : {}) } });
    const contentType = response.headers.get('content-type') ?? '';
    const acao = response.headers.get('access-control-allow-origin');
    // Cancel immediately even if the server ignores Range. Do not save media.
    await response.body?.cancel().catch(() => {});
    const httpError = response.status >= 400;
    const videoType = /^video\//i.test(contentType.trim());
    const flags = [...riskFlags];
    if (httpError) flags.push('HTTP_ERROR');
    if (!videoType) flags.push('NON_VIDEO_CONTENT_TYPE');
    let reason = 'BROWSER_PLAYBACK_NOT_TESTED';
    let suggestion = result.suggestion;
    if (httpError) {
      reason = `HTTP_${response.status}`;
      suggestion = 'Check source availability, expiry, Referer and session requirements in the browser; use an authorized backend/storage if direct delivery remains blocked.';
    } else if (!videoType) {
      reason = 'NON_VIDEO_CONTENT_TYPE';
      suggestion = 'This response is not confirmed video content. Obtain a valid authorized media URL or use the official embed; a backend/storage change requires a valid source first.';
    } else if (urlRisk) {
      reason = 'SIGNED_OR_SESSION_MEDIA_URL';
      suggestion = signedSuggestion;
    } else if (![200, 206].includes(response.status)) {
      reason = `HTTP_${response.status}_NOT_CONFIRMED_ACCESSIBLE`;
    }
    return { ...result, httpStatus: response.status, contentType, corsHeader: acao,
      accessible: [200, 206].includes(response.status) && videoType,
      corsAllowsFetch: origin ? (acao === '*' || acao === origin) : null,
      needProxyOrOss: httpError || !videoType || urlRisk, riskFlags: flags, reason, suggestion };
  } catch {
    await response?.body?.cancel().catch(() => {});
    return { ...result, needProxyOrOss: urlRisk, riskFlags, reason: 'MEDIA_NETWORK_OR_TIMEOUT',
      suggestion: urlRisk ? signedSuggestion : 'Check browser/network access first; a failed Node request alone does not establish a need for proxy or storage.' };
  }
}

export async function runPipeline({ stateFile = resolve('jobs-state.json'), outputFile = resolve('scraped-results.json'),
  apiKey, fetcher = fetch, resumeOnly = true, newTasks = [], authorizeTrigger,
  normalize = async (row) => ({ sourceUrl: row.url ?? null, mediaUrl: row.video_url ?? row.play_addr ?? row.video_play_url ?? null }),
  media = {}, maxPolls, sleep, onStatePersisted, onRowsDownloaded, rejectErrorRecords = false } = {}) {
  if (resolve(stateFile) === resolve(outputFile)) fail('STATE_OUTPUT_PATH_COLLISION');
  if (onStatePersisted !== undefined && typeof onStatePersisted !== 'function') fail('INVALID_STATE_PERSIST_HOOK');
  if (onRowsDownloaded !== undefined && typeof onRowsDownloaded !== 'function') fail('INVALID_ROWS_DOWNLOADED_HOOK');
  if (typeof rejectErrorRecords !== 'boolean') fail('INVALID_ERROR_RECORD_POLICY');
  await mkdir(dirname(stateFile), { recursive: true });
  let lock;
  try { lock = await open(`${stateFile}.lock`, 'wx', 0o600); }
  catch { fail('JOBS_STATE_LOCKED'); }
  const report = { resumed: 0, triggered: 0, duplicatesSkipped: 0, getRequests: 0, postRequests: 0, unresolved: 0, errors: [] };
  try {
    const state = await readState(stateFile);
    const identity = task => JSON.stringify({ type: task.type, datasetId: task.datasetId,
      inputKind: task.inputKind ?? 'profile_url', urls: task.urls, limit: task.limit });
    // Validate stable task identities before recovery or any transport. A retry
    // cannot reuse a settled/failed/ambiguous identity for different input.
    if (!resumeOnly) {
      const identities = new Map(state.jobs.map(job => [job.taskId ?? job.id, identity(job)]));
      for (const task of newTasks) {
        triggerRequest(task);
        if (task.taskId === undefined) continue;
        if (identities.has(task.taskId) && identities.get(task.taskId) !== identity(task))
          fail('TASK_ID_INPUT_MISMATCH');
        identities.set(task.taskId, identity(task));
      }
    }
    const request = providerClient({ apiKey, fetcher: async (url, options) => {
      if (options.method === 'POST') report.postRequests++;
      else report.getRequests++;
      return fetcher(url, options);
    } });
    const save = async () => {
      await atomicJson(stateFile, state);
      if (onStatePersisted) {
        try { await onStatePersisted(structuredClone(state)); }
        catch { fail('STATE_PERSIST_HOOK_FAILED'); }
      }
    };
    const transition = (job, status) => {
      job.status = status;
      job.history ??= [];
      if (job.history.at(-1)?.status !== status) job.history.push({ status, at: new Date().toISOString() });
    };
    const finish = async (job) => {
      if (['settled', 'failed', 'expired_404'].includes(job.status)) return;
      if (!job.snapshotId) { job.lastError = 'TRIGGER_OUTCOME_UNKNOWN'; await save(); return; }
      try {
        const { rows } = await pollExistingSnapshot({ ...job, request, maxPolls, sleep,
          onProgress: async status => { transition(job, status === 'ready' ? 'ready' : 'running'); await save(); },
          onTerminal: async status => { transition(job, 'failed'); job.providerTerminal = status; job.settledAt = new Date().toISOString(); await save(); },
        });
        if (onRowsDownloaded) {
          try { await onRowsDownloaded(structuredClone(job), structuredClone(rows)); }
          catch { fail('ROWS_DOWNLOADED_HOOK_FAILED'); }
        }
        if (rejectErrorRecords && rows.some(row => row.error || row.error_code)) fail('PROVIDER_RECORD_ERROR');
        const normalized = [];
        for (const row of rows) {
          if (row.error || row.error_code) { normalized.push({ error: 'PROVIDER_RECORD_ERROR' }); continue; }
          const item = await normalize(row, job);
          normalized.push({ ...item, playbackCheck: await verifyMediaPlayable(item.mediaUrl, { fetcher, ...media }) });
        }
        // Results and terminal state share one atomic journal transaction.
        job.results = normalized;
        transition(job, 'settled'); job.settledAt = new Date().toISOString(); delete job.lastError;
        await save(); report.resumed++;
      } catch (error) {
        if (error instanceof PipelineError && ['STATE_PERSIST_HOOK_FAILED', 'ROWS_DOWNLOADED_HOOK_FAILED'].includes(error.code)) throw error;
        job.lastError = safeError(error); await save();
        report.errors.push({ id: job.id, error: job.lastError });
      }
    };
    // On a restart, synchronize any existing pending journal with its shared
    // ledger before the first GET, including a prior failed hook after POST.
    if (onStatePersisted && state.jobs.some(job => !['settled', 'failed', 'expired_404'].includes(job.status))) await save();
    // Old jobs always finish (or remain explicitly unresolved) before any POST.
    for (const job of state.jobs) await finish(job);
    const pending = () => state.jobs.some(j => !['settled', 'failed', 'expired_404'].includes(j.status));
    if (!resumeOnly && newTasks.length && !pending()) {
      for (const task of newTasks) {
        if (task.taskId !== undefined && state.jobs.some(job => (job.taskId ?? job.id) === task.taskId)) {
          report.duplicatesSkipped++;
          continue;
        }
        const trigger = triggerRequest(task);
        // Production callers must supply the existing durable budget/permission gate.
        if (typeof authorizeTrigger !== 'function') fail('DURABLE_TRIGGER_AUTHORIZATION_REQUIRED');
        await authorizeTrigger(task);
        const job = { ...task, id: task.taskId ?? randomUUID(), snapshotId: null, createdAt: new Date().toISOString() };
        transition(job, 'triggering');
        state.jobs.push(job); await save(); // Ambiguous POST is persisted before sending.
        try {
          const started = await request(trigger.path, { method: 'POST', body: trigger.body });
          if (!snapshotPattern.test(started.snapshot_id)) fail('INVALID_TRIGGER_SNAPSHOT');
          job.snapshotId = started.snapshot_id; transition(job, 'running'); await save();
          report.triggered++;
          await finish(job);
        } catch (error) {
          if (error instanceof PipelineError && ['STATE_PERSIST_HOOK_FAILED', 'ROWS_DOWNLOADED_HOOK_FAILED'].includes(error.code)) throw error;
          job.lastError = safeError(error); await save(); report.errors.push({ id: job.id, error: job.lastError });
        }
        if (pending()) break;
      }
    }
    report.unresolved = state.jobs.filter(j => !['settled', 'failed', 'expired_404'].includes(j.status)).length;
    await atomicJson(outputFile, { schemaVersion: 1, results: state.jobs.filter(j => j.status === 'settled').flatMap(j =>
      j.results.map(item => ({ sourceType: j.type, snapshotId: j.snapshotId, ...item }))) });
    return report;
  } finally { await lock.close(); await unlink(`${stateFile}.lock`); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const allowed = new Set(['--state', '--output']);
    const args = {};
    for (const value of process.argv.slice(2)) {
      const split = value.indexOf('=');
      if (split < 0 || !allowed.has(value.slice(0, split))) fail('INVALID_PIPELINE_OPTIONS');
      args[value.slice(2, split)] = value.slice(split + 1);
    }
    const report = await runPipeline({ stateFile: args.state ? resolve(args.state) : undefined,
      outputFile: args.output ? resolve(args.output) : undefined,
      apiKey: process.env.BRIGHT_DATA_API_KEY || process.env.BRIGHTDATA_API_KEY });
    console.log(JSON.stringify(report, null, 2));
    if (report.unresolved || report.errors.length) process.exitCode = 1;
  } catch (error) { console.log(JSON.stringify({ error: safeError(error) })); process.exitCode = 1; }
}
