// Loaded by the render worker only when a new shot needs a frame from this
// production. No caller-supplied image, URL or local path is a source.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { digest, readRecord } from './auth.mjs';
import { FAL_MEDIA_HOSTS, falMediaUrl, falRequestPath } from './fal-client.mjs';
import { falPlan, SEEDANCE_RECIPE_VERSION } from './fal-production.mjs';
import { productionJobPath, validateProviderOutput } from './film-production.mjs';
import { validatedPhotoDataUrl } from './production-photo-reference.mjs';

const execute = promisify(execFile);
const hash = value => digest(JSON.stringify(value));
const need = ok => { if (!ok) throw new Error('Invalid visual reference.'); };

// Validate the planned source slots and bind each clip to both the original
// order's request key and the corresponding completed provider transaction.
async function sourcesFor({ email, productionId, manifestHash, shotId }, read, getReceipt) {
  const job = (await read(productionJobPath(email, productionId)))?.value;
  need(job?.mode === 'customer' && job.id === productionId && job.ownerHash === digest(email.toLowerCase())
    && job.manifestHash === manifestHash && hash(job.manifest) === manifestHash && job.filmId === job.manifest.filmId
    && job.provider?.id === 'fal' && job.provider.model === 'seedance' && job.provider.recipe === SEEDANCE_RECIPE_VERSION
    && job.manifest.productionPlan?.visualReferenceVersion === 1);
  const { shots } = falPlan(job.manifest, 'seedance');
  const target = shots.findIndex(s => s.id === shotId);
  const requestKey = id => digest([productionId, manifestHash, id].join(':'));
  need(target >= 0 && job.shots[target]?.id === shotId && job.shots[target].requestKey === requestKey(shotId));
  const performance = job.manifest.productionPlan.performanceContinuityVersion === 1;
  const { sources, leadIn } = shots[target].staging.references;
  need(Array.isArray(sources) && sources.length <= 2);
  // The last action reference is the previous cut, never an arbitrary
  // earlier source. A single clip can supply both the guide and the lead.
  const ids = sources.map(source => source.shotId);
  if (leadIn !== undefined) {
    need(performance && target > 0 && leadIn === shots[target - 1].id);
    if (!ids.includes(leadIn)) ids.push(leadIn);
  }
  let prior = -1;
  const verified = ids.map((id, index) => {
    const i = shots.findIndex(s => s.id === id), row = job.shots[i];
    need(i > prior && i < target && row?.id === id && row.status === 'completed'
      && row.id !== job.studioInsert?.shotId && row.id !== job.prerenderCutaway?.shotId
      && row.requestKey === requestKey(row.id));
    prior = i;
    const identity = digest([job.provider.recipe, job.provider.model, row.requestKey].join(':'));
    const output = validateProviderOutput(row.output, FAL_MEDIA_HOSTS);
    need(row.providerJobId === 'fal-' + identity && output.contentType === 'video/mp4'
      && output.durationSeconds === shots[i].seconds);
    const formats = index < sources.length ? [performance ? 'guide' : 'midpoint'] : [];
    if (id === leadIn) formats.push('lead');
    return { identity, output, endpoint: shots[i].endpoint, targetMs: shots[i].targetDurationMs, formats };
  });
  return Promise.all(verified.map(async ({ identity, output, endpoint, targetMs, formats }) => {
    const receipt = await getReceipt(identity);
    need(receipt?.identity === identity && receipt.state === 'completed' && receipt.endpoint === endpoint
      && /^[a-f0-9]{64}$/.test(receipt.inputHash || '') && /^[a-zA-Z0-9_-]{8,100}$/.test(receipt.requestId || '')
      && falMediaUrl(receipt.result?.video?.url) === output.url);
    const key = hash([job.ownerHash, productionId, manifestHash, identity, output, endpoint, targetMs, receipt.inputHash, receipt.requestId]);
    return { key, output, targetMs, formats };
  }));
}

