import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runPacFilmOnce } from '../scripts/pac-film-worker.mjs';

const runway = 'runway-kling-4';
const links = { [runway]: 'https://dnznrvs05pmza.cloudfront.net/clip.mp4?sample=1', fal: 'https://v3.fal.media/film.mp4' };
const clip = Buffer.alloc(100, 15);
const response = (headers = {}, options = {}) => new Response(clip, { ...options, headers: { 'content-type': 'video/mp4', ...headers } });

async function fixture(t, provider = runway) {
  const root = await mkdtemp(join(tmpdir(), 'test-pac-worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const job = { id: 'example', provider, scenes: [{ duration: 10 }], claim: 'example-lease' };
  const calls = { heartbeats: 0, claims: 0, advances: [], downloads: [], progresses: [], failed: [], diagnostics: [], completed: 0 };
  const service = {
    heartbeat: async () => { calls.heartbeats++; return [provider]; },
    claim: async ready => { calls.claims++; assert.deepEqual(ready, [provider]); return job; },
    progress: async (item, percent) => { assert.equal(item, job); calls.progresses.push(percent); },
    advance: async (item, i) => {
      assert.equal(item, job);
      calls.advances.push(i);
      return { state: 'completed', url: links[provider] };
    },
    failed: async (item, ambiguous, details) => {
      assert.equal(item, job);
      calls.failed.push(ambiguous);
      calls.diagnostics.push(details);
    },
    complete: async (item, output, report) => {
      assert.equal(item, job);
      assert.deepEqual(report, { hasAudio: true });
      assert.equal(await readFile(output, 'utf8'), 'sample');
      calls.completed++;
    },
  };
  const settings = {
    env: { LINEAGE_WORKER_TEMP_ROOT: root }, service,
    fetchImpl: async (url, opts) => { calls.downloads.push({ url, opts }); return response(); },
    assemble: async ({ clips, output }) => {
      assert.deepEqual(clips.map(c => c.duration), job.scenes.map(c => c.duration));
      for (const { path } of clips) assert.deepEqual(await readFile(path), clip);
      await writeFile(output, 'sample');
      return { hasAudio: true };
    },
    wait: async ms => { assert.equal(ms, 12_000); },
  };
  const empty = async () => assert.deepEqual(await readdir(root), []);
  return { job, service, calls, settings, empty };
}

test('empty readiness and empty queues start no work', async t => {
  const { settings, calls, service, empty } = await fixture(t);
  service.heartbeat = async () => [];
  assert.deepEqual(await runPacFilmOnce(settings), { status: 'idle' });
  assert.equal(calls.claims, 0);
  service.heartbeat = async () => ['fal'];
  service.claim = async () => null;
  assert.deepEqual(await runPacFilmOnce(settings), { status: 'idle' });
  assert.equal(calls.advances.length, 0);
  await empty();
});

for (const provider of [runway, 'fal']) {
  test(provider + ' polling retains the same lease, scene order and provider. Downloads carry no worker credentials', async t => {
    const { settings, calls, service, job, empty } = await fixture(t, provider);
    job.scenes.push({ duration: 5 });
    const next = service.advance;
    const states = ['queued', 'processing', 'completed', 'completed'];
    service.advance = async (...args) => ({ ...await next(...args), state: states.shift() });
    assert.deepEqual(await runPacFilmOnce(settings), { status: 'completed' });
    assert.deepEqual(calls.advances, [0, 0, 0, 1]);
    assert.equal(calls.downloads.length, 2);
    for (const { url, opts } of calls.downloads) {
      assert.equal(url, links[provider]);
      assert.equal(opts.redirect, 'error');
      assert.equal(opts.credentials, 'omit');
      assert.ok(opts.signal instanceof AbortSignal);
      assert.equal(opts.headers, undefined);
    }
    assert.deepEqual(calls.failed, []);
    assert.equal(calls.completed, 1);
    assert.equal(calls.progresses.at(-1), 95);
    await empty();
  });
}

test('provider failure, unknown state, timeout or lost reply never start a replacement or advance the next scene', async t => {
  for (const state of ['failed', 'uncertain', 'unrecognized', 'empty', 'timeout', 'late', 'lost']) {
    const { settings, calls, service, empty, job } = await fixture(t);
    job.scenes.push({ duration: 4 });
    let time = 0;
    settings.now = () => time;
    settings.wait = async () => { time += 90 * 60_000; };
    service.advance = async (item, index) => {
      calls.advances.push(index);
      if (state === 'lost') throw new Error('simulated private provider detail');
      if (state === 'empty') return;
      if (state === 'late') { time += 90 * 60_000; return { state: 'completed', url: links[runway] }; }
      return { state: state === 'timeout' ? 'processing' : state };
    };
    if (state === 'failed') assert.deepEqual(await runPacFilmOnce(settings), { status: 'failed' });
    else await assert.rejects(runPacFilmOnce(settings), /^Error: Private film needs reconciliation\./);
    assert.deepEqual(calls.advances, [0]);
    assert.deepEqual(calls.failed, [state !== 'failed']);
    const reason = { timeout: 'timeout', late: 'timeout', uncertain: 'unconfirmed', unrecognized: 'unconfirmed', empty: 'unconfirmed' }[state];
    assert.deepEqual(calls.diagnostics, [{ sceneNumber: 1, phase: 'generation', reason }]);
    assert.equal(calls.downloads.length + calls.completed, 0);
    await empty();
  }
});

test('a rejected second scene stops the film and reports only its one-based position and phase', async t => {
  for (const provider of [runway, 'fal']) {
    const { settings, calls, service, job, empty } = await fixture(t, provider);
    job.scenes.push({ duration: 5 }, { duration: 4 });
    const advance = service.advance;
    service.advance = async (item, i) => {
      const result = await advance(item, i);
      return i === 1 ? { state: 'failed', failure: 'private provider detail', url: links[provider] } : result;
    };
    assert.deepEqual(await runPacFilmOnce(settings), { status: 'failed' });
    assert.deepEqual(calls.advances, [0, 1]);
    assert.deepEqual(calls.diagnostics, [{ sceneNumber: 2, phase: 'generation', reason: undefined }]);
    assert.deepEqual(calls.failed, [false]);
    assert.equal(calls.downloads.length, 1);
    assert.equal(calls.completed, 0);
    await empty();
  }
});

test('film-wide failures distinguish preparation, assembly and delivery without blaming the last shot', async t => {
  for (const phase of ['preparation', 'assembly', 'delivery']) {
    const { settings, calls, service, job, empty } = await fixture(t);
    const fail = async () => { throw new Error('private file details'); };
    if (phase === 'preparation') job.scenes[0].duration = 0;
    if (phase === 'assembly') settings.assemble = fail;
    if (phase === 'delivery') service.complete = fail;
    await assert.rejects(runPacFilmOnce(settings), /needs reconciliation/);
    assert.deepEqual(calls.advances, phase === 'preparation' ? [] : [0]);
    assert.deepEqual(calls.failed, [true]);
    assert.deepEqual(calls.diagnostics, [{ sceneNumber: undefined, phase, reason: undefined }]);
    await empty();
  }
});

test('invalid or expired CDN responses and redirects are never retried', async t => {
  for (const scenario of ['wrong-host', 'redirect', 'expired', 'retry-after', 'html', 'oversize', 'long']) {
    const { settings, calls, service, empty } = await fixture(t);
    let downloads = 0, waits = 0;
    settings.wait = async () => { waits++; };
    if (scenario === 'wrong-host') service.advance = async () => ({ state: 'completed', url: links.fal });
    else settings.fetchImpl = async () => {
      downloads++;
      if (scenario === 'redirect') return response({}, { status: 302 });
      if (scenario === 'expired') return response({}, { status: 403 });
      if (scenario === 'retry-after') return response({ 'retry-after': '120' }, { status: 503 });
      if (scenario === 'html') return response({ 'content-type': 'text/html' });
      return response({ 'content-length': scenario === 'oversize' ? '134217729' : '90' });
    };
    await assert.rejects(runPacFilmOnce(settings), /needs reconciliation/);
    assert.deepEqual(calls.failed, [true]);
    assert.deepEqual(calls.diagnostics, [{ sceneNumber: 1, phase: 'download', reason: undefined }]);
    assert.equal(downloads, scenario === 'wrong-host' ? 0 : 1);
    assert.equal(calls.completed + waits, 0);
    await empty();
  }
});

test('a reset and a short body restart only the same credential-free GET from byte zero', async t => {
  for (const provider of [runway, 'fal']) {
    const { settings, calls, empty } = await fixture(t, provider);
    const delays = [];
    settings.wait = async ms => { delays.push(ms); };
    settings.fetchImpl = async (url, opts) => {
      calls.downloads.push({ url, opts });
      if (calls.downloads.length === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      if (calls.downloads.length === 2) return response({ 'content-length': '105' });
      return response();
    };
    assert.deepEqual(await runPacFilmOnce(settings), { status: 'completed' });
    assert.deepEqual(calls.advances, [0]);
    assert.deepEqual(delays, [1000, 3000]);
    assert.equal(calls.downloads.length, 3);
    for (const { url, opts } of calls.downloads) {
      assert.equal(url, links[provider]);
      assert.equal(opts.method, 'GET');
      assert.equal(opts.credentials, 'omit');
      assert.equal(opts.headers, undefined);
      assert.equal(opts.redirect, 'error');
      assert.equal(opts.signal, calls.downloads[0].opts.signal);
    }
    assert.equal(calls.completed, 1);
    assert.deepEqual(calls.failed, []);
    await empty();
  }
});

test('repeated CDN interruptions exhaust only two retries and never start another generation', async t => {
  const { settings, calls, empty, job } = await fixture(t);
  job.scenes.push({ duration: 4 });
  settings.wait = async () => {};
  settings.fetchImpl = async (url, opts) => {
    calls.downloads.push({ url, opts });
    if (calls.downloads.length === 1) return response({}, { status: 502 });
    const body = new ReadableStream({ pull(controller) {
      controller.error(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } }));
    } });
    return new Response(body, { headers: { 'content-type': 'video/mp4' } });
  };
  await assert.rejects(runPacFilmOnce(settings), /needs reconciliation/);
  assert.deepEqual(calls.failed, [true]);
  assert.deepEqual(calls.advances, [0]);
  assert.equal(calls.downloads.length, 3);
  assert.equal(calls.completed, 0);
  await empty();
});

