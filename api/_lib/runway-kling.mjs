import { digest, readRecord, writeRecord } from './auth.mjs';

const MODEL = 'kling_4';
const API = 'https://api.dev.runwayml.com/v1';
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const IMAGE = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const taskStates = new Set(['queued', 'processing', 'failed', 'completed']);
const claimStates = new Set(['submitting', 'awaiting-authorization', 'uncertain']);
const terminal = state => state === 'completed' || state === 'failed';
const validCharge = credits => Number.isFinite(credits) && credits >= 0 && credits <= 100_000;
const failure = code => Object.assign(new Error('The Runway film request needs attention.'), { code });
const objectWith = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => keys.includes(key));

// https://docs.dev.runwayml.com/assets/outputs/ . Never trust arbitrary CloudFront origins.
export const RUNWAY_MEDIA_HOSTS = Object.freeze(['dnznrvs05pmza.cloudfront.net']);
// Pin additional distributions only after an operator verifies the production
// delivery hostname. Reject the entire override on malformed or wildcard input.
export function runwayMediaHosts(env = process.env) {
  const extra = env.RUNWAY_ADDITIONAL_MEDIA_HOSTS;
  if (extra === undefined || extra === '') return RUNWAY_MEDIA_HOSTS;
  if (typeof extra !== 'string' || extra.length > 1024) throw failure('RUNWAY_MEDIA_CONFIG_INVALID');
  const hosts = extra.split(',').map(host => host.trim().toLowerCase());
  if (hosts.length > 8 || !hosts.every(host => /^d[a-z0-9]{7,23}\.cloudfront\.net$/.test(host)
    || /^(?:cdn|assets|outputs|media|videos|download)(?:[.-][a-z0-9]{1,32}){0,2}\.runway(?:ml)?\.com$/.test(host)))
    throw failure('RUNWAY_MEDIA_CONFIG_INVALID');
  return Object.freeze([...new Set([...RUNWAY_MEDIA_HOSTS, ...hosts])]);
}

export function runwayMediaUrl(value, env = process.env) {
  let url;
  try { url = new URL(value); } catch { throw failure('RUNWAY_MEDIA_INVALID'); }
  if (typeof value !== 'string' || value.length > 8192 || url.protocol !== 'https:'
    || url.username || url.password || url.port || url.hash || url.pathname === '/'
    || !runwayMediaHosts(env).includes(url.hostname)) throw failure('RUNWAY_MEDIA_INVALID');
  return url.href;
}

// List rate for 1080p SDR without input video. Reserve whole credits per request.
export function runwayCredits(duration) {
  if (!Number.isInteger(duration) || duration < 3 || duration > 30) throw failure('RUNWAY_DURATION_INVALID');
  return Math.ceil(23.5 * duration);
}

export function buildRunwayInput({ promptText, duration, images = [] }) {
  runwayCredits(duration);
  if (typeof promptText !== 'string' || !promptText.trim() || promptText.length > 26_000
    || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(promptText)) throw failure('RUNWAY_PROMPT_INVALID');
  if (!Array.isArray(images) || images.length > 10) throw failure('RUNWAY_IMAGES_INVALID');
  const references = Array.from(images, uri => {
    const encoded = typeof uri === 'string' && uri.length <= 5_000_000 && IMAGE.exec(uri)?.[1];
    if (!encoded || encoded.length % 4 || Buffer.from(encoded, 'base64').toString('base64') !== encoded)
      throw failure('RUNWAY_IMAGES_INVALID');
    return { uri };
  });
  return { model: MODEL, promptText, ratio: '1920:1080', duration, ...(references.length ? { references } : {}) };
}

// Rebuild even when a saved job was already validated. Never forward provider options from PAC.
function requestBody(input) {
  const references = input?.references;
  if (!objectWith(input, ['model', 'promptText', 'ratio', 'duration', 'references'])
    || input.model !== MODEL || input.ratio !== '1920:1080'
    || (references !== undefined && (!Array.isArray(references) || references.length > 10
      || !references.every(ref => objectWith(ref, ['uri']))))) throw failure('RUNWAY_INPUT_INVALID');
  return JSON.stringify(buildRunwayInput({ promptText: input.promptText, duration: input.duration,
    images: references?.map(ref => ref.uri) }));
}

