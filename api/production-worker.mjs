import { GARMENT_GRADE } from './_lib/studio-edit-policy.mjs';
import { timingSafeEqual } from 'node:crypto';
import { list as listBlobs } from '@vercel/blob';
import { digest, json, readBody, readRecord, limitAction, userPath } from './_lib/auth.mjs';
import { payments } from './_lib/payments.mjs';
import { falProductionAdapter, SEEDANCE_RECIPE_VERSION, FAL_RECIPE_VERSION } from './_lib/fal-production.mjs';
import { workerSupportsRouting } from './_lib/film-engine-routing.mjs';
import { guideSources } from './_lib/film-visual-references.mjs';
import { productionQueuePath } from './_lib/production-queue.mjs';
import { falReviewedDelivery } from './_lib/fal-reviewed-delivery.mjs';
import { productionAuthorizationDiagnostic } from './_lib/production-authorization-diagnostics.mjs';
import { productionJobPath } from './_lib/film-production.mjs';
import { createFilmVisualReviewService, visualReviewBinding, visualReceiptPath, studioReviewRole, validStudioEditArtifact } from './_lib/film-visual-review.mjs';
import { createStartFrameReviewService } from './_lib/film-start-frame-review.mjs';
import { createVisualGuideReviewService } from './_lib/film-visual-guide-review.mjs';
import { stagedDialogue } from './_lib/film-performance-review.mjs';
import {wordlessContinuityCut} from './_lib/film-continuity-selection.mjs';
import { accessStatusForUser, isOwner } from './_lib/access.mjs';
import { requireFinishedFilmPayment } from './_lib/production-media.mjs';
import { verifySeedanceCanaryGrant } from './_lib/seedance-operator-canary.mjs';
import { authorizeFilmProduction, createFilmPreRenderService, readPreRenderGrant, PRERENDER_FLOW } from './_lib/film-prerender.mjs';
import { createVisualReviewRecovery, createPreclaimVisualReviewResume } from './_lib/film-visual-review-recovery.mjs';
import { createRecordValidationSnapshot } from './_lib/record-validation-snapshot.mjs';
import { createVisualEvidenceRecovery } from './_lib/film-visual-evidence-recovery.mjs';
import { createVisualEditorialRecovery } from './_lib/film-visual-editorial-recovery.mjs';
import { createVisualFinalEditorialRecovery } from './_lib/film-visual-final-editorial-recovery.mjs';
import { createAssembledReviewRecovery } from './_lib/film-assembled-review-recovery.mjs';

function validGuideImage(image) {
  const prefix = 'data:image/jpeg;base64,';
  if (typeof image !== 'string' || !image.startsWith(prefix + '/9j/')) return false;
  const encoded = image.slice(prefix.length), bytes = Buffer.from(encoded, 'base64');
  return bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9 && bytes.toString('base64') === encoded;
}

function guideSourceReady(job, { shotId, sourceShotId }) {
  const plan = job.manifest?.productionPlan, shots = job.manifest?.shots;
  if (job.mode !== 'customer' || job.provider?.model !== 'seedance' || plan?.visualReferenceVersion !== 1
    || !workerSupportsRouting(job.manifest, plan) || !Array.isArray(shots) || !Array.isArray(job.shots)) return false;
  const target = shots.findIndex(s => s.id === shotId), source = shots.findIndex(s => s.id === sourceShotId);
  return source >= 0 && source < target && job.shots[target]?.id === shotId
    && ['submitting', 'processing'].includes(job.shots[target].status)
    && guideSources(shots[target]).some(s => s.shotId === sourceShotId)
    && job.shots[source]?.id === sourceShotId && job.shots[source].status === 'completed' && !!job.shots[source].output
    && job.studioInsert?.shotId !== sourceShotId && job.prerenderCutaway?.shotId !== sourceShotId;
}

