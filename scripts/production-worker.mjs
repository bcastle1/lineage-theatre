// Run on a durable Node/FFmpeg host, never inside a request-limited API handler.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm, mkdir, readdir, stat } from "node:fs/promises";
import { tmpdir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { get, put } from "@vercel/blob";
import { digest, readRecord, writeRecord } from "../api/_lib/auth.mjs";
import { createFilmProductionService, validateProviderOutput, validateProviderAudio, unavailableMagicLightAdapter } from "../api/_lib/film-production.mjs";
import { verifiedMediaProfile } from "../api/_lib/media-profile.mjs";
import { createProductionQueue } from "../api/_lib/production-queue.mjs";
import { createPaymentsService } from "../api/_lib/payments.mjs";
import { createHostedCheckoutService } from "../api/_lib/hosted-checkout.mjs";
import { assembleFilm } from "./assemble-film.mjs";
import { verifyPacedFilmSoundtrack } from './paced-film-speech.mjs';
import { hasTrailerScoreRuntime } from './trailer-score.mjs';
import { TRAILER_SCORE_VERSIONS } from '../api/_lib/trailer-score.mjs';
import { nativeAudioSource, pacedSeedance, verifiedPacedSpeechReceipt } from '../api/_lib/paced-speech-receipt.mjs';
import { falProductionAdapter } from "../api/_lib/fal-production.mjs";
import { workerRoutingCapability } from "../api/_lib/film-engine-routing.mjs";
import { createRemoteProductionAuthorization } from "../api/_lib/remote-production-authorization.mjs";
import { markFinishingFailure } from '../api/_lib/film-finishing-diagnostics.mjs';
import { createFilmVisualReviewer } from './review-film-visuals.mjs';
import { verifyFilmVisualReceipts } from '../api/_lib/film-visual-review.mjs';
import { authorizeFilmProduction, createFilmPreRenderService } from '../api/_lib/film-prerender.mjs';
import { readVisualReviewRecovery } from '../api/_lib/film-visual-review-recovery.mjs';
import { applyFilmTextCorrections } from './apply-film-text-correction.mjs';
import { applyStudioReviewEdit, studioEditFileHash } from './apply-studio-review-edit.mjs';
import { bindStudioEditArtifact, verifyStudioEditArtifact } from '../api/_lib/studio-review-edit-artifact.mjs';
import { validateStudioInsert } from '../api/_lib/studio-insert.mjs';
import { readPackagedStudioInsert, verifyStudioInsertRow } from './studio-insert-clip.mjs';

const MAX_BYTES = 250 * 1024 * 1024;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const workerTempRoot = process.env.LINEAGE_WORKER_TEMP_ROOT || join(tmpdir(), "lineage-production-worker");
const markerName = ".lineage-worker.json";
const finishingError = (message, reason) => markFinishingFailure(new Error(message), null, reason);
function processRunning(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; } }
export async function cleanStaleWorkerDirectories(rootValue = workerTempRoot, { now = Date.now(), isRunning = processRunning } = {}) {
  const root = resolve(rootValue);
  await mkdir(root, { recursive: true });
  let removed = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^lineage-worker-[A-Za-z0-9]+$/.test(entry.name)) continue;
    const path = resolve(root, entry.name);
    if (dirname(path) !== root) continue;
    try {
      const markerPath = join(path, markerName);
      if ((await stat(markerPath)).size > 2048) continue;
      const marker = JSON.parse(await readFile(markerPath, "utf8"));
      if (marker.kind !== "lineage-film-worker-v1" || marker.host !== hostname() || !Number.isSafeInteger(marker.pid) || marker.pid < 1
        || !Number.isFinite(marker.createdAt) || now - marker.createdAt < 3600_000 || isRunning(marker.pid)) continue;
      await rm(path, { recursive: true, force: true }); removed++;
    } catch { /* Never delete an unrecognized or unreadable directory. */ }
  }
  return removed;
}
async function boundedBytes(stream, expected, { hashOnly = false } = {}) {
  if (!stream || !Number.isSafeInteger(expected) || expected < 16 || expected > MAX_BYTES) throw finishingError("Invalid media size.", "MEDIA_SIZE_INVALID");
  const reader = stream.getReader(), chunks = [], hash = hashOnly ? createHash('sha256') : null; let length = 0;
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      length += next.value.byteLength;
      if (length > expected) throw finishingError("Media size changed.", "MEDIA_SIZE_CHANGED");
      if (hash) hash.update(next.value); else chunks.push(next.value);
    }
    if (length !== expected) throw finishingError("Media download was incomplete.", "MEDIA_DOWNLOAD_INCOMPLETE");
    return hash ? hash.digest('hex') : Buffer.concat(chunks, length);
  } finally { await reader.cancel().catch(() => {}); }
}

