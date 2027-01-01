import { digest, readRecord, userPath, writeRecord } from './auth.mjs';
import { accessStatusForUser, isOwner } from './access.mjs';
import { falMediaUrl, falRequestPath } from './fal-client.mjs';
import { replacementEndpoint, routedFilm, textEndpoint } from './film-engine-routing.mjs';
import { createFalFunding, cutawayFundingId } from './fal-funding.mjs';
import { cutawayIdFor, cutawayInput, cutawayOperationIdentity, policyMemoryPath, seedancePolicyBinding } from './fal-policy-cutaway.mjs';
import { SEEDANCE_RECIPE_VERSION, falPlan, falShotInput } from './fal-production.mjs';
import { readPreRenderGrant, PRERENDER_FLOW } from './film-prerender.mjs';

const sha = value => digest(JSON.stringify(value));
const hash = /^[a-f0-9]{64}$/;
const policyKeys = ['alternativeId', 'originalIdentity', 'sourceIdentity', 'sourceRequestId', 'fingerprint'];
const matches = (a, b, keys) => keys.every(k => a?.[k] === b?.[k]);
const requireValue = value => {
  if (!value) throw Object.assign(new Error('The saved film replacement needs studio review.'), { code: 'PRERENDER_CUTAWAY_INVALID' });
};
const grantPath = (owner, id) => `production/prerender-cutaways/${owner}/${id}.json`;

async function binding(job, email, shotId, read) {
  const main = await readPreRenderGrant({ email, id: job.id, job, read });
  requireValue(main && job.provider.recipe === SEEDANCE_RECIPE_VERSION && !job.partialCorrection
    && job.authorization?.environment === 'production' && job.authorization.manifestHash === main.manifestHash
    && job.authorization.budgetCents === main.maximumCostCents && job.authorization.quoteReference === main.quoteReference);
  const marker = job.prerenderCutaway, original = marker?.originalShot;
  const alternativeId = cutawayIdFor(job.manifest);
  const sourceShot = falPlan(job.manifest, 'seedance').shots.find(s => s.id === shotId), shot = job.shots.find(s => s.id === shotId);
  const requestKey = digest(`${job.id}:${job.manifestHash}:${shotId}`);
  const originalIdentity = digest(`${job.provider.recipe}:seedance:${requestKey}`);
  requireValue(sourceShot && shot && original?.id === shotId && original.status === 'failed'
    && original.requestKey === requestKey && original.providerJobId === `fal-${originalIdentity}`
    && marker.version === 1 && marker.shotId === shotId && marker.originalIdentity === originalIdentity
    && marker.alternativeId === alternativeId && hash.test(marker.sourceIdentity) && hash.test(marker.fingerprint)
    && /^[\w-]{8,100}$/.test(marker.sourceRequestId || '') && Number.isSafeInteger(sourceShot.targetDurationMs));
  const [policy, receipt, source] = await Promise.all([
    read(policyMemoryPath(main.ownerHash, marker.fingerprint)), read(falRequestPath(originalIdentity)), read(falRequestPath(marker.sourceIdentity)),
  ]).then(records => records.map(record => record?.value));
  requireValue(policy?.version === 1 && policy.ownerHash === main.ownerHash && matches(policy, marker, ['sourceIdentity', 'sourceRequestId', 'fingerprint'])
    && policy.endpoint === sourceShot.endpoint
    && source?.state === 'failed' && source.identity === policy.sourceIdentity && source.requestId === policy.sourceRequestId
    && !source.result && !source.blockedBy && hash.test(source.inputHash) && source.inputHash === policy.sourceInputHash && source.endpoint === policy.endpoint
    && (!source.failureCode || source.failureCode === 'FAL_RENDER_FAILED') && (!source.failureType || source.failureType === 'content_policy_violation')
    && receipt?.state === 'failed' && !receipt.result && receipt.identity === originalIdentity && receipt.endpoint === policy.endpoint && hash.test(receipt.inputHash));
  if (receipt.blockedBy) requireValue(!receipt.requestId && receipt.failureType === 'content_policy_violation'
    && matches(receipt.policy, policy, ['ownerHash', 'fingerprint']) && matches(receipt.blockedBy, marker, ['sourceIdentity', 'sourceRequestId']));
  else requireValue(originalIdentity === policy.sourceIdentity && receipt.requestId === marker.sourceRequestId
    || /^[\w-]{8,100}$/.test(receipt.requestId || '') && receipt.failureType === 'content_policy_violation'
      && matches(receipt.policy, policy, ['ownerHash', 'fingerprint']));
  if (textEndpoint(policy.endpoint)) {
    const originalInput = falShotInput(job.manifest, sourceShot, 'seedance', {});
    requireValue(sha(originalInput) === receipt.inputHash && seedancePolicyBinding(email, policy.endpoint, originalInput).fingerprint === policy.fingerprint);
  }
  const seconds = sourceShot.seconds, routed = routedFilm(job.manifest);
  // Independently cap the wordless replacement at its reviewed rate, even for a rejected speech shot.
  const maximumCostCents = routed ? Math.ceil(seconds * 246_000 / 10_000) : seconds * 120;
  requireValue(maximumCostCents <= 2280 && maximumCostCents <= main.maximumCostCents);
  const planShot = job.manifest.shots.find(row => row.id === shotId);
  const proposal = { productionId: job.id, manifestHash: job.manifestHash, shotId, alternativeId,
    originalIdentity, sourceIdentity: marker.sourceIdentity, sourceRequestId: marker.sourceRequestId, fingerprint: marker.fingerprint,
    operationIdentity: cutawayOperationIdentity(originalIdentity, alternativeId), inputHash: sha(cutawayInput(seconds, alternativeId, planShot, routed)), maximumCostCents };
  const grant = { version: 1, kind: 'prerender-policy-cutaway-v1', ...proposal, ownerHash: main.ownerHash,
    originalGrantId: main.id, originalGrantHash: sha(main), originalShotHash: sha(original), policyHash: sha(policy),
    originalFundingId: main.fundingId, fundingId: cutawayFundingId(main.fundingId), quoteId: sha(proposal) };
  return { grant, main, shot, marker, seconds };
}

