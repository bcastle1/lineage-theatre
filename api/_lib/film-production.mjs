import { createHash, randomUUID } from "node:crypto";
import { digest, readRecord, writeRecord, userPath } from "./auth.mjs";
import { isOwner } from "./access.mjs";
import { prepareStory, requireCinematicProject } from "./story.mjs";
import { sceneTimings } from "./scene-timing.mjs";
import { CURRENT_TRAILER_SCORE } from './trailer-score.mjs';
import { verifiedMediaProfile } from "./media-profile.mjs";
import { createProductionProgress, productionTimingProfile } from "./production-progress.mjs";
import { falProductionAdapter, falAdapterForSavedProvider } from "./fal-production.mjs";
import { cutawayIdFor } from "./fal-policy-cutaway.mjs";
import { falRequestPath } from "./fal-client.mjs";
import { releaseCompletedFilm } from "./fal-funding.mjs";
import { pendingPolicyOriginal, remainingInsertShot } from "./prerender-originals.mjs";
import { heartbeatSupports } from "./worker-models.mjs";
import { referencesReady } from "./film-visual-references.mjs";
import { isUnwrittenOutline, outlineMessage } from "./screenplay-readiness.mjs";
import { planKlingShots, planSeedanceShots, savedSeedancePlanningOptions } from "./kling-film-plan.mjs";
import { savedKlingPlanningOptions, klingCharacterBindingVersion } from "./kling-character-binding.mjs";
import { bindProductionPhotos, ProductionPhotoError } from "./production-photo-reference.mjs";
import { sanitizeFinishingFailure, storedFinishingFailure } from "./film-finishing-diagnostics.mjs";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_MANIFEST_BYTES = 1_500_000;
export const FILM_PREPARATION_CONSENT = "Save this screenplay, cast, and production plan privately in Lineage Theatre with administrator access.";
export const MAGICLIGHT_GAPS = Object.freeze([
  "Account API entitlement and documented authentication",
  "Supported clip submission, upload, status, output and request lookup",
  "Verified account quality tiers, clip limits and exact job costs",
  "Character reference, voice, music and continuity capabilities",
  "Durable media assembly worker and private playable output verification",
]);

export class FilmProductionError extends Error {
  constructor(message, status = 400, code = "INVALID_PRODUCTION_REQUEST") { super(message); this.status = status; this.code = code; }
}
export const RETIRED_TEST_MESSAGE = "Production for this test order was retired. Its payment history is saved.";
export function requireOpenProduction(job) {
  if (job.ownerTestRetirement)
    throw new FilmProductionError(RETIRED_TEST_MESSAGE, 409, "PRODUCTION_RETIRED");
}
const unavailable = () => new FilmProductionError("Film production is not available yet. You can continue preparing your screenplay.", 503, "PRODUCTION_UNAVAILABLE");
const authorizationRequired = () => new FilmProductionError("Production authorization needs confirmation before this film can begin.", 409, "PRODUCTION_AUTHORIZATION_REQUIRED");
const authorizationExpired = () => new FilmProductionError("Production authorization expired before submission. The studio will refresh it automatically.", 409, "PRODUCTION_GRANT_EXPIRED");
const invalid = message => { throw new FilmProductionError(message); };
const clone = value => structuredClone(value);
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function owner(email) {
  if (typeof email !== "string" || email.length > 254 || !/^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(email)) invalid("Sign in to prepare this film.");
  return email.toLowerCase();
}
function reference(id) { if (typeof id !== "string" || !UUID.test(id)) invalid("Choose a valid production reference."); return id; }
function key(value) { if (typeof value !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(value)) invalid("Begin a new production preparation request."); return value; }
function textField(value, label, max = 20_000) {
  if (typeof value !== "string" || value.length > max) invalid(`${label} is missing or too long.`);
  return value;
}
function select(value, fields) { return Object.fromEntries(fields.map(field => [field, value?.[field]])); }
function conflict(error) { return error?.status === 412 || /precondition|already exists|etag|if.?match/i.test(`${error?.name} ${error?.message}`); }
export const productionJobPath = (email, id) => `production/jobs/${digest(owner(email))}/${reference(id)}.json`;

function savedText(value, label) {
  return value === undefined ? "" : textField(value, label, MAX_MANIFEST_BYTES);
}
function savedList(value, label, maximum, minimum = 0) {
  const list = value === undefined ? [] : value;
  if (!Array.isArray(list) || list.length < minimum || list.length > maximum)
    invalid(`${label} must contain ${minimum} to ${maximum} entries.`);
  return list;
}
function savedRows(value, label, maximum, fields, minimum = 0) {
  return savedList(value, label, maximum, minimum).map((row, index) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) invalid(`${label} entry ${index + 1} is invalid.`);
    return Object.fromEntries(fields.map(field => [field, field.endsWith("Ids")
      ? savedList(row[field], `${label} entry ${index + 1} references`, field === "sourceIds" ? 201 : 200).map(id => textField(id, "A film reference", 2000))
      : savedText(row[field], `${label} entry ${index + 1} ${field}`)]));
  });
}

// App timing targets, not a claim about a provider's supported clip lengths.
// The immutable manifest keeps evidence hashes, not uploaded family source files.
export function buildFilmManifest(project) {
  if (!project || typeof project !== "object" || Array.isArray(project)) invalid("Choose a saved film before preparing pricing.");
  reference(project.id);
  const title = textField(project.title, "The film title", 200).trim();
  if (!title) invalid("Add a title before preparing your film.");
  if (!Number.isSafeInteger(project.duration) || project.duration < 15 || project.duration > 600) invalid("Choose a film length between 15 and 600 seconds.");
  const { family } = prepareStory({ project });
  // Pricing saves the customer's current film, including edited or older drafts.
  // AI-generation rules (evidence coverage, cast, themes and dramatization) are
  // not prerequisites for a price. Keep supplied content unchanged and enforce
  // only storage/shape limits here; the provider validates its production inputs.
  const screenplay = {
    logline: savedText(project.logline, "The film summary"),
    selectedThemes: savedRows(project.selectedThemes, "Film themes", 3, ["title", "plot", "climax", "reason"]),
    characters: savedRows(project.characters, "Film cast", 16, ["id", "name", "role", "description", "basis", "sourceIds"]),
    assumptions: savedRows(project.assumptions, "Film notes", 40, ["id", "description", "reason"]),
    scenes: savedRows(project.scenes, "Film scenes", 30, ["title", "narration", "visual", "sourceIds", "characterIds", "dialogue", "dramatization"], 1),
  };
  // Keep legacy manifest bytes identical when no photo was explicitly selected.
  // Client-supplied checksums or private paths are never accepted as bindings.
  screenplay.characters.forEach((character, index) => {
    const sourceId = project.characters[index].referencePhotoId;
    if (sourceId === undefined || sourceId === "") return;
    if (!UUID.test(sourceId) || !character.sourceIds.includes(sourceId)
      || !family.sources.some(source => source.id === sourceId && ["image/jpeg", "image/png", "image/webp"].includes(source.type)))
      invalid("Choose a photo from this film's sources and link it to the character before preparing production.");
    character.referencePhotoId = sourceId;
  });
  const safeScreenplay = clone(screenplay);
  if (Buffer.byteLength(JSON.stringify(safeScreenplay)) > MAX_MANIFEST_BYTES) invalid("This screenplay is too large for a single production plan.");
  const timings = sceneTimings(safeScreenplay.scenes,project.duration);
  const shots = safeScreenplay.scenes.map((scene, index) => {
    const shot = { id: `shot-${String(index + 1).padStart(3, "0")}`, sceneIndex: index, ...timings[index], ...scene,
      continuity: { characterIds: [...scene.characterIds], referenceStatus: "requires-verification", precedingShotId: index ? `shot-${String(index).padStart(3, "0")}` : null } };
    return shot;
  });
  const sources = family.sources.map(source => ({ id: source.id, name: source.name, type: source.type, evidenceHash: hash({ text: source.text, note: source.note }), hasReadableText: Boolean(source.text.trim() || source.note.trim()) }));
  const manifest = {
    version: 1, filmId: project.id, title, ancestor: family.ancestor, era: family.era,
    style: project.style === "Documentary" ? "Documentary" : "Cinematic", factuality: family.factuality,
    targetDurationSeconds: project.duration, qualityPreference: "highest", qualityVerified: false,
    screenplay: safeScreenplay, shots, sources, narrativeEvidenceHash: hash(family.script),
    sound: { musicRequested: project.music === true, narration: "requires-voice-and-timing-verification", dialogue: "requires-voice-and-timing-verification", captions: "derive-from-reviewed-spoken-script" },
    continuity: safeScreenplay.characters.map(c => ({ characterId: c.id, appearance: c.description, sourceIds: [...c.sourceIds], referenceStatus: "requires-verification", voiceStatus: "requires-verification" })),
    review: { screenplay: "required", characterReferences: "required", audioAndTiming: "required", shotDurations: "requires-capability-verification" },
  };
  return { manifest, manifestHash: hash(manifest) };
}