export function runwayRequestPath(identity) {
  if (typeof identity !== 'string' || !HASH.test(identity)) throw failure('RUNWAY_IDENTITY_INVALID');
  return `production/runway/requests/${identity}.json`;
}

async function boundedJson(response) {
  const reader = response.body?.getReader();
  if (!reader) throw failure('RUNWAY_RESPONSE_INVALID');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 256_000) throw failure('RUNWAY_RESPONSE_INVALID');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { throw failure('RUNWAY_RESPONSE_INVALID'); }
  finally { await reader.cancel().catch(() => {}); }
}

function checkRecord(record, identity, inputHash) {
  const job = record?.value;
  if (!record?.etag || job?.version !== 1 || job.identity !== identity || job.endpoint !== MODEL
    || (job.chargedCredits !== undefined && (!terminal(job.state) || !validCharge(job.chargedCredits)))
    || (job.rejectionStage !== undefined && (job.state !== 'failed' || job.failureType !== 'content_policy_violation'
      || !['input', 'output', 'unspecified'].includes(job.rejectionStage)))
    || !HASH.test(job.inputHash || '') || (taskStates.has(job.state)
      ? typeof job.requestId !== 'string' || !UUID.test(job.requestId)
      : !claimStates.has(job.state) || job.requestId !== undefined)) throw failure('RUNWAY_RECEIPT_INVALID');
  if (inputHash && job.inputHash !== inputHash) throw failure('RUNWAY_IDEMPOTENCY_CONFLICT');
  return job;
}

