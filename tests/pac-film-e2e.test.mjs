import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { promisify } from 'node:util';
import { userPath } from '../api/_lib/auth.mjs';
import { createPacFilmService } from '../api/_lib/pac-film.mjs';
import { createPacFilmHandler } from '../api/pac-film.mjs';
import { runPacFilmOnce } from '../scripts/pac-film-worker.mjs';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const unavailable = !process.env.FFMPEG_PATH && !process.env.FFPROBE_PATH && [ffmpeg, ffprobe].some(bin =>
  spawnSync(bin, ['-version'], { windowsHide: true, timeout: 10_000 }).status !== 0);
const skip = unavailable ? 'Install FFmpeg and FFprobe to run the offline media tests.' : false;
const actor = { email: 'studio@example.invalid', status: 'active', approvedBy: 'owner@example.invalid',
  approvedAt: '2027-01-01T00:00:00Z' };

function privateStore() {
  const records = new Map([[userPath(actor.email), { value: actor, etag: 'actor' }]]);
  const movies = new Map();
  let revision = 0;
  return {
    records, movies,
    read: async path => structuredClone(records.get(path) ?? null),
    async write(path, value, etag) {
      if (etag !== records.get(path)?.etag) throw new Error('Precondition failed.');
      const record = { value: structuredClone(value), etag: String(++revision) };
      records.set(path, record);
      return { pathname: path, etag: record.etag };
    },
    async putBlob(path, stream, options) {
      assert.equal(options.access, 'private');
      assert.equal(options.allowOverwrite, false);
      assert.equal(options.contentType, 'video/mp4');
      assert.equal(movies.has(path), false);
      movies.set(path, Buffer.from(await new Response(stream).arrayBuffer()));
      return { pathname: path };
    },
    async getBlob(pathname, options) {
      assert.equal(options.access, 'private');
      const bytes = movies.get(pathname);
      return { blob: { pathname, contentType: 'video/mp4', size: bytes.length },
        stream: new Response(bytes).body, headers: new Headers() };
    },
  };
}

async function request(handler, req) {
  const chunks = [], headers = {};
  const res = new Writable({ write(chunk, _, done) { chunks.push(chunk); done(); } });
  res.setHeader = (name, value) => { headers[name] = value; };
  res.removeHeader = name => { delete headers[name]; };
  await handler(req, res);
  await finished(res);
  return { status: res.statusCode, headers, body: Buffer.concat(chunks) };
}

test('PAC to Kling to private playback uses one generation per shot across retries', { skip }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lineage-film-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'synthetic.mp4');
  await promisify(execFile)(ffmpeg, ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=c=green:s=1920x1080:r=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4.03', '-vf', 'trim=end_frame=97',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads:v', '2', '-c:a', 'aac', path],
  { windowsHide: true, timeout: 60_000 });
  const clip = await readFile(path);
  const env = { PAC_FILM_ENABLED: 'true', PAC_FILM_ACCOUNT_EMAIL: actor.email, PAC_FILM_MAX_COST_CENTS: '1500',
    PAC_FILM_KEY: 'p'.repeat(43), RUNWAYML_API_SECRET: 'offline-test-only', LINEAGE_WORKER_TEMP_ROOT: dir };
  const posts = [], polls = new Map(), downloads = [];
  const api = 'https://api.dev.runwayml.com/v1', cdn = 'https://dnznrvs05pmza.cloudfront.net/';
  async function fetchImpl(url, options) {
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    if (url.startsWith(cdn)) {
      assert.equal(options.headers, undefined);
      downloads.push(url);
      return new Response(clip, { headers: { 'content-type': 'video/mp4', 'content-length': String(clip.length) } });
    }
    assert.equal(options.headers.Authorization, 'Bearer ' + env.RUNWAYML_API_SECRET);
    if (url === api + '/organization') return Response.json({ creditBalance: 3000 });
    if (url === api + '/text_to_video' && options.method === 'POST') {
      const id = randomUUID();
      posts.push(JSON.parse(options.body));
      polls.set(id, 0);
      return Response.json({ id });
    }
    const id = url.slice((api + '/tasks/').length);
    assert.equal(url, api + '/tasks/' + id);
    assert.ok(polls.has(id));
    polls.set(id, polls.get(id) + 1);
    if (polls.get(id) === 1) return Response.json({ id, status: 'RUNNING' });
    return Response.json({ id, status: 'SUCCEEDED', output: [cdn + id + '.mp4?signature=private-example'] });
  }

  const store = privateStore();
  const service = createPacFilmService({ env, ...store, fetchImpl });
  const handler = createPacFilmHandler({ env, service, getBlob: store.getBlob,
    accountFor: async email => (await store.read(userPath(email)))?.value,
    sessionFor: async req => req.headers.cookie === 'signed-in' ? { user: actor } : null,
    limiter: async () => true, auditImpl: async () => {} });
  const provider = 'runway-kling-4';
  async function pac(action, input) {
    const res = await request(handler, { method: 'POST', url: '/api/pac-film', body: { action, provider, input },
      headers: { authorization: 'Bearer ' + env.PAC_FILM_KEY } });
    assert.equal(res.status, action === 'start' ? 202 : 200, res.body.toString());
    return JSON.parse(res.body);
  }
  const input = { filmId: randomUUID(), requestId: randomUUID(), title: 'Test landscape',
    scenes: [{ visual: 'A field', duration: 4 }, { visual: 'A river', duration: 4 }] };
  assert.deepEqual(await service.heartbeat(), [provider]);
  const { quoteId, estimatedCostCents } = await pac('quote', input);
  assert.equal(estimatedCostCents, 188);
  const approved = { ...input, quoteId, consent: true, maxCostCents: estimatedCostCents };
  const [first, retry] = await Promise.all([pac('start', approved), pac('start', approved)]);
  assert.equal(first.status, 'queued');
  assert.equal(first.id, retry.id);
  assert.equal(posts.length, 0);

  const run = () => runPacFilmOnce({ env, service, fetchImpl, wait: async () => {} });
  assert.equal((await run()).status, 'completed');
  const { id } = first;
  const film = await pac('status', { id });
  assert.equal(film.status, 'completed');
  assert.equal(film.durationSeconds, 8);
  assert.equal(film.mediaUrl, 'https://lineagetheater.com/api/pac-film?action=video&id=' + id);
  assert.equal((await pac('start', approved)).id, id);
  assert.equal((await run()).status, 'idle');
  assert.deepEqual(posts.map(p => [p.model, p.ratio, p.duration, p.promptText.split('\n')[0]]),
    input.scenes.map(s => ['kling_4', '1920:1080', s.duration, s.visual]));
  assert.deepEqual([...polls.values()], [2, 2]);
  assert.equal(new Set(downloads).size, 2);
  assert.equal(store.movies.size, 1);
  assert.doesNotMatch(JSON.stringify([film, ...store.records.values()]), /private-example|offline-test-only/);
  const play = headers => request(handler, { method: 'GET', url: film.mediaUrl, headers });
  assert.equal((await play({})).status, 401);
  const playback = await play({ cookie: 'signed-in' });
  assert.equal(playback.status, 200);
  assert.equal(playback.headers['Content-Type'], 'video/mp4');
  assert.equal(playback.body.length, film.sizeBytes);
  assert.equal(createHash('sha256').update(playback.body).digest('hex'), film.mediaSha256);
  assert.deepEqual(await readdir(dir), ['synthetic.mp4']);
});
