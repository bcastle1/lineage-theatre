import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { readFile } from 'node:fs/promises';
import { createPacFilmHandler } from '../api/pac-film.mjs';
import { PacFilmError } from '../api/_lib/pac-film.mjs';

const endpoint = '/api/pac-film', id = 'c'.repeat(64);
const key = 'a'.repeat(43), previewKey = 'b'.repeat(43);
const video = endpoint + '?action=video&id=' + id;
const user = { email: 'studio@example.invalid', status: 'active', approvedBy: 'owner@example.invalid',
  approvedAt: '2027-01-01T00:00:00Z' };
const capabilities = { action: 'capabilities', provider: 'runway-kling-4', input: {} };
const media = { pathname: 'pac-films/' + id + '.mp4', contentType: 'video/mp4', sizeBytes: 8, sha256: 'f'.repeat(64) };

function fixture({ env = {}, ...options } = {}) {
  const calls = [], limits = [], audits = [], blobs = [];
  let actor = user;
  const service = {
    execute: async (owner, body) => {
      calls.push({ owner, body });
      return { id, status: body.action === 'start' ? 'queued' : 'ready' };
    },
    video: async (owner, filmId) => { calls.push({ owner, filmId }); return media; },
  };
  const handler = createPacFilmHandler({
    env: { PAC_FILM_ENABLED: 'true', PAC_FILM_ACCOUNT_EMAIL: user.email,
      PAC_FILM_KEY: key, PAC_LOCAL_VIDEO_KEY: previewKey, ...env },
    service, accountFor: async email => email === user.email ? actor : null,
    sessionFor: async req => req.headers.cookie === 'signed-in' ? { user: actor } : null,
    limiter: async (...args) => { limits.push(args); return true; },
    auditImpl: async (...args) => { audits.push(args); },
    getBlob: async (pathname, options) => {
      blobs.push({ pathname, options });
      const range = options.headers.Range;
      const bytes = range ? 'cde' : 'abcdefgh';
      return { blob: { ...media, size: bytes.length }, stream: new Response(bytes).body,
        headers: new Headers(range ? { 'content-range': 'bytes 2-4/8' } : {}) };
    },
    ...options,
  });
  async function request({ method = 'POST', url = endpoint, headers = { authorization: 'Bearer ' + key },
    body = capabilities, ...other } = {}) {
    const chunks = [], sent = {};
    const res = new Writable({ write(bytes, encoding, done) { chunks.push(bytes); done(); } });
    res.setHeader = (name, value) => { sent[name] = value; };
    res.removeHeader = name => { delete sent[name]; };
    await handler({ method, url, headers, body, ...other }, res);
    await finished(res);
    const raw = Buffer.concat(chunks).toString();
    return { status: res.statusCode, headers: sent,
      body: sent['Content-Type'] === 'application/json' && raw ? JSON.parse(raw) : raw };
  }
  return { request, service, calls, limits, audits, blobs, actor: value => { actor = value; } };
}

test('disabling the PAC film connection or reusing the local key prevents paid actions', async () => {
  for (const env of [{ PAC_FILM_ENABLED: 'false' }, { PAC_FILM_KEY: '' }, { PAC_FILM_KEY: 'x'.repeat(42) },
    { PAC_FILM_KEY: 'x'.repeat(129) }, { PAC_FILM_KEY: 'x'.repeat(45) + '+' }, { PAC_FILM_KEY: previewKey },
    { PAC_FILM_ACCOUNT_EMAIL: 'not-an-address' }, { PAC_FILM_ACCOUNT_EMAIL: user.email.toUpperCase() }]) {
    const f = fixture({ env });
    const response = await f.request();
    assert.equal(response.status, 503);
    assert.equal(response.body.error_code, 'PAC_FILM_NOT_CONFIGURED');
    assert.equal(f.calls.length + f.limits.length, 0);
  }
});

