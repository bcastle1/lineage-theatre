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
  const sources = shots[target].staging.references.sources;
  need(Array.isArray(sources) && sources.length <= 2);
  let prior = -1;
  const verified = sources.map(source => {
    const i = shots.findIndex(s => s.id === source.shotId), row = job.shots[i];
    need(i > prior && i < target && row?.id === source.shotId && row.status === 'completed'
      && row.id !== job.studioInsert?.shotId && row.id !== job.prerenderCutaway?.shotId
      && row.requestKey === requestKey(row.id));
    prior = i;
    const identity = digest([job.provider.recipe, job.provider.model, row.requestKey].join(':'));
    const output = validateProviderOutput(row.output, FAL_MEDIA_HOSTS);
    need(row.providerJobId === 'fal-' + identity && output.contentType === 'video/mp4'
      && output.durationSeconds === shots[i].seconds);
    return { identity, output, endpoint: shots[i].endpoint, atMs: Math.round(shots[i].targetDurationMs / 2) };
  });
  return Promise.all(verified.map(async source => {
    const { identity, output, endpoint } = source;
    const receipt = await getReceipt(identity);
    need(receipt?.identity === identity && receipt.state === 'completed' && receipt.endpoint === endpoint
      && /^[a-f0-9]{64}$/.test(receipt.inputHash || '') && /^[a-zA-Z0-9_-]{8,100}$/.test(receipt.requestId || '')
      && falMediaUrl(receipt.result?.video?.url) === output.url);
    const key = hash([job.ownerHash, productionId, manifestHash, source, receipt.inputHash, receipt.requestId]);
    return { key, output, atMs: source.atMs };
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

async function extract({ output, atMs }, { fetchImpl, ffprobe, ffmpeg, tempRoot }, signal) {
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
    const bytes = 1920 * 1080 * 3;
    const frame = await execute(ffmpeg, ['-nostdin', '-xerror', ...flags, '-ss', (atMs / 1000).toFixed(3),
      '-i', path, '-map', '0:v:0', '-frames:v', '1', '-threads', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
      { ...options, encoding: 'buffer', maxBuffer: bytes });
    need(!frame.stderr.length && frame.stdout.length === bytes);
    const jpeg = await sharp(frame.stdout, { raw: { width: 1920, height: 1080, channels: 3 } })
      .resize(1280, 720).jpeg({ quality: 90, chromaSubsampling: '4:4:4' }).toBuffer();
    signal.throwIfAborted();
    return validatedPhotoDataUrl('data:image/jpeg;base64,' + jpeg.toString('base64'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Consecutive shots often reuse the same early frame. Cache only validated
// JPEGs, never the source movie. Recheck the job and receipts even on a hit.
const cache = new Map();
async function resolveFrame(source, deps, signal) {
  const prior = cache.get(source.key);
  if (prior) return prior;
  const image = await extract(source, deps, signal);
  if (cache.size >= 8) cache.delete(cache.keys().next().value);
  cache.set(source.key, image);
  setTimeout(() => cache.delete(source.key), 180_000).unref();
  return image;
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
    const pending = sources.map(source => resolveFrame(source, deps, signal));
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
    return images;
  } catch {
    throw Object.assign(new Error('A required visual reference could not be verified.'), { code: 'VISUAL_REFERENCE_UNAVAILABLE' });
  }
}
