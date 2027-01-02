import { digest } from './auth.mjs';
import { falRequestPath, ROUTED_ENDPOINTS } from './fal-client.mjs';
import { runwayRequestPath } from './runway-kling.mjs';
import { scenePrompt } from './pac-film-providers.mjs';

const hash = value => digest(JSON.stringify(value));
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const normalize = text => (text || '').normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '')
  .toLowerCase().replace(/\s+/gu, ' ').trim();
export const shotIdentity = (job, i) => hash(['pac-film-shot-v1', job.id, job.quoteId, i]);
const policy = r => r?.state === 'failed' && r.failureType === 'content_policy_violation';

async function receipt(read, provider, identity) {
  const fal = provider === 'fal';
  const r = (await read(fal ? falRequestPath(identity) : runwayRequestPath(identity)))?.value;
  if (!r || r.identity !== identity || !validHash(r.inputHash)
    || (fal ? !ROUTED_ENDPOINTS.includes(r.endpoint) : r.endpoint !== 'kling_4')) return null;
  return r;
}

export function falBillingReceipts(job, read) {
  return Promise.all(job.falBilling.charges.map((_, i) => receipt(read, 'fal', shotIdentity(job, i))));
}

// The pointer is written BEFORE dispatch. Its exact provider receipt remains
// authoritative even if the worker dies immediately after a safety rejection.
export function sceneGuard({ owner, read, write }) {
  function key(provider, s, photos) {
    const photo = s.photoId ? photos[s.photoId] : null;
    if (s.photoId && !photo) throw Error('Missing scene photo binding.');
    // Neither a new request, order, duration, photo ID nor a new random seed
    // constitutes a revision to the submitted material.
    const content = normalize(scenePrompt(s));
    const fingerprint = hash(['pac-scene-v1', owner, provider, content, photo?.normalizedSha256 || photo?.sha256 || photo]);
    return 'pac-films/' + owner + '/scene-checks/' + fingerprint + '.json';
  }
  async function check(record, provider, identity) {
    if (!record) return null;
    const saved = record.value;
    if (!record.etag || saved?.version !== 1 || saved.owner !== owner || saved.provider !== provider
      || !validHash(saved.identity)) return 'unconfirmed';
    if (saved.identity === identity) return null;
    const prior = await receipt(read, provider, saved.identity);
    if (policy(prior)) return 'duplicate';
    if (prior?.state === 'awaiting-authorization' && !prior.requestId) return null;
    if (prior?.requestId && ['completed', 'failed'].includes(prior.state)) return null;
    return 'unconfirmed';
  }
  async function inspect(plan, provider, photos, job) {
    // An interrupted preflight must run again. A worker returning to its
    // own durable submission instead resumes that exact provider task.
    if (job?.attempts > 1) {
      const first = await receipt(read, provider, shotIdentity(job, 0));
      if (first && first.state !== 'awaiting-authorization') return null;
    }
    const reasons = await Promise.all(plan.scenes.map(async s => check(await read(key(provider, s, photos)), provider)));
    const i = reasons.findIndex(Boolean);
    return i < 0 ? null : { sceneNumber: i + 1, reason: reasons[i] };
  }
  async function acquire(provider, scene, photos, identity) {
    const path = key(provider, scene, photos);
    const record = await read(path);
    const reason = await check(record, provider, identity);
    if (reason || record?.value.identity === identity) return reason;
    const next = { version: 1, owner, provider, identity };
    try { await write(path, next, record?.etag); } catch { /* Resolve a lost reply or conflicting claim by readback. */ }
    const saved = await read(path);
    if (saved?.etag && hash(saved.value) === hash(next)) return null;
    return await check(saved, provider, identity) || 'unconfirmed';
  }
  return { inspect, acquire };
}

const messages = {
  input: 'The provider rejected the submitted material during input screening.',
  output: 'The provider rejected the generated video during output screening.',
  policy: 'The provider rejected this scene during content screening. The stage was not reported.',
  duplicate: 'This material was previously rejected. No new generation was submitted for this scene.',
  pending: 'An earlier submission needs reconciliation. This scene was not submitted again.',
  cancelled: 'The provider cancelled generation.',
  reference: 'The provider could not process the reference image size.',
  downstream: 'The provider reported a downstream service failure.',
  provider: 'The provider reported a generation failure without a more specific reason.',
  timeout: 'The worker timed out waiting for the provider.',
  unconfirmed: 'The provider outcome could not be confirmed.',
  preparation: 'The worker could not prepare the approved film.',
  download: 'The generated clip could not be retrieved and verified.',
  assembly: 'The worker could not assemble or validate the final film.',
  delivery: 'The final file could not be saved and verified.',
  interrupted: 'The worker stopped before completion could be confirmed.',
};
function category(r, { phase, reason }, uncertain) {
  if (phase === 'preflight') return reason === 'duplicate' ? 'duplicate' : 'pending';
  if (phase === 'download' || phase === 'delivery' || phase === 'assembly' || phase === 'preparation') return phase;
  if (policy(r)) {
    if (r.blockedBy && !r.requestId) return 'duplicate';
    return ['input','output'].includes(r.rejectionStage) ? r.rejectionStage : 'policy';
  }
  if (r?.failureCode === 'RUNWAY_CANCELLED') return 'cancelled';
  if (r?.failureCode === 'FAL_REFERENCE_TOO_LARGE') return 'reference';
  if (r?.failureCode === 'FAL_DOWNSTREAM_SERVICE_FAILED') return 'downstream';
  if (reason === 'timeout') return 'timeout';
  if (reason === 'unconfirmed' || uncertain) return 'unconfirmed';
  return 'provider';
}
const valid = v => Number.isFinite(v) && v >= 0;
const credits = (r, i, all) => typeof r?.requestId === 'string'
  && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(r.requestId)
  && all.every((other,j) => i === j || other?.requestId !== r.requestId) && ['completed','failed'].includes(r.state)
  && valid(r.chargedCredits) && r.chargedCredits <= 100_000 ? r.chargedCredits : null;

