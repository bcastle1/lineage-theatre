import { randomUUID } from "node:crypto";
import { list } from "@vercel/blob";
import { digest, readRecord, writeRecord, userPath } from "./auth.mjs";
import { accessStatusForUser } from "./access.mjs";
import { filmProduction, productionJobPath, FilmProductionError, requireOpenProduction, RETIRED_TEST_MESSAGE } from "./film-production.mjs";
import { payments } from "./payments.mjs";
import { createProductionProgress } from "./production-progress.mjs";
import { heartbeatSupports } from "./worker-models.mjs";
import { falRecipeVersion } from "./fal-production.mjs";
import { finishingFailure, sanitizeFinishingFailure, storedFinishingFailure } from "./film-finishing-diagnostics.mjs";
import { validateStoredProductionMedia, requireFinishedFilmPayment } from "./production-media.mjs";
import { preRenderPresentation, readPreRenderGrant, PRERENDER_FLOW } from "./film-prerender.mjs";
import { pendingPolicyOriginal, remainingInsertShot } from "./prerender-originals.mjs";
import { stagedFilm } from "./film-performance-review.mjs";

const prefix = "production/queue/";
const automaticPrefix = "production/automatic-starts/";
const HEX = /^[a-f0-9]{64}$/;
const conflict = error => error?.status === 412 || /precondition|already exists|etag|if.?match/i.test(`${error?.name} ${error?.message}`);
export function productionQueuePath(email, id) {
  // Reuse the film service's owner/reference validation.
  productionJobPath(email, id);
  return `${prefix}${digest(email)}/${id}.json`;
}
const blocked = () => new FilmProductionError("Film production is not available yet. Your saved plan is unchanged.", 503, "PRODUCTION_UNAVAILABLE");
function approved(actor, email = actor?.email) {
  if (!actor || actor.mustChangePassword || accessStatusForUser(actor) !== "approved"
    || typeof actor.email !== "string" || actor.email !== actor.email.toLowerCase().trim() || actor.email !== email)
    throw new FilmProductionError("Sign in with an approved account to produce this film.", 403, "PRODUCTION_ACCESS_REQUIRED");
  return actor;
}

export function preRenderRecoveryActive(job, ticket) {
  return job?.status === 'failed' && ticket?.state === 'pending' && ticket.authorizationKind === PRERENDER_FLOW
    && ticket.id === job.id && ticket.manifestHash === job.manifestHash
    && (job.shots.some(shot => shot.status === 'failed') || job.prerenderCutaway?.state === 'completed');
}

// A queue ticket stays pending while shots are rendering. Only the confirmed
// progress stage can tell the customer that production is still waiting to start.
export function productionQueueMessage({ progress, ticket, automaticPending = false, health, model = "seedance", recipe = falRecipeVersion(model), now = Date.now() }) {
  if (progress?.stage !== "queued") return {};
  if (ticket?.authorizationKind === PRERENDER_FLOW) return { message: "Your film is queued for creation. Payment will open after the finished film passes verification." };
  if (automaticPending) return {
    message: "Your paid film is scheduled. The studio is saving its place in the production queue and will retry automatically. You do not need to pay again.",
  };
  const checkedAt = typeof health?.checkedAt === "string" ? Date.parse(health.checkedAt) : NaN;
  const workerReady = health?.version === 1 && heartbeatSupports(health, model, recipe) && health.deliveryChecksVersion === 1
    && Number.isFinite(checkedAt) && checkedAt <= now && now - checkedAt <= 180_000;
  return { workerReady, message: !workerReady
    ? "Your film is queued. The studio is waiting for the production worker to confirm it is available. Your payment is saved; you do not need to pay again."
    : ticket?.lastResult === "RETRYABLE_FAILURE"
      ? "Your film is queued while the studio retries a required production check. Your payment is saved; you do not need to pay again."
      : "Your film is queued. The studio will start rendering automatically after confirming your payment and saved film plan." };
}