test('a signed-in customer, preview key or missing bearer cannot submit PAC requests', async () => {
  const f = fixture();
  for (const headers of [{}, { cookie: 'signed-in' }, { authorization: 'Bearer ' + previewKey },
    { authorization: ['Bearer ' + key] }, { authorization: 'Bearer ' + key + ' ' }])
    assert.equal((await f.request({ headers })).status, 401);
  assert.equal((await f.request({ headersDistinct: { authorization: ['a', 'b'] } })).status, 401);
  assert.equal((await f.request({ method: 'PUT' })).status, 405);
  assert.equal((await f.request({ url: endpoint + '?worker=1' })).status, 400);
  assert.equal(f.calls.length + f.limits.length, 0);
});

test('the strict envelope rejects extra keys, arbitrary providers, malformed input and oversized JSON', async () => {
  const f = fixture();
  for (const body of [{ ...capabilities, account: user.email }, { ...capabilities, input: [] }, { ...capabilities, input: null },
    { ...capabilities, provider: 'kling_4' }, { ...capabilities, action: 'worker' }, { ...capabilities, url: 'https://example.com' },
    { action: 'start', input: {} }, { ...capabilities, input: { text: 'x'.repeat(200_000) } }, 'broken JSON', null]) {
    const r = await f.request({ body });
    assert.equal(r.status, 400);
    assert.equal(r.body.error_code, 'PAC_FILM_ARGUMENTS_INVALID');
  }
  assert.equal(f.calls.length, 0);
});

test('both providers reach the fixed account service and the audit excludes supplied text', async () => {
  const f = fixture();
  for (const provider of ['fal', 'runway-kling-4']) {
    for (const action of ['capabilities', 'quote', 'start', 'status', 'history']) {
      const input = ['quote', 'start'].includes(action) ? { title: 'PRIVATE_TITLE' } : action === 'status' ? { id } : {};
      const body = { action, provider, input };
      const r = await f.request({ body: JSON.stringify(body) });
      assert.equal(r.status, action === 'start' ? 202 : 200);
      assert.deepEqual(f.calls.at(-1), { owner: user, body });
      assert.deepEqual(r.body, { id, status: action === 'start' ? 'queued' : 'ready' });
      assert.equal(r.headers['Cache-Control'], 'private, no-store');
      assert.equal(r.headers['X-Content-Type-Options'], 'nosniff');
      assert.equal(f.audits.at(-1)[2], provider);
    }
  }
  assert.doesNotMatch(JSON.stringify(f.audits), /PRIVATE_TITLE|studio@example|Bearer/);
  assert.deepEqual(f.limits[0], ['pac-film', 60, 60_000]);
});

test('only the current approved studio account can request or watch a film', async () => {
  const f = fixture();
  assert.equal((await f.request()).status, 200);
  for (const actor of [null, { ...user, status: 'suspended' }, { ...user, email: 'elsewhere@example.invalid' },
    { ...user, approvedAt: null }, { ...user, mustChangePassword: true }, { ...user, passwordExpiresAt: '2001-01-01' }]) {
    f.actor(actor);
    assert.equal((await f.request()).status, 403);
    const result = await f.request({ method: 'GET', url: video, headers: { cookie: 'signed-in' } });
    assert.equal(result.status, actor ? 403 : 401);
  }
  assert.equal(f.calls.length, 1);
  assert.equal(f.blobs.length, 0);
});

test('rate limits fail closed, audit outages preserve enqueue results, unexpected errors are private', async () => {
  const limited = fixture({ limiter: async () => false });
  assert.equal((await limited.request()).status, 429);
  assert.equal(limited.calls.length, 0);
  const f = fixture({ auditImpl: async () => { throw new Error('audit unavailable'); } });
  assert.equal((await f.request({ body: { ...capabilities, action: 'start' } })).status, 202);
  f.service.execute = async () => { throw new PacFilmError('PAC_FILM_QUOTE_EXPIRED', 'Refresh the quote.', 409); };
  assert.deepEqual((await f.request()).body, { error_code: 'PAC_FILM_QUOTE_EXPIRED', message: 'Refresh the quote.' });
  f.service.execute = async () => { throw Object.assign(new Error('PRIVATE_ECHO'), { status: 400, code: 'PAC_FILM_ECHO' }); };
  const result = await f.request();
  assert.equal(result.status, 503);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ECHO|PAC_FILM_ECHO/);
});