export function createRunwayClient({ env = process.env, fetchImpl = fetch, read = readRecord,
  write = writeRecord, now = Date.now } = {}) {
  const timestamp = () => new Date(now()).toISOString();
  function credential() {
    const key = env.RUNWAYML_API_SECRET;
    if (typeof key !== 'string' || !/^[!-~]+$/.test(key)) throw failure('RUNWAY_KEY_REQUIRED');
    return key;
  }
  async function request(path, body) {
    const key = credential();
    let response;
    try {
      response = await fetchImpl(API + path, {
        method: body ? 'POST' : 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store',
        headers: { Authorization: `Bearer ${key}`, 'X-Runway-Version': '2024-11-06', Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body } : {}), signal: AbortSignal.timeout(30_000),
      });
    } catch { throw failure('RUNWAY_TRANSPORT_UNCONFIRMED'); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw failure(`RUNWAY_HTTP_${response.status}`);
    }
    return boundedJson(response);
  }
  async function balance() {
    const credits = (await request('/organization'))?.creditBalance;
    if (!Number.isFinite(credits) || credits < 0) throw failure('RUNWAY_BALANCE_INVALID');
    return credits;
  }
  async function submit({ identity, input }, authorizeBeforePost) {
    const path = runwayRequestPath(identity), body = requestBody(input), inputHash = digest(body);
    const existing = await read(path);
    if (existing) {
      const job = checkRecord(existing, identity, inputHash);
      if (job.state !== 'awaiting-authorization') return job;
    }
    credential();
    runwayMediaHosts(env);
    if (typeof authorizeBeforePost !== 'function') throw failure('RUNWAY_AUTHORIZATION_REQUIRED');
    const claim = { version: 1, identity, endpoint: MODEL, inputHash, state: 'submitting', createdAt: timestamp() };
    try { await write(path, claim, existing?.etag); }
    catch {
      const saved = await read(path);
      if (saved) return checkRecord(saved, identity, inputHash);
      throw failure('RUNWAY_CLAIM_UNCONFIRMED');
    }
    const stored = await read(path);
    if (checkRecord(stored, identity, inputHash).state !== 'submitting') throw failure('RUNWAY_CLAIM_UNCONFIRMED');
    let allowed = false;
    try { allowed = await authorizeBeforePost() === true; } catch { /* Fail closed before contacting Runway. */ }
    if (!allowed) {
      try { await write(path, { ...claim, state: 'awaiting-authorization' }, stored.etag); } catch { /* Retain claim. */ }
      throw failure('RUNWAY_AUTHORIZATION_REQUIRED');
    }

    // A generation POST cannot safely be retried, even when its response was lost.
    let requestId;
    try {
      requestId = (await request('/text_to_video', body))?.id;
      if (typeof requestId !== 'string' || !UUID.test(requestId)) throw failure('RUNWAY_RESPONSE_INVALID');
    } catch (error) {
      const failureCode = /^RUNWAY_(RESPONSE_INVALID|HTTP_\d{3})$/.test(error?.code || '')
        ? error.code : 'RUNWAY_TRANSPORT_UNCONFIRMED';
      const uncertain = { ...claim, state: 'uncertain', failureCode };
      try { await write(path, uncertain, stored.etag); } catch { /* Keep the non-replayable claim. */ }
      return uncertain;
    }
    const receipt = { ...claim, state: 'queued', requestId };
    // Only conditional receipt writes may be retried.
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await read(path);
      const saved = checkRecord(current, identity, inputHash);
      if (saved.requestId === requestId) return saved;
      if (saved.state !== 'submitting') throw failure('RUNWAY_RECEIPT_CONFLICT');
      try { await write(path, receipt, current.etag); return receipt; } catch { /* Reconcile on read. */ }
    }
    throw failure('RUNWAY_RECEIPT_UNCONFIRMED');
  }

  async function poll(identity) {
    const path = runwayRequestPath(identity), record = await read(path);
    if (!record) throw failure('RUNWAY_REQUEST_MISSING');
    const job = checkRecord(record, identity);
    if (!job.requestId || job.state === 'failed') return job;
    const task = await request(`/tasks/${job.requestId}`);
    if (task?.id !== job.requestId) throw failure('RUNWAY_RECEIPT_CONFLICT');
    const next = { ...job, checkedAt: timestamp() };
    let media;
    if (task.status === 'SUCCEEDED') {
      if (!Array.isArray(task.output) || task.output.length !== 1 || task.failure || task.failureCode)
        throw failure('RUNWAY_RESPONSE_INVALID');
      media = runwayMediaUrl(task.output[0], env);
      next.state = 'completed';
    } else if (task.status === 'FAILED' || task.status === 'CANCELLED') {
      next.state = 'failed';
      next.failureCode = task.status === 'CANCELLED' ? 'RUNWAY_CANCELLED' : 'RUNWAY_RENDER_FAILED';
      const code = typeof task.failureCode === 'string' ? task.failureCode : '';
      if (/^(INPUT_PREPROCESSING\.)?SAFETY\./.test(code)) {
        next.failureCode = 'RUNWAY_CONTENT_POLICY_VIOLATION';
        next.failureType = 'content_policy_violation';
        next.rejectionStage = /^(INPUT_PREPROCESSING\.SAFETY\.|SAFETY\.INPUT\.)/.test(code) ? 'input'
          : code.startsWith('SAFETY.OUTPUT.') ? 'output' : 'unspecified';
      }
    } else if (['PENDING', 'THROTTLED'].includes(task.status)) next.state = 'queued';
    else if (task.status === 'RUNNING') next.state = 'processing';
    else throw failure('RUNWAY_RESPONSE_INVALID');

    // Only a terminal task reports a charge. Keep fractional and zero credits
    // distinct from an absent cost, including when refreshing a signed URL.
    if (terminal(next.state) && validCharge(task.cost?.credits)) next.chargedCredits = task.cost.credits;
    const result = receipt => media ? { ...receipt, result: { video: { url: media } } } : receipt;
    let current = record;
    for (let attempt = 0; ; attempt++) {
      const saved = checkRecord(current, identity, job.inputHash);
      if (saved.requestId !== job.requestId) throw failure('RUNWAY_RECEIPT_CONFLICT');
      if (terminal(saved.state)) {
        if (saved.state !== next.state || saved.failureCode !== next.failureCode
          || saved.rejectionStage !== next.rejectionStage
          || (saved.chargedCredits !== undefined && next.chargedCredits !== undefined
            && saved.chargedCredits !== next.chargedCredits)) throw failure('RUNWAY_RECEIPT_CONFLICT');
        if (saved.chargedCredits !== undefined || next.chargedCredits === undefined) return result(saved);
      } else if (saved.state === next.state || (attempt && !terminal(next.state))) return saved;
      // Reconcile even if the last permitted write lost its acknowledgement.
      if (attempt === 3) throw failure('RUNWAY_RECEIPT_UNCONFIRMED');
      try { await write(path, next, current.etag); return result(next); }
      catch { current = await read(path); }
    }
  }
  return { submit, poll, balance };
}
