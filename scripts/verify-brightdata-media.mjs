// Gate 4 diagnostics only: no provider triggers, media files, proxy or rehosting.
import { readFile } from 'node:fs/promises';
import { resolve, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { chromium } from 'playwright-core';
import { verifyMediaPlayable, atomicJson } from './brightdata-pipeline.mjs';

const testPage = 'https://faxiusanda9-coder.github.io/seoul-os/__acceptance_media_test__';
const testOrigin = new URL(testPage).origin;
const suffixes = {
  tiktok: ['tiktok.com', 'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokv.com', 'muscdn.com', 'ibyteimg.com'],
  instagram: ['cdninstagram.com', 'fbcdn.net'],
};
const count = () => ({ GET: 0, POST: 0, HEAD: 0, other: 0 });
const add = (target, source) => { for (const key of Object.keys(target)) target[key] += source[key] ?? 0; return target; };
const total = (...sources) => sources.reduce((value, source) => add(value, source), count());
const hash = text => createHash('sha256').update(text).digest('hex');
const safeMessage = value => String(value ?? '').replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted URL]').slice(0, 240);
const safeHeaders = headers => Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) =>
  ['range', 'origin', 'referer', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-dest',
    'content-type', 'content-range', 'access-control-allow-origin', 'cross-origin-resource-policy',
    'cross-origin-embedder-policy', 'cross-origin-opener-policy'].includes(name.toLowerCase()))
  .map(([name, value]) => [name.toLowerCase(), name.toLowerCase() === 'referer' ? redactMediaUrl(value) : safeMessage(value)]));