test('GET and HEAD reject PAC credentials and any extra, duplicate or unsupported query parameters', async () => {
  const f = fixture();
  for (const headers of [{}, { authorization: 'Bearer ' + key }, { cookie: 'signed-in', authorization: 'Bearer ' + key }])
    assert.equal((await f.request({ method: 'GET', url: video, headers })).status, 401);
  for (const url of [endpoint, video.replace('video', 'history'), video.replace(id, 'short'), video + '&id=' + id,
    video + '&action=video', video + '&download=0', video + '&download=1&download=1', video + '&worker=1',
    video + '&provider=fal', video + '&url=https://example.com'])
    assert.equal((await f.request({ method: 'HEAD', url, headers: { cookie: 'signed-in' } })).status, 400);
  assert.equal(f.calls.length + f.blobs.length, 0);
});

test('signed-in playback uses verified private media with byte ranges, HEAD and download support', async () => {
  const f = fixture(), headers = { cookie: 'signed-in' };
  const full = await f.request({ method: 'GET', url: video, headers });
  assert.equal(full.status, 200);
  assert.equal(full.body, 'abcdefgh');
  assert.equal(full.headers.Vary, 'Cookie, Authorization');
  assert.equal(full.headers['Content-Type'], 'video/mp4');
  assert.equal(full.headers['Content-Length'], '8');
  assert.deepEqual(f.calls[0], { owner: user, filmId: id });
  assert.equal(f.blobs[0].pathname, media.pathname);
  assert.equal(f.blobs[0].options.access, 'private');
  const partial = await f.request({ method: 'GET', url: video, headers: { ...headers, range: 'bytes=2-4' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers['Content-Range'], 'bytes 2-4/8');
  assert.equal(partial.body, 'cde');
  const head = await f.request({ method: 'HEAD', url: video + '&download=1', headers });
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.equal(head.headers['Content-Disposition'], 'attachment; filename="lineage-film.mp4"');
  const invalid = await f.request({ method: 'GET', url: video, headers: { ...headers, range: 'bytes=100-101' } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.body.error_code, 'PAC_FILM_RANGE_INVALID');
  assert.equal(f.blobs.length, 3);
});

test('a missing film, untrusted media path and mismatched blob cannot be streamed', async () => {
  const f = fixture(), get = { method: 'GET', url: video, headers: { cookie: 'signed-in' } };
  f.service.video = async () => { throw new PacFilmError('PAC_FILM_NOT_FOUND', 'No film found.', 404); };
  const missing = await f.request(get);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error_code, 'PAC_FILM_NOT_FOUND');
  for (const invalid of [{ pathname: 'https://example.com/x.mp4' }, { pathname: '../private' },
    { contentType: 'text/html' }, { sha256: '' }, { sizeBytes: 0 }]) {
    f.service.video = async () => ({ ...media, ...invalid });
    assert.equal((await f.request(get)).status, 503);
  }
  assert.equal(f.blobs.length, 0);
  const mismatch = fixture({ getBlob: async () => ({
    blob: { ...media, pathname: 'other.mp4' }, headers: new Headers(), stream: new Response('PRIVATE_ECHO').body,
  }) });
  const result = await mismatch.request(get);
  assert.equal(result.status, 503);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ECHO/);
});

test('local and deployed app handlers wire the same private film endpoint', async () => {
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url)));
  assert.equal(config.functions['api/pac-film.mjs'].maxDuration, 300);
  const dev = await readFile(new URL('../scripts/dev-server.mjs', import.meta.url), 'utf8');
  assert.match(dev, /import pacFilm from "\.\.\/api\/pac-film\.mjs";/);
  assert.match(dev, /if \(path === "\/api\/pac-film"\) return await pacFilm\(req, res\);/);
});