test('losing the lease during backoff prevents further download attempts', async t => {
  const { settings, calls, service, empty } = await fixture(t);
  settings.pulseMs = 10;
  settings.fetchImpl = async (url, opts) => {
    calls.downloads.push({ url, opts });
    return response({}, { status: 503 });
  };
  let sleeping = false;
  service.progress = async () => { if (sleeping) throw new Error('lease changed'); };
  settings.wait = async (...args) => { sleeping = true; await delay(...args); };
  await assert.rejects(runPacFilmOnce(settings), /needs reconciliation/);
  assert.equal(sleeping, true);
  assert.deepEqual(calls.advances, [0]);
  assert.equal(calls.downloads.length, 1);
  assert.equal(calls.completed, 0);
  await empty();
});

test('a lost lease interrupts an in-progress assembly and blocks publication', async t => {
  const { settings, calls, service, empty } = await fixture(t);
  let assembling = false, sawAbort = false;
  settings.pulseMs = 10;
  service.progress = async () => { if (assembling) throw new Error('lease changed'); };
  settings.assemble = async ({ signal }) => {
    assembling = true;
    try { await delay(1500, undefined, { signal }); } catch { sawAbort = signal.aborted; }
    return { hasAudio: true };
  };
  await assert.rejects(runPacFilmOnce(settings), /needs reconciliation/);
  assert.equal(sawAbort, true);
  assert.ok(calls.heartbeats >= 4);
  assert.deepEqual(calls.failed, [true]);
  assert.equal(calls.completed, 0);
  await empty();
});
