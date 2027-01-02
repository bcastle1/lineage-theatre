import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { get } from "@vercel/blob";
import { digest, readRecord, userPath } from "./auth.mjs";
import { isOwner } from "./access.mjs";
import { buildFilmManifest, fictionalOperatorProject } from "./film-production.mjs";
import { planKlingShots, planSeedanceShots, savedSeedancePlanningOptions } from "./kling-film-plan.mjs";
import { savedKlingPlanningOptions } from "./kling-character-binding.mjs";
import { mediaPath, metadataPath, parseRange, MAX_FILM_BYTES } from "./archive.mjs";
import { readPaidFilmCorrection } from "./paid-film-correction.mjs";
import { pacedSeedance, verifiedPacedSpeechReceipt } from './paced-speech-receipt.mjs';
import { studioInsertReviewBinding } from './studio-insert-review-binding.mjs';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;

export class ProductionMediaError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}
const unavailable = () => new ProductionMediaError("The finished film is currently unavailable. Please retry.", 503);
const notFound = () => new ProductionMediaError("This finished film was not found.", 404);
const invalidMedia = () => new ProductionMediaError("The finished film needs playback verification.", 409);
const paymentRequired = () => new ProductionMediaError("Complete payment for this film before watching or downloading it. Check your payment status after paying.", 402);
function mediaOwner(email) {
  if (typeof email !== "string" || email.length > 254 || !/^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(email)) throw notFound();
  return email.toLowerCase();
}

// Only a completed server job can name a media object. A prefix match alone
// would permit sibling files, traversal, or a client-supplied provider URL.
export function validateStoredProductionMedia(job, email) {
  return validateProductionMediaByOwnerHash(job, digest(mediaOwner(email)));
}
// Funding records store only the owner hash. Playback still authenticates the
// email above and checks payment separately before allowing a media read.
export function validateProductionMediaByOwnerHash(job, ownerHash) {
  if (!HASH.test(ownerHash || "") || !job || !UUID.test(job.id || "") || job.ownerHash !== ownerHash) throw notFound();
  if (job.status !== "completed") throw new ProductionMediaError("This film is not ready to watch yet.", 409);
  const media = job.media;
  if (job.studioInsert || job.visualReview?.shots?.some(proof => proof.studioInsert)) {
    const shots = job.manifest?.shots, proofs = job.visualReview?.shots;
    if (!job.studioInsert || !Array.isArray(shots) || !Array.isArray(proofs) || proofs.length !== shots.length
      || !shots.some(shot => shot.id === job.studioInsert.shotId)) throw invalidMedia();
    for (const [i,shot] of shots.entries()) {
      const expected = studioInsertReviewBinding(job, shot, shots[i-1]);
      if (proofs[i]?.shotId !== shot.id || JSON.stringify(proofs[i].studioInsert) !== JSON.stringify(expected)
        || expected?.role === 'current' && job.shots?.[i]?.studioInsert !== expected.grantHash) throw invalidMedia();
    }
  }
  if (pacedSeedance(job.manifest) && !verifiedPacedSpeechReceipt({ sha256: media?.sha256,
    manifestHash: job.manifestHash, audioReview: job.audioReview, visualReview: job.visualReview }, job.manifest)) throw invalidMedia();
  if (!media || !HASH.test(media.sha256 || "") || media.contentType !== "video/mp4"
    || media.pathname !== `production/media/${ownerHash}/${job.id}/${media.sha256}.mp4`
    || !Number.isSafeInteger(media.sizeBytes) || media.sizeBytes < 16 || media.sizeBytes > MAX_FILM_BYTES
    || !Number.isFinite(media.durationSeconds) || media.durationSeconds <= 0 || media.durationSeconds > 600) throw invalidMedia();
  return Object.fromEntries(["pathname", "sha256", "contentType", "sizeBytes", "durationSeconds"].map(key => [key, media[key]]));
}