// The isolated media worker receives short-lived payment grants, never the
// merchant's QuickBooks credentials. Every grant still runs the live invoice,
// allocation, recorded-reversal, owner, manifest and full-film budget checks.
export function createProductionWorkerHandler({ env = process.env, paymentService = payments,
  adapter = falProductionAdapter, read = readRecord, limiter = limitAction, now = Date.now, delivery = falReviewedDelivery,
  visualReviewFactory = createFilmVisualReviewService,
  visualGuideReviewFactory = createVisualGuideReviewService,
  visualEvidenceRecoveryFactory = createVisualEvidenceRecovery,
  visualEditorialRecoveryFactory = createVisualEditorialRecovery,
  visualFinalEditorialRecoveryFactory = createVisualFinalEditorialRecovery,
  assembledReviewRecoveryFactory = createAssembledReviewRecovery,
  startFrameReviewFactory = createStartFrameReviewService,
  cutawayAuthorizer = async (input, dependencies) => (await import('./_lib/prerender-cutaway.mjs')).authorizePrerenderCutaway(input, dependencies),
  preRenderService = createFilmPreRenderService({ read, now, env }), list = listBlobs } = {}) {
  return async (req, res) => {
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return json(res, 405, { code: 'METHOD_NOT_ALLOWED' }); }
    const secret = env.LINEAGE_WORKER_SECRET, header = req.headers?.authorization;
    if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret)) return json(res, 503, { code: 'WORKER_UNAVAILABLE' });
    if (typeof header !== 'string' || header.length > 128
      || !timingSafeEqual(Buffer.from(digest(header)), Buffer.from(digest(`Bearer ${secret}`))))
      return json(res, 401, { code: 'WORKER_AUTH_REQUIRED' });
    try {
      const body = await readBody(req, 3_500_000);
      // Only a review with additional evidence can use the larger envelope.
      // Existing authorization and normal review requests retain their limit.
      if (JSON.stringify(body).length > 1_500_000
        && !(body?.action === 'review-film-visuals' && body.workerProtocol === 2
          && Array.isArray(body.frames) && body.frames.length <= 10 && (body.frames.length > 4
            || Array.isArray(body.continuityFrames) && body.continuityFrames.length <= 2
              && body.frames.length + body.continuityFrames.length > 4)))
        return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
      if (body?.action === 'authorize-prerender-cutaway') {
        const plan = body.plan;
        const fields = 'alternativeId,email,fingerprint,id,inputHash,leaseToken,manifestHash,maximumCostCents,operationIdentity,originalIdentity,productionId,shotId,sourceIdentity,sourceRequestId';
        if (body.workerProtocol !== 2 || Object.keys(body).sort().join(',') !== 'action,plan,workerProtocol'
          || !plan || typeof plan !== 'object' || Object.keys(plan).sort().join(',') !== fields
          || JSON.stringify(plan).length > 4096 || plan.id !== plan.productionId
          || adapter.model !== 'seedance' || adapter.modelVersion !== SEEDANCE_RECIPE_VERSION) return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        if (!await limiter('production-worker:prerender-cutaway', 30, 60_000)) return json(res, 429, { code: 'WORKER_RATE_LIMITED' });
        if (await cutawayAuthorizer(plan, { read, now, env, adapter }) !== true) return json(res, 409, { code: 'CUTAWAY_AUTH_REQUIRED' });
        return json(res, 200, { allowed: true, requestHash: digest(JSON.stringify(plan)) });
      }
      if (body?.action === 'authorize-assembled-visual-review-recovery') {
        const plan = body.recoveryPlan;
        if (Object.keys(body).sort().join(',') !== 'action,recoveryPlan,workerProtocol' || body.workerProtocol !== 2
          || !plan || typeof plan !== 'object' || Array.isArray(plan)
          || Object.keys(plan).sort().join(',') !== 'email,id,jobHash,manifestHash,priorBindingHash,priorReceiptHash,queueHash'
          || typeof plan.email !== 'string' || plan.email.length > 254 || plan.email !== plan.email.trim().toLowerCase()
          || !/^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(plan.email)
          || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(plan.id || '')
          || ![plan.manifestHash, plan.priorBindingHash, plan.priorReceiptHash, plan.jobHash, plan.queueHash]
            .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)))
          return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        if (!await limiter('production-worker:assembled-visual-review-recovery', 10, 60_000))
          return json(res, 429, { code: 'WORKER_RATE_LIMITED' });
        const reject = () => { throw Object.assign(Error('The stopped assembled-film review requires verification.'), { code: 'VISUAL_REVIEW_AUTH_REQUIRED' }); };
        // Authorization is a read-only check of the exact recovery plan. Only
        // the separately applied operator command may release its queue.
        const snapshot = createRecordValidationSnapshot({ read, listBlobs: list, now });
        const inspect = assembledReviewRecoveryFactory({ read: snapshot.read, listBlobs: snapshot.listBlobs, now, write: reject, authorize: reject });
        if ((await inspect(plan)).status !== 'planned') return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        const ticketPath = productionQueuePath(plan.email, plan.id), jobPath = productionJobPath(plan.email, plan.id);
        const [ticket, job] = await Promise.all([snapshot.read(ticketPath), snapshot.read(jobPath)]);
        const orderId = ticket?.value?.orderId;
        if (ticket?.value?.state !== 'attention' || ticket.value.lease?.expiresAt > now()
          || !/^[a-f0-9]{64}$/.test(orderId || '') || digest(JSON.stringify(ticket.value)) !== plan.queueHash
          || job?.value?.provider?.recipe !== SEEDANCE_RECIPE_VERSION
          || job.value.manifest.productionPlan.version !== 1) return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        const permission = await paymentService.authorizeProduction({ email: plan.email, preparedId: plan.id,
          manifestHash: plan.manifestHash, orderId });
        if (permission?.allowed !== true || permission.environment !== 'production' || permission.manifestHash !== plan.manifestHash
          || !Number.isFinite(Date.parse(permission.expiresAt)) || Date.parse(permission.expiresAt) <= now())
          return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        await snapshot.recheck({ expiresAt: permission.expiresAt });
        return json(res, 200, { ...permission, recoveryRequestHash: digest(JSON.stringify(plan)) });
      }
      if (body?.action === 'authorize-visual-final-editorial-recovery') {
        const plan = body.recoveryPlan;
        if (Object.keys(body).sort().join(',') !== 'action,recoveryPlan,workerProtocol' || body.workerProtocol !== 2
          || !plan || typeof plan !== 'object' || Array.isArray(plan)
          || Object.keys(plan).sort().join(',') !== 'email,id,jobHash,manifestHash,originalAction,priorBindingHash,priorReceiptHash,queueHash,revisedAction'
          || typeof plan.email !== 'string' || plan.email.length > 254 || plan.email !== plan.email.trim().toLowerCase()
          || !/^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(plan.email)
          || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(plan.id || '')
          || ![plan.originalAction, plan.revisedAction].every(value => typeof value === 'string' && value.trim() && value.length <= 1000 && !/[\x00-\x1f\x7f]/.test(value))
          || plan.originalAction === plan.revisedAction
          || ![plan.manifestHash, plan.priorBindingHash, plan.priorReceiptHash, plan.jobHash, plan.queueHash]
            .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)))
          return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        if (!await limiter('production-worker:visual-final-editorial-recovery', 10, 60_000))
          return json(res, 429, { code: 'WORKER_RATE_LIMITED' });
        const reject = () => { throw Object.assign(Error('The stopped final-scene editorial review requires verification.'), { code: 'VISUAL_REVIEW_AUTH_REQUIRED' }); };
        // Authorization is a read-only check of the exact recovery plan. Only
        // the separately applied operator command may release its queue.
        const snapshot = createRecordValidationSnapshot({ read, listBlobs: list, now });
        const inspect = visualFinalEditorialRecoveryFactory({ read: snapshot.read, listBlobs: snapshot.listBlobs, now, write: reject, authorize: reject });
        if ((await inspect(plan)).status !== 'planned') return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        const ticketPath = productionQueuePath(plan.email, plan.id), jobPath = productionJobPath(plan.email, plan.id);
        const [ticket, job] = await Promise.all([snapshot.read(ticketPath), snapshot.read(jobPath)]);
        const orderId = ticket?.value?.orderId;
        if (ticket?.value?.state !== 'attention' || ticket.value.lease?.expiresAt > now()
          || !/^[a-f0-9]{64}$/.test(orderId || '') || digest(JSON.stringify(ticket.value)) !== plan.queueHash
          || job?.value?.provider?.recipe !== SEEDANCE_RECIPE_VERSION
          || job.value.manifest.productionPlan.version !== 1) return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        const permission = await paymentService.authorizeProduction({ email: plan.email, preparedId: plan.id,
          manifestHash: plan.manifestHash, orderId });
        if (permission?.allowed !== true || permission.environment !== 'production' || permission.manifestHash !== plan.manifestHash
          || !Number.isFinite(Date.parse(permission.expiresAt)) || Date.parse(permission.expiresAt) <= now())
          return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        await snapshot.recheck({ expiresAt: permission.expiresAt });
        return json(res, 200, { ...permission, recoveryRequestHash: digest(JSON.stringify(plan)) });
      }
      if (body?.action === 'authorize-visual-editorial-recovery') {
        const plan = body.recoveryPlan;
        if (Object.keys(body).sort().join(',') !== 'action,recoveryPlan,workerProtocol' || body.workerProtocol !== 2
          || !plan || typeof plan !== 'object' || Array.isArray(plan)
          || Object.keys(plan).sort().join(',') !== 'email,id,jobHash,manifestHash,originalAction,priorBindingHash,priorReceiptHash,queueHash,revisedAction'
          || typeof plan.email !== 'string' || plan.email.length > 254 || plan.email !== plan.email.trim().toLowerCase()
          || !/^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(plan.email)
          || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(plan.id || '')
          || ![plan.originalAction, plan.revisedAction].every(value => typeof value === 'string' && value.trim() && value.length <= 1000 && !/[\x00-\x1f\x7f]/.test(value))
          || plan.originalAction === plan.revisedAction
          || ![plan.manifestHash, plan.priorBindingHash, plan.priorReceiptHash, plan.jobHash, plan.queueHash]
            .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)))
          return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        if (!await limiter('production-worker:visual-editorial-recovery', 10, 60_000))
          return json(res, 429, { code: 'WORKER_RATE_LIMITED' });
        const reject = () => { throw Object.assign(Error('The stopped editorial review requires verification.'), { code: 'VISUAL_REVIEW_AUTH_REQUIRED' }); };
        // Authorization is a read-only check of the exact recovery plan. Only
        // the separately applied operator command may release its queue.
        const snapshot = createRecordValidationSnapshot({ read, listBlobs: list, now });
        const inspect = visualEditorialRecoveryFactory({ read: snapshot.read, listBlobs: snapshot.listBlobs, now, write: reject, authorize: reject });
        if ((await inspect(plan)).status !== 'planned') return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        const ticketPath = productionQueuePath(plan.email, plan.id), jobPath = productionJobPath(plan.email, plan.id);
        const [ticket, job] = await Promise.all([snapshot.read(ticketPath), snapshot.read(jobPath)]);
        const orderId = ticket?.value?.orderId;
        if (ticket?.value?.state !== 'attention' || ticket.value.lease?.expiresAt > now()
          || !/^[a-f0-9]{64}$/.test(orderId || '') || digest(JSON.stringify(ticket.value)) !== plan.queueHash
          || job?.value?.provider?.recipe !== SEEDANCE_RECIPE_VERSION
          || job.value.manifest.productionPlan.version !== 1) return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        const permission = await paymentService.authorizeProduction({ email: plan.email, preparedId: plan.id,
          manifestHash: plan.manifestHash, orderId });
        if (permission?.allowed !== true || permission.environment !== 'production' || permission.manifestHash !== plan.manifestHash
          || !Number.isFinite(Date.parse(permission.expiresAt)) || Date.parse(permission.expiresAt) <= now())
          return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        await snapshot.recheck({ expiresAt: permission.expiresAt });
        return json(res, 200, { ...permission, recoveryRequestHash: digest(JSON.stringify(plan)) });
      }
      if (body?.action === 'authorize-visual-evidence-recovery') {
        const plan = body.recoveryPlan;
        if (Object.keys(body).sort().join(',') !== 'action,recoveryPlan,workerProtocol' || body.workerProtocol !== 2
          || !plan || typeof plan !== 'object' || Array.isArray(plan)
          || Object.keys(plan).sort().join(',') !== 'email,id,jobHash,manifestHash,priorBindingHash,priorReceiptHash,queueHash'
          || typeof plan.email !== 'string' || plan.email.length > 254 || plan.email !== plan.email.trim().toLowerCase()
          || !/^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(plan.email)
          || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(plan.id || '')
          || ![plan.manifestHash, plan.priorBindingHash, plan.priorReceiptHash, plan.jobHash, plan.queueHash]
            .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)))
          return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        if (!await limiter('production-worker:visual-evidence-recovery', 10, 60_000))
          return json(res, 429, { code: 'WORKER_RATE_LIMITED' });
        const reject = () => { throw Object.assign(Error('The stopped evidence review requires verification.'), { code: 'VISUAL_REVIEW_AUTH_REQUIRED' }); };
        // Authorization is a read-only check of the exact recovery plan. Only
        // the separately applied operator command may release its queue.
        const snapshot = createRecordValidationSnapshot({ read, listBlobs: list, now });
        const inspect = visualEvidenceRecoveryFactory({ read: snapshot.read, now, write: reject, authorize: reject });
        if ((await inspect(plan)).status !== 'planned') return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        const ticketPath = productionQueuePath(plan.email, plan.id), jobPath = productionJobPath(plan.email, plan.id);
        const [ticket, job] = await Promise.all([snapshot.read(ticketPath), snapshot.read(jobPath)]);
        const orderId = ticket?.value?.orderId;
        if (ticket?.value?.state !== 'attention' || ticket.value.lease?.expiresAt > now()
          || !/^[a-f0-9]{64}$/.test(orderId || '') || digest(JSON.stringify(ticket.value)) !== plan.queueHash
          || job?.value?.provider?.recipe !== SEEDANCE_RECIPE_VERSION
          || job.value.manifest.productionPlan.version !== 1) return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        const permission = await paymentService.authorizeProduction({ email: plan.email, preparedId: plan.id,
          manifestHash: plan.manifestHash, orderId });
        if (permission?.allowed !== true || permission.environment !== 'production' || permission.manifestHash !== plan.manifestHash
          || !Number.isFinite(Date.parse(permission.expiresAt)) || Date.parse(permission.expiresAt) <= now())
          return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        await snapshot.recheck({ expiresAt: permission.expiresAt });
        return json(res, 200, { ...permission, recoveryRequestHash: digest(JSON.stringify(plan)) });
      }
      if (body?.action === 'authorize-visual-review-preclaim-resume') {
        const plan = body.resumePlan;
        if (Object.keys(body).sort().join(',') !== 'action,resumePlan,workerProtocol' || body.workerProtocol !== 2
          || !plan || typeof plan !== 'object' || Array.isArray(plan)
          || Object.keys(plan).sort().join(',') !== 'email,id,jobHash,manifestHash,queueHash,recoveryGrantHash'
          || typeof plan.email !== 'string' || plan.email.length > 254 || plan.email !== plan.email.trim().toLowerCase()
          || !/^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(plan.email)
          || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(plan.id || '')
          || ![plan.manifestHash, plan.recoveryGrantHash, plan.jobHash, plan.queueHash]
            .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)))
          return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        if (!await limiter('production-worker:visual-review-preclaim-resume', 10, 60_000))
          return json(res, 429, { code: 'WORKER_RATE_LIMITED' });
        const reject = () => { throw Object.assign(Error('The stopped review requires verification.'), { code: 'VISUAL_REVIEW_AUTH_REQUIRED' }); };
        // The inspection remains read-only even if the exact paused record is
        // replayed. Only the separate reviewed operator command may resume it.
        const snapshot = createRecordValidationSnapshot({ read, listBlobs: list, now });
        const inspect = createPreclaimVisualReviewResume({ read: snapshot.read, listBlobs: snapshot.listBlobs,
          now, write: reject, authorize: reject });
        if ((await inspect(plan)).status !== 'planned') return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        const ticketPath = productionQueuePath(plan.email, plan.id), jobPath = productionJobPath(plan.email, plan.id);
        const [ticket, job] = await Promise.all([snapshot.read(ticketPath), snapshot.read(jobPath)]);
        const orderId = ticket?.value?.orderId;
        if (ticket?.value?.state !== 'attention' || ticket.value.lease?.expiresAt > now()
          || !/^[a-f0-9]{64}$/.test(orderId || '') || digest(JSON.stringify(ticket.value)) !== plan.queueHash
          || job?.value?.provider?.recipe !== SEEDANCE_RECIPE_VERSION
          || job.value.manifest.productionPlan.version !== 1) return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        const permission = await paymentService.authorizeProduction({ email: plan.email, preparedId: plan.id,
          manifestHash: plan.manifestHash, orderId });
        if (permission?.allowed !== true
          || permission.environment !== 'production' || permission.manifestHash !== plan.manifestHash
          || !Number.isFinite(Date.parse(permission.expiresAt)) || Date.parse(permission.expiresAt) <= now())
          return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        // Re-read the exact complete evidence set in bounded parallel. The
        // original plan validation still owns every rule; unchanged records
        // and claim-list pages preserve its result without another graph walk.
        await snapshot.recheck({ expiresAt: permission.expiresAt });
        return json(res, 200, { ...permission, recoveryRequestHash: digest(JSON.stringify(plan)) });
      }
      if (body?.action === 'authorize-visual-review-recovery') {
        const plan = body.recoveryPlan, keys = plan && typeof plan === 'object' && !Array.isArray(plan)
          ? Object.keys(plan).sort().join(',') : '';
        if (Object.keys(body).sort().join(',') !== 'action,recoveryPlan,workerProtocol' || body.workerProtocol !== 2
          || !['bindingHash,email,id,manifestHash,receiptHash,shots',
            'bindingHash,email,id,manifestHash,receiptHash,shots,textCorrections'].includes(keys)
          || typeof plan.email !== 'string' || plan.email.length > 254 || plan.email !== plan.email.trim().toLowerCase()
          || !/^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(plan.email)
          || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(plan.id || '')
          || ![plan.manifestHash, plan.bindingHash, plan.receiptHash].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
          || !Array.isArray(plan.shots) || plan.shots.length < 1 || plan.shots.length > 200
          || plan.shots.some(shot => !shot || Object.keys(shot).sort().join(',') !== 'outputHash,shotId'
            || !/^shot-\d{3}$/.test(shot.shotId || '') || !/^[a-f0-9]{64}$/.test(shot.outputHash || ''))
          || new Set(plan.shots.map(shot => shot.shotId)).size !== plan.shots.length
          || JSON.stringify(plan).length > 64_000)
          return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        if (!await limiter('production-worker:visual-review-recovery', 10, 60_000))
          return json(res, 429, { code: 'WORKER_RATE_LIMITED' });
        const reject = () => { throw Object.assign(Error('The saved visual recovery requires verification.'), { code: 'VISUAL_REVIEW_AUTH_REQUIRED' }); };
        // This narrow authorization checks an attention ticket without leasing,
        // resuming or mutating it. Ordinary production still requires its lease.
        const inspect = createVisualReviewRecovery({ read, now, write: reject, authorize: reject });
        const planned = await inspect(plan);
        if (planned.status !== 'planned') return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        const ticketPath = productionQueuePath(plan.email, plan.id), jobPath = productionJobPath(plan.email, plan.id);
        const [ticket, job] = await Promise.all([read(ticketPath), read(jobPath)]);
        const orderId = ticket?.value?.orderId;
        if (ticket?.value?.state !== 'attention' || ticket.value.lease?.expiresAt > now()
          || !/^[a-f0-9]{64}$/.test(orderId || '') || job?.value?.provider?.recipe !== SEEDANCE_RECIPE_VERSION
          || job.value.manifest.productionPlan.version !== 1) return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        const permission = await paymentService.authorizeProduction({ email: plan.email, preparedId: plan.id,
          manifestHash: plan.manifestHash, orderId });
        const checked = await inspect(plan), latest = (await read(ticketPath))?.value;
        if (checked.status !== 'planned' || latest?.orderId !== orderId || latest.state !== 'attention'
          || latest.lease?.expiresAt > now() || permission?.allowed !== true || permission.environment !== 'production'
          || permission.manifestHash !== plan.manifestHash || !Number.isFinite(Date.parse(permission.expiresAt))
          || Date.parse(permission.expiresAt) <= now()) return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        return json(res, 200, { ...permission, recoveryRequestHash: digest(JSON.stringify(plan)) });
      }
      if (['review-film-visuals', 'review-start-frame', 'review-visual-guide'].includes(body?.action)) {
        const startFrame = body.action === 'review-start-frame';
        const guide = body.action === 'review-visual-guide', rendering = startFrame || guide;
        const protocol = body.workerProtocol === 2;
        const assembled = Object.hasOwn(body, 'assembledArtifact');
        const edited = Object.hasOwn(body, 'studioEditArtifact');
        const selection = Object.hasOwn(body,'continuitySelection');
        const history = Object.hasOwn(body,'continuityFrames');
        if (history && (rendering || !protocol || !Array.isArray(body.continuityFrames)
          || ![1,2].includes(body.continuityFrames.length))) return json(res,400,{code:'WORKER_REQUEST_INVALID'});
        const keys = Object.keys(body).filter(key => key !== 'workerProtocol' && key !== 'continuityFrames').sort().join(',');
        if ('workerProtocol' in body && !protocol) return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        if (keys !== (guide ? 'action,email,image,manifestHash,preparedId,shotId,sourceShotId' : startFrame
          ? 'action,email,manifestHash,preparedId,referenceIdentity,shotId'
          : selection ? 'action,continuitySelection,email,frames,manifestHash,preparedId,shotId'
            : assembled ? 'action,assembledArtifact,email,frames,manifestHash,preparedId,shotId'
            : edited ? 'action,email,frames,manifestHash,preparedId,shotId,studioEditArtifact' : 'action,email,frames,manifestHash,preparedId,shotId')
          || typeof body.email !== 'string' || body.email !== body.email.toLowerCase().trim() || body.email.length > 254
          || !/^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(body.email)
          || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body.preparedId || '')
          || !/^[a-f0-9]{64}$/.test(body.manifestHash || '') || !/^shot-\d{3}$/.test(body.shotId || '')
          || (guide ? !protocol || typeof body.preparedId !== 'string' || typeof body.manifestHash !== 'string'
              || typeof body.shotId !== 'string' || typeof body.sourceShotId !== 'string'
              || !/^shot-\d{3}$/.test(body.sourceShotId) || !validGuideImage(body.image)
            : startFrame ? !/^[a-f0-9]{64}$/.test(body.referenceIdentity || '')
            : !Array.isArray(body.frames) || body.frames.length < 3 || body.frames.length > 10))
          return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        if (assembled && (!protocol || startFrame || !body.assembledArtifact || Array.isArray(body.assembledArtifact)
          || Object.keys(body.assembledArtifact).sort().join(',') !== 'durationSeconds,sha256,sizeBytes'
          || !/^[a-f0-9]{64}$/.test(body.assembledArtifact.sha256 || '')
          || !Number.isSafeInteger(body.assembledArtifact.sizeBytes) || body.assembledArtifact.sizeBytes < 16
          || body.assembledArtifact.sizeBytes > 250 * 1024 * 1024
          || !Number.isFinite(body.assembledArtifact.durationSeconds) || body.assembledArtifact.durationSeconds <= 0
          || body.assembledArtifact.durationSeconds > 600)) return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        const path = productionJobPath(body.email, body.preparedId), job = (await read(path))?.value;
        if (history && (job?.mode !== 'customer' || job.manifest?.productionPlan?.shotContinuityVersion !== 1))
          return json(res,400,{code:'WORKER_REQUEST_INVALID'});
        if (selection && (!protocol || body.continuitySelection !== true || startFrame || edited || assembled
          || job?.mode !== 'customer' || job.studioReviewEdit || !wordlessContinuityCut(job,job.manifest?.shots?.find(s=>s.id===body.shotId))
          || body.frames.length < 9)) return json(res,400,{code:'WORKER_REQUEST_INVALID'});
        if (!rendering && (edited !== Boolean(studioReviewRole(job, body.shotId)) || edited
          && (!protocol || assembled || !validStudioEditArtifact(body.studioEditArtifact, job?.studioReviewEdit))))
          return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        const assembledTarget = job?.assembledVisualReviewRecovery?.policy === 'assembled-ending-review-v6'
          && job.assembledVisualReviewRecovery.shotId === body.shotId;
        if (!rendering && assembled !== assembledTarget) return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        if (!rendering && body.frames.length > 4
          && (!protocol || !(stagedDialogue(job?.manifest,job?.manifest?.shots?.find(shot=>shot.id===body.shotId))
            || selection || job?.studioInsert?.shotId === body.shotId
            || job?.studioReviewEdit?.policy === GARMENT_GRADE && job.studioReviewEdit.shotId === body.shotId
            || job?.visualEditorialRecovery?.policy === 'visual-editorial-recovery-v4'
            || job?.visualEvidenceRecovery?.policy === 'expanded-visual-evidence-v3'
              && job.visualEvidenceRecovery.shotId === body.shotId)))
          return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        let paymentPermission = null, pinnedLease = null, pinnedGrant = null, pinnedReviewClaim = null, preRenderReview = false;
        let selectionBindingHash;
        const authorize = async () => {
          const current = (await read(path))?.value, actor = (await read(userPath(body.email)))?.value;
          if (!current || current.id !== body.preparedId || current.ownerHash !== digest(body.email) || current.manifestHash !== body.manifestHash
            || digest(JSON.stringify(current.manifest)) !== body.manifestHash
            || (rendering ? !['processing', 'uncertain'].includes(current.status) : current.status !== 'awaiting-assembly')
            || current.manifest?.visualContinuity?.version !== 1 || current.provider?.id !== 'fal'
            || !(current.provider.model === 'kling' && current.provider.recipe === FAL_RECIPE_VERSION
              || protocol && !startFrame && current.provider.model === 'seedance' && current.provider.recipe === SEEDANCE_RECIPE_VERSION
              && current.manifest.productionPlan?.provider === 'seedance' && current.manifest.productionPlan.version === 1)
            || digest(JSON.stringify(current.shots)) !== digest(JSON.stringify(job?.shots))
            || digest(JSON.stringify(current.studioReviewEdit || null)) !== digest(JSON.stringify(job.studioReviewEdit || null))
            || digest(JSON.stringify(current.studioInsert || null)) !== digest(JSON.stringify(job.studioInsert || null))
            || digest(JSON.stringify(current.provider)) !== digest(JSON.stringify(job.provider)) || current.mode !== job.mode
            || digest(JSON.stringify(current.authorization || null)) !== digest(JSON.stringify(job.authorization || null))
            || accessStatusForUser(actor) !== 'approved' || actor.email !== body.email || actor.mustChangePassword) return false;
          if (guide && !guideSourceReady(current, body)) return false;
          if (startFrame && (current.manifest.productionPlan?.characterBindingVersion !== 3
            || !['submitting', 'queued', 'processing', 'uncertain'].includes(current.shots.find(s => s.id === body.shotId)?.status))) return false;
          if (rendering && (!(current.lease?.expiresAt > now()) || typeof current.lease.token !== 'string' || !current.lease.token)) return false;
          const preRenderTicket = current.mode === 'customer' ? (await read(productionQueuePath(body.email, body.preparedId)))?.value : null;
          const preRendering = preRenderTicket?.authorizationKind === PRERENDER_FLOW;
          if ((selection || job.studioReviewEdit || job.studioInsert) && !preRendering) return false;
          if (preRendering) {
            try {
              if (selection) {
                const pending=preRenderTicket.continuitySelection;
                if (preRenderTicket.continuitySelectionChecked!==true || pending?.shotId!==body.shotId
                  || !/^[a-f0-9]{64}$/.test(pending.bindingHash || '') || selectionBindingHash && pending.bindingHash!==selectionBindingHash) return false;
                selectionBindingHash=pending.bindingHash;
                const active=(await read(`production/prerenders/${current.ownerHash}/active.json`))?.value;
                if(active?.ownerHash!==current.ownerHash || active.preparedId!==current.id || active.manifestHash!==current.manifestHash
                  || await read(`payments/orders/${preRenderTicket.orderId}.json`)) return false;
              }
              const grant = await readPreRenderGrant({ email: body.email, id: body.preparedId, job: current, read });
              const hash = digest(JSON.stringify(grant));
              if (!grant || grant.id !== preRenderTicket.preRenderGrantId || current.authorization?.environment !== 'production'
                || current.authorization.manifestHash !== body.manifestHash || current.authorization.budgetCents !== grant.maximumCostCents
                || current.authorization.quoteReference !== grant.quoteReference || pinnedGrant && pinnedGrant !== hash) return false;
              pinnedGrant = hash;
            } catch { return false; }
          } else {
            try { await requireFinishedFilmPayment({ job: current, email: body.email, actor, read, now }); }
            catch { return false; }
          }
          if (current.mode === 'operator-test') {
            const grant = (await read(`production/operator-canaries/${current.ownerHash}/${current.id}/grant.json`))?.value;
            const lease = startFrame ? { ...current.lease, manifestHash: current.manifestHash }
              : (await read(`production/operator-canaries/${current.ownerHash}/${current.id}/finishing-lease.json`))?.value;
            const grantHash = digest(JSON.stringify(grant || null));
            const bindingVersion = current.manifest.productionPlan?.characterBindingVersion;
            // The fixed fictional manifest was verified above. Version 2 adds
            // one separately priced view per character; historical grants keep
            // their original two-reference ceiling and cannot fund this plan.
            const boundedCanary = bindingVersion === 3
              ? current.manifestHash === '601d70f77e912b17cd1f76ee1522f6c42109f693d09b352b524284e6dd6c270f'
                && grant?.characterBindingVersion === 3 && grant.maximumCostCents === 450 && grant.maximumReferenceRequests === 7
              : bindingVersion === 2
              ? current.manifestHash === '242696e7d84c765468f5e33717b32480326da65488f0d7ff8573b2938ad70358'
                && grant?.characterBindingVersion === 2 && grant.maximumCostCents === 360 && grant.maximumReferenceRequests === 4
              : [undefined, 1].includes(bindingVersion) && grant?.maximumCostCents === 300 && grant.maximumReferenceRequests === 2;
            const validKling = current.provider.model === 'kling' && current.provider.recipe === FAL_RECIPE_VERSION
              && grant?.version === 1 && grant.kind === 'fictional-kling-quality-canary-v1'
              && grant.ownerHash === current.ownerHash && grant.preparedId === current.id
              && grant.manifestHash === body.manifestHash && grant.recipe === current.provider.recipe
              && grant.fictionalOnly === true && grant.funding === 'existing-merchant-provider-credit'
              && boundedCanary && grant.maximumVideoRequests === 3 && Date.parse(grant.expiresAt) > now();
            let validSeedance = false;
            if (protocol && !startFrame && current.provider.model === 'seedance' && current.provider.recipe === SEEDANCE_RECIPE_VERSION) {
              try {
                verifySeedanceCanaryGrant(grant, { email: body.email, ownerHash: current.ownerHash, id: current.id, now: now() });
                validSeedance = current.authorization?.environment === 'production'
                  && current.authorization.manifestHash === body.manifestHash
                  && current.authorization.quoteReference === grant.quoteReference
                  && current.authorization.budgetCents === grant.maximumCostCents;
                const claim = (await read(`production/operator-canaries/${current.ownerHash}/${current.id}/visual-review-claims/${digest(body.shotId)}.json`))?.value;
                const inputHash = digest(JSON.stringify({ email: body.email, preparedId: body.preparedId,
                  manifestHash: body.manifestHash, shotId: body.shotId, frames: body.frames }));
                const claimHash = digest(JSON.stringify(claim || null));
                validSeedance = validSeedance && claim?.version === 1 && claim.state === 'claimed'
                  && claim.ownerHash === current.ownerHash && claim.preparedId === current.id
                  && claim.manifestHash === body.manifestHash && claim.shotId === body.shotId && claim.inputHash === inputHash
                  && typeof claim.token === 'string' && claim.token.length > 0
                  && Number.isFinite(Date.parse(claim.claimedAt)) && Date.parse(claim.claimedAt) <= now()
                  && Date.parse(claim.claimedAt) >= Date.parse(grant.approvedAt)
                  && (!pinnedReviewClaim || pinnedReviewClaim === claimHash);
                if (validSeedance) pinnedReviewClaim = claimHash;
              } catch { /* A different or expanded studio allowance cannot authorize inference. */ }
            }
            const valid = isOwner(actor) && (validKling || validSeedance)
              && typeof lease?.token === 'string' && lease.token.length > 0
              && lease.manifestHash === body.manifestHash && lease.expiresAt > now()
              && (!pinnedLease || lease.token === pinnedLease) && (!pinnedGrant || pinnedGrant === grantHash)
              && (!startFrame || current.authorization?.manifestHash === body.manifestHash
                && current.authorization.quoteReference === grant.quoteReference && current.authorization.budgetCents === grant.maximumCostCents);
            if (valid) { pinnedLease = lease.token; pinnedGrant = grantHash; }
            return valid;
          }
          const ticket = (await read(productionQueuePath(body.email, body.preparedId)))?.value;
          if (ticket?.state !== 'pending' || ticket.email !== body.email || ticket.manifestHash !== body.manifestHash
            || ticket.id !== body.preparedId || !(ticket.lease?.expiresAt > now())
            || typeof ticket.lease.token !== 'string' || !ticket.lease.token
            || pinnedLease && pinnedLease !== digest(`${ticket.orderId}:${ticket.lease.token}:${rendering ? current.lease.token : ''}`)) return false;
          pinnedLease = digest(`${ticket.orderId}:${ticket.lease.token}:${rendering ? current.lease.token : ''}`);
          if (preRendering || !paymentPermission || Date.parse(paymentPermission.expiresAt) - now() <= 5000) {
            // Recovery and immutable-claim reads follow this authorization.
            // Obtain a little usable time; never stretch the payment proof's
            // own expiry or loop indefinitely when fresh checks consume it.
            let usable = false;
            for (let attempt = 0; attempt < 2; attempt++) {
              const permission = await authorizeFilmProduction({ email: body.email, preparedId: body.preparedId,
                manifestHash: body.manifestHash, orderId: ticket.orderId }, { paymentService, preRenderService, read, spending: false });
              if (permission?.allowed !== true || permission.environment !== 'production' || permission.manifestHash !== body.manifestHash
                || !Number.isFinite(Date.parse(permission.expiresAt)) || Date.parse(permission.expiresAt) <= now()) return false;
              const freshTicket = (await read(productionQueuePath(body.email, body.preparedId)))?.value;
              if (freshTicket?.state !== 'pending' || freshTicket.email !== body.email || freshTicket.id !== body.preparedId
                || freshTicket.manifestHash !== body.manifestHash || freshTicket.orderId !== ticket.orderId
                || freshTicket.lease?.token !== ticket.lease.token || !(freshTicket.lease.expiresAt > now())) return false;
              if (Date.parse(permission.expiresAt) - now() <= 5000) continue;
              paymentPermission = permission; usable = true; break;
            }
            if (!usable) return false;
          }
          if (guide && (!(current.lease.expiresAt > now()) || !(ticket.lease.expiresAt > now()))) return false;
          preRenderReview = preRendering;
          return true;
        };
        if (!await authorize()) return json(res, 409, { code: 'VISUAL_REVIEW_AUTH_REQUIRED' });
        if (job.mode === 'operator-test' && job.provider.model === 'seedance') {
            const { bindingHash } = visualReviewBinding(job, body.shotId, body.frames, body.assembledArtifact);
          const previous = await read(visualReceiptPath(job.ownerHash, job.id, bindingHash));
          // One attempt per exact shot. An uncertain or rate-limited response
          // consumes this canary's review allowance; it never permits a retry.
          if (previous && previous.value?.state !== 'reviewed') return json(res, 409, { code: 'VISUAL_REVIEW_UNCERTAIN' });
        }
        if (!await limiter(`production-worker:visual-review:${body.preparedId}`, 240, 60_000)) return json(res, 429, { code: 'WORKER_RATE_LIMITED' });
        if (guide) {
          const review = visualGuideReviewFactory({ read, key: () => env.OPENAI_API_KEY, authorize, now });
          return json(res, 200, await review({ email: body.email, id: body.preparedId, job, manifestHash: body.manifestHash,
            shotId: body.shotId, sourceShotId: body.sourceShotId, image: body.image }));
        }
        const review = (startFrame ? startFrameReviewFactory : visualReviewFactory)({ read, key: () => env.OPENAI_API_KEY, authorize, now });
        return json(res, 200, await review(startFrame
          ? { email: body.email, productionId: body.preparedId, manifestHash: body.manifestHash, shotId: body.shotId, referenceIdentity: body.referenceIdentity }
          : { email: body.email, id: body.preparedId, job, shotId: body.shotId, frames: body.frames,
            ...(history ? {continuityFrames:body.continuityFrames} : {}),
            ...(selection ? {continuitySelection:true,selectionBindingHash} : {}),
            ...(preRenderReview ? { preRenderReview: true } : {}), ...(edited ? { studioEditArtifact: body.studioEditArtifact } : {}),
            ...(assembled ? { assembledArtifact: body.assembledArtifact } : {}) }));
      }
      if (body?.action === 'authorize-failed-shot-recovery')
        return json(res, 410, { code: 'LEGACY_GENERATION_RETIRED' });
      if (body?.action === 'deliver-reviewed-film') {
        if (Object.keys(body).some(key => !['action', 'artifactSha256', 'orderId', 'previousArtifactSha256', 'model'].includes(key))
          || !/^[a-f0-9]{64}$/.test(body.orderId || '') || !/^[a-f0-9]{64}$/.test(body.artifactSha256 || '')
          || ('model' in body && !['seedance', 'wan'].includes(body.model))
          || ('previousArtifactSha256' in body && !/^[a-f0-9]{64}$/.test(body.previousArtifactSha256 || '')))
          return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
        if (!await limiter('production-worker:delivery', 10, 60_000)) return json(res, 429, { code: 'WORKER_RATE_LIMITED' });
        return json(res, 200, await delivery.deliver({ orderId: body.orderId, artifactSha256: body.artifactSha256,
          ...('model' in body ? { model: body.model } : {}),
          ...('previousArtifactSha256' in body ? { previousArtifactSha256: body.previousArtifactSha256 } : {}) }));
      }
      const originalFields = ['originalShotId','ticketLeaseToken'];
      const continuation = body && originalFields.some(field => Object.hasOwn(body, field));
      if (continuation && (!/^shot-\d{3}$/.test(body.originalShotId || '') || typeof body.ticketLeaseToken !== 'string'
        || !body.ticketLeaseToken || body.ticketLeaseToken.length > 128)) return json(res,400,{code:'WORKER_REQUEST_INVALID'});
      if (!body || !['email,manifestHash,model,orderId,preparedId,recipe,workerProtocol',
        'email,manifestHash,model,orderId,partialCorrectionVersion,preparedId,recipe,workerProtocol',
        'email,manifestHash,model,orderId,partialCorrectionRetryVersion,partialCorrectionVersion,preparedId,recipe,workerProtocol',
        'email,manifestHash,model,narrationSuccessorVersion,orderId,partialCorrectionRetryVersion,partialCorrectionVersion,preparedId,recipe,workerProtocol',
        'email,manifestHash,model,narrationSuccessorVersion,orderId,partialCorrectionRetryVersion,partialCorrectionVersion,preparedId,recipe,sceneContextSuccessorVersion,workerProtocol',
        'email,engineRoutingVersion,manifestHash,model,narrationSuccessorVersion,orderId,partialCorrectionRetryVersion,partialCorrectionVersion,preparedId,recipe,sceneContextSuccessorVersion,workerProtocol',
        'email,engineRoutingVersion,manifestHash,model,narrationSuccessorVersion,orderId,partialCorrectionRetryVersion,partialCorrectionVersion,preparedId,recipe,sceneContextSuccessorVersion,sceneSeparationVersion,workerProtocol',
        'email,engineRoutingVersion,manifestHash,model,narrationSuccessorVersion,orderId,partialCorrectionRetryVersion,partialCorrectionVersion,preparedId,recipe,sceneContextSuccessorVersion,sceneSeparationVersion,shotContinuityVersion,workerProtocol',
        'email,engineRoutingVersion,manifestHash,model,narrationSuccessorVersion,orderId,partialCorrectionRetryVersion,partialCorrectionVersion,preparedId,recipe,sceneContextSuccessorVersion,sceneSeparationVersion,shotContinuityVersion,visualReferenceVersion,workerProtocol',
        'email,engineRoutingVersion,manifestHash,model,narrationSuccessorVersion,orderId,partialCorrectionRetryVersion,partialCorrectionVersion,performanceContinuityVersion,preparedId,recipe,sceneContextSuccessorVersion,sceneSeparationVersion,shotContinuityVersion,visualReferenceVersion,workerProtocol'].includes(Object.keys(body).filter(field => !originalFields.includes(field)).sort().join(','))
        || ('engineRoutingVersion' in body && body.engineRoutingVersion !== 1)
        || ('sceneSeparationVersion' in body && body.sceneSeparationVersion !== 1)
        || ('shotContinuityVersion' in body && body.shotContinuityVersion !== 1)
        || ('performanceContinuityVersion' in body && body.performanceContinuityVersion !== 1)
        || ('visualReferenceVersion' in body && body.visualReferenceVersion !== 1)
        || ('partialCorrectionVersion' in body && body.partialCorrectionVersion !== 1)
        || ('partialCorrectionRetryVersion' in body && body.partialCorrectionRetryVersion !== 1)
        || ('narrationSuccessorVersion' in body && body.narrationSuccessorVersion !== 1)
        || ('sceneContextSuccessorVersion' in body && body.sceneContextSuccessorVersion !== 1)
        || body.workerProtocol !== 2 || body.model !== 'seedance' || body.recipe !== SEEDANCE_RECIPE_VERSION
        || body.model !== adapter.model || body.recipe !== adapter.modelVersion || !adapter.available
        || typeof body.email !== 'string' || body.email !== body.email.toLowerCase().trim()
        || !/^[a-f0-9]{64}$/.test(body.orderId || '') || !/^[a-f0-9]{64}$/.test(body.manifestHash || ''))
        return json(res, 400, { code: 'WORKER_REQUEST_INVALID' });
      const ticket = (await read(productionQueuePath(body.email, body.preparedId)))?.value;
      if (ticket?.state !== 'pending' || ticket.email !== body.email || ticket.id !== body.preparedId
        || ticket.orderId !== body.orderId || ticket.manifestHash !== body.manifestHash || !(ticket.lease?.expiresAt > now())
        || (continuation && (ticket.authorizationKind !== PRERENDER_FLOW || ticket.lease.token !== body.ticketLeaseToken)))
        return json(res, 409, { code: 'WORKER_QUEUE_REQUIRED' });
      const job = (await read(productionJobPath(body.email, body.preparedId)))?.value;
      if (!workerSupportsRouting(job?.manifest, body))
        return json(res, 409, { code: 'WORKER_ENGINE_ROUTING_REQUIRED' });
      if (job?.partialCorrection && body.partialCorrectionVersion !== 1)
        return json(res, 409, { code: 'WORKER_PARTIAL_CORRECTION_REQUIRED' });
      if (job?.partialCorrectionRetry && body.partialCorrectionRetryVersion !== 1)
        return json(res, 409, { code: 'WORKER_PARTIAL_RETRY_REQUIRED' });
      if (job?.narrationSuccessor && body.narrationSuccessorVersion !== 1)
        return json(res, 409, { code: 'WORKER_NARRATION_SUCCESSOR_REQUIRED' });
      if (job?.contextSuccessor && body.sceneContextSuccessorVersion !== 1)
        return json(res, 409, { code: 'WORKER_CONTEXT_SUCCESSOR_REQUIRED' });
      if (job?.id !== body.preparedId || job.ownerHash !== digest(body.email) || job.manifestHash !== body.manifestHash
        || !job.manifest || digest(JSON.stringify(job.manifest)) !== job.manifestHash
        || job.manifest.productionPlan?.provider !== 'seedance' || job.manifest.productionPlan.version !== 1
        || job.provider?.id !== 'fal' || job.provider.model !== body.model || job.provider.recipe !== body.recipe)
        return json(res, 409, { code: 'WORKER_MODEL_MISMATCH' });
      if (!await limiter('production-worker:authorize', 120, 60_000)) return json(res, 429, { code: 'WORKER_RATE_LIMITED' });
      const { email, preparedId, manifestHash, orderId } = body;
      return json(res, 200, await authorizeFilmProduction({ email, preparedId, manifestHash, orderId,
        ...(continuation ? { originalShotId:body.originalShotId, ticketLeaseToken:body.ticketLeaseToken } : {}) }, { paymentService, preRenderService, read }));
    } catch (error) {
      if (['VISUAL_REVIEW_UNCERTAIN', 'VISUAL_REVIEW_REQUIRED', 'VISUAL_REVIEW_INVALID', 'VISUAL_REVIEW_AUTH_REQUIRED', 'VISUAL_REVIEW_UNAVAILABLE', 'VISUAL_REVIEW_RATE_LIMITED'].includes(error?.code))
        return json(res, error.code === 'VISUAL_REVIEW_RATE_LIMITED' ? 429 : error.code === 'VISUAL_REVIEW_UNAVAILABLE' ? 503 : 409, { code: error.code });
      console.warn('PRODUCTION_AUTHORIZATION_UNAVAILABLE', productionAuthorizationDiagnostic(error));
      return json(res, 503, { code: 'PRODUCTION_AUTHORIZATION_UNAVAILABLE' });
    }
  };
}
export default createProductionWorkerHandler();