async function downloadProductionMedia(verified, fetchImpl) {
  const response = await fetchImpl(verified.url, { redirect: "error", credentials: "omit", cache: "no-store",
    headers: { Accept: verified.contentType }, signal: AbortSignal.timeout(120_000) });
  const contentType = response.headers.get("content-type")?.split(";")[0];
  const length = response.headers.get("content-length");
  if (response.status !== 200 || contentType !== verified.contentType || (length !== null && Number(length) !== verified.sizeBytes)) {
    await response.body?.cancel(); throw finishingError("The provider clip could not be verified.", "MEDIA_RESPONSE_INVALID");
  }
  return boundedBytes(response.body, verified.sizeBytes);
}
export async function downloadProductionClip(output, allowedHosts, { fetchImpl = fetch } = {}) {
  return downloadProductionMedia(validateProviderOutput(output, allowedHosts), fetchImpl);
}
export async function downloadProductionAudio(output, allowedHosts, { fetchImpl = fetch } = {}) {
  return downloadProductionMedia(validateProviderAudio(output, allowedHosts), fetchImpl);
}

function checkedSeedanceAudio(report, manifest, hasInsert = false) {
  return report?.audioReview?.passed === true && report.audioReview.source === nativeAudioSource(manifest, hasInsert)
    && report.audioReview.verification === 'audio-decode-and-duration' && report.audioReview.transcriptVerified === false;
}

export async function verifyPublishedFilm({ email, id, manifestHash, artifact, manifest }, { getBlob = get, read = readRecord } = {}) {
  try {
  verifiedMediaProfile(artifact);
  if (!artifact || artifact.technicalSample !== false || artifact.playable !== true || artifact.hasAudio !== true
    || manifest.productionPlan?.provider === 'seedance' && !(pacedSeedance(manifest)
      ? verifiedPacedSpeechReceipt(artifact, manifest) : checkedSeedanceAudio(artifact, manifest))
    || artifact.manifestHash !== manifestHash || !/^[a-f0-9]{64}$/.test(artifact.sha256 || "")
    || artifact.pathname !== `production/media/${digest(email)}/${id}/${artifact.sha256}.mp4`
    || artifact.contentType !== "video/mp4" || !Number.isFinite(artifact.durationSeconds)
    || Math.abs(artifact.durationSeconds - manifest.targetDurationSeconds) > 1) throw finishingError("The assembled artifact is invalid.", "STORED_ARTIFACT_INVALID");
  const stored = await getBlob(artifact.pathname, { access: "private", useCache: false });
  if (!stored?.stream) throw finishingError("The private film has not been stored.", "STORED_MEDIA_MISSING");
  if (stored.blob.size !== artifact.sizeBytes || stored.blob.contentType !== "video/mp4") {
    await stored.stream.cancel(); throw finishingError("The stored film changed.", "STORED_MEDIA_CHANGED");
  }
  const storedHash = await boundedBytes(stored.stream, artifact.sizeBytes, { hashOnly: true });
  if (storedHash !== artifact.sha256) throw finishingError("The private film checksum does not match.", "STORED_CHECKSUM_MISMATCH");
  await verifyFilmVisualReceipts({ email, id, manifestHash, manifest, review: artifact.visualReview, artifact }, { read });
  return { ...artifact, playable: true };
  } catch (error) { throw markFinishingFailure(error, 'stored-verification'); }
}

