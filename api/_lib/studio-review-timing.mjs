import { digest } from './auth.mjs';
import { storedFinishingFailure } from './film-finishing-diagnostics.mjs';
import { studioReviewRole, validStudioEditArtifact, verifiedVisualDecision, visualReceiptPath, VISUAL_REVIEW_MODEL } from './film-visual-review.mjs';
import { cutawayIdFor, cutawayOperationIdentity } from './fal-policy-cutaway.mjs';
import { falRequestPath } from './fal-client.mjs';
import { replacementEndpoint } from './film-engine-routing.mjs';

import { GARMENT_GRADE, matchesStudioEditPolicy } from './studio-edit-policy.mjs';
const hash = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const unknown = () => ({ state: 'unknown', phase: 'studio-review' });
const sha = value => digest(JSON.stringify(value));
const time = value => typeof value === 'string' ? Date.parse(value) : NaN;
const iso = ms => new Date(ms).toISOString();

function boundTicket(job, queue, email) {
  return typeof email === 'string' && email === email.trim().toLowerCase() && job.ownerHash === digest(email)
    && uuid.test(job.id || '') && hash.test(job.manifestHash || '') && job.mode === 'customer'
    && queue?.version === 1 && queue.email === email && queue.id === job.id && queue.manifestHash === job.manifestHash
    && Number.isSafeInteger(queue.attempts) && queue.attempts >= 0 && Number.isSafeInteger(queue.nextAttemptAt)
    && (queue.authorizationKind === 'render-before-payment-v1'
      ? queue.preRenderGrantId === digest(`prerender:${email}:${job.manifestHash}`) && queue.orderId === digest(`${email}:production:${job.manifestHash}`)
      : !queue.authorizationKind && [digest(`${email}:production:${job.manifestHash}`), digest(`${email}:${job.manifestHash}`)].includes(queue.orderId));
}
function scheduled(queue, now) {
  // nextAttemptAt is the queue's real eligibility time. The 15s systemd
  // timer runs after the previous batch exits; an exact pickup is unknown.
  const next = queue.nextAttemptAt;
  return { state: 'scheduled', phase: 'studio-review',
    ...(Number.isSafeInteger(next) && next > now && next <= now + 300_000 ? { nextCheckAt: iso(next) } : {}) };
}
function windowAt(phase, start, low, high, now) {
  if (!Number.isFinite(start) || start > now || !Number.isFinite(low) || high < low) return unknown();
  const latest = start + Math.ceil(high);
  return now >= latest ? { state: 'delayed', phase }
    : { state: 'estimated', phase, earliestAt: iso(start + Math.floor(low)), latestAt: iso(latest) };
}

async function replacementTiming({ job, queue, email, studioFunded, now }, read) {
  const marker = job.prerenderCutaway, phase = 'replacement', missing = { state: 'unknown', phase };
  if (!studioFunded || !boundTicket(job, queue, email) || queue.authorizationKind !== 'render-before-payment-v1'
    || queue.state !== 'pending' || job.provider?.model !== 'seedance' || sha(job.manifest) !== job.manifestHash
    || marker.version !== 1 || marker.alternativeId !== cutawayIdFor(job.manifest) || marker.state === 'failed') return missing;
  const check = { ...scheduled(queue, now), phase };
  if (marker.state === 'planned' || marker.state === 'uncertain') return check;
  const target = job.manifest.shots.find(s => s.id === marker.shotId), original = job.shots.find(s => s.id === marker.shotId);
  const key = digest(`${job.id}:${job.manifestHash}:${marker.shotId}`), identity = digest(`${job.provider.recipe}:seedance:${key}`);
  if (marker.state !== 'processing' || !target || original?.status !== 'failed' || original.requestKey !== key
    || original.providerJobId !== `fal-${identity}` || marker.originalIdentity !== identity || sha(original) !== sha(marker.originalShot)
    || marker.operationIdentity !== cutawayOperationIdentity(identity, marker.alternativeId) || !hash.test(marker.inputHash || '')) return missing;
  const [grant, op] = await Promise.all([read(`production/prerender-cutaways/${job.ownerHash}/${job.id}.json`), read(falRequestPath(marker.operationIdentity))])
    .then(rows => rows.map(row => row?.value));
  if (grant?.version !== 1 || grant.kind !== 'prerender-policy-cutaway-v1' || grant.ownerHash !== job.ownerHash
    || grant.productionId !== job.id || grant.manifestHash !== job.manifestHash || grant.originalGrantId !== queue.preRenderGrantId
    || grant.originalShotHash !== sha(original) || ['alternativeId','originalIdentity','operationIdentity','inputHash','shotId'].some(k => grant[k] !== marker[k])
    || op?.version !== 1 || op.identity !== marker.operationIdentity || op.endpoint !== replacementEndpoint(job.manifest) || op.inputHash !== marker.inputHash) return missing;
  if (!/^[\w-]{8,100}$/.test(op.requestId || '') || !['queued','processing'].includes(op.state)) return op.state === 'failed' ? missing : check;
  const began = time(op.createdAt);
  if (!Number.isFinite(began) || began > now) return missing;
  // Same film, same recipe/endpoint, successful 1080p clips of similar length.
  // Time includes queueing and polling through the saved successful response.
  const others = job.shots.filter(s => s.status === 'completed' && !s.recovery && s.output?.contentType === 'video/mp4'
    && s.output.durationSeconds * 1000 >= target.targetDurationMs * .67 && s.output.durationSeconds * 1000 <= target.targetDurationMs * 1.5
    && s.requestKey === digest(`${job.id}:${job.manifestHash}:${s.id}`) && s.providerJobId === `fal-${digest(`${job.provider.recipe}:seedance:${s.requestKey}`)}`).slice(0, 4);
  const times = await Promise.all(others.map(async row => {
    const key = row.providerJobId.slice(4), saved = (await read(falRequestPath(key)))?.value;
    if (saved?.version !== 1 || saved.identity !== key || saved.state !== 'completed' || saved.endpoint !== op.endpoint
      || !saved.result?.video?.url || saved.result.video.url !== row.output.url || !/^[\w-]{8,100}$/.test(saved.requestId || '')) return null;
    const end = time(saved.checkedAt), elapsed = end - time(saved.createdAt);
    return end <= now && elapsed >= 1000 && elapsed <= 1_800_000 ? elapsed * target.targetDurationMs / (row.output.durationSeconds * 1000) : null;
  }));
  const samples = times.filter(Number.isFinite);
  // With only one comparable result, report the next real check instead.
  if (samples.length < 2) return check;
  return windowAt(phase, began, Math.min(...samples) * .6, Math.max(...samples) * 1.5 + 16_000, now);
}