async function spendContext(input, read, now, env) {
  const { email, id, manifestHash, shotId } = input;
  requireValue(typeof email === 'string' && email === email.trim().toLowerCase() && id === input.productionId
    && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(id || '') && hash.test(manifestHash));
  const owner = digest(email);
  const [job, actor, ticket, lock] = await Promise.all([read(`production/jobs/${owner}/${id}.json`), read(userPath(email)),
    read(`production/queue/${owner}/${id}.json`), read(`production/prerenders/${owner}/active.json`)]).then(records => records.map(r => r?.value));
  requireValue(actor?.email === email && !actor.mustChangePassword && accessStatusForUser(actor) === 'approved'
    && env.QUICKBOOKS_ENVIRONMENT === 'production' && [undefined, 'approved', 'owner'].includes(env.LINEAGE_PAYMENT_ACCESS)
    && (env.LINEAGE_PAYMENT_ACCESS !== 'owner' || isOwner(actor)));
  requireValue(job?.id === id && job.manifestHash === manifestHash && job.status === 'failed' && !(job.lease?.expiresAt > now())
    && job.shots.filter(s => s.status === 'failed').length === 1
    && job.shots.every(s => !s.recovery && (s.id === shotId ? s.status === 'failed'
      : ['completed', 'prepared', 'submitting', 'queued', 'processing', 'uncertain'].includes(s.status)))
    && ['planned', 'processing', 'uncertain'].includes(job.prerenderCutaway?.state)
    && lock?.ownerHash === owner && lock.preparedId === id && lock.manifestHash === manifestHash);
  const ctx = await binding(job, email, shotId, read);
  const pendingSiblings = job.shots.filter(s => ['submitting', 'queued', 'processing', 'uncertain'].includes(s.status));
  await Promise.all(pendingSiblings.map(async sibling => {
    const key = digest(`${id}:${manifestHash}:${sibling.id}`), identity = digest(`${job.provider.recipe}:seedance:${key}`);
    const receipt = (await read(falRequestPath(identity)))?.value;
    requireValue(sibling.requestKey === key && sibling.providerJobId === `fal-${identity}` && receipt?.identity === identity
      && /^[\w-]{8,100}$/.test(receipt.requestId || '') && ['queued', 'processing', 'completed'].includes(receipt.state));
  }));
  requireValue(sha(ctx.shot) === ctx.grant.originalShotHash && matches(input, ctx.grant, [...policyKeys, 'operationIdentity', 'inputHash', 'maximumCostCents'])
    && ticket?.version === 1 && ticket.state === 'pending' && ticket.email === email && ticket.id === id && ticket.manifestHash === manifestHash
    && ticket.authorizationKind === PRERENDER_FLOW && ticket.preRenderGrantId === ctx.main.id && ticket.orderId === ctx.main.orderId
    && typeof input.leaseToken === 'string' && input.leaseToken.length > 0 && ticket.lease?.token === input.leaseToken && ticket.lease.expiresAt > now());
  const orders = await Promise.all([ctx.main.orderId, digest(`${email}:${manifestHash}`)].map(oid => read(`payments/orders/${oid}.json`)));
  requireValue(orders.every(r => !r));
  return ctx;
}