export async function requireFinishedFilmPayment({ job, email, actor, read, now }) {
  if (!HASH.test(job.manifestHash || "") || !job.manifest || digest(JSON.stringify(job.manifest)) !== job.manifestHash) throw invalidMedia();
  // The owner's fixed fictional sample remains an operator preview. A role or
  // test flag alone never exempts a customer's film from payment.
  if (job.mode === "operator-test") {
    const current = (await read(userPath(email)))?.value;
    const built = buildFilmManifest(fictionalOperatorProject());
    const fixedManifest = job.provider?.id === "fal" && job.provider.model === "seedance" && job.manifest.productionPlan?.provider === "seedance"
      ? planSeedanceShots(built.manifest,savedSeedancePlanningOptions(job.manifest)) : job.provider?.id === "fal" && job.provider.model === "kling"
      ? planKlingShots(built.manifest, savedKlingPlanningOptions(job.manifest)) : built.manifest;
    const fixed = { manifest: fixedManifest, manifestHash: digest(JSON.stringify(fixedManifest)) };
    if (!isOwner(actor) || actor.email !== email || actor.mustChangePassword || !isOwner(current)
      || current.email !== email || current.mustChangePassword || job.manifestHash !== fixed.manifestHash
      || job.filmId !== fixed.manifest.filmId || !Array.isArray(job.shots) || job.shots.length !== fixed.manifest.shots.length
      || job.shots.some((shot, index) => shot.id !== fixed.manifest.shots[index].id)) throw paymentRequired();
    return;
  }
  if (job.mode !== "customer" || job.authorization?.environment !== "production"
    || job.authorization.manifestHash !== job.manifestHash) throw paymentRequired();
  if (job.authorization.correctionId) {
    try {
      const context = await readPaidFilmCorrection({ email, job, correctionId: job.authorization.correctionId, read, now });
      if (!context || job.authorization.originalOrderId !== context.grant.originalOrderId
        || job.authorization.quoteReference !== context.grant.quote.quoteReference
        || job.authorization.budgetCents !== context.grant.quote.maximumCostCents
        || job.provider?.id !== "fal" || job.provider.model !== context.grant.model || job.provider.recipe !== context.grant.recipe) throw paymentRequired();
      await context.recheck();
      return;
    } catch { throw paymentRequired(); }
  }
  // Match the persisted identity used by both checkout services. Older live
  // processor orders used the unscoped identity; only a confirmed live record
  // may qualify there. No browser-supplied order ID or payment flag is read.
  let orderId = digest(`${email}:production:${job.manifestHash}`);
  let record = await read(`payments/orders/${orderId}.json`);
  if (!record) {
    orderId = digest(`${email}:${job.manifestHash}`);
    record = await read(`payments/orders/${orderId}.json`);
  }
  const order = record?.value;
  if (!order || order.id !== orderId || order.customerEmail !== email || order.preparedId !== job.id
    || order.manifestHash !== job.manifestHash || order.filmId !== job.filmId || order.status !== "captured"
    || typeof order.capturedAt !== "string" || !Number.isFinite(Date.parse(order.capturedAt)) || Date.parse(order.capturedAt) > now()
    || order.currency !== "USD" || !Number.isSafeInteger(order.amountCents) || order.amountCents <= 0 || order.amountCents > 100_000_000
    || order.refundedCents !== 0 || order.refundOperation || order.checkOperation || order.provider !== "quickbooks"
    || order.merchantBinding?.environment !== "production" || !HASH.test(order.merchantBinding.grantId || "")) throw paymentRequired();
  if (order.deliveryFlow === 'render-before-payment-v1') {
    try {
      const { readPreRenderGrant } = await import('./film-prerender.mjs');
      const grant = await readPreRenderGrant({ email, id: job.id, job, read });
      if (!grant || order.preRenderGrantId !== grant.id || order.artifactSha256 !== job.media?.sha256
        || order.amountCents !== grant.amountCents || order.providerCostCents !== grant.providerCostCents
        || job.authorization.budgetCents !== grant.maximumCostCents || job.authorization.quoteReference !== grant.quoteReference) throw paymentRequired();
    } catch { throw paymentRequired(); }
  }
  if (order.checkoutMethod === "quickbooks-hosted-invoice") {
    const paid = order.accountingPayments;
    if (order.confirmationSource !== "quickbooks-accounting" || !/^[0-9]{1,30}$/.test(order.invoiceId || "")
      || !/^[0-9]{1,30}$/.test(order.merchantBinding.realmId || "") || order.balanceCents !== 0
      || typeof order.accountingCheckedAt !== "string" || !Number.isFinite(Date.parse(order.accountingCheckedAt)) || Date.parse(order.accountingCheckedAt) > now()
      || !Array.isArray(paid) || paid.length < 1 || paid.length > 100
      || paid.some(payment => !/^[0-9]{1,30}$/.test(payment?.id || "") || !Number.isSafeInteger(payment.allocatedCents) || payment.allocatedCents <= 0)
      || new Set(paid.map(payment => payment.id)).size !== paid.length
      || paid.reduce((sum, payment) => sum + payment.allocatedCents, 0) !== order.amountCents) throw paymentRequired();
  } else if (order.checkoutMethod !== undefined || !/^[A-Za-z0-9_-]{1,128}$/.test(order.providerChargeId || "")) throw paymentRequired();
  return orderId;
}