async function download(output, path, fetchImpl, signal) {
  const response = await fetchImpl(output.url, {
    method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
    headers: { Accept: 'video/mp4', 'Accept-Encoding': 'identity' },
  });
  const length = response.headers.get('content-length');
  if (response.status !== 200 || response.redirected || (response.url && response.url !== output.url)
    || response.headers.get('content-type')?.split(';')[0] !== 'video/mp4'
    || (length !== null && Number(length) !== output.sizeBytes)) {
    await response.body?.cancel();
    need(false);
  }
  const checksum = createHash('sha256');
  let size = 0;
  await pipeline(response.body, async function* (body) {
    for await (const bytes of body) {
      size += bytes.byteLength;
      need(size <= output.sizeBytes);
      checksum.update(bytes);
      yield bytes;
    }
  }, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
  need(size === output.sizeBytes && (!output.sha256 || checksum.digest('hex') === output.sha256));
}

async function encode(rgb, width, height) {
  // Keep the entire data URL below 1.44M characters after base64 expansion.
  const prefix = 'data:image/jpeg;base64,';
  for (const quality of [90, 80, 65, 50]) {
    const jpeg = await sharp(rgb, { raw: { width, height, channels: 3 } })
      .jpeg({ quality, chromaSubsampling: quality === 90 ? '4:4:4' : '4:2:0' }).toBuffer();
    if (prefix.length + 4 * Math.ceil(jpeg.length / 3) < 1_440_000)
      return validatedPhotoDataUrl(prefix + jpeg.toString('base64'));
  }
  need(false);
}

// A fade to black or white must not become the next shot's starting image.
// Try only nearby moments in the outgoing cut, never the establishing image.
function visible(rgb) {
  let lit = 0, shaded = 0;
  for (let j = 0; j < rgb.length; j += 3 * 101) {
    const level = (rgb[j] + 2 * rgb[j + 1] + rgb[j + 2]) / 4;
    if (level >= 18) lit++;
    if (level <= 237) shaded++;
  }
  return Math.min(lit, shaded) > rgb.length / (3 * 101) * 0.01;
}

async function extract({ output, targetMs }, formats, { fetchImpl, ffprobe, ffmpeg, tempRoot }, signal) {
  const dir = await mkdtemp(join(tempRoot, 'lineage-reference-'));
  try {
    const path = join(dir, 'source.mp4');
    await download(output, path, fetchImpl, signal);
    // Force a local movie demuxer with external references disabled. Decoders
    // need neither customer data from the environment nor worker credentials.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(path|systemroot|windir|temp|tmp)$/i.test(k)));
    const flags = ['-v', 'error', '-max_alloc', '67108864', '-threads', '1', '-protocol_whitelist', 'file',
      '-f', 'mov', '-enable_drefs', '0'];
    const options = { env, signal, timeout: 12_000, killSignal: 'SIGKILL', windowsHide: true };
    const probe = await execute(ffprobe, [...flags, '-show_entries', 'stream=codec_type,codec_name,width,height,duration',
      '-of', 'json', '-i', path], { ...options, maxBuffer: 32_768 });
    const videos = JSON.parse(probe.stdout).streams.filter(s => s.codec_type === 'video');
    need(!probe.stderr.trim() && videos.length === 1 && videos[0].codec_name === 'h264'
      && videos[0].width === 1920 && videos[0].height === 1080
      && Math.abs(Number(videos[0].duration) - output.durationSeconds) <= 0.25);
    if (!formats.includes('midpoint')) need(Number(videos[0].duration) * 1000 >= targetMs - 50);
    async function sample(atMs) {
      const bytes = 1920 * 1080 * 3;
      const frame = await execute(ffmpeg, ['-nostdin', '-xerror', ...flags, '-ss', (atMs / 1000).toFixed(3),
        '-i', path, '-map', '0:v:0', '-frames:v', '1', '-threads', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
        { ...options, encoding: 'buffer', maxBuffer: bytes });
      need(!frame.stderr.length && frame.stdout.length === bytes);
      return sharp(frame.stdout, { raw: { width: 1920, height: 1080, channels: 3 } });
    }
    const result = new Map();
    for (const format of formats) {
      if (format === 'guide') {
        const rows = [];
        for (const fraction of [.15, .5, .85]) {
          const frame = await sample(Math.round(targetMs * fraction));
          rows.push(await frame.resize(960, 540).raw().toBuffer());
        }
        result.set(format, await encode(Buffer.concat(rows), 960, 1620));
      } else if (format === 'lead') {
        // Provider clips may include an unused handle after the edit.
        for (const offset of [200, 400, 600]) {
          if (offset > targetMs / 3) break;
          const frame = await sample(targetMs - offset);
          const rgb = await frame.resize(1280, 720).raw().toBuffer();
          if (visible(rgb)) {
            result.set(format, await encode(rgb, 1280, 720));
            break;
          }
        }
        need(result.has(format));
      } else {
        const frame = await sample(Math.round(targetMs / 2));
        const jpeg = await frame.resize(1280, 720).jpeg({ quality: 90, chromaSubsampling: '4:4:4' }).toBuffer();
        result.set(format, validatedPhotoDataUrl('data:image/jpeg;base64,' + jpeg.toString('base64')));
      }
    }
    signal.throwIfAborted();
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Reuse each distinct crop only for its intended purpose. Cache only validated
// JPEGs, never the source movie. Recheck the job and receipts even on a hit.
const cache = new Map();
async function resolveFrames(source, deps, signal) {
  const key = format => source.key + ':' + format;
  const images = new Map(source.formats.map(format => [format, cache.get(key(format))]));
  const missing = source.formats.filter(format => !images.get(format));
  if (missing.length) {
    const extracted = await extract(source, missing, deps, signal);
    for (const [format, image] of extracted) {
      images.set(format, image);
      if (cache.size >= 8) cache.delete(cache.keys().next().value);
      const id = key(format);
      cache.set(id, image);
      setTimeout(() => cache.delete(id), 180_000).unref();
    }
  }
  return source.formats.map(format => images.get(format));
}

export async function visualReferenceImages(input, {
  read = readRecord, fetchImpl = fetch,
  getReceipt = async identity => (await read(falRequestPath(identity)))?.value,
  ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg', ffprobe = process.env.FFPROBE_PATH || 'ffprobe', tempRoot = tmpdir(),
} = {}) {
  try {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(28_000)]);
    const sources = await sourcesFor(input, read, getReceipt);
    if (!sources.length) return [];
    const deps = { fetchImpl, ffmpeg, ffprobe, tempRoot };
    const pending = sources.map(source => resolveFrames(source, deps, signal));
    let images;
    try { images = await Promise.all(pending); }
    catch (error) {
      controller.abort();
      await Promise.allSettled(pending);
      throw error;
    }
    const current = await sourcesFor(input, read, getReceipt);
    need(current.length === sources.length && current.every((s, i) => s.key === sources[i].key));
    signal.throwIfAborted();
    return images.flat();
  } catch {
    throw Object.assign(new Error('A required visual reference could not be verified.'), { code: 'VISUAL_REFERENCE_UNAVAILABLE' });
  }
}