export function createWorkerAssembly({ adapter = unavailableMagicLightAdapter, fetchImpl = fetch, putBlob = put,
  assemble = assembleFilm, reviewVisuals = createFilmVisualReviewer(), prepareClips,
  read = readRecord, recoveryFor = readVisualReviewRecovery, applyTextCorrections = applyFilmTextCorrections,
  write = writeRecord, applyReviewEdit = applyStudioReviewEdit, checkInsert = validateStudioInsert,
  checkReviewEdit = async (input, deps) => (await import('../api/_lib/studio-review-edit.mjs')).verifyExactStudioReviewEdit(input, deps),
  ffmpeg = process.env.FFMPEG_PATH || "ffmpeg", ffprobe = process.env.FFPROBE_PATH, tempRoot = workerTempRoot } = {}) {
  return async ({ email, id, job, stillOwned, onReviewedMismatch, reviewRemainingOriginals, continuitySelectionShotId }) => {
    let stage = 'assembly';
    try {
    if (job.status !== "awaiting-assembly" || job.shots.length !== job.manifest.shots.length
      || job.shots.some(shot => shot.status !== "completed") || adapter.available !== true) throw finishingError("The film is not ready for assembly.", "ASSEMBLY_NOT_READY");
    if (prepareClips !== undefined) throw finishingError('This worker uses the provider soundtrack.', 'NATIVE_AUDIO_REQUIRED');
    const seedance = job.manifest.productionPlan?.provider === 'seedance';
    const insertRows = job.shots.filter(row => row.output?.kind === 'studio-insert' || row.studioInsert !== undefined);
    if (insertRows.length !== Number(Boolean(job.studioInsert)) || job.studioInsert &&
      (!pacedSeedance(job.manifest) || !job.manifest.visualContinuity || insertRows[0].id !== job.studioInsert.shotId
        || job.studioReviewEdit?.shotId === job.studioInsert.shotId || job.visualReviewRecovery || job.assembledVisualReviewRecovery))
      throw finishingError('The studio insert requires its original grant and review.', 'VISUAL_REVIEW_REQUIRED');
    const checkStudioSource = async () => {
      if (!await stillOwned()) throw finishingError('The worker claim expired.', 'WORKER_CLAIM_EXPIRED');
      const marker = await checkInsert({email,id,job,shotId:job.studioInsert.shotId}, {read});
      verifyStudioInsertRow(job, insertRows[0], marker);
    };
    if (job.studioInsert) await checkStudioSource();
    if (job.studioReviewEdit && (!seedance || !job.manifest.visualContinuity || job.assembledVisualReviewRecovery || job.visualReviewRecovery))
      throw finishingError('The approved studio edit requires ordinary visual review.', 'VISUAL_REVIEW_REQUIRED');
    const root = resolve(tempRoot);
    await mkdir(root, { recursive: true });
    const work = await mkdtemp(join(root, "lineage-worker-"));
    try {
      await writeFile(join(work, markerName), JSON.stringify({ kind: "lineage-film-worker-v1", pid: process.pid, host: hostname(), createdAt: Date.now() }), { flag: "wx" });
      const clips = [];
      stage = 'download';
      for (const [index, shot] of job.shots.entries()) {
        if (!await stillOwned()) throw finishingError("The worker claim expired.", "WORKER_CLAIM_EXPIRED");
        if (seedance && shot.output?.audio !== undefined)
          throw finishingError('These scenes require embedded provider audio.', 'NATIVE_AUDIO_REQUIRED');
        const local = job.studioInsert?.shotId === shot.id;
        const bytes = local ? await readPackagedStudioInsert() : await downloadProductionClip(shot.output, adapter.outputHosts, { fetchImpl });
        if (shot.output.sha256 && sha256(bytes) !== shot.output.sha256)
          throw finishingError('The preserved scene checksum changed.', 'STORED_CHECKSUM_MISMATCH');
        const path = join(work, `clip-${index}.${shot.output.contentType === "video/mp4" ? "mp4" : "webm"}`);
        await writeFile(path, bytes, { flag: "wx" });
        const clip = { shotId: shot.id, path, ...(local ? {studioInsert: shot.studioInsert} : {}) };
        if (shot.output.audio !== undefined) {
          if (!await stillOwned()) throw finishingError("The worker claim expired.", "WORKER_CLAIM_EXPIRED");
          const audio = validateProviderAudio(shot.output.audio, adapter.outputHosts);
          const extension = { "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/webm": "webm" }[audio.contentType];
          const audioBytes = await downloadProductionAudio(audio, adapter.outputHosts, { fetchImpl });
          clip.audioPath = join(work, `audio-${index}.${extension}`);
          await writeFile(clip.audioPath, audioBytes, { flag: "wx" });
        }
        clips.push(clip);
      }
      const outputPath = join(work, "film.mp4");
      stage = 'visual-review';
      let workingClips = clips;
      if (job.visualReviewRecovery?.textCorrections !== undefined) {
        if (!await stillOwned()) throw finishingError('The worker claim expired.', 'WORKER_CLAIM_EXPIRED');
        if (!await recoveryFor(job, { read })) throw finishingError('The text correction needs an approved recovery.', 'VISUAL_REVIEW_REQUIRED');
        workingClips = await applyTextCorrections({ job, clips, work, ffmpeg });
        if (!await stillOwned()) throw finishingError('The worker claim expired.', 'WORKER_CLAIM_EXPIRED');
        if (!await recoveryFor(job, { read })) throw finishingError('The text correction recovery changed.', 'VISUAL_REVIEW_REQUIRED');
      }
      const assembledReview = job.assembledVisualReviewRecovery?.policy === 'assembled-ending-review-v6';
      if (job.assembledVisualReviewRecovery && (!assembledReview || !job.manifest.visualContinuity))
        throw finishingError('The assembled-film review requires verification.', 'VISUAL_REVIEW_REQUIRED');
      let report, bytes, visualReview = null, studioEditArtifact;
      async function prepareStudioEdit() {
        if (!job.studioReviewEdit) return;
        if (!seedance || !job.manifest.visualContinuity || assembledReview || workingClips !== clips
          || !await stillOwned() || !await checkReviewEdit({ email, id, job }, { read }))
          throw finishingError('The approved studio edit changed.', 'VISUAL_REVIEW_REQUIRED');
        const edited = await applyReviewEdit({ job, clips, work, ffmpeg, ffprobe });
        if (!await stillOwned() || !await checkReviewEdit({ email, id, job }, { read }))
          throw finishingError('The approved studio edit changed.', 'VISUAL_REVIEW_REQUIRED');
        studioEditArtifact = await bindStudioEditArtifact({ email, id, job, studioEditArtifact: edited.studioEditArtifact }, { read, write });
        workingClips = edited.clips;
      }
      async function confirmStudioBytes() {
        if (job.studioInsert) {
          await checkStudioSource();
          const clip = workingClips.find(clip => clip.shotId === job.studioInsert.shotId);
          if (clip?.studioInsert !== insertRows[0].studioInsert || await studioEditFileHash(clip.path) !== job.studioInsert.sha256)
            throw finishingError('The reviewed studio insert changed.', 'STORED_CHECKSUM_MISMATCH');
        }
        if (!studioEditArtifact) return;
        const i = job.shots.findIndex(s => s.id === studioEditArtifact.shotId);
        if (i < 0 || workingClips[i]?.shotId !== job.shots[i].id || !await stillOwned()
          || !await checkReviewEdit({ email, id, job }, { read }))
          throw finishingError('The approved studio edit changed.', 'VISUAL_REVIEW_REQUIRED');
        const [sourceHash, correctedHash] = await Promise.all([studioEditFileHash(clips[i].path), studioEditFileHash(workingClips[i].path)]);
        if (sourceHash !== studioEditArtifact.sourceSha256 || correctedHash !== studioEditArtifact.sha256)
          throw finishingError('The reviewed clip changed.', 'STORED_CHECKSUM_MISMATCH');
        await verifyStudioEditArtifact({ email, id, job, studioEditArtifact }, { read });
      }
      const assembleAndVerify = async () => {
        stage = 'assembly';
        if (!await stillOwned()) throw finishingError('The worker claim expired.', 'WORKER_CLAIM_EXPIRED');
        await confirmStudioBytes();
        report = await assemble({ manifest: job.manifest, manifestHash: job.manifestHash, clips: workingClips, outputPath, ffmpeg, technicalSample: false });
        verifiedMediaProfile(report);
        const size = (await stat(outputPath)).size;
        if (size > MAX_BYTES || report.sizeBytes !== size || report.sha256 !== await studioEditFileHash(outputPath)
          || report.manifestHash !== job.manifestHash || !Number.isFinite(report.durationSeconds)
          || Math.abs(report.durationSeconds - job.manifest.targetDurationSeconds) > 1
          || seedance && !checkedSeedanceAudio(report, job.manifest, Boolean(job.studioInsert))
          || report.hasAudio !== true || report.playable !== true || report.technicalSample !== false)
          throw finishingError('Assembly verification failed.', 'ASSEMBLY_REPORT_INVALID');
        if (pacedSeedance(job.manifest)) {
          stage = 'speech-review';
          report = await verifyPacedFilmSoundtrack({ manifest: job.manifest, manifestHash: job.manifestHash,
            report, outputPath, work, ffmpeg, stillOwned, visualReview });
          if (report.sizeBytes > MAX_BYTES || !verifiedPacedSpeechReceipt(report, job.manifest))
            throw finishingError('The verified soundtrack changed.', 'STORED_CHECKSUM_MISMATCH');
        }
      };
      // This recovery reviews the actual composed ending, including its labels
      // and disclosure. Earlier policies retain their review-before-assembly gate.
      if (assembledReview) await assembleAndVerify();
      if (job.manifest.visualContinuity) {
        stage = 'visual-review';
        if (!await stillOwned()) throw finishingError('The worker claim expired.', 'WORKER_CLAIM_EXPIRED');
        await prepareStudioEdit();
        const reviewCurrent = () => reviewVisuals({ email, id, job, clips: workingClips, work, ffmpeg, stillOwned, reviewRemainingOriginals,
          ...(!studioEditArtifact && continuitySelectionShotId ? { continuitySelectionShotId } : {}),
          ...(studioEditArtifact ? { studioEditArtifact } : {}),
          ...(assembledReview ? { assembled: { path: outputPath, sha256: report.sha256,
            sizeBytes: report.sizeBytes, durationSeconds: report.durationSeconds } } : {}) });
        try { visualReview = await reviewCurrent(); }
        catch (error) {
          if (!seedance || studioEditArtifact || assembledReview || workingClips !== clips || !error?.reviewProof || typeof onReviewedMismatch !== 'function') throw error;
          const updated = await onReviewedMismatch(error.reviewProof);
          if (!updated) throw error;
          // Only an editorial authorization may change here. Retain the
          // downloaded bytes only when every source still belongs to this job.
          if (!updated.studioReviewEdit || updated.id !== job.id || updated.ownerHash !== job.ownerHash || updated.status !== 'awaiting-assembly'
            || updated.manifestHash !== job.manifestHash || digest(JSON.stringify(updated.manifest)) !== job.manifestHash
            || digest(JSON.stringify(updated.shots)) !== digest(JSON.stringify(job.shots))
            || JSON.stringify(updated.studioInsert) !== JSON.stringify(job.studioInsert))
            throw finishingError('The studio edit belongs to different footage.', 'VISUAL_REVIEW_REQUIRED');
          job = updated;
          if (job.studioInsert) await checkStudioSource();
          await prepareStudioEdit();
          visualReview = await reviewCurrent();
        }
        if (visualReview?.passed !== true) throw finishingError('Film continuity was not verified.', 'VISUAL_REVIEW_REQUIRED');
        if (assembledReview) {
          // Read again after inference and publish this exact immutable buffer.
          // A changed working file must never reuse the review of earlier bytes.
          const reviewedBytes = await readFile(outputPath);
          if (reviewedBytes.length !== report.sizeBytes || sha256(reviewedBytes) !== report.sha256)
            throw finishingError('The reviewed assembled film changed.', 'STORED_CHECKSUM_MISMATCH');
          bytes = reviewedBytes;
        }
      }
      if (!assembledReview) await assembleAndVerify();
      await confirmStudioBytes();
      if (!await stillOwned()) throw finishingError("The worker claim expired.", "WORKER_CLAIM_EXPIRED");
      if (!bytes) {
        bytes = await readFile(outputPath);
        if (bytes.length !== report.sizeBytes || sha256(bytes) !== report.sha256)
          throw finishingError('The verified film changed before upload.', 'STORED_CHECKSUM_MISMATCH');
      }
      const pathname = `production/media/${digest(email)}/${id}/${report.sha256}.mp4`;
      // Immutable, content-addressed publication: retrying a lost response never
      // overwrites a different film. Readback verifies both new and prior writes.
      stage = 'private-upload';
      try {
        await putBlob(pathname, bytes, { access: "private", addRandomSuffix: false, allowOverwrite: false,
          contentType: "video/mp4", cacheControlMaxAge: 60 });
      } catch { /* A complete matching private readback is the only success signal. */ }
      const artifact = { ...report, pathname, ...(visualReview ? { visualReview } : {}), ...(studioEditArtifact ? { studioEditArtifact } : {}) };
      // acceptAssembly verifies the private readback before marking completion,
      // including a lost upload response. Avoid downloading the same film twice.
      // Retain captions privately; failed caption publication cannot claim success.
      const captions = await readFile(`${outputPath}.vtt`);
      const captionPath = pathname.replace(/\.mp4$/, ".vtt");
      try { await putBlob(captionPath, captions, { access: "private", addRandomSuffix: false, allowOverwrite: false, contentType: "text/vtt" }); }
      catch { /* A duplicate immutable caption object is harmless; film delivery is independent. */ }
      return artifact;
    } finally {
      // Delete only this invocation's newly created directory under the chosen root.
      if (dirname(resolve(work)) === root && basename(work).startsWith("lineage-worker-")) await rm(work, { recursive: true, force: true });
    }
    } catch (error) { throw markFinishingFailure(error, stage); }
  };
}