export function playbackEditionPath(email, preparedId) {
  if (typeof preparedId !== "string" || !UUID.test(preparedId)) throw notFound();
  return `production/playback-editions/${digest(mediaOwner(email))}/${preparedId}.json`;
}

async function resolvePaidEdition({ job, email, original, orderId, read }) {
  const record = await read(playbackEditionPath(email, job.id));
  if (record == null) return original;
  const edition = record.value;
  if (edition?.version !== 1 || edition.ownerHash !== job.ownerHash || edition.preparedId !== job.id
    || edition.filmId !== job.filmId || edition.manifestHash !== job.manifestHash
    || edition.originalSha256 !== original.sha256 || edition.orderId !== orderId
    || typeof edition.archiveId !== "string" || !UUID.test(edition.archiveId)
    || typeof edition.sha256 !== "string" || !HASH.test(edition.sha256)
    || typeof edition.evidenceSha256 !== "string" || !HASH.test(edition.evidenceSha256)
    || typeof edition.archiveEtag !== "string" || !/^"[!#-~]{1,200}"$/.test(edition.archiveEtag)
    || !Number.isSafeInteger(edition.sizeBytes) || edition.sizeBytes < 16 || edition.sizeBytes > MAX_FILM_BYTES
    || !Number.isFinite(edition.durationSeconds) || edition.durationSeconds <= 0 || edition.durationSeconds > 600) throw invalidMedia();

  const archived = (await read(metadataPath(email, edition.archiveId)))?.value;
  const pathname = mediaPath(email, edition.archiveId, "video/mp4");
  if (!archived || archived.ownerEmail !== email || archived.id !== edition.archiveId || archived.pending
    || archived.duration !== edition.durationSeconds || archived.video?.contentType !== "video/mp4"
    || archived.video.pathname !== pathname || archived.video.size !== edition.sizeBytes
    || archived.video.etag !== edition.archiveEtag) throw invalidMedia();
  return { pathname, contentType: "video/mp4", sizeBytes: edition.sizeBytes, durationSeconds: edition.durationSeconds,
    sha256: edition.sha256, archiveEtag: edition.archiveEtag };
}

function exactLength(expected) {
  let received = 0;
  return new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length;
      if (received > expected) return callback(unavailable());
      callback(null, chunk);
    },
    flush(callback) { callback(received === expected ? undefined : unavailable()); },
  });
}

function sendError(req, res, error) {
  if (res.headersSent || res.destroyed) { res.destroy(); return; }
  for (const name of ["Content-Length", "Content-Range", "Content-Disposition", "ETag", "Accept-Ranges"]) res.removeHeader?.(name);
  const known = error instanceof ProductionMediaError ? error
    : error?.code === "PRODUCTION_NOT_FOUND" ? notFound() : unavailable();
  res.statusCode = known.status;
  res.setHeader("Content-Type", "application/json");
  res.end(req.method === "HEAD" ? undefined : JSON.stringify({ message: known.message }));
}

