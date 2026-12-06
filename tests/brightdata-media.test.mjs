// Node diagnostics only. All transport is controlled; no live media/provider GET.
import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyMediaPlayable } from '../scripts/brightdata-pipeline.mjs';

const media = 'https://cdn.example/video.mp4';
const siteOrigin = 'https://faxiusanda9-coder.github.io/seoul-os/';
const options = { allowedHosts: ['cdn.example'], siteOrigin };
const response = (status = 206, contentType = 'video/mp4', headers = {}) => new Response('CONTROLLED_VIDEO_BYTES', {
  status, headers: { ...(contentType ? { 'content-type': contentType } : {}), ...headers },
});

test('absent CORS does not imply proxy/storage or actual playback', async () => {
  const result = await verifyMediaPlayable(media, { ...options, fetcher: async () => response() });
  assert.equal(result.httpStatus, 206); assert.equal(result.contentType, 'video/mp4');
  assert.equal(result.accessible, true); assert.equal(result.corsAllowsFetch, false);
  assert.equal(result.needProxyOrOss, false); assert.equal(result.playable, null);
  assert.equal(result.browserPlaybackVerified, false); assert.deepEqual(result.riskFlags, []);
  assert.equal(result.reason, 'BROWSER_PLAYBACK_NOT_TESTED');
});

test('CORS allow/deny diagnostics remain independent from normal video delivery', async () => {
  for (const [header, allowed] of [['*', true], ['https://faxiusanda9-coder.github.io', true], ['https://other.example', false]]) {
    const result = await verifyMediaPlayable(media, { ...options,
      fetcher: async () => response(200, 'video/mp4', { 'access-control-allow-origin': header }) });
    assert.equal(result.corsAllowsFetch, allowed); assert.equal(result.needProxyOrOss, false);
    assert.equal(result.playable, null);
  }
});

test('HTTP 403/404/500 produce concrete status diagnostics and delivery suggestions', async () => {
  for (const status of [403, 404, 500]) {
    const result = await verifyMediaPlayable(media, { ...options, fetcher: async () => response(status) });
    assert.equal(result.httpStatus, status); assert.equal(result.reason, `HTTP_${status}`);
    assert.equal(result.accessible, false); assert.equal(result.needProxyOrOss, true);
    assert.equal(result.playable, null); assert.ok(result.riskFlags.includes('HTTP_ERROR'));
    assert.match(result.suggestion, /authorized backend\/storage/);
  }
});

test('HTML, octet-stream and unknown MIME are never asserted to be video', async () => {
  for (const contentType of ['text/html', 'application/octet-stream', 'application/json']) {
    const result = await verifyMediaPlayable(media, { ...options, fetcher: async () => response(200, contentType) });
    assert.equal(result.contentType, contentType); assert.equal(result.accessible, false);
    assert.equal(result.needProxyOrOss, true); assert.equal(result.reason, 'NON_VIDEO_CONTENT_TYPE');
    assert.ok(result.riskFlags.includes('NON_VIDEO_CONTENT_TYPE'));
  }
  const missing = await verifyMediaPlayable(media, { ...options,
    fetcher: async () => new Response(new Uint8Array([0]), { status: 200 }) });
  assert.equal(missing.contentType, ''); assert.equal(missing.reason, 'NON_VIDEO_CONTENT_TYPE');
});