// There is deliberately no guessed URL or environment-flag escape hatch.
export const unavailableMagicLightAdapter = Object.freeze({
  id: "magiclight", environment: "unavailable", available: false,
  evidence: Object.freeze({ apiVerified: false, qualityVerified: false, commercialTermsVerified: false, reconciliationVerified: false }),
  gaps: MAGICLIGHT_GAPS,
});
function checkAdapter(adapter) {
  if (!["magiclight", "fal"].includes(adapter?.id) || adapter.available !== true || !["production", "sandbox"].includes(adapter.environment)
    || !["apiVerified", "qualityVerified", "commercialTermsVerified", "reconciliationVerified"].every(k => adapter.evidence?.[k] === true)
    || !["quote", "submitShot", "reconcileShot", "pollShot", "validateManifest"].every(k => typeof adapter[k] === "function")) throw unavailable();
}

// Exact hostnames must come from a verified server adapter, never request data.
function validateProviderMedia(output, allowedHosts, contentTypes) {
  let url;
  try { url = new URL(output?.url); } catch { throw new FilmProductionError("Film output needs verification.", 502, "OUTPUT_UNVERIFIED"); }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || url.hash
    || !allowedHosts.includes(url.hostname) || !/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(url.hostname)
    || typeof output.url !== "string" || output.url.length > 8192 || !contentTypes.includes(output.contentType)
    || !Number.isSafeInteger(output.sizeBytes) || output.sizeBytes < 16 || output.sizeBytes > 250 * 1024 * 1024
    || !Number.isFinite(output.durationSeconds) || output.durationSeconds <= 0 || output.durationSeconds > 600) {
    throw new FilmProductionError("Film output needs verification.", 502, "OUTPUT_UNVERIFIED");
  }
  return { url: output.url, contentType: output.contentType, sizeBytes: output.sizeBytes, durationSeconds: output.durationSeconds };
}

// A server adapter may return a separate, reviewed narration/dialogue mix.
// It stays private and must pass the same host/byte checks as the video, then
// actual full decoding and timeline checks in the media worker.
export function validateProviderAudio(output, allowedHosts = []) {
  return validateProviderMedia(output, allowedHosts, ["audio/mp4", "audio/mpeg", "audio/wav", "audio/webm"]);
}
export function validateProviderOutput(output, allowedHosts = []) {
  const video = validateProviderMedia(output, allowedHosts, ["video/mp4", "video/webm"]);
  if (output.sha256 !== undefined && !HASH.test(output.sha256)) throw new FilmProductionError('The preserved clip checksum is invalid.', 409, 'PRODUCTION_REVIEW_REQUIRED');
  return { ...video, ...(output.sha256 ? { sha256: output.sha256 } : {}),
    ...(output.audio !== undefined ? { audio: validateProviderAudio(output.audio, allowedHosts) } : {}) };
}

function customerJob(job) {
  const status = job.status === "awaiting-assembly" ? "processing" : job.status;
  return { id: job.id, filmId: job.filmId, manifestHash: job.manifestHash, status, sceneCount: job.manifest.screenplay.scenes.length, shotCount: job.shots.length,
    durationSeconds: job.manifest.targetDurationSeconds, completedShots: job.shots.filter(s => s.status === "completed").length,
    createdAt: job.createdAt, updatedAt: job.updatedAt, preparationOnly: job.status === "prepared",
    ...(job.media ? { mediaReady: true } : {}),
    ...(storedFinishingFailure(job)?.state === "attention" ? { needsAttention: true } : {}),
    issues: job.status === "prepared" ? ["Review the cast's appearance and voices.", "Film quality and scene timing need confirmation before production."] : [],
  };
}

function recordShotResult(shot, result, allowedHosts) {
  shot.status = ['queued', 'processing', 'completed', 'failed', 'uncertain'].includes(result?.status) ? result.status : 'uncertain';
  if (result?.providerJobId !== undefined) {
    if (typeof result.providerJobId !== 'string' || !result.providerJobId || result.providerJobId.length > 200
      || (shot.providerJobId && shot.providerJobId !== result.providerJobId)) shot.status = 'uncertain';
    else shot.providerJobId = result.providerJobId;
  }
  if (['queued', 'processing', 'completed'].includes(shot.status) && !shot.providerJobId) shot.status = 'uncertain';
  if (shot.status === 'failed' && ['CAST_START_FRAME_MISMATCH', 'CAST_START_FRAME_GENERATION_FAILED', 'FAL_CONTENT_POLICY_VIOLATION'].includes(result?.failureCode))
    shot.failureCode = result.failureCode;
  if (shot.status === 'completed') {
    try { shot.output = validateProviderOutput(result.output, allowedHosts); }
    catch { shot.status = 'uncertain'; }
  }
}

export function fictionalOperatorProject() {
  return { id: "00000000-0000-4000-8000-000000000001", title: "SAMPLE ONLY - FICTIONAL DATA: The shared garden", ancestor: "Fictional Ada Example", era: "An imaginary village", style: "Cinematic", duration: 15,
    script: "This sample is entirely fictional. Ada and her sister Alice plant a community garden and share their harvest.", sources: [{ id: "fictional-source", name: "SAMPLE ONLY - FICTIONAL DATA.txt", type: "text/plain", text: "Fictional Ada and her fictional sister Alice share their garden harvest." }],
    logline: "Two fictional sisters share a garden harvest.", selectedThemes: [{ title: "A shared garden", plot: "Sisters plant a garden.", climax: "They share the harvest.", reason: "Entirely fictional test material." }],
    characters: [{ id: "ada", name: "Fictional Ada", role: "Gardener", description: "Adult wearing a green apron.", basis: "documented", sourceIds: ["fictional-source"] }, { id: "alice", name: "Fictional Alice", role: "Sister", description: "Adult wearing a blue apron.", basis: "documented", sourceIds: ["fictional-source"] }],
    assumptions: [], factuality: "based-on-a-true-story", music: false,
    scenes: ["Planting", "Tending", "Sharing"].map((title, i) => ({ title, narration: ["Two fictional sisters plant a garden.", "They tend the garden together.", "They share the harvest."][i], visual: "SAMPLE ONLY - FICTIONAL DATA. An imaginary garden with two adult sisters.", dialogue: "", sourceIds: ["fictional-source"], characterIds: ["ada", "alice"], dramatization: "Entirely fictional demonstration; no real person or event." })),
  };
}