// A missing amount is deliberately distinct from a provider-confirmed zero.
// Only the worker performs billing lookups. Status and history are pure reads.
export async function failureReport(job, detail, uncertain, { read, falCharges }) {
  const { sceneNumber, phase } = detail;
  const scene = Number.isInteger(sceneNumber) && sceneNumber >= 1 && sceneNumber <= job.scenes.length ? sceneNumber : null;
  const preparing = job.provider === 'fal' && phase === 'preparation';
  const expected = phase === 'preflight' ? 0 : preparing ? (scene ?? 1) - 1 : scene ?? job.scenes.length;
  // Worker recovery refreshes clips from the beginning. A later scene can
  // already have a bill even if the first download now fails.
  const scan = (expected || preparing) && job.attempts > 1 ? job.scenes.length : expected;
  let unreadable = false;
  const receipts = await Promise.all(Array.from({ length: scan }, async (_, i) => {
    try { return await receipt(read, job.provider, shotIdentity(job, i)); }
    catch { unreadable = true; return null; }
  }));
  while (receipts.length > expected && !receipts.at(-1) && !unreadable) receipts.pop();
  const reason = category(receipts[scene - 1], detail, uncertain);
  const runway = job.provider === 'runway-kling-4';
  let amounts = runway ? receipts.map(credits) : receipts.map(() => null);
  if (!runway && receipts.length) {
    try {
      const events = await falCharges?.(receipts);
      if (Array.isArray(events) && events.length === receipts.length)
        amounts = receipts.map((_, i) => Number.isSafeInteger(events[i]) && events[i] >= 0 ? events[i] : null);
    } catch { /* Save the failure even when billing is offline. */ }
  }
  if (scene && reason === 'duplicate' && expected) amounts[scene - 1] = 0;
  const known = amounts.filter(valid);
  const subtotal = known.reduce((sum, n) => sum + n, 0);
  return { scene, reason, unit: runway ? 'credits' : 'nanoUSD',
    ...(!runway && { falBilling: { version: 1, charges: amounts } }),
    sceneCharge: phase === 'preflight' ? 0 : amounts[scene - 1] ?? null,
    totalCharge: !unreadable && known.length === receipts.length ? subtotal : null,
    knownCharge: known.length ? subtotal : null };
}

export function failureMessage(job, { includeCharges = true } = {}) {
  const f = job.failure;
  if (typeof f?.reason !== 'string' || !Object.hasOwn(messages, f.reason)) return (job.uncertain
    ? 'Provider outcome needs reconciliation. Do not resubmit.' : 'A shot failed. No replacement was requested.')
    + (includeCharges ? ' Actual charges unknown.' : '');
  const runway = job.provider === 'runway-kling-4';
  function amount(value) {
    if (!valid(value) || f.unit !== (runway ? 'credits' : 'nanoUSD')) return 'unknown';
    if (runway) return Number(value.toPrecision(15)) + (value === 1 ? ' credit' : ' credits');
    if (!Number.isSafeInteger(value)) return 'unknown';
    return '$' + (value / 1e9).toFixed(9).replace(/(\.\d{2,}?)0+$/, '$1') + ' USD';
  }
  const hasScene = Number.isInteger(f.scene) && f.scene >= 1 && f.scene <= job.scenes.length;
  const where = hasScene ? 'Scene ' + f.scene + ' of ' + job.scenes.length + '. ' : '';
  const charge = hasScene ? ' Scene charge ' + amount(f.sceneCharge) + '.' : '';
  const partial = f.totalCharge === null && valid(f.knownCharge) ? ' Confirmed subtotal ' + amount(f.knownCharge) + '.' : '';
  const review = ['input','output','policy','duplicate'].includes(f.reason)
    ? ' Review and revise the scene before requesting a fresh quote. Do not retry unchanged.'
    : ' Check the provider record before any new approval. No automatic retry.';
  const billing = includeCharges ? charge + ' Film charges so far ' + amount(f.totalCharge) + '.' + partial : '';
  return where + messages[f.reason] + billing
    + (job.uncertain ? ' Needs reconciliation. Do not resubmit.' : review);
}