// Queue entries contain references only; screenplay and media remain in the
// owner's private records. A worker restarts from these entries after a crash.
export function createProductionQueue({ read = readRecord, write = writeRecord, listBlobs = list,
  film = filmProduction, paymentService = payments, now = Date.now, uuid = randomUUID,
  setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, authorizeCutaway,
  findSelectionFailure = async (input, deps) => (await import('./studio-review-edit.mjs')).findStudioReviewFailure(input, deps) } = {}) {
  const progress = createProductionProgress({ read, write, now });
  async function currentAccount(email) {
    return approved((await read(userPath(email)))?.value, email);
  }
  async function enqueue({ actor, id, orderId }) {
    approved(actor);
    if (!/^[a-f0-9]{64}$/.test(orderId || "")) throw blocked();
    const path = productionQueuePath(actor.email, id);
    await currentAccount(actor.email);
    const job = await film.getPrepared({ email: actor.email, id });
    requireOpenProduction(job);
    const old = await read(path);
    if (old) {
      if (old.value.email !== actor.email || old.value.id !== id || old.value.orderId !== orderId || old.value.manifestHash !== job.manifestHash)
        throw new FilmProductionError("This film already has a different production request.", 409, "PRODUCTION_CONFLICT");
      if (old.value.state === "attention" && job.status !== "failed" && storedFinishingFailure(job)?.state !== "attention") {
        if (film.readiness().available !== true) throw blocked();
        const grant = await paymentService.authorizeProduction({ email: actor.email, orderId, manifestHash: job.manifestHash, preparedId: id });
        if (grant?.allowed !== true || grant.manifestHash !== job.manifestHash) throw blocked();
        await currentAccount(actor.email);
        const { lease, ...value } = old.value;
        try { await write(path, { ...value, state: "pending", attempts: 0, nextAttemptAt: now(), lastResult: "RESUMED", lastFailure: null }, old.etag); }
        catch (error) { if (!conflict(error)) throw error; }
      }
      return status({ email: actor.email, id });
    }
    if (film.readiness().available !== true) throw blocked();
    const grant = await paymentService.authorizeProduction({ email: actor.email, orderId, manifestHash: job.manifestHash, preparedId: id });
    if (grant?.allowed !== true || grant.manifestHash !== job.manifestHash) throw blocked();
    // Account access may change while payment and provider budgets are checked.
    await currentAccount(actor.email);
    const value = { version: 1, email: actor.email, id, orderId, manifestHash: job.manifestHash,
      state: "pending", attempts: 0, nextAttemptAt: now(), createdAt: new Date(now()).toISOString() };
    try { await write(path, value); }
    catch (error) {
      if (!conflict(error)) {
        // An acknowledged durable write can still lose its response.
        const saved = await read(path);
        if (!saved || saved.value.orderId !== orderId || saved.value.manifestHash !== job.manifestHash) throw error;
      }
      return enqueue({ actor, id, orderId });
    }
    return status({ email: actor.email, id });
  }
  // Payment confirmation must make a durable queue entry before slow live
  // refund scans and provider pricing. This method accepts only the exact
  // captured, production QuickBooks order with saved consent; runTicket still
  // obtains fresh payment/reversal/account/provider authorization before spend.
  async function enqueueAutomatic({ actor, id, orderId }) {
    approved(actor);
    if (!HEX.test(orderId || "")) throw blocked();
    const path = productionQueuePath(actor.email, id);
    await currentAccount(actor.email);
    const job = await film.getPrepared({ email: actor.email, id });
    requireOpenProduction(job);
    const order = (await read(`payments/orders/${orderId}.json`))?.value;
    const paidAt = typeof order?.capturedAt === "string" ? Date.parse(order.capturedAt) : NaN;
    const consentAt = typeof order?.productionConsentAt === "string" ? Date.parse(order.productionConsentAt) : NaN;
    if (order?.id !== orderId || order.version !== 1 || order.provider !== "quickbooks"
      || order.checkoutMethod !== "quickbooks-hosted-invoice" || order.status !== "captured"
      || order.sandbox === true || order.merchantBinding?.environment !== "production"
      || order.confirmationSource !== "quickbooks-accounting" || order.productionConsent !== true
      || !Number.isFinite(paidAt) || paidAt > now() || !Number.isFinite(consentAt) || consentAt > now()
      || order.customerEmail !== actor.email || order.preparedId !== id || order.filmId !== job.filmId
      || order.manifestHash !== job.manifestHash || job.id !== id || job.mode !== "customer" || job.status === "failed"
      || job.ownerHash !== digest(actor.email) || !job.manifest || digest(JSON.stringify(job.manifest)) !== job.manifestHash
      || (order.refundedCents ?? 0) !== 0 || order.refundOperation
      || order.refunds && (!Array.isArray(order.refunds) || order.refunds.length > 0)) throw blocked();
    const old = await read(path);
    if (old) {
      if (old.value.email !== actor.email || old.value.id !== id || old.value.orderId !== orderId
        || old.value.manifestHash !== job.manifestHash)
        throw new FilmProductionError("This film already has a different production request.", 409, "PRODUCTION_CONFLICT");
      return status({ email: actor.email, id, orderId });
    }
    await currentAccount(actor.email);
    const value = { version: 1, email: actor.email, id, orderId, manifestHash: job.manifestHash,
      state: "pending", attempts: 0, nextAttemptAt: now(), createdAt: new Date(now()).toISOString() };
    try { await write(path, value); }
    catch (error) {
      const saved = await read(path);
      if (!saved || saved.value.email !== actor.email || saved.value.id !== id || saved.value.orderId !== orderId
        || saved.value.manifestHash !== job.manifestHash) {
        if (!conflict(error)) throw error;
        throw new FilmProductionError("The production queue could not confirm this request. Check the saved film status.", 503, "PRODUCTION_QUEUE_UNCONFIRMED");
      }
    }
    return status({ email: actor.email, id, orderId });
  }
  async function status({ email, id, orderId }) {
    const job = await film.status({ email, id });
    const saved = await film.getPrepared({ email, id });
    if (saved.ownerTestRetirement) return { ...job, status: "retired", preparationOnly: false,
      mediaReady: false, needsAttention: false, issues: [], message: RETIRED_TEST_MESSAGE };
    const ticket = await read(productionQueuePath(email, id));
    const validTicket = ticket?.value.email === email && ticket.value.id === id && ticket.value.manifestHash === job.manifestHash ? ticket.value : null;
    const reference = HEX.test(orderId || "") ? orderId : HEX.test(validTicket?.orderId || "") ? validTicket.orderId : null;
    const automatic = reference ? (await read(`${automaticPrefix}${reference}.json`))?.value : null;
    const validAutomatic = automatic?.version === 1 && automatic.id === reference && automatic.email === email
      && automatic.preparedId === id && automatic.manifestHash === job.manifestHash
      && ["pending", "queued"].includes(automatic.state) ? automatic : null;
    const automaticPending = !validTicket && saved.status === "prepared" && validAutomatic?.state === "pending";
    const queued = validTicket || (automaticPending ? { state: "pending" } : null);
    // The polling endpoint must use the same delivery gates as the library.
    // A completed renderer alone neither proves a valid private film nor paid
    // playback access; conversely, a verified delivered film must not stay at 90%.
    let mediaReady = false;
    if (saved.status === "completed") {
      try {
        const actor = await currentAccount(email);
        validateStoredProductionMedia(saved, email);
        await requireFinishedFilmPayment({ job: saved, email, actor, read, now });
        mediaReady = true;
      } catch { /* Keep playback unavailable while its saved evidence needs review. */ }
    }
    const preRender = await preRenderPresentation({ email, id, job: saved, read, now });
    const needsAttention = !mediaReady && (validTicket?.state === "attention" || saved.status === "completed" && !preRender?.artifactReady
      || storedFinishingFailure(saved)?.state === "attention");
    const recovering = Boolean(preRender && preRenderRecoveryActive(saved, validTicket));
    const snapshot = await progress.snapshot({ job: recovering ? { ...saved, status: 'processing' } : saved,
      email, queue: queued, mediaReady: mediaReady || preRender?.artifactReady === true, needsAttention, studioFunded: Boolean(preRender) });
    const health = snapshot.stage === "queued" && !automaticPending ? (await read("production/worker-health.json"))?.value : undefined;
    const queueMessage = productionQueueMessage({ progress: snapshot, ticket: validTicket, automaticPending, health,
      model: saved.provider?.model || saved.manifest?.productionPlan?.provider, recipe: saved.provider?.recipe, now: now() });
    return { ...job, mediaReady, progress: snapshot, ...(preRender || {}),
      ...(recovering ? { status: 'processing', preparationOnly: false } : {}),
      ...(mediaReady ? { status: "completed", preparationOnly: false } : {}),
      ...(job.status === "prepared" && ["creating", "finishing"].includes(snapshot.stage) ? { status: "processing", preparationOnly: false } : {}),
      ...(snapshot.stage === "attention" ? { needsAttention: true } : {}),
      ...(snapshot.stage === "queued" ? { status: "queued", preparationOnly: false } : {}),
      ...queueMessage,
      ...(needsAttention ? { needsAttention: true, message: "Production needs administrator attention. Your payment and saved plan remain recorded." } : {}) };
  }
  async function claim(path) {
    const old = await read(path), value = old?.value;
    if (!value || value.version !== 1 || value.nextAttemptAt > now() || value.lease?.expiresAt > now()) return null;
    // Older workers stopped polling every sibling when one cut failed. Inspect
    // each such ticket once as part of the existing paginated queue pass.
    const inspectStopped = value.state === 'attention' && value.authorizationKind === PRERENDER_FLOW
      && !value.siblingRecoveryChecked && !value.lastFailure && ['REVIEW_REQUIRED', 'PROVIDER_FAILED'].includes(value.lastResult);
    const inspectStudioHold = value.state === 'attention' && value.authorizationKind === PRERENDER_FLOW
      && !value.studioEditChecked && value.lastFailure?.stage === 'visual-review' && value.lastFailure.reason === 'VISUAL_CONTINUITY_MISMATCH';
    const inspectSelection = value.state === 'attention' && value.authorizationKind === PRERENDER_FLOW
      && !value.continuitySelectionChecked && value.lastFailure?.stage === 'visual-review' && value.lastFailure.reason === 'VISUAL_CONTINUITY_MISMATCH';
    const inspectOriginals = value.state === 'attention' && value.authorizationKind === PRERENDER_FLOW
      && !value.originalRecoveryChecked && !value.lastFailure && value.lastResult === 'PRERENDER_SHOT_FAILED';
    const inspectGrade = value.state === 'attention' && value.authorizationKind === PRERENDER_FLOW
      && value.continuitySelectionChecked && !value.garmentGradeRegistrationHash && HEX.test(value.continuitySelection?.bindingHash)
      && value.lastFailure?.stage === 'visual-review' && value.lastFailure.reason === 'VISUAL_CONTINUITY_MISMATCH';
    if (value.state !== 'pending' && !inspectStopped && !inspectStudioHold && !inspectOriginals && !inspectSelection && !inspectGrade) return null;
    if (path !== productionQueuePath(value.email, value.id) || !/^[a-f0-9]{64}$/.test(value.orderId || "") || !/^[a-f0-9]{64}$/.test(value.manifestHash || "")) throw blocked();
    let registrationHash;
    if (inspectGrade) {
      const { garmentGradeRegistrationPath } = await import('./studio-garment-grade.mjs');
      const registration = (await read(garmentGradeRegistrationPath({ ownerHash:digest(value.email), id:value.id })))?.value;
      if (registration) registrationHash = digest(JSON.stringify(registration));
      else if (!inspectStudioHold) return null;
    }
    if (inspectStopped || inspectOriginals) {
      const job = await film.getPrepared({ email: value.email, id: value.id });
      if (job.status !== 'failed' || job.manifestHash !== value.manifestHash || !job.shots.some(shot => shot.status === 'failed')
        || (inspectOriginals && !pendingPolicyOriginal(job) && !remainingInsertShot(job))) {
        try { await write(path, { ...value, ...(inspectOriginals ? { originalRecoveryChecked:true } : { siblingRecoveryChecked:true }) }, old.etag); }
        catch (error) { if (!conflict(error)) throw error; }
        return null;
      }
    }
    let selection;
    if (inspectSelection) {
      const job = await film.getPrepared({ email:value.email, id:value.id });
      if (stagedFilm(job.manifest) && job.mode === 'customer' && !job.studioReviewEdit && job.status === 'awaiting-assembly'
        && job.ownerHash === digest(value.email) && job.manifestHash === value.manifestHash) {
        const proof = await findSelectionFailure({ email:value.email, id:value.id, job }, { read, listBlobs });
        if (proof?.passed === false && proof.manifestHash === job.manifestHash && HEX.test(proof.bindingHash)
          && job.manifest.shots.some(shot => shot.id === proof.shotId)) selection = { shotId:proof.shotId, bindingHash:proof.bindingHash };
      }
      if (!selection && !inspectStudioHold) {
        try { await write(path, { ...value, continuitySelectionChecked:true }, old.etag); }
        catch (error) { if (!conflict(error)) throw error; }
        return null;
      }
    }
    const token = uuid();
    // Assembly is local CPU work. Expired claims never publish a completion.
    const next = { ...value, ...(inspectStopped ? { state: 'pending', siblingRecoveryChecked: true } : {}),
      ...(registrationHash ? { state:'pending', garmentGradeRegistrationHash:registrationHash } : {}),
      ...(inspectSelection ? { continuitySelectionChecked:true, ...(selection ? {state:'pending',continuitySelection:selection} : {}) } : {}),
      ...(inspectOriginals ? { state: 'pending', originalRecoveryChecked: true } : {}),
      ...(inspectStudioHold ? { state: 'pending', studioEditChecked: true } : {}),
      attempts: value.attempts + 1, lease: { token, expiresAt: now() + 30 * 60_000 } };
    try { await write(path, next, old.etag); }
    catch (error) { if (!conflict(error)) throw error; return null; }
    const saved = await read(path);
    return saved?.value.lease?.token === token ? { path, token, value: saved.value } : null;
  }
  async function owns(ticket) {
    const saved = await read(ticket.path);
    return saved?.value.lease?.token === ticket.token && saved.value.lease.expiresAt > now();
  }
  async function renew(ticket) {
    const saved = await read(ticket.path);
    if (saved?.value.lease?.token !== ticket.token || saved.value.lease.expiresAt <= now()) return false;
    try {
      await write(ticket.path, { ...saved.value, lease: { token: ticket.token, expiresAt: now() + 30 * 60_000 } }, saved.etag);
      return true;
    } catch (error) { if (!conflict(error)) throw error; return false; }
  }
  async function finish(ticket, state, code, failure, studioEditChecked) {
    const saved = await read(ticket.path);
    if (saved?.value.lease?.token !== ticket.token || saved.value.lease.expiresAt <= now()) return false;
    const { lease, ...rest } = saved.value;
    const next = { ...rest, state, attempts: code === "PROGRESS" ? 0 : rest.attempts, updatedAt: new Date(now()).toISOString(),
      nextAttemptAt: now() + (code === "PROGRESS" ? 5000 : Math.min(300_000, 5000 * 2 ** Math.min(rest.attempts, 6))),
      // Fixed codes only: never persist provider responses, signed URLs or errors.
      lastResult: code, lastFailure: sanitizeFinishingFailure(failure),
      ...(studioEditChecked ? { studioEditChecked: true } : {}) };
    try { await write(ticket.path, next, saved.etag); return true; }
    catch (error) { if (!conflict(error)) throw error; return false; }
  }
  async function runTicket(path, { assemble } = {}) {
    const ticket = await claim(path);
    if (!ticket) return { state: "skipped" };
    let renewal = Promise.resolve(), finishingStage = null, finishingManifestHash = null;
    let studioEditChecked = false;
    const input = { email: ticket.value.email, id: ticket.value.id };
    const timer = setIntervalImpl(() => (renewal = renewal.then(() => renew(ticket)).catch(() => false)), 30_000);
    timer?.unref?.();
    const finishTicket = async (state, code, failure) => { clearIntervalImpl(timer); await renewal; return finish(ticket, state, code, failure, studioEditChecked); };
    async function currentStudioGrant(job) {
      if (ticket.value.authorizationKind !== PRERENDER_FLOW || !await owns(ticket)) return false;
      const grant = await readPreRenderGrant({ ...input, job, read });
      if (!grant || grant.id !== ticket.value.preRenderGrantId || grant.orderId !== ticket.value.orderId) return false;
      await currentAccount(input.email);
      const lock = (await read(`production/prerenders/${job.ownerHash}/active.json`))?.value;
      return lock?.ownerHash === job.ownerHash && lock.preparedId === job.id && lock.manifestHash === job.manifestHash
        && !(await read(`payments/orders/${grant.orderId}.json`))?.value;
    }
    async function scheduleEdit(job, proof) {
      if (job.studioReviewEdit || !await currentStudioGrant(job)) return null;
      const updated = await film.scheduleStudioReviewEdit({ ...input, manifestHash: job.manifestHash, proof, listBlobs, stillOwned: () => owns(ticket) });
      studioEditChecked = true;
      return updated;
    }
    async function recoverFailedFilm(job, actor) {
      if (ticket.value.authorizationKind !== PRERENDER_FLOW) {
        await finishTicket('attention', 'PROVIDER_FAILED'); return { state: 'attention' };
      }
      const grant = await readPreRenderGrant({ ...input, job, read });
      if (!grant || grant.id !== ticket.value.preRenderGrantId || grant.orderId !== ticket.value.orderId) throw blocked();
      const recoveryInput = { ...input, manifestHash: job.manifestHash, stillOwned: () => owns(ticket),
        authorizeReplacement: async proposal => {
          const request = { ...proposal, ...input, manifestHash: job.manifestHash, leaseToken: ticket.token };
          if (authorizeCutaway) return authorizeCutaway(request);
          const { authorizePrerenderCutaway } = await import('./prerender-cutaway.mjs');
          return authorizePrerenderCutaway(request, { read, write, now });
        } };
      // Persist the rejection before spending and start the alternative in the
      // same leased pass. Accepted siblings continue rendering independently.
      let recovery, recoveryError;
      try {
        recovery = await film.advancePreRenderCutaway(recoveryInput);
        if (recovery === 'planned') recovery = await film.advancePreRenderCutaway(recoveryInput);
      } catch (error) { recoveryError = error; }
      let current = await film.getPrepared(input), siblings = 'settled';
      if (current.status === 'failed') {
        siblings = await film.collectSubmittedSiblings(recoveryInput);
        current = await film.getPrepared(input);
      }
      let original, insert, insertError;
      if (remainingInsertShot(current)) {
        try { insert = await film.bindStudioInsert({ ...recoveryInput, ticketLeaseToken:ticket.token }); }
        catch (error) { insertError = error; }
        current = await film.getPrepared(input);
      }
      if (pendingPolicyOriginal(current)) {
        original = await film.advanceUnsubmittedOriginal({ ...recoveryInput, actor, authorizationReference:grant.orderId, ticketLeaseToken:ticket.token });
        current = await film.getPrepared(input);
      }
      const resumed = current.status !== 'failed';
      const progressing = resumed || ['busy', 'progress'].includes(original) || ['busy', 'progress'].includes(insert)
        || ['busy', 'planned', 'processing'].includes(recovery) || ['busy', 'progress', 'uncertain'].includes(siblings);
      if (!progressing && (recoveryError || insertError)) throw recoveryError || insertError;
      if (progressing || (recovery === 'uncertain' && ticket.value.attempts < 10)) {
        await finishTicket('pending', !resumed && (recovery === 'uncertain' || siblings === 'uncertain') ? 'UNCERTAIN' : 'PROGRESS');
        return { state: 'pending' };
      }
      await finishTicket('attention', 'PRERENDER_SHOT_FAILED');
      return { state: 'attention' };
    }
    try {
      const actor = await currentAccount(ticket.value.email);
      let job = await film.getPrepared(input);
      if (job.manifestHash !== ticket.value.manifestHash) throw new FilmProductionError("The saved production plan changed.", 409, "PRODUCTION_CONFLICT");
      if (job.status === "completed") { await finishTicket("completed", "COMPLETED"); return { state: "completed" }; }
      if (job.status === 'failed') return await recoverFailedFilm(job, actor);
      const held = storedFinishingFailure(job);
      let continuitySelectionShotId;
      if (held?.state === "attention") {
        const { garmentGradeRegistrationHash, continuitySelection } = ticket.value;
        let updated;
        if (held.stage === 'visual-review' && held.reason === 'VISUAL_CONTINUITY_MISMATCH') {
          if (!garmentGradeRegistrationHash) updated = await scheduleEdit(job);
          else if (!job.studioReviewEdit && continuitySelection && await currentStudioGrant(job)) {
            const registeredGrade = { registrationHash:garmentGradeRegistrationHash, shotId:continuitySelection.shotId,
              priorBindingHash:continuitySelection.bindingHash };
            updated = await film.scheduleStudioReviewEdit({ ...input, manifestHash:job.manifestHash, registeredGrade,
              stillOwned:() => currentStudioGrant(job) });
          }
        }
        if (updated) job = updated;
        else if (!garmentGradeRegistrationHash && held.stage === 'visual-review' && held.reason === 'VISUAL_CONTINUITY_MISMATCH' && !job.studioReviewEdit
          && stagedFilm(job.manifest) && ticket.value.continuitySelection?.shotId && await currentStudioGrant(job)) {
          continuitySelectionShotId = ticket.value.continuitySelection.shotId;
        } else { await finishTicket("attention", "REVIEW_REQUIRED", held); return { state: "attention" }; }
      }
      if (job.status === "awaiting-assembly") {
        finishingManifestHash = job.manifestHash;
        finishingStage = 'assembly';
        if (typeof assemble !== "function") throw blocked();
        const artifact = await assemble({ ...input, job, stillOwned: () => owns(ticket),
          ...(stagedFilm(job.manifest) && await currentStudioGrant(job) ? { reviewRemainingOriginals:true, continuitySelectionShotId } : {}),
          onReviewedMismatch: proof => scheduleEdit(job, proof) });
        if (!await owns(ticket)) return { state: "skipped" };
        finishingStage = 'stored-verification';
        await film.acceptAssembly({ ...input, manifestHash: job.manifestHash, artifact, stillOwned: () => owns(ticket) });
        finishingStage = null;
      } else {
        await film.advance({ ...input, actor, authorizationReference: ticket.value.orderId,
          ...(job.manifest?.productionPlan?.visualReferenceVersion===1 ? {stillOwned:()=>owns(ticket)} : {}) });
      }
      const result = await film.getPrepared(input);
      if (result.status === 'failed') return await recoverFailedFilm(result, actor);
      const uncertain = result.status === "uncertain";
      const state = result.status === "completed" ? "completed" : uncertain && ticket.value.attempts >= 10 ? "attention" : "pending";
      await finishTicket(state, state === "completed" ? "COMPLETED" : state === "attention" ? "REVIEW_REQUIRED" : uncertain ? "UNCERTAIN" : "PROGRESS");
      return { state };
    } catch (error) {
      const retryable = error instanceof FilmProductionError
        && ["PRODUCTION_UNAVAILABLE", "PRODUCTION_GRANT_EXPIRED", "ASSEMBLY_CLAIM_EXPIRED"].includes(error.code);
      const failure = finishingFailure(error, finishingStage);
      const visualReviewRequired = ["VISUAL_CONTINUITY_MISMATCH", "VISUAL_EVIDENCE_INSUFFICIENT", "VISUAL_REVIEW_REQUIRED", "VISUAL_REVIEW_UNCERTAIN",
        "VISUAL_REVIEW_INVALID", "VISUAL_REVIEW_AUTH_REQUIRED"];
      // A mismatch or an unknown, already-claimed model response needs review.
      // Only pre-claim unavailability and confirmed retryable rejection use the
      // existing bounded backoff; a paused claim must never invite a new call.
      const needsReview = (error instanceof FilmProductionError && !retryable) || error?.code==='FILM_SPEECH_REVIEW_REQUIRED'
        || visualReviewRequired.includes(error?.code) || visualReviewRequired.includes(failure?.reason) || ticket.value.attempts >= 10;
      if (failure) console.warn("FILM_FINISHING_FAILED", failure);
      if (failure && finishingManifestHash) {
        if (!await owns(ticket)) return { state: "skipped" };
        try { await film.recordFinishingFailure({ ...input, manifestHash: finishingManifestHash,
          failure, needsAttention: needsReview, stillOwned: () => owns(ticket) }); }
        catch { console.warn("FILM_FINISHING_FAILURE_NOT_RECORDED"); }
        const current = await film.getPrepared(input);
        if (current.manifestHash === finishingManifestHash && current.status === "completed") {
          await finishTicket("completed", "COMPLETED"); return { state: "completed" };
        }
      }
      await finishTicket(needsReview ? "attention" : "pending", needsReview ? "REVIEW_REQUIRED" : "RETRYABLE_FAILURE", failure);
      return { state: needsReview ? "attention" : "pending" };
    } finally { clearIntervalImpl(timer); await renewal; }
  }
  async function runBatch({ cursor, limit = 20, assemble } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Worker batch size must be 1–100.");
    const page = await listBlobs({ prefix, cursor, limit });
    const counts = { completed: 0, pending: 0, attention: 0, skipped: 0 };
    for (const blob of page.blobs) {
      try { counts[(await runTicket(blob.pathname, { assemble })).state]++; }
      catch { counts.attention++; }
    }
    return { ...counts, cursor: page.hasMore ? page.cursor : undefined };
  }
  return { enqueue, enqueueAutomatic, status, runTicket, runBatch };
}

export const productionQueue = createProductionQueue();