// Indexes exist only for the edited cut and its affected same-scene boundary.
// Read those immutable bindings directly; never enumerate customers' footage
// or write progress from a library request.
async function correctionReview(job, shotId, grantHash, read) {
  const policy = job.studioReviewEdit.policy;
  const claim = (await read(`production/visual-review-bindings/${job.ownerHash}/${job.id}/${policy}/${digest(shotId)}.json`))?.value;
  if (!claim) return null;
  if (claim.version !== 1 || claim.policy !== policy || claim.grantHash !== grantHash || claim.shotId !== shotId
    || claim.manifestHash !== job.manifestHash || !hash.test(claim.bindingHash || '')) throw Error();
  const receipt = (await read(visualReceiptPath(job.ownerHash, job.id, claim.bindingHash)))?.value;
  if (!receipt) return null; // The claim is written immediately before inference.
  if (receipt.version !== 7 || receipt.model !== VISUAL_REVIEW_MODEL || receipt.attempts !== 1 || receipt.bindingHash !== claim.bindingHash
    || receipt.binding?.role !== studioReviewRole(job, shotId) || receipt.binding?.grantHash !== grantHash
    || receipt.binding?.shotId !== shotId || receipt.binding?.manifestHash !== job.manifestHash
    || !validStudioEditArtifact(receipt.binding.studioEditArtifact, job.studioReviewEdit)
    || sha(receipt.binding) !== claim.bindingHash || !Number.isFinite(time(receipt.createdAt))) throw Error();
  if (receipt.state === 'submitting') return { start: time(receipt.createdAt) };
  if (receipt.state !== 'reviewed' || !Number.isFinite(time(receipt.reviewedAt)) || time(receipt.reviewedAt) < time(receipt.createdAt)) throw Error();
  const materialPassed = policy !== GARMENT_GRADE || shotId !== job.studioReviewEdit.shotId
    || receipt.materialPerformance === 'black-fabric-folded-and-packed';
  return { start: time(receipt.createdAt), end: time(receipt.reviewedAt), passed: materialPassed && verifiedVisualDecision(receipt.decision, true).passed,
    artifactHash: receipt.binding.studioEditArtifact.sha256 };
}