export function allowedMediaUrl(value, platform) {
  try {
    const url = new URL(value);
    const authority = String(value).split('://')[1]?.split(/[/?#]/)[0] ?? '';
    if (url.protocol !== 'https:' || url.username || url.password || url.port || /:\d+$/.test(authority) ||
        isIP(url.hostname.replace(/^\[|\]$/g, '')) ||
        !suffixes[platform]?.some(suffix => url.hostname === suffix || url.hostname.endsWith('.' + suffix))) return null;
    return url;
  } catch { return null; }
}

export function redactMediaUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}${url.search ? '?[redacted]' : ''}`;
  } catch { return '[invalid URL]'; }
}

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<link rel="icon" href="data:,"><title>Seoul media acceptance</title></head><body>
<button id="play" type="button">Play acceptance sample</button>
<video id="sample" controls muted playsinline preload="none" width="480"></video>
<script>
window.__acceptance = { playAttempted: false, playResolved: false, playError: null };
document.querySelector('#play').addEventListener('click', async () => {
  window.__acceptance.playAttempted = true;
  try { await document.querySelector('#sample').play(); window.__acceptance.playResolved = true; }
  catch (error) { window.__acceptance.playError = { name: error.name }; }
});
</script></body></html>`;

async function browserProbe(browser, mediaUrl, platform, timeoutMs, permissionMode) {
  const counters = count(), requests = [], responses = [], failures = [], blocked = [];
  const cdpLoadingFailures = [], cdpRequestHeaders = [], cdpResponseHeaders = [], consoleErrors = [];
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  let syntheticDocumentRequests = 0;
  const countedRequests = new WeakSet();
  const countNetworkRequest = request => {
    if (countedRequests.has(request)) return;
    countedRequests.add(request);
    const method = request.method();
    if (method in counters) counters[method]++; else counters.other++;
    requests.push({ method, url: redactMediaUrl(request.url()), resourceType: request.resourceType(), headers: safeHeaders(request.headers()) });
  };
  let page;
  const snapshot = async () => page.evaluate(() => {
    const video = document.querySelector('#sample');
    return {
      currentTime: video.currentTime, readyState: video.readyState, paused: video.paused, ended: video.ended,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      crossoriginAttribute: video.getAttribute('crossorigin'),
      mediaError: video.error ? { code: video.error.code, message: video.error.message } : null,
      playAttempted: window.__acceptance.playAttempted,
      playResolved: window.__acceptance.playResolved,
      playError: window.__acceptance.playError,
    };
  });
  const proof = { testPageOrigin: testOrigin, testPagePath: new URL(testPage).pathname,
    documentInterceptedLocally: true, crossoriginAttribute: null, initialCurrentTime: null,
    currentTime: null, advancedSeconds: 0, playbackVerified: false, reason: null,
    permissionMode, localNetworkPermission: { requested: permissionMode === 'grant', origin: testOrigin, granted: false } };
  try {
    if (permissionMode === 'grant') {
      await context.grantPermissions(['local-network-access'], { origin: testOrigin });
      proof.localNetworkPermission.granted = true;
    }
    await context.route('**/*', async route => {
      const request = route.request(), url = request.url();
      if (url === testPage && request.isNavigationRequest()) {
        syntheticDocumentRequests++;
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      }
      const method = request.method();
      if (!allowedMediaUrl(url, platform) || !['GET', 'HEAD'].includes(method)) {
        blocked.push({ method, url: redactMediaUrl(url), reason: 'MEDIA_DOMAIN_OR_METHOD_NOT_ALLOWED' });
        return route.abort('blockedbyclient');
      }
      countNetworkRequest(request);
      await route.continue();
    });
    // Redirect hops are real browser requests even when routing is invoked only
    // for the first URL. Count them once without exposing signed query values.
    context.on('request', request => {
      if (request.redirectedFrom()) countNetworkRequest(request);
    });
    context.on('response', response => {
      if (response.url() === testPage) return;
      const headers = response.headers();
      responses.push({ method: response.request().method(), url: redactMediaUrl(response.url()),
        status: response.status(), contentType: headers['content-type'] ?? null,
        contentRange: headers['content-range'] ?? null });
    });
    context.on('requestfailed', request => {
      if (request.url() === testPage) return;
      failures.push({ method: request.method(), url: redactMediaUrl(request.url()),
        error: safeMessage(request.failure()?.errorText ?? 'REQUEST_FAILED') });
    });
    page = await context.newPage();
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(safeMessage(message.text())); });
    page.on('pageerror', error => { consoleErrors.push(safeMessage(error.message)); });
    const session = await context.newCDPSession(page);
    await session.send('Network.enable');
    session.on('Network.loadingFailed', event => cdpLoadingFailures.push({ requestId: event.requestId,
      resourceType: event.type, errorText: safeMessage(event.errorText), canceled: event.canceled ?? false,
      blockedReason: event.blockedReason ?? null, corsErrorStatus: event.corsErrorStatus
        ? { corsError: event.corsErrorStatus.corsError, failedParameter: safeMessage(event.corsErrorStatus.failedParameter) } : null }));
    session.on('Network.requestWillBeSentExtraInfo', event => cdpRequestHeaders.push({ requestId: event.requestId, headers: safeHeaders(event.headers) }));
    session.on('Network.responseReceivedExtraInfo', event => cdpResponseHeaders.push({ requestId: event.requestId,
      statusCode: event.statusCode, resourceIPAddressSpace: event.resourceIPAddressSpace ?? null, headers: safeHeaders(event.headers) }));
    await page.goto(testPage, { waitUntil: 'domcontentloaded', timeout: 15000 });
    proof.documentSecurity = await page.evaluate(() => ({ origin: location.origin, secureContext: isSecureContext,
      referrer: document.referrer, userAgent: navigator.userAgent }));
    // The media URL remains in the private input/protocol; it is not interpolated
    // into HTML or written into the evidence report.
    await page.evaluate(value => { document.querySelector('#sample').src = value; }, mediaUrl);
    proof.initialCurrentTime = (await snapshot()).currentTime;
    await page.locator('#play').click();
    try {
      await page.waitForFunction(() => {
        const video = document.querySelector('#sample');
        return video.currentTime >= 1 || video.error || window.__acceptance.playError;
      }, null, { timeout: timeoutMs });
    } catch { proof.reason = 'BROWSER_PLAYBACK_TIMEOUT'; }
    const first = await snapshot();
    if (first.currentTime - proof.initialCurrentTime >= 1) {
      proof.firstPlaybackSample = first;
      await page.waitForTimeout(500);
    }
    const last = await snapshot();
    if (last.mediaError?.message) last.mediaError.message = safeMessage(last.mediaError.message);
    Object.assign(proof, last);
    proof.advancedSeconds = Math.max(0, last.currentTime - proof.initialCurrentTime);
    proof.playbackVerified = proof.advancedSeconds >= 1 && last.readyState >= 2 && last.crossoriginAttribute === null;
    proof.reason = proof.playbackVerified ? 'BROWSER_TIME_ADVANCED_AT_LEAST_ONE_SECOND'
      : last.mediaError ? `HTML_MEDIA_ERROR_${last.mediaError.code}`
        : last.playError ? `VIDEO_PLAY_REJECTED_${last.playError.name}`
          : proof.reason ?? 'BROWSER_VIDEO_DID_NOT_ADVANCE';
  } catch (error) {
    proof.reason = 'BROWSER_PROBE_FAILED';
    proof.errorName = /^[A-Za-z]+$/.test(error.name ?? '') ? error.name : 'Error';
  } finally { await context.close(); }
  if (!proof.playbackVerified && cdpLoadingFailures.some(event => event.corsErrorStatus?.corsError === 'LocalNetworkAccessPermissionDenied')) {
    proof.reason = 'BROWSER_LOCAL_NETWORK_ACCESS_PERMISSION_DENIED';
    proof.environmentBlocked = true;
    proof.environmentExplanation = 'The browser classified the CDN destination as local address space and denied Local Network Access before receiving media. This does not establish a media CORS-header or codec failure.';
  }
  return { ...proof, counters, syntheticDocumentRequests, requests, responses, failures, blocked,
    cdpLoadingFailures, cdpRequestHeaders, cdpResponseHeaders, consoleErrors };
}