export function createFilmProductionService(dependencies = {}) {
  const read = dependencies.readRecordImpl || readRecord;
  const write = dependencies.writeRecordImpl || writeRecord;
  const now = dependencies.now || Date.now;
  const adapter = dependencies.adapter || unavailableMagicLightAdapter;
  const authorize = dependencies.authorize || (async () => ({ allowed: false }));
  const uuid = dependencies.uuid || randomUUID;
  const stamp = () => new Date(now()).toISOString();
  const progress = createProductionProgress({ read, write, now });
  async function preparedManifest(project, email, planningOptions = {}) {
    const built = buildFilmManifest(project);
    try {
      const planned = adapter.model === "seedance" ? planSeedanceShots(built.manifest,{...planningOptions,screenplayText:project.script})
        : adapter.model === "kling" ? planKlingShots(built.manifest, planningOptions) : built.manifest;
      const manifest = await bindProductionPhotos(planned, owner(email), { read,
        ...(dependencies.getSourceBlob ? { getBlob: dependencies.getSourceBlob } : {}) });
      return { manifest, manifestHash: hash(manifest) };
    } catch (error) {
      if (error instanceof ProductionPhotoError) throw new FilmProductionError(error.message, error.status, error.code);
      if (error?.status === 422 && ['INVALID_TRAILER_FORMAT','FILM_SPEECH_TOO_LONG'].includes(error.code))
        throw new FilmProductionError(error.message,error.status,error.code);
      throw error;
    }
  }
  async function get(email, id) {
    const record = await read(productionJobPath(email, id));
    if (!record || record.value.ownerHash !== digest(owner(email))) throw new FilmProductionError("This production does not belong to your account.", 404, "PRODUCTION_NOT_FOUND");
    return record;
  }
  async function requireOperator(actor, email) {
    // isOwner includes the shared suspension check and supports legacy owner
    // records. Revalidate the current private role before every test action.
    if (!isOwner(actor) || actor.mustChangePassword || actor.email !== email)
      throw new FilmProductionError("Only the owner can run this production test.", 403, "OWNER_REQUIRED");
    const current = (await read(userPath(email)))?.value;
    if (!isOwner(current) || current.email !== email || current.mustChangePassword)
      throw new FilmProductionError("Only the current active owner can run this production test.", 403, "OWNER_REQUIRED");
  }
  async function requireProductionContext(job, actor, email) {
    if (adapter.environment === "sandbox" && job.mode !== "operator-test")
      throw new FilmProductionError("Sandbox production is limited to the owner's fixed fictional test.", 403, "SANDBOX_OPERATOR_REQUIRED");
    if (job.mode !== "operator-test") return;
    await requireOperator(actor, email);
    // Mode and a fictionalOnly flag cannot make an arbitrary family project a
    // sandbox test. Verify the saved content against the fixed server sample.
    const built = buildFilmManifest(fictionalOperatorProject());
    const savedModel = job.provider?.model || adapter.model;
    const fixedManifest = savedModel === "seedance" && job.manifest.productionPlan?.provider === "seedance"
      ? planSeedanceShots(built.manifest,savedSeedancePlanningOptions(job.manifest)) : savedModel === "kling" ? planKlingShots(built.manifest, savedKlingPlanningOptions(job.manifest)) : built.manifest;
    const fixed = { manifest: fixedManifest, manifestHash: hash(fixedManifest) };
    if (job.manifestHash !== fixed.manifestHash || hash(job.manifest) !== fixed.manifestHash
        || job.filmId !== fixed.manifest.filmId || job.ownerHash !== digest(email)
        || !Array.isArray(job.shots) || job.shots.length !== fixed.manifest.shots.length
        || job.shots.some((shot, index) => shot.id !== fixed.manifest.shots[index].id))
      throw new FilmProductionError("Prepare a new fixed fictional production test from Administration.", 403, "OPERATOR_PLAN_REQUIRED");
  }
  async function prepare({ email, project, idempotencyKey, preparationConsent, engineRoutingVersion, visualReferenceVersion, performanceContinuityVersion, mode = "customer" }, planningOptions = {}) {
    if (mode !== "operator-test" && Object.keys(planningOptions).length) invalid("Customer preparation uses the current production plan.");
    email = owner(email); key(idempotencyKey);
    if (preparationConsent !== true) invalid("Allow your screenplay, cast, and production plan to be saved privately before preparing your film.");
    // Deterministic request identity makes a lost response safe to retry.
    const seed = digest(`${email}:${idempotencyKey}`);
    const id = `${seed.slice(0, 8)}-${seed.slice(8, 12)}-${seed.slice(12, 16)}-${seed.slice(16, 20)}-${seed.slice(20, 32)}`;
    const path = productionJobPath(email, id);
    const existing = await read(path);
    // A retry must reproduce the exact treatment on an already frozen plan.
    if (!existing && mode === "customer") requireCinematicProject(project);
    if (!existing && mode === "customer" && ((adapter.engineRoutingVersion === 1 && engineRoutingVersion !== 1)
      || (adapter.visualReferenceVersion===1 && visualReferenceVersion!==1)
      || (adapter.performanceContinuityVersion===1 && performanceContinuityVersion!==1)))
      throw new FilmProductionError("Reload the studio and confirm the updated film processing notice before preparing a new plan.", 409, "FILM_PROCESSING_CONSENT_REQUIRED");
    const savedOptions=existing?.value.manifest.productionPlan?.provider==="seedance" && adapter.model==="seedance"
      ? savedSeedancePlanningOptions(existing.value.manifest)
      : !existing && mode === 'customer' && adapter.model === 'seedance' ? {
        engineRoutingVersion: adapter.engineRoutingVersion ?? 0,
        sceneSeparationVersion: adapter.sceneSeparationVersion ?? 0,
        shotContinuityVersion: adapter.shotContinuityVersion ?? 0,
        visualReferenceVersion: adapter.visualReferenceVersion ?? 0,
        performanceContinuityVersion: adapter.performanceContinuityVersion ?? 0,
        trailerVersion: project?.duration < 120 ? 1 : 0,
        trailerScoreVersion: project?.music === true && project.duration <= 120 ? CURRENT_TRAILER_SCORE : 0,
      } : planningOptions;
    const { manifest, manifestHash } = await preparedManifest(project, email, savedOptions);
    if (existing) {
      if (existing.value.manifestHash !== manifestHash || existing.value.mode !== mode) throw new FilmProductionError("This preparation request belongs to an earlier screenplay. Prepare the changed screenplay as a new request.", 409, "IDEMPOTENCY_CONFLICT");
      return customerJob(existing.value);
    }
    if (mode === 'customer' && manifest.productionPlan?.pacingVersion === 1 && isUnwrittenOutline(manifest))
      throw new FilmProductionError(outlineMessage, 422, 'SCREENPLAY_NEEDS_DEVELOPMENT');
    const job = { id, ownerHash: digest(email), filmId: manifest.filmId, manifestHash, manifest, mode,
      ...(adapter.id === "fal" && adapter.model === "seedance" ? { provider: { id: "fal", model: "seedance", recipe: adapter.modelVersion } } : {}),
      status: "prepared", createdAt: stamp(), updatedAt: stamp(), preparationConsentAt: stamp(),
      shots: manifest.shots.map(s => ({ id: s.id, status: "prepared", requestKey: digest(`${id}:${manifestHash}:${s.id}`) })), revision: 1 };
    try { await write(path, job); }
    catch (error) { if (conflict(error)) return prepare({ email, project, idempotencyKey, preparationConsent, engineRoutingVersion, visualReferenceVersion, performanceContinuityVersion, mode }, planningOptions); throw error; }
    return customerJob(job);
  }
  async function quoteForPayment(project, actor, { idempotencyKey, preparedId, manifestHash } = {}) {
    checkAdapter(adapter);
    key(idempotencyKey);
    // Repricing an unchanged, reviewed plan must retain its identity. The new
    // quote request has its own retry key, separate from preparation retries.
    const prepared = preparedId === undefined
      ? await prepare({ email: actor?.email, project, idempotencyKey, preparationConsent: project?.preparationConsent })
      : customerJob((await get(actor?.email, preparedId)).value);
    const record = await get(actor.email, prepared.id);
    const job = record.value;
    requireOpenProduction(job);
    // Compare edits using the saved plan's recipe. A newly introduced planning
    // version must not make an unchanged historical screenplay look edited.
    const comparisonOptions = adapter.model === "kling" && job.manifest.productionPlan?.provider === "kling"
      ? savedKlingPlanningOptions(job.manifest) : adapter.model==="seedance" && job.manifest.productionPlan?.provider==="seedance"
        ? savedSeedancePlanningOptions(job.manifest) : {};
    if ((await preparedManifest(project, actor.email, comparisonOptions)).manifestHash !== job.manifestHash || (manifestHash !== undefined && manifestHash !== job.manifestHash)) {
      throw new FilmProductionError("This screenplay has changed. Prepare the current version before requesting a price.", 409, "PRODUCTION_PLAN_CHANGED");
    }
    if (job.status !== "prepared" || job.shots.some(shot => shot.status !== "prepared")) {
      throw new FilmProductionError("Production has already started for this plan. Check the existing film before making another payment.", 409, "PRODUCTION_ALREADY_STARTED");
    }
    await requireProductionContext(job, actor, actor.email);
    const validated = await adapter.validateManifest(clone(record.value.manifest));
    if (validated?.ready !== true) throw new FilmProductionError("Review your production plan before requesting a price.", 409, "PRODUCTION_REVIEW_REQUIRED");
    const quote = await adapter.quote({ manifest: clone(record.value.manifest), manifestHash: prepared.manifestHash, idempotencyKey: digest(`quote:${prepared.id}:${idempotencyKey}`) });
    if (!quote || quote.manifestHash !== prepared.manifestHash || quote.currency !== "USD" || typeof quote.quoteReference !== "string" || !quote.quoteReference || quote.quoteReference.length > 200
      || !Number.isSafeInteger(quote.providerCostCents) || quote.providerCostCents < 0 || !Number.isFinite(Date.parse(quote.expiresAt)) || Date.parse(quote.expiresAt) <= now()) throw unavailable();
    return { preparedId: prepared.id, filmId: project.id, filmTitle: record.value.manifest.title, manifestHash: prepared.manifestHash,
      quoteReference: quote.quoteReference, currency: "USD", providerCostCents: quote.providerCostCents, expiresAt: quote.expiresAt,
      environment: adapter.environment, apiVerified: true, qualityVerified: true, commercialTermsVerified: true };
  }
  async function quoteForProductionBudget({ email, preparedId, manifestHash, environment, budgetCents, originalShotId }) {
    checkAdapter(adapter);
    email = owner(email);
    if (environment !== adapter.environment || typeof manifestHash !== "string" || !HASH.test(manifestHash)
      || !Number.isSafeInteger(budgetCents) || budgetCents < 1 || budgetCents > 100_000_000) throw unavailable();
    const record = await get(email, preparedId), job = record.value;
    requireOpenProduction(job);
    if (job.id !== preparedId || job.manifestHash !== manifestHash || hash(job.manifest) !== manifestHash
      || job.filmId !== job.manifest.filmId || !Array.isArray(job.manifest.shots) || !job.manifest.shots.length
      || !Array.isArray(job.shots) || job.shots.length !== job.manifest.shots.length
      || job.shots.some((shot, index) => shot.id !== job.manifest.shots[index].id)) throw unavailable();
    const started = job.status !== "prepared" || job.shots.some(shot => shot.status !== "prepared");
    // An ongoing film may outlive a pricing snapshot. Refresh only that
    // exact execution: no provider migration, larger budget or new plan identity.
    // Public checkout repricing still rejects every already-started film.
    const continuingOriginal = originalShotId && pendingPolicyOriginal(job, originalShotId);
    if (started && ((!continuingOriginal && !["processing", "uncertain", "awaiting-assembly"].includes(job.status))
      || adapter.id !== "fal" || !["kling", "seedance"].includes(adapter.model) || !adapter.modelVersion
      || job.provider?.id !== adapter.id || job.provider.model !== adapter.model || job.provider.recipe !== adapter.modelVersion
      || job.authorization?.environment !== environment || job.authorization.manifestHash !== manifestHash
      || !Number.isSafeInteger(job.authorization.budgetCents) || job.authorization.budgetCents < 1 || job.authorization.budgetCents > budgetCents
      || typeof job.authorization.quoteReference !== "string" || !job.authorization.quoteReference.trim() || job.authorization.quoteReference.length > 200
      || job.status === "awaiting-assembly" && job.shots.some(shot => shot.status !== "completed"))) throw unavailable();
    const executionBudget = started ? job.authorization.budgetCents : budgetCents;
    const actor = job.mode === "operator-test" ? (await read(userPath(email)))?.value : undefined;
    await requireProductionContext(job, actor, email);
    const validation = await adapter.validateManifest(clone(job.manifest));
    if (validation?.ready !== true || !Number.isSafeInteger(validation.maximumCostCents)
      || validation.maximumCostCents < 0 || validation.maximumCostCents > executionBudget) throw unavailable();
    // Refresh the actual production quote without changing the paid retail
    // price or increasing the original server-authorized production budget.
    const quote = await adapter.quote({ manifest: clone(job.manifest), manifestHash,
      idempotencyKey: digest(`production-budget:${preparedId}:${manifestHash}:${uuid()}`) });
    const until = typeof quote?.expiresAt === "string" ? Date.parse(quote.expiresAt) : NaN;
    if (!quote || quote.manifestHash !== manifestHash || quote.currency !== "USD"
      || typeof quote.quoteReference !== "string" || !quote.quoteReference.trim() || quote.quoteReference.length > 200
      || !Number.isSafeInteger(quote.providerCostCents) || quote.providerCostCents < 0
      || quote.providerCostCents > validation.maximumCostCents || quote.providerCostCents > executionBudget
      || !Number.isFinite(until) || until <= now()) throw unavailable();
    const current = await get(email, preparedId);
    if (typeof record.etag !== "string" || current.etag !== record.etag || current.value.manifestHash !== manifestHash || until <= now()) throw unavailable();
    checkAdapter(adapter);
    if (adapter.environment !== environment) throw unavailable();
    return { preparedId, manifestHash, environment, currency: "USD", providerCostCents: quote.providerCostCents,
      maximumCostCents: started ? executionBudget : validation.maximumCostCents,
      // The execution authorization and provider operation keys remain fixed.
      // Retain the fresh pricing reference separately as supporting evidence.
      quoteReference: started ? job.authorization.quoteReference : quote.quoteReference,
      ...(started ? { providerQuoteReference: quote.quoteReference } : {}), expiresAt: quote.expiresAt,
      apiVerified: true, qualityVerified: true, commercialTermsVerified: true };
  }
  async function prepareOperatorTest({ actor, idempotencyKey, characterBinding = true }) {
    await requireOperator(actor, actor?.email);
    if (typeof characterBinding !== "boolean") invalid("Choose a supported operator character binding plan.");
    // Only trusted server callers select the historical recipe. Administration
    // does not forward a browser-supplied planning option to this method.
    return prepare({ email: actor.email, project: fictionalOperatorProject(), idempotencyKey, preparationConsent: true, mode: "operator-test" },
      adapter.model==="seedance" ? {pacingVersion:0} : {characterBinding});
  }
  async function save(path, job, etag) { await write(path, { ...job, revision: job.revision + 1, updatedAt: stamp() }, etag); }
  // One external operation per invocation. A scheduler/owner can resume safely.
  // No request-supplied payment, quality, or provider-ready flags are accepted.
  async function advance({ email, id, authorizationReference, actor, stillOwned }, continuation) {
    email = owner(email);
    let record = await get(email, id);
    let job = clone(record.value);
    requireOpenProduction(job);
    let runAdapter = adapter;
    if (!job.provider && adapter.id === "fal" && adapter.model === "seedance" && job.manifest.productionPlan?.provider !== "seedance")
      throw new FilmProductionError("This earlier film plan needs review before starting production.", 409, "PRODUCTION_PROVIDER_MISMATCH");
    if (job.provider && (job.provider.id !== adapter.id || job.provider.model !== (adapter.model || null)
      || job.provider.recipe !== (adapter.modelVersion || null))) {
      // Existing provider requests may be polled with their exact old binding.
      // The legacy adapter refuses any new render/reference submissions.
      if (adapter.id !== "fal" || !["seedance", "kling"].includes(adapter.model) || job.provider.id !== "fal"
        || !["kling", "wan", "seedance"].includes(job.provider.model))
        throw new FilmProductionError("This film has a different saved production provider and needs review.", 409, "PRODUCTION_PROVIDER_MISMATCH");
      try { runAdapter = (dependencies.adapterForSavedProvider || falAdapterForSavedProvider)(job.provider); }
      catch { throw new FilmProductionError("This film's saved provider could not be reconciled.", 409, "PRODUCTION_PROVIDER_MISMATCH"); }
    } else checkAdapter(adapter);
    await requireProductionContext(job, actor, email);
    const original = continuation && pendingPolicyOriginal(job);
    if (continuation && (!original || !await continuation.stillOwned())) return customerJob(job);
    if (!original && ["completed", "failed", "awaiting-assembly"].includes(job.status)) return customerJob(job);
    if (job.lease && job.lease.expiresAt > now()) return customerJob(job);
    const inflight = job.shots.filter(s => ['queued', 'processing', 'submitting', 'uncertain'].includes(s.status));
    const legacyRun = runAdapter !== adapter;
    const retiredBinding = klingCharacterBindingVersion(job.manifest) === 1;
    const retiredError = () => new FilmProductionError('This saved character binding cannot start new provider requests and needs review.', 409, 'FILM_CHARACTER_BINDING_RETIRED');
    const concurrent = Number.isSafeInteger(runAdapter.maxConcurrentShots) && runAdapter.maxConcurrentShots > 1
      ? Math.min(4, runAdapter.maxConcurrentShots) : 1;
    if (original && (legacyRun || inflight.length >= concurrent || original.id !== continuation.shotId)) return customerJob(job);
    const shot = original || (concurrent === 1 && !retiredBinding ? job.shots.find(s => s.status !== 'completed')
      : inflight.find(s => ['submitting', 'uncertain'].includes(s.status))
        || (!legacyRun && !retiredBinding && inflight.length < concurrent && job.shots.find(s => s.status === 'prepared' && referencesReady(job,s)))
        || [...inflight].sort((a,b) => Date.parse(a.lastCheckedAt || a.submittedAt) - Date.parse(b.lastCheckedAt || b.submittedAt))[0]);
    if ((!shot && !inflight.length && !legacyRun && !retiredBinding && job.shots.some(s=>s.status==='prepared'))
      || (shot?.status==='prepared' && !referencesReady(job,shot)))
      throw new FilmProductionError('An earlier shot is needed to match the cast and setting. Review this film before continuing.',409,'PRODUCTION_REVIEW_REQUIRED');
    if (!shot) {
      if (retiredBinding && job.shots.some(s => s.status === 'prepared')) throw retiredError();
      if (legacyRun && job.shots.some(s => s.status === "prepared")) throw new FilmProductionError("This earlier production has unstarted scenes that need review.", 409, "PRODUCTION_PROVIDER_MISMATCH");
      return customerJob(job);
    }
    if (legacyRun && shot.status === "prepared") throw new FilmProductionError("This earlier film needs review before starting a new scene.", 409, "PRODUCTION_PROVIDER_MISMATCH");
    const previousStatus = shot.status;
    const authorizationInput = { email, id, manifestHash: job.manifestHash, mode: job.mode, authorizationReference,
      ...(original ? { originalShotId: original.id, ticketLeaseToken: continuation.ticketLeaseToken } : {}) };
    let grant = job.authorization;
    if (previousStatus === "prepared") {
      grant = await authorize(authorizationInput);
      if (grant?.allowed !== true || grant.manifestHash !== job.manifestHash || grant.environment !== adapter.environment
        || !Number.isSafeInteger(grant.budgetCents) || grant.budgetCents < 0 || Date.parse(grant.expiresAt) <= now() || !Number.isFinite(Date.parse(grant.expiresAt))
        || (job.mode === "operator-test" && grant.fictionalOnly !== true)
        || (job.mode !== "operator-test" && grant.fictionalOnly === true)) throw authorizationRequired();
      const validation = await adapter.validateManifest(clone(job.manifest));
      if (validation?.ready !== true || !Number.isSafeInteger(validation.maximumCostCents) || validation.maximumCostCents > grant.budgetCents || validation.maximumCostCents < 0) throw new FilmProductionError("Review your production plan before starting the film.", 409, "PRODUCTION_REVIEW_REQUIRED");
      if (Date.parse(grant.expiresAt) <= now()) throw authorizationExpired();
      job.authorization = { ...select(grant, ["manifestHash", "environment", "budgetCents", "quoteReference"]), authorizedAt: stamp(),
        ...(grant.correctionId ? { correctionId: grant.correctionId, originalOrderId: grant.originalOrderId } : {}) };
      job.provider ||= { id: adapter.id, model: adapter.model || null, recipe: adapter.modelVersion || null };
    }
    // Status reads continue after a grant expires. A multi-stage provider must
    // call authorizeSpend before submitting any new paid operation.
    // A recovered old claim can reconcile with its stable request key even if its grant was lost.
    grant ||= {};
    const token = uuid();
    job.lease = { token, expiresAt: now() + 90_000 };
    if (previousStatus === "prepared") {
      shot.status = "submitting"; shot.submittedAt = stamp();
      job.productionStartedAt ||= stamp();
      job.timingProfile ||= productionTimingProfile(job, adapter);
      // Freeze the comparable timing sample for this run. Later completions
      // must not move its estimate backwards during a customer's session.
      job.timingBaseline ||= await progress.calibrate(job);
    }
    if (!original) job.status = shot.status === "uncertain" || previousStatus === "submitting" ? "uncertain" : "processing";
    try { await save(productionJobPath(email, id), job, record.etag); }
    catch (error) { if (conflict(error)) return customerJob((await get(email, id)).value); throw error; }
    async function releaseUnsubmittedClaim() {
      // This invocation has not called submitShot. Restore only its own claim;
      // a lost/replaced claim must retain the existing reconciliation path.
      const pending = await get(email, id), restored = clone(pending.value);
      const current = restored.shots.find(candidate => candidate.id === shot.id);
      if (restored.lease?.token === token && current?.status === "submitting"
        && current.requestKey === shot.requestKey && !current.providerJobId) {
        current.status = "prepared";
        delete current.submittedAt;
        for (const field of ["productionStartedAt", "timingProfile", "timingBaseline"]) if (!record.value[field]) delete restored[field];
        delete restored.lease;
        restored.status = record.value.status;
        if (record.value.authorization) restored.authorization = clone(record.value.authorization);
        else delete restored.authorization;
        if (!record.value.provider) delete restored.provider;
        try { await save(productionJobPath(email, id), restored, pending.etag); }
        catch (error) { if (!conflict(error)) throw error; }
      }
      throw authorizationExpired();
    }
    const request = { email, productionId: id, manifestHash: job.manifestHash, shot: clone(job.manifest.shots.find(s => s.id === shot.id)), manifest: clone(job.manifest), idempotencyKey: shot.requestKey,
      ...(job.authorization?.correctionId ? { correctionId: job.authorization.correctionId } : {}),
      // A provider pipeline may need reference images before the scene render.
      // Each new paid operation obtains a current grant; status GETs do not.
      authorizeSpend: async () => {
        if (legacyRun || retiredBinding || (original && !await continuation.stillOwned())) return false;
        const current = !original && Date.parse(grant.expiresAt) > now() ? grant
          : await authorize(authorizationInput);
        if (job.manifest.productionPlan?.visualReferenceVersion===1 && (request.shot.staging.references.sources.length || request.shot.staging.references.leadIn)) {
          const latest=(await get(email,id)).value;
          if (latest.lease?.token!==token || latest.manifestHash!==job.manifestHash
            || (stillOwned && !await stillOwned()) || !(latest.lease.expiresAt>now())) return false;
        }
        return current?.allowed === true && current.manifestHash === job.manifestHash && current.environment === adapter.environment
          && current.quoteReference === job.authorization?.quoteReference && current.budgetCents === job.authorization?.budgetCents
          && Number.isFinite(Date.parse(current.expiresAt)) && Date.parse(current.expiresAt) > now();
      },
      ...(shot.providerJobId ? { providerJobId: shot.providerJobId } : {}), budgetCents: grant.budgetCents, quoteReference: grant.quoteReference };
    // Storage and request preparation can outlast the short-lived grant too.
    if (previousStatus === "prepared" && Date.parse(grant.expiresAt) <= now()) await releaseUnsubmittedClaim();
    let result, bindingRetirement = false;
    try {
      if (previousStatus === "prepared") result = await runAdapter.submitShot(request);
      else if (["submitting", "uncertain"].includes(previousStatus)) result = await runAdapter.reconcileShot(request);
      else result = await runAdapter.pollShot(request);
    } catch (error) {
      bindingRetirement = error?.code === 'FILM_CHARACTER_BINDING_RETIRED';
      result = { status: bindingRetirement ? previousStatus : error?.code==='VISUAL_REFERENCE_UNAVAILABLE' ? 'failed' : 'uncertain' };
    }
    record = await get(email, id);
    job = clone(record.value);
    if (job.lease?.token !== token) return customerJob(job);
    const current = job.shots.find(s => s.id === shot.id);
    recordShotResult(current, result, runAdapter.outputHosts);
    job.lastCheckedAt = stamp();
    current.lastCheckedAt = job.lastCheckedAt;
    if (result?.reviewedReuse === true) job.timingDisrupted = true;
    if (current.status === "completed") current.completedAt ||= stamp();
    if (["uncertain", "failed"].includes(current.status)) job.timingDisrupted = true;
    delete job.lease;
    job.status = job.shots.some(s => s.status === "failed") ? "failed" : current.status === "uncertain" ? "uncertain" : job.shots.every(s => s.status === "completed") ? "awaiting-assembly" : "processing";
    if (job.status === "awaiting-assembly") job.finishingStartedAt ||= stamp();
    try { await save(productionJobPath(email, id), job, record.etag); }
    catch (error) { if (!conflict(error)) throw error; }
    if (bindingRetirement) throw retiredError();
    return customerJob((await get(email, id)).value);
  }
  async function advanceUnsubmittedOriginal({ email, id, manifestHash, actor, authorizationReference, ticketLeaseToken, stillOwned }) {
    const { value: job } = await get(email, id);
    const shot = pendingPolicyOriginal(job);
    if (!shot || !referencesReady(job,shot) || !ticketLeaseToken || job.manifestHash !== manifestHash || hash(job.manifest) !== manifestHash
      || job.ownerHash !== digest(email) || adapter.id !== 'fal' || adapter.model !== 'seedance'
      || job.provider.recipe !== adapter.modelVersion || typeof adapter.classifyPolicyShot !== 'function') return 'ineligible';
    if (job.lease?.expiresAt > now() || !await stillOwned()) return 'busy';
    const active = job.shots.filter(row => ['queued','processing'].includes(row.status)).length
      + (job.prerenderCutaway?.state === 'processing' ? 1 : 0);
    if (active >= Math.min(4, adapter.maxConcurrentShots || 1)) return 'busy';
    for (const failed of job.shots.filter(row => row.status === 'failed')) {
      const identity = failed.providerJobId.slice(4);
      const proof = await adapter.classifyPolicyShot({ email, productionId:id, manifestHash, manifest:job.manifest,
        shot:job.manifest.shots.find(row => row.id === failed.id), idempotencyKey:failed.requestKey, providerJobId:failed.providerJobId });
      if (proof?.failureType !== 'content_policy_violation' || proof.operationIdentity !== identity) return 'ineligible';
    }
    // A historical operation without a matching row is for reconciliation only.
    // The provider's normal atomic claim still guards a concurrent first submission.
    const identity = digest(`${job.provider.recipe}:seedance:${shot.requestKey}`);
    if (await read(falRequestPath(identity))) return 'ineligible';
    await advance({ email, id, actor, authorizationReference }, { shotId:shot.id, ticketLeaseToken, stillOwned });
    return 'progress';
  }
  // The leased pre-render worker may collect an accepted operation after another
  // cut fails. This path has no submission method or spending authorization.
  async function collectSubmittedSiblings({ email, id, manifestHash, stillOwned }) {
    const record = await get(email, id), job = clone(record.value);
    if (job.status !== 'failed' || job.mode !== 'customer' || job.id !== id || job.manifestHash !== manifestHash
      || hash(job.manifest) !== manifestHash || job.manifest.productionPlan?.provider !== 'seedance'
      || job.provider?.id !== 'fal' || adapter.id !== 'fal' || adapter.model !== 'seedance'
      || job.provider.model !== adapter.model || job.provider.recipe !== adapter.modelVersion
      || typeof adapter.pollAcceptedShot !== 'function' || typeof stillOwned !== 'function'
      || (!job.shots.some(shot => shot.status === 'failed') && job.prerenderCutaway?.state !== 'completed')) throw unavailable();
    if (job.lease?.expiresAt > now() || !await stillOwned()) return 'busy';
    const active = job.shots.filter(shot => ['queued', 'processing', 'submitting', 'uncertain'].includes(shot.status));
    // Poll the independent accepted operations in parallel. Publish their full
    // set of observations with one job etag, including when a peer times out.
    const eligible = active.filter(shot => shot.providerJobId && (shot.siblingPollFailures || 0) < 6
      && shot.requestKey === digest(`${id}:${manifestHash}:${shot.id}`));
    if (!eligible.length) return active.length ? 'unresolved' : 'settled';
    eligible.sort((a, b) => (Date.parse(a.lastCheckedAt) || 0) - (Date.parse(b.lastCheckedAt) || 0));
    const batch = eligible.slice(0, 4);
    const results = await Promise.allSettled(batch.map(shot => adapter.pollAcceptedShot({ email, productionId: id,
      manifestHash, manifest: job.manifest, shot: job.manifest.shots.find(row => row.id === shot.id),
      idempotencyKey: shot.requestKey, providerJobId: shot.providerJobId })));
    if (!await stillOwned()) return 'busy';
    job.lastCheckedAt = stamp();
    for (const [i, shot] of batch.entries()) {
      const result = results[i].status === 'fulfilled' ? results[i].value : undefined;
      recordShotResult(shot, result?.providerJobId === shot.providerJobId ? result : undefined, adapter.outputHosts);
      shot.lastCheckedAt = job.lastCheckedAt;
      if (shot.status === 'uncertain') shot.siblingPollFailures = (shot.siblingPollFailures || 0) + 1;
      else delete shot.siblingPollFailures;
      if (shot.status === 'completed') shot.completedAt ||= shot.lastCheckedAt;
    }
    resumeAfterCutaway(job);
    try { await save(productionJobPath(email, id), job, record.etag); }
    catch (error) { if (!conflict(error)) throw error; return 'busy'; }
    return batch.every(shot => shot.status === 'uncertain') ? 'uncertain' : 'progress';
  }
  function resumeAfterCutaway(job) {
    if (job.prerenderCutaway?.state !== 'completed' || job.shots.some(row => !['prepared', 'completed'].includes(row.status))) return;
    job.status = job.shots.every(row => row.status === 'completed') ? 'awaiting-assembly' : 'processing';
    if (job.status === 'awaiting-assembly') job.finishingStartedAt ||= stamp();
  }
  async function bindStudioInsert({ email, id, manifestHash, ticketLeaseToken, stillOwned }) {
    const record = await get(email,id), job = clone(record.value), shot = remainingInsertShot(job);
    if (!shot || job.manifestHash !== manifestHash || job.ownerHash !== digest(email) || job.media || job.partialCorrection
      || job.provider?.id !== 'fal' || job.provider.model !== 'seedance' || job.provider.recipe !== adapter.modelVersion
      || job.lease?.expiresAt > now() || !await stillOwned()) return 'ineligible';
    async function ready() {
      const worker = (await read('production/worker-health.json'))?.value, age = now() - Date.parse(worker?.checkedAt);
      return heartbeatSupports(worker,job.provider.model,job.provider.recipe) && worker.studioInsertVersion === 1
        && worker.stagingVersion === 1 && worker.pacedSpeechVersion === 1 && Number.isFinite(age) && age >= 0 && age <= 180_000;
    }
    if (!await ready()) return 'ineligible';
    const plan = dependencies.planStudioInsert || (await import('./studio-insert.mjs')).planStudioInsert;
    const binding = await plan({ email, id, job, shotId:shot.id, leaseToken:ticketLeaseToken }, { read, now });
    if (!binding || !await ready() || !await stillOwned()) return 'ineligible';
    job.studioInsert = binding.marker;
    shot.studioInsert = binding.shotBinding;
    shot.output = binding.output;
    shot.status = 'completed';
    shot.completedAt = shot.lastCheckedAt = job.lastCheckedAt = stamp();
    delete shot.failureCode;
    resumeAfterCutaway(job);
    try { await save(productionJobPath(email,id), job, record.etag); }
    catch (error) { if (!conflict(error)) throw error; return 'busy'; }
    return 'progress';
  }
  async function advancePreRenderCutaway({ email, id, manifestHash, stillOwned, authorizeReplacement }) {
    const record = await get(email, id), job = clone(record.value);
    if (job.status !== 'failed' || job.mode !== 'customer' || job.id !== id || job.manifestHash !== manifestHash
      || hash(job.manifest) !== manifestHash || job.manifest.productionPlan?.provider !== 'seedance'
      || job.provider?.id !== 'fal' || adapter.id !== 'fal' || adapter.model !== 'seedance'
      || job.provider.model !== adapter.model || job.provider.recipe !== adapter.modelVersion) return 'ineligible';
    if (job.lease?.expiresAt > now() || !await stillOwned()) return 'busy';
    const failures = job.shots.filter(row => row.status === 'failed');
    let marker = job.prerenderCutaway;
    const canStart = failures.length === 1 && job.shots.every(row => ['prepared', 'completed', 'failed'].includes(row.status)
      || (['queued', 'processing'].includes(row.status) && row.providerJobId));
    // An already accepted replacement may still be collected if another cut
    // later fails. A changed sibling never permits a new submission.
    if ((!marker && !canStart) || job.shots.some(row => row.recovery)) return 'ineligible';
    const shot = marker ? failures.find(row => row.id === marker.shotId) : failures[0];
    const plan = shot && job.manifest.shots.find(row => row.id === shot.id);
    // A substituted cut cannot become another shot's reference, and an
    // authorized guide or frame must not be stripped from a rejected request.
    if (!marker && job.manifest.productionPlan?.visualReferenceVersion===1 &&
      (plan?.staging.references.sources.length || plan?.staging.references.leadIn || job.manifest.shots.some(row=>
        row.staging.references.leadIn===shot?.id || row.staging.references.sources.some(s=>s.shotId===shot?.id)))) return 'ineligible';
    if (!plan || !shot.providerJobId || shot.requestKey !== digest(`${id}:${manifestHash}:${shot.id}`)
      || typeof adapter.classifyPolicyShot !== 'function' || typeof adapter.runApprovedCutaway !== 'function') return 'ineligible';
    const input = { email, productionId: id, manifestHash, manifest: job.manifest, shot: plan,
      idempotencyKey: shot.requestKey, providerJobId: shot.providerJobId };
    const alternativeId = cutawayIdFor(job.manifest);
    if (!marker) {
      const proof = await adapter.classifyPolicyShot(input);
      if (proof?.failureType !== 'content_policy_violation' || !HASH.test(proof.fingerprint || '')
        || !HASH.test(proof.operationIdentity || '') || !HASH.test(proof.sourceIdentity || '') || !proof.sourceRequestId) return 'ineligible';
      marker = { version: 1, shotId: shot.id, alternativeId, originalShot: clone(shot), originalIdentity: proof.operationIdentity,
        sourceIdentity: proof.sourceIdentity, sourceRequestId: proof.sourceRequestId, fingerprint: proof.fingerprint, state: 'planned' };
      job.prerenderCutaway = marker;
    } else {
      if (marker.version !== 1 || marker.shotId !== shot.id || marker.alternativeId !== alternativeId
        || !['planned', 'processing', 'uncertain'].includes(marker.state) || hash(shot) !== hash(marker.originalShot)) return 'ineligible';
      const replacement = await adapter.runApprovedCutaway(input, { alternativeId, authorizeReplacement: async proposal => {
        if (!canStart || !await stillOwned() || !await authorizeReplacement({ ...proposal, shotId: shot.id })) return false;
        return stillOwned();
      } });
      const recovery = replacement?.recovery;
      if (!recovery || recovery.alternativeId !== alternativeId || replacement.providerJobId !== shot.providerJobId
        || ['originalIdentity', 'sourceIdentity', 'sourceRequestId', 'fingerprint'].some(key => recovery[key] !== marker[key])
        || !HASH.test(recovery.operationIdentity || '') || !HASH.test(recovery.inputHash || '')
        || (marker.operationIdentity && marker.operationIdentity !== recovery.operationIdentity)
        || (marker.inputHash && marker.inputHash !== recovery.inputHash)) throw unavailable();
      marker.operationIdentity = recovery.operationIdentity;
      marker.inputHash = recovery.inputHash;
      if (replacement.status === 'completed') {
        shot.output = validateProviderOutput(replacement.output, adapter.outputHosts);
        shot.recovery = { alternativeId, originalIdentity: marker.originalIdentity, sourceIdentity: marker.sourceIdentity,
          sourceRequestId: marker.sourceRequestId, fingerprint: marker.fingerprint, operationIdentity: marker.operationIdentity,
          inputHash: marker.inputHash, originalShot: marker.originalShot };
        delete shot.failureCode;
        shot.status = 'completed';
        shot.completedAt = shot.lastCheckedAt = stamp();
        marker.state = 'completed';
        job.timingDisrupted = true;
        resumeAfterCutaway(job);
      } else {
        marker.state = replacement.status === 'failed' ? 'failed'
          : ['queued', 'processing'].includes(replacement.status) ? 'processing' : 'uncertain';
      }
    }
    job.lastCheckedAt = marker.updatedAt = stamp();
    if (!await stillOwned()) return 'busy';
    try { await save(productionJobPath(email, id), job, record.etag); }
    catch (error) { if (!conflict(error)) throw error; return 'busy'; }
    return marker.state;
  }
  async function scheduleStudioReviewEdit({ email, id, manifestHash, proof, registeredGrade, stillOwned, listBlobs }) {
    const record = await get(email, id), job = clone(record.value);
    if (job.status !== 'awaiting-assembly' || job.media || job.studioReviewEdit || job.manifestHash !== manifestHash
      || job.id !== id || job.mode !== 'customer' || hash(job.manifest) !== manifestHash || !await stillOwned()) return null;
    let edit;
    if (registeredGrade) {
      if (proof || !HASH.test(registeredGrade.registrationHash) || !HASH.test(registeredGrade.priorBindingHash)) return null;
      const plan = dependencies.planRegisteredGarmentGrade || (await import('./studio-garment-grade.mjs')).planRegisteredGarmentGrade;
      edit = await plan({ email, id, job }, { read });
      if (edit?.policy !== 'studio-garment-grade-v1' || edit.registrationHash !== registeredGrade.registrationHash
        || edit.shotId !== registeredGrade.shotId || edit.priorBindingHash !== registeredGrade.priorBindingHash) return null;
    } else {
      const { findStudioReviewEditProof, planStudioReviewEdit } = await import('./studio-review-edit.mjs');
      const source = proof ?? await findStudioReviewEditProof({ email, id, job }, { read, listBlobs });
      if (!source) return null;
      edit = await planStudioReviewEdit({ email, id, job, proof: source }, { read });
    }
    if (!edit || !await stillOwned()) return null;
    job.studioReviewEdit = edit;
    delete job.finishingFailure;
    job.timingDisrupted = true;
    job.studioReviewEditStartedAt = stamp();
    job.lastCheckedAt = job.studioReviewEditStartedAt;
    // Editing and inference may start only after the approved correction can
    // be read back from the owner's job with the same live worker claim.
    try { await save(productionJobPath(email, id), job, record.etag); }
    catch (error) { if (!conflict(error)) throw error; }
    const current = (await get(email, id)).value;
    return current.status === 'awaiting-assembly' && hash(current.studioReviewEdit ?? null) === hash(edit)
      && !current.finishingFailure && await stillOwned() ? clone(current) : null;
  }
  async function recordFinishingFailure({ email, id, manifestHash, failure, needsAttention, stillOwned }) {
    const diagnostic = sanitizeFinishingFailure(failure);
    if (!diagnostic || typeof needsAttention !== "boolean" || typeof stillOwned !== "function") return false;
    const record = await get(email, id), job = clone(record.value);
    if (job.id !== id || job.status !== "awaiting-assembly" || job.media
      || job.manifestHash !== manifestHash || !HASH.test(manifestHash || "")
      || hash(job.manifest) !== manifestHash || storedFinishingFailure(job)?.state === "attention") return false;
    // Ownership can expire while private data is read. The job etag also
    // prevents a late failure from overwriting concurrent media completion.
    if (!await stillOwned()) return false;
    job.finishingFailure = { version: 1, manifestHash, ...diagnostic,
      state: needsAttention ? "attention" : "retrying", recordedAt: stamp() };
    try { await save(productionJobPath(email, id), job, record.etag); return true; }
    catch (error) { if (conflict(error)) return false; throw error; }
  }
  // A media worker must verify the actual private file before this transition.
  async function acceptAssembly({ email, id, manifestHash, artifact, stillOwned = async () => true }) {
    if (typeof dependencies.verifyAssembledMedia !== "function") throw unavailable();
    const record = await get(email, id), job = clone(record.value);
    async function completed() {
      await releaseCompletedFilm(job, { read, write, now, env: dependencies.env, headBlob: dependencies.headBlob });
      try { await progress.record(job); } catch { /* Timing cannot block delivery. */ }
      return customerJob(job);
    }
    if (job.status === "completed" && job.manifestHash === manifestHash) return completed();
    if (job.status !== "awaiting-assembly" || job.manifestHash !== manifestHash) throw new FilmProductionError("This film is not ready for assembly.", 409, "ASSEMBLY_NOT_READY");
    const verified = await dependencies.verifyAssembledMedia({ email: owner(email), id, manifestHash, artifact, manifest: clone(job.manifest) });
    // Verification can stream a large private artifact. Recheck the worker's
    // claim after that await, before the conditional write that marks delivery.
    if (!await stillOwned()) throw new FilmProductionError("The assembly claim expired. Production will resume safely.", 409, "ASSEMBLY_CLAIM_EXPIRED");
    const expectedPrefix = `production/media/${digest(owner(email))}/${id}/`;
    if (verified?.playable !== true || verified.manifestHash !== manifestHash || typeof verified.pathname !== "string" || !verified.pathname.startsWith(expectedPrefix)
      || verified.pathname.includes("..") || !HASH.test(verified.sha256 || "") || !["video/mp4", "video/webm"].includes(verified.contentType)
      || !Number.isSafeInteger(verified.sizeBytes) || verified.sizeBytes < 16 || verified.sizeBytes > 250 * 1024 * 1024 || !Number.isFinite(verified.durationSeconds)
      || Math.abs(verified.durationSeconds - job.manifest.targetDurationSeconds) > 1) throw new FilmProductionError("The finished film needs playback verification.", 502, "OUTPUT_UNVERIFIED");
    let profile;
    try { profile = verifiedMediaProfile(verified); }
    catch { throw new FilmProductionError("The finished film needs quality verification.", 502, "OUTPUT_UNVERIFIED"); }
    job.media = { ...select(verified, ["pathname", "sha256", "contentType", "sizeBytes", "durationSeconds"]), ...profile };
    if(verified.speechReview?.passed===true)job.speechReview=verified.speechReview;
    if(verified.audioReview?.passed===true)job.audioReview=verified.audioReview;
    if(verified.visualReview?.passed===true)job.visualReview=verified.visualReview;
    if (job.studioReviewEdit) {
      const { verifyStudioEditArtifact } = await import('./studio-review-edit-artifact.mjs');
      job.studioEditArtifact = await verifyStudioEditArtifact({ email, id, job, studioEditArtifact: verified.studioEditArtifact }, { read });
      if (!await stillOwned()) throw new FilmProductionError("The assembly claim expired.", 409, "ASSEMBLY_CLAIM_EXPIRED");
    }
    delete job.finishingFailure;
    job.status = "completed";
    job.completedAt = stamp();
    await save(productionJobPath(email, id), job, record.etag);
    return completed();
  }
  return {
    prepare, prepareOperatorTest, quoteForPayment, quoteForProductionBudget, advance, advanceUnsubmittedOriginal,
    collectSubmittedSiblings, advancePreRenderCutaway, bindStudioInsert,
    acceptAssembly, scheduleStudioReviewEdit, recordFinishingFailure,
    status: async ({ email, id }) => customerJob((await get(email, id)).value),
    manifest: async ({ email, id }) => { const job = (await get(email, id)).value; return { id: job.id, manifestHash: job.manifestHash, manifest: clone(job.manifest) }; },
    getPrepared: async ({ email, id }) => clone((await get(email, id)).value),
    readiness: () => {
      let available = false;
      try { checkAdapter(adapter); available = true; } catch { /* Keep undocumented providers disabled. */ }
      return { available, preparationAvailable: true, adapter: adapter.id, productionProvider: ["kling", "seedance"].includes(adapter.model) ? adapter.model : null,
        environment: adapter.environment, gaps: available ? [] : [...(adapter.gaps || MAGICLIGHT_GAPS)] };
    },
  };
}

export const filmProduction = createFilmProductionService({
  adapter: falProductionAdapter,
  // Lazy import avoids a construction-time cycle with payment quotes. The
  // payment service verifies the saved account, plan, order and merchant grant.
  authorize: async ({ email, id, manifestHash, authorizationReference, originalShotId, ticketLeaseToken }) =>
    (await import("./film-prerender.mjs")).authorizeFilmProduction({ email, preparedId: id, manifestHash, orderId: authorizationReference, originalShotId, ticketLeaseToken },
      { paymentService: (await import("./payments.mjs")).payments }),
});
export const quoteForPayment = (...args) => filmProduction.quoteForPayment(...args);