export async function studioReviewTiming({ job, queue, email, studioFunded, stage, now }, { read }) {
  if (stage === 'ready') return null;
  if (job.prerenderCutaway && job.prerenderCutaway.state !== 'completed') {
    try { return await replacementTiming({ job, queue, email, studioFunded, now }, read); }
    catch { return { state: 'unknown', phase: 'replacement' }; }
  }
  const edit = job.studioReviewEdit, failure = storedFinishingFailure(job);
  const held = stage === 'attention' || failure?.state === 'retrying';
  const retry = queue?.state === 'pending' && (stage === 'reconciling' || failure?.state === 'retrying' || queue.lastResult === 'RETRYABLE_FAILURE');
  if (!held && !edit && !retry) return null;
  if (!boundTicket(job, queue, email)) return held ? unknown() : null;
  if (retry && !edit && failure?.state !== 'attention') return scheduled(queue, now);
  if (!studioFunded || job.status !== 'awaiting-assembly' || queue.authorizationKind !== 'render-before-payment-v1') return held ? unknown() : null;
  try {
    if (!edit) {
      // The older backlog gets one eligibility check by capable workers.
      if (queue.state === 'attention' && !queue.studioEditChecked && failure?.stage === 'visual-review'
        && failure?.reason === 'VISUAL_CONTINUITY_MISMATCH' && queue.lastFailure?.reason === failure.reason) {
        const health = (await read('production/worker-health.json'))?.value;
        const age = now - time(health?.checkedAt);
        if (health?.ready === true && health.studioReviewEditVersion === 1 && health.model === job.provider?.model
          && health.recipe === job.provider?.recipe && age >= 0 && age <= 120_000) return scheduled(queue, now);
      }
      return failure?.state === 'retrying' && queue.state === 'pending' ? scheduled(queue, now) : unknown();
    }
    if (failure?.state === 'attention' || queue.state === 'attention') return unknown();
    if (queue.state !== 'pending' || edit.version !== 1 || !matchesStudioEditPolicy(edit, job.manifest) || edit.ownerHash !== job.ownerHash
      || edit.preparedId !== job.id || edit.manifestHash !== job.manifestHash || sha(job.manifest) !== job.manifestHash
      || !hash.test(edit.priorBindingHash || '') || !hash.test(edit.priorReceiptHash || '')) return unknown();
    if (edit.policy === GARMENT_GRADE) {
      const { verifyRegisteredGarmentGrade } = await import('./studio-garment-grade.mjs');
      await verifyRegisteredGarmentGrade({ job, email, id: job.id }, { read });
    }
    const started = time(job.studioReviewEditStartedAt ?? job.lastCheckedAt);
    if (!Number.isFinite(started) || started > now) return unknown();
    if (!uuid.test(queue.lease?.token || '') || !Number.isFinite(queue.lease.expiresAt) || queue.lease.expiresAt <= now) return scheduled(queue, now);

    const targets = job.manifest.shots.filter(s => studioReviewRole(job, s.id));
    if (!targets.length || targets[0].id !== edit.shotId || targets.length > 2) return unknown();
    const [prior, ...observations] = await Promise.all([
      Promise.resolve(read(visualReceiptPath(job.ownerHash, job.id, edit.priorBindingHash))).then(row => row?.value),
      ...targets.map(shot => correctionReview(job, shot.id, sha(edit), read)),
    ]);
    if (prior?.state !== 'reviewed' || prior.version !== 1 || prior.model !== VISUAL_REVIEW_MODEL || prior.binding?.manifestHash !== job.manifestHash
      || prior.binding?.shotId !== edit.shotId || sha(prior) !== edit.priorReceiptHash
      || sha(prior.binding) !== edit.priorBindingHash || verifiedVisualDecision(prior.decision, true).passed
      || time(prior.reviewedAt) > started) return unknown();
    const inference = time(prior.reviewedAt) - time(prior.createdAt);
    if (!Number.isFinite(inference) || inference < 500 || inference > 150_000) return unknown();
    if (observations.some(row => row && (row.start < started || row.start > now || row.end > now || row.passed === false))) return unknown();
    if (observations.every(row => row?.passed)) return observations.every(row => row.artifactHash === observations[0].artifactHash)
      ? { state: 'reviewed', phase: 'reviewing' } : unknown();
    const next = observations.findIndex(row => !row?.passed);
    if (observations.slice(next + 1).some(Boolean)) return unknown();
    const priorCorrected = observations[next - 1];
    const measured = priorCorrected ? Math.max(inference, priorCorrected.end - priorCorrected.start) : inference;
    const remaining = observations.length - next;
    // A range around this film's actual original inference, updated after
    // the corrected cut is checked. These are estimates of correction review
    // only. They never promise assembly, approval, purchase or delivery.
    const low = measured * .6 * remaining, high = measured * 2 * remaining;
    if (observations[next] || priorCorrected) {
      return windowAt('reviewing', observations[next]?.start ?? priorCorrected.end, low, high + 16_000, now);
    }
    // Until the graded review starts, the ordinary stage estimate applies.
    // The original motion-edit benchmark measures a different encode.
    if (edit.policy === GARMENT_GRADE) return null;
    const setup = time(prior.createdAt) - time(job.finishingStartedAt);
    const duration = targets[0].targetDurationMs;
    if (!Number.isFinite(setup) || setup < 0 || setup > 300_000 || !Number.isFinite(duration) || duration < 1000 || duration > 30_000) return unknown();
    // A full 18.976s 1080p correction with intact native audio and all packet
    // and timestamp checks took 6.37–15.27s. Scale the encode with clip length.
    // Setup includes this film's observed interval to the prior reviewer, and
    // one 15s worker timer interval plus its 1s scheduling tolerance.
    const scale = duration / 18_976;
    return windowAt('editing', started, 6000 * scale + low, 16_000 * scale + 1.5 * setup + high + 16_000, now);
  } catch { return unknown(); }
}
