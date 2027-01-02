// Independent private worker. Use --once for an individual pass, or no arguments to keep polling.
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { falMediaUrl } from '../api/_lib/fal-client.mjs';
import { createPacFilmService } from '../api/_lib/pac-film.mjs';
import { runwayMediaUrl } from '../api/_lib/runway-kling.mjs';
import { assemblePacFilm } from './pac-film-assembly.mjs';

const MiB = 1024 * 1024;
const maxSceneMs = 90 * 60_000;
const transient = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH']);
class InterruptedDownload extends Error {}

async function downloadOnce(url, path, budget, fetchImpl, signal) {
  const limit = Math.min(128 * MiB, budget.remaining);
  const res = await fetchImpl(url, { method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal });
  const type = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const length = res.headers.get('content-length');
  if (res.status !== 200 || res.redirected || !res.body || res.headers.has('content-range')
    || !['video/mp4', 'application/octet-stream'].includes(type)
    || (length !== null && (!/^\d+$/.test(length) || Number(length) > limit || Number(length) < 16))) {
    await res.body?.cancel();
    if (!res.redirected && [408, 502, 503, 504].includes(res.status) && !res.headers.has('retry-after'))
      throw new InterruptedDownload('Temporary CDN failure.');
    throw new Error('Invalid provider download.');
  }
  let size = 0;
  await pipeline(res.body, async function* bounded(chunks) {
    for await (const chunk of chunks) {
      size += chunk.byteLength;
      budget.remaining -= chunk.byteLength;
      if (size > limit) throw new Error('Clip exceeds the private download limit.');
      yield chunk;
    }
  }, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
  if (length !== null && size < Number(length)) throw new InterruptedDownload('Incomplete provider clip.');
  if (size < 16 || (length !== null && size > Number(length))) throw new Error('Invalid provider clip.');
}

// Only replay the signed media GET. All attempts share the lease, time and byte limits.
async function download(url, path, budget, fetchImpl, leaseSignal, wait) {
  const signal = AbortSignal.any([leaseSignal, AbortSignal.timeout(120_000)]);
  const delays = [1000, 3000];
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try { return await downloadOnce(url, path, budget, fetchImpl, signal); }
    catch (error) {
      if (signal.aborted || attempt >= delays.length || budget.remaining < 16
        || !(error instanceof InterruptedDownload || transient.has(error?.cause?.code ?? error?.code))) throw error;
      await rm(path, { force: true });
      await wait(delays[attempt], undefined, { signal });
    }
  }
}

// One film at a time. Poll the same durable shot until completion, with no fallback
// to a different provider and no new submission after an ambiguous response.
export async function runPacFilmOnce({ env = process.env, service, fetchImpl = fetch, assemble = assemblePacFilm,
  now = Date.now, wait = sleep, pulseMs = 45_000 } = {}) {
  service ??= createPacFilmService({ env, fetchImpl });
  const ready = await service.heartbeat();
  const job = ready.length ? await service.claim(ready) : null;
  if (!job) {
    try { await service.reconcileBilling?.(); }
    catch { console.warn('Private film billing check deferred.'); }
    return { status: 'idle' };
  }

  const lease = new AbortController();
  const { signal } = lease;
  let directory, timer, pending, percent = 1, rejected = false;
  // Record only worker-owned diagnostics. Provider error text and media URLs stay private.
  let phase = 'preparation', sceneNumber, reason;
  function checkDeadline(deadline) {
    if (now() >= deadline) {
      reason = 'timeout';
      throw new Error('Scene timed out.');
    }
  }
  // This also runs while FFmpeg is decoding or the private upload is in progress.
  async function renew() {
    signal.throwIfAborted();
    pending ??= (async () => {
      const available = await service.heartbeat();
      signal.throwIfAborted();
      if (!available.includes(job.provider)) throw new Error('Provider disabled.');
      await service.progress(job, percent);
    })().catch(() => lease.abort()).finally(() => { pending = null; });
    await pending;
    signal.throwIfAborted();
  }
  async function stop() {
    clearInterval(timer);
    lease.abort();
    await pending;
  }
  try {
    if (!ready.includes(job.provider) || !['fal', 'runway-kling-4'].includes(job.provider)
      || !Array.isArray(job.scenes) || !job.scenes.length || job.scenes.length > 30
      || job.scenes.some(s => !Number.isInteger(s?.duration) || s.duration < 4 || s.duration > 15))
      throw new Error('Invalid private render plan.');
    const root = env.LINEAGE_WORKER_TEMP_ROOT || tmpdir();
    await mkdir(root, { recursive: true, mode: 0o700 });
    directory = await mkdtemp(join(root, 'pac-film-'));
    timer = setInterval(() => { void renew().catch(() => lease.abort()); }, pulseMs);
    timer.unref();

    // At most 450 seconds of footage and 500 MiB of downloads for the entire film.
    const clips = [];
    const budget = { remaining: 500 * MiB };
    for (const [i, scene] of job.scenes.entries()) {
      sceneNumber = i + 1;
      phase = 'preparation';
      if (budget.remaining < 16) throw new Error('No remaining clip space.');
      await renew();
      phase = 'generation';
      const deadline = now() + maxSceneMs;
      for (;;) {
        signal.throwIfAborted();
        checkDeadline(deadline);
        const result = await service.advance(job, i);
        signal.throwIfAborted();
        checkDeadline(deadline);
        if (result?.state === 'failed') {
          rejected = true;
          throw new Error('Generation failed.');
        }
        if (result?.state === 'completed') {
          phase = 'download';
          const url = job.provider === 'fal' ? falMediaUrl(result.url) : runwayMediaUrl(result.url, env);
          const path = join(directory, i + '.mp4');
          await download(url, path, budget, fetchImpl, signal, wait);
          clips.push({ path, duration: scene.duration });
          break;
        }
        if (!['queued', 'processing'].includes(result?.state)) {
          reason = 'unconfirmed';
          throw new Error('Unconfirmed generation.');
        }
        await wait(Math.min(12_000, Math.max(0, deadline - now())), undefined, { signal });
      }
      percent = Math.floor(90 * clips.length / job.scenes.length);
    }
    sceneNumber = undefined;
    phase = 'assembly';
    await renew();
    const output = join(directory, 'film.mp4');
    const report = await assemble({ clips, output, signal });
    percent = 95;
    phase = 'delivery';
    await renew();
    await service.complete(job, output, report);
    return { status: 'completed' };
  } catch {
    await stop();
    try { await service.failed(job, !rejected, { sceneNumber, phase, reason }); } catch { rejected = false; }
    if (rejected) return { status: 'failed' };
    throw new Error('Private film needs reconciliation. No replacement generation was requested.');
  } finally {
    await stop();
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main(args) {
  if (args.length && (args.length !== 1 || args[0] !== '--once')) throw new Error('Invalid worker command.');
  const service = createPacFilmService({ env: process.env });
  do {
    const result = await runPacFilmOnce({ service });
    if (args.length || result.status !== 'idle') process.stdout.write(JSON.stringify(result) + '\n');
    if (args.length) return;
    if (result.status === 'idle') await sleep(30_000);
  } while (true);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(() => {
    process.stderr.write('Private film worker stopped. Check configuration and reconcile any interrupted job.\n');
    process.exitCode = 1;
  });
}