// The caller must obtain email from its authenticated session. No URL or path
// from the request is passed to Blob; getPrepared scopes the job to that user.
export async function streamProductionMedia({ req, res, email, id, filmProduction, actor, read = readRecord, now = Date.now, getBlob = get, download = false,
  resolveStoredMedia = validateStoredProductionMedia }) {
  let upstream;
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Vary", "Cookie");
  res.setHeader("X-Content-Type-Options", "nosniff");
  try {
    if (!["GET", "HEAD"].includes(req.method)) {
      res.setHeader("Allow", "GET, HEAD");
      throw new ProductionMediaError("Method not allowed.", 405);
    }
    const owner = mediaOwner(email);
    if (typeof id !== "string" || !UUID.test(id)) throw new ProductionMediaError("Choose a valid production reference.", 400);
    const job = await filmProduction.getPrepared({ email: owner, id });
    if (job?.id !== id) throw notFound();
    // A separate owner-only review route supplies its own immutable preview
    // validator. Ordinary delivery always requires a completed job.
    const original = await resolveStoredMedia(job, owner);
    const orderId = await requireFinishedFilmPayment({ job, email: owner, actor, read, now });
    const media = orderId && resolveStoredMedia === validateStoredProductionMedia
      ? await resolvePaidEdition({ job, email: owner, original, orderId, read }) : original;
    const etag = `"sha256-${media.sha256}"`;
    let range;
    try {
      range = parseRange(req.headers?.["if-range"] && req.headers["if-range"] !== etag ? null : req.headers?.range, media.sizeBytes);
    } catch (error) {
      if (error.status !== 416) throw error;
      res.statusCode = 416;
      res.setHeader("Content-Range", `bytes */${media.sizeBytes}`);
      res.setHeader("Accept-Ranges", "bytes");
      return res.end();
    }
    const expectedLength = range?.length ?? media.sizeBytes;
    upstream = await getBlob(media.pathname, {
      access: "private", useCache: false,
      headers: { "accept-encoding": "identity", ...(range ? { Range: range.header } : {}) },
    });
    if (!upstream?.stream) throw notFound();
    // Blob's SDK normalizes even 206 responses to statusCode 200. Verify the
    // actual range and metadata instead of relying on that normalized status.
    if (upstream.statusCode !== 200 || upstream.blob?.pathname !== media.pathname
      || upstream.blob?.contentType !== media.contentType || upstream.blob?.size !== expectedLength
      || upstream.headers?.get("content-type") !== media.contentType
      || upstream.headers?.get("content-length") !== String(expectedLength)
      || (media.archiveEtag && (upstream.blob.etag !== media.archiveEtag || upstream.headers?.get("etag") !== media.archiveEtag))
      || upstream.headers?.get("content-range") !== (range?.contentRange ?? null)
      || ![null, "identity"].includes(upstream.headers?.get("content-encoding"))) {
      throw new ProductionMediaError("The finished film could not be loaded safely. Please retry.", 502);
    }
    res.statusCode = range ? 206 : 200;
    res.setHeader("Content-Type", media.contentType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Length", String(expectedLength));
    res.setHeader("Content-Disposition", `${download === true ? "attachment" : "inline"}; filename="${id}.mp4"`);
    res.setHeader("ETag", etag);
    if (range) res.setHeader("Content-Range", range.contentRange);
    if (req.method === "HEAD") {
      await upstream.stream.cancel();
      upstream = undefined;
      return res.end();
    }
    const source = Readable.fromWeb(upstream.stream);
    upstream = undefined;
    await pipeline(source, exactLength(expectedLength), res);
  } catch (error) {
    if (upstream?.stream) await upstream.stream.cancel().catch(() => {});
    return sendError(req, res, error);
  }
}