test('signed, expiry and session query risks are reported without leaking query values', async () => {
  for (const query of ['sig=PRIVATE_QUERY_VALUE', 'expire=PRIVATE_QUERY_VALUE', 'expires=PRIVATE_QUERY_VALUE',
    'oe=PRIVATE_QUERY_VALUE', 'oh=PRIVATE_QUERY_VALUE', 'X-Amz-Signature=PRIVATE_QUERY_VALUE',
    'sessionid=PRIVATE_QUERY_VALUE', 'msToken=PRIVATE_QUERY_VALUE']) {
    const url = `${media}?${query}`;
    const result = await verifyMediaPlayable(url, { ...options, fetcher: async () => response() });
    assert.equal(result.needProxyOrOss, true); assert.equal(result.accessible, true);
    assert.equal(result.reason, 'SIGNED_OR_SESSION_MEDIA_URL'); assert.ok(result.riskFlags.length > 0);
    assert.ok(!JSON.stringify(result).includes('PRIVATE_QUERY_VALUE'));
    assert.ok(!JSON.stringify(result).includes(url));
    assert.equal(result.playable, null); assert.match(result.suggestion, /official embed/);
  }
});

test('range GET carries no Authorization, refuses redirects and cancels an ignored Range body', async () => {
  let calls = 0, cancelled = false;
  const result = await verifyMediaPlayable(media, { ...options, fetcher: async (_url, init) => {
    calls++;
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'error');
    assert.deepEqual(init.headers, { Range: 'bytes=0-1023', Origin: 'https://faxiusanda9-coder.github.io' });
    assert.equal(init.headers.Authorization, undefined); assert.ok(init.signal instanceof AbortSignal);
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const value = new Response(body, { status: 200, headers: { 'content-type': 'video/mp4' } });
    value.arrayBuffer = () => assert.fail('must not read/download the complete media body');
    value.text = () => assert.fail('must not read/download the complete media body');
    return value;
  } });
  assert.equal(calls, 1); assert.equal(cancelled, true); assert.equal(result.httpStatus, 200);
  assert.equal(result.accessible, true); assert.equal(result.needProxyOrOss, false);
});

test('network failures do not invent HTTP status, playback or an automatic proxy requirement', async () => {
  const result = await verifyMediaPlayable(media, { ...options,
    fetcher: async () => { throw Error('PRIVATE_NETWORK_MESSAGE_WITH_SIGNED_URL'); } });
  assert.equal(result.httpStatus, null); assert.equal(result.contentType, null);
  assert.equal(result.playable, null); assert.equal(result.needProxyOrOss, false);
  assert.equal(result.reason, 'MEDIA_NETWORK_OR_TIMEOUT');
  assert.ok(!JSON.stringify(result).includes('PRIVATE_NETWORK_MESSAGE'));
  const signed = await verifyMediaPlayable(`${media}?sig=PRIVATE`, { ...options,
    fetcher: async () => { throw Error('NETWORK_FAILED'); } });
  assert.equal(signed.needProxyOrOss, true); assert.ok(signed.riskFlags.includes('SIGNED_URL'));
});

test('missing, invalid, unapproved hosts and invalid origins never invoke transport', async () => {
  const fetcher = () => assert.fail('local diagnostic rejection must not call transport');
  const missing = await verifyMediaPlayable(null, { ...options, fetcher });
  assert.equal(missing.reason, 'NO_MEDIA_URL'); assert.equal(missing.needProxyOrOss, false);
  assert.equal(missing.playable, null); assert.equal(missing.httpStatus, null);
  assert.equal((await verifyMediaPlayable('bad url', { ...options, fetcher })).reason, 'INVALID_MEDIA_URL');
  assert.equal((await verifyMediaPlayable('https://127.0.0.1/video.mp4', { ...options, fetcher })).reason, 'MEDIA_HOST_NOT_ALLOWED');
  assert.equal((await verifyMediaPlayable(media, { ...options, siteOrigin: 'file:///private', fetcher })).reason, 'INVALID_SITE_ORIGIN');
});

test('without an Origin comparison CORS is unknown, not a delivery failure', async () => {
  const result = await verifyMediaPlayable(media, { allowedHosts: ['cdn.example'], fetcher: async (_url, init) => {
    assert.equal(init.headers.Origin, undefined); return response();
  } });
  assert.equal(result.corsAllowsFetch, null); assert.equal(result.needProxyOrOss, false);
  assert.equal(result.playable, null);
});