export async function verifyBrightDataMedia({ inputFile, outputFile, timeoutMs = 25000, localNetworkAccess = 'default' } = {}) {
  const inputText = await readFile(inputFile, 'utf8');
  const input = JSON.parse(inputText);
  if (!Array.isArray(input.results) || !input.results.length || input.results.length > 2)
    throw Error('EXPECTED_ONE_OR_TWO_CONTENT_RESULTS');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) throw Error('INVALID_BROWSER_TIMEOUT');
  if (!['default', 'grant'].includes(localNetworkAccess)) throw Error('INVALID_LOCAL_NETWORK_PERMISSION_MODE');
  const evidence = { checkedAt: new Date().toISOString(), inputFile: basename(inputFile),
    inputSha256: hash(inputText), testPageOrigin: testOrigin,
    method: 'Range probe plus fresh Edge video with no crossorigin and a user-gesture play',
    mediaFilesSaved: 0, providerTriggerPOST: 0, items: [],
    permissionMode: localNetworkAccess,
    counters: { rangeProbe: count(), browser: count(), total: count() } };
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    if (localNetworkAccess === 'grant') {
      const permissionContext = await browser.newContext();
      try {
        await permissionContext.grantPermissions(['local-network-access'], { origin: testOrigin });
        evidence.permissionPreflight = { requested: true, supported: true, origin: testOrigin,
          scope: 'new disposable browser contexts only', networkRequests: 0 };
      } catch (error) {
        evidence.permissionPreflight = { requested: true, supported: false, origin: testOrigin,
          error: safeMessage(error.message), networkRequests: 0 };
        evidence.diagnosticsComplete = false;
        evidence.allPlayable = false;
        await atomicJson(outputFile, evidence);
        return evidence;
      } finally { await permissionContext.close(); }
    }
    for (const item of input.results) {
      const platform = item.platform ?? (item.sourceType === 'tiktok_posts' ? 'tiktok' : 'instagram');
      if (!suffixes[platform]) throw Error('UNSUPPORTED_MEDIA_PLATFORM');
      const urls = [...new Set([item.mediaUrl, ...(Array.isArray(item.mediaUrls) ? item.mediaUrls : [])]
        .filter(value => typeof value === 'string' && value.startsWith('https://')))].slice(0, 3);
      const diagnostics = { platform, contentId: item.contentId ?? null, snapshotId: item.snapshotId ?? null,
        sourceUrl: item.sourceUrl ? redactMediaUrl(item.sourceUrl) : null, candidates: [],
        counters: { rangeProbe: count(), browser: count(), total: count() } };
      for (let index = 0; index < urls.length; index++) {
        const mediaUrl = urls[index], url = allowedMediaUrl(mediaUrl, platform);
        const rangeCounters = count(), rangeHttp = [];
        if (!url) {
          diagnostics.candidates.push({ candidate: index + 1, mediaUrlSha256: hash(mediaUrl),
            mediaUrlRedacted: redactMediaUrl(mediaUrl), httpStatus: null, contentType: null,
            playable: false, needProxyOrOss: false, reason: 'MEDIA_HOST_NOT_ALLOWED',
            counters: { rangeProbe: rangeCounters, browser: count(), total: count() } });
          continue;
        }
        const rangeProbe = await verifyMediaPlayable(mediaUrl, { allowedHosts: [url.hostname], siteOrigin: testOrigin,
          fetcher: async (value, init) => {
            if (!allowedMediaUrl(value, platform) || init.method !== 'GET') throw Error('RANGE_PROBE_NOT_ALLOWED');
            rangeCounters.GET++;
            const response = await fetch(value, init);
            rangeHttp.push({ method: 'GET', url: redactMediaUrl(value), status: response.status,
              contentType: response.headers.get('content-type'),
              rangeRequested: init.headers.Range, responseRange: response.headers.get('content-range') });
            return response;
          } });
        const browserProof = await browserProbe(browser, mediaUrl, platform, timeoutMs, localNetworkAccess);
        const browserHttpError = browserProof.responses.some(response => response.status >= 400);
        const needProxyOrOss = rangeProbe.needProxyOrOss === true || browserHttpError;
        const candidate = { candidate: index + 1, mediaUrlSha256: hash(mediaUrl),
          mediaUrlRedacted: redactMediaUrl(mediaUrl), httpStatus: rangeProbe.httpStatus,
          contentType: rangeProbe.contentType, playable: browserProof.playbackVerified,
          needProxyOrOss, reason: browserProof.playbackVerified
            ? `BROWSER_PLAYBACK_VERIFIED${needProxyOrOss ? '; TEMPORARY_OR_RESTRICTED_DIRECT_DELIVERY' : ''}`
            : browserProof.reason,
          suggestion: browserProof.environmentBlocked
            ? `Resolve the browser/proxy Local Network Access classification and repeat the same-origin test before judging actual playback. ${rangeProbe.suggestion}`
            : rangeProbe.suggestion, rangeProbe, rangeHttp, browserProof,
          counters: { rangeProbe: rangeCounters, browser: browserProof.counters, total: total(rangeCounters, browserProof.counters) } };
        diagnostics.candidates.push(candidate);
        add(diagnostics.counters.rangeProbe, rangeCounters);
        add(diagnostics.counters.browser, browserProof.counters);
      }
      diagnostics.counters.total = total(diagnostics.counters.rangeProbe, diagnostics.counters.browser);
      const selected = diagnostics.candidates.find(candidate => candidate.playable)
        ?? diagnostics.candidates.find(candidate => candidate.rangeProbe?.accessible)
        ?? diagnostics.candidates[0];
      Object.assign(diagnostics, { selectedCandidate: selected?.candidate ?? null,
        httpStatus: selected?.httpStatus ?? null, contentType: selected?.contentType ?? null,
        playable: diagnostics.candidates.some(candidate => candidate.playable),
        needProxyOrOss: selected?.needProxyOrOss ?? false,
        reason: selected?.reason ?? 'NO_MEDIA_URL',
        suggestion: selected?.suggestion ?? 'No valid direct media URL was returned; check the original official player.',
        browserProof: selected?.browserProof ?? null });
      evidence.items.push(diagnostics);
      add(evidence.counters.rangeProbe, diagnostics.counters.rangeProbe);
      add(evidence.counters.browser, diagnostics.counters.browser);
    }
  } finally { await browser.close(); }
  evidence.counters.total = total(evidence.counters.rangeProbe, evidence.counters.browser);
  evidence.allPlayable = evidence.items.every(item => item.playable);
  evidence.environmentLimited = evidence.items.some(item => item.candidates.some(candidate => candidate.browserProof?.environmentBlocked));
  evidence.diagnosticsComplete = evidence.items.every(item => item.candidates.length > 0 && item.candidates.every(candidate =>
    candidate.rangeProbe && candidate.browserProof && candidate.browserProof.reason !== 'BROWSER_PROBE_FAILED'));
  evidence.finishedAt = new Date().toISOString();
  await atomicJson(outputFile, evidence);
  return evidence;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let outputFile;
  try {
    const options = {};
    for (const arg of process.argv.slice(2)) {
      const split = arg.indexOf('=');
      if (split < 0 || !['--input', '--output', '--local-network-access'].includes(arg.slice(0, split))) throw Error('INVALID_MEDIA_RUNNER_OPTIONS');
      options[arg.slice(2, split)] = arg.slice(split + 1);
    }
    if (!options.input || !options.output) throw Error('INPUT_AND_OUTPUT_REQUIRED');
    outputFile = resolve(options.output);
    const result = await verifyBrightDataMedia({ inputFile: resolve(options.input), outputFile,
      localNetworkAccess: options['local-network-access'] ?? 'default' });
    console.log(JSON.stringify({ diagnosticsComplete: result.diagnosticsComplete, allPlayable: result.allPlayable,
      permissionMode: result.permissionMode, permissionPreflight: result.permissionPreflight,
      counters: result.counters, items: result.items.map(item => ({ platform: item.platform,
        candidates: item.candidates.length, httpStatus: item.httpStatus, contentType: item.contentType,
        playable: item.playable, needProxyOrOss: item.needProxyOrOss, reason: item.reason })) }, null, 2));
    if (!result.diagnosticsComplete) process.exitCode = 1;
  } catch (error) {
    const failure = { diagnosticsComplete: false, error: /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'MEDIA_DIAGNOSTICS_FAILED' };
    if (outputFile) await atomicJson(outputFile, failure).catch(() => {});
    console.log(JSON.stringify(failure));
    process.exitCode = 1;
  }
}