// One immutable, server-only replacement per unpaid film, including across
// worker restarts. The supplemental reservation never enters the buyer's quote.
export async function authorizePrerenderCutaway(input, { read = readRecord, write = writeRecord, now = Date.now, env = process.env,
  funding = createFalFunding({ read, write, now, env }) } = {}) {
  const context = () => spendContext(input, read, now, env);
  const { main, grant } = await context();
  const path = grantPath(grant.ownerHash, input.id), previous = await read(path);
  const reservation = { customerEmail: input.email, preparedId: input.id, manifestHash: input.manifestHash };
  const original = { ...reservation, orderId: main.fundingId, quoteId: main.quoteId, maximumCostCents: main.maximumCostCents };
  const supplement = { ...reservation, orderId: grant.fundingId, quoteId: grant.quoteId, maximumCostCents: grant.maximumCostCents };
  requireValue(await funding.verifyReservation(original) === true);
  if (!previous) {
    requireValue(sha((await context()).grant) === sha(grant));
    try { await write(path, grant); } catch { /* Accept an uncertain write only after exact readback. */ }
  }
  const recheck = async () => {
    requireValue(sha((await read(path))?.value ?? null) === sha(grant) && sha((await context()).grant) === sha(grant));
  };
  await recheck();
  requireValue(await funding.reserveCutaway(original, supplement) === true);
  requireValue(await funding.verifyReservation(original) === true && await funding.verifyReservation(supplement) === true);
  await recheck();
  return true;
}

// Read-only after fulfillment: purchases and later retirement of either hold
// must not invalidate an already verified private film.
export async function validatePrerenderCutaway({ email, id, job, shotId }, { read = readRecord } = {}) {
  requireValue(job?.id === id && job.prerenderCutaway?.state === 'completed');
  const { grant, marker, shot, seconds } = await binding(job, email, shotId, read);
  const keys = [...policyKeys, 'operationIdentity', 'inputHash'];
  requireValue(shot.status === 'completed' && shot.providerJobId === marker.originalShot.providerJobId
    && matches(shot.recovery, grant, keys) && matches(marker, grant, keys)
    && sha(shot.recovery.originalShot) === grant.originalShotHash && job.shots.filter(s => s.recovery).length === 1
    && sha((await read(grantPath(grant.ownerHash, id)))?.value ?? null) === sha(grant));
  const op = (await read(falRequestPath(grant.operationIdentity)))?.value, video = op?.result?.video;
  requireValue(op?.state === 'completed' && op.identity === grant.operationIdentity && op.inputHash === grant.inputHash
    && op.endpoint === replacementEndpoint(job.manifest) && /^[\w-]{8,100}$/.test(op.requestId || '') && op.requestId !== grant.sourceRequestId
    && video?.url && falMediaUrl(video.url) === shot.output?.url && shot.output.contentType === 'video/mp4'
    && shot.output.durationSeconds === seconds && Number.isSafeInteger(shot.output.sizeBytes) && shot.output.sizeBytes > 0
    && (!video.file_size || video.file_size === shot.output.sizeBytes));
  return grant;
}