export function createProductionWorker({ adapter = falProductionAdapter, paymentService, ...dependencies } = {}) {
  const read = dependencies.read || dependencies.readRecordImpl;
  const write = dependencies.write || dependencies.writeRecordImpl;
  // Quotes and generation must use this worker's same configured adapter. A
  // callback to the web singleton could otherwise quote a different provider.
  let film;
  const productionQuote = input => film.quoteForProductionBudget(input);
  const hosted = dependencies.hostedCheckout || createHostedCheckoutService({ ...dependencies, read, write, productionQuote });
  const baseAuthorizer = paymentService || (process.env.LINEAGE_WORKER_SECRET
    ? createRemoteProductionAuthorization({ adapter })
    : createPaymentsService({ ...dependencies, read, write, hostedCheckout: hosted, productionQuote }));
  const authorizer = paymentService || process.env.LINEAGE_WORKER_SECRET ? baseAuthorizer : {
    authorizeProduction: input => authorizeFilmProduction(input, { paymentService: baseAuthorizer, read,
      preRenderService: createFilmPreRenderService({ ...dependencies, read, write, film }) }),
  };
  film = createFilmProductionService({ ...dependencies, adapter,
    readRecordImpl: read,
    writeRecordImpl: write,
    authorize: ({ email, id, manifestHash, authorizationReference, originalShotId, ticketLeaseToken }) =>
      authorizer.authorizeProduction({ email, preparedId: id, manifestHash, orderId: authorizationReference,
        ...(originalShotId ? { originalShotId, ticketLeaseToken } : {}) }),
    verifyAssembledMedia: value => verifyPublishedFilm(value, dependencies) });
  const queue = createProductionQueue({ ...dependencies, read, write, film, paymentService: authorizer,
    authorizeCutaway: dependencies.authorizeCutaway || baseAuthorizer.authorizeCutaway });
  const assemble = createWorkerAssembly({ ...dependencies, adapter, read, write });
  return { runBatch: options => queue.runBatch({ ...options, assemble }), readiness: film.readiness };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => !["--once", "--check"].includes(arg)) || args.length !== 1)
    throw new Error("Usage: node scripts/production-worker.mjs --check | --once");
  const worker = createProductionWorker();
  const readiness = worker.readiness();
  await readPackagedStudioInsert();
  const scoreCapability = {trailerVersion:1,...(await hasTrailerScoreRuntime() ? {trailerScoreVersion:1,trailerScoreVersions:TRAILER_SCORE_VERSIONS} : {})};
  const routing = workerRoutingCapability();
  if (args[0] === "--check") {
    process.stdout.write(`${JSON.stringify({ available: readiness.available, provider: readiness.adapter, model: falProductionAdapter.model,...scoreCapability,...routing,
      recipe: falProductionAdapter.modelVersion, workerProtocol: 2, preRenderAuthorizationVersion: 1, studioReviewEditVersion: 1, studioInsertVersion: 1, pacedSpeechVersion: 1, stagingVersion: 1, cutGroundingVersion: 2,
      storageConfigured: Boolean(process.env.BLOB_READ_WRITE_TOKEN), gaps: readiness.gaps })}\n`);
    return;
  }
  if (!readiness.available || !process.env.BLOB_READ_WRITE_TOKEN) throw new Error("Worker is not configured: connect the documented provider and private storage before processing jobs.");
  await cleanStaleWorkerDirectories();
  const healthPath='production/worker-health.json';
  const heartbeat=async()=>{
    const old=await readRecord(healthPath);
    await writeRecord(healthPath, {
      version: 1, ready: true, workerProtocol: 2,...scoreCapability,...routing, preRenderAuthorizationVersion: 1, partialCorrectionVersion: 1, partialCorrectionRetryVersion: 1, narrationSuccessorVersion: 1, sceneContextSuccessorVersion: 1, model: falProductionAdapter.model, recipe: falProductionAdapter.modelVersion,
      referencePhotoVersion: 1, deliveryChecksVersion: 1, visualChecksVersion: 1, studioReviewEditVersion: 1, studioInsertVersion: 1, pacedSpeechVersion: 1, stagingVersion: 1, cutGroundingVersion: 2, checkedAt: new Date().toISOString(),
    }, old?.etag);
  };
  await heartbeat();
  const pulse=setInterval(()=>void heartbeat().catch(()=>{}),30000);pulse.unref();
  let cursor;
  try { do {
    const result = await worker.runBatch({ cursor, limit: 20 });
    cursor = result.cursor;
    process.stdout.write(`${JSON.stringify({ completed: result.completed, pending: result.pending, attention: result.attention, skipped: result.skipped })}\n`);
  } while (cursor); } finally {clearInterval(pulse);}
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { process.stderr.write("Production worker could not run. Check provider activation, private storage, and worker configuration. No automatic charge or submission retry was performed.\n"); process.exitCode = 1; });
}
