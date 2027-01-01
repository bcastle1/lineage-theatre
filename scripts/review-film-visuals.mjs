import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { visualSampleTimes, visualReviewSampleTimes, boundedVisualJson, validStudioEditArtifact, studioReviewRole, visualReceiptPath } from '../api/_lib/film-visual-review.mjs';
import { studioInsertReviewBinding } from '../api/_lib/studio-insert-review-binding.mjs';
import { dialogueSampleTimes, stagedFilm } from '../api/_lib/film-performance-review.mjs';
import { continuitySources, reviewsContinuity } from '../api/_lib/film-continuity-review.mjs';
import { digest } from '../api/_lib/auth.mjs';
import { markFinishingFailure } from '../api/_lib/film-finishing-diagnostics.mjs';

const failed = reason => markFinishingFailure(Object.assign(new Error('Visual continuity needs review before delivery.'), { code: reason }), 'visual-review', reason);
export async function extractVisualFrame({ path, atMs, maxAtMs = 30_000, ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg', spawnImpl = spawn, signal }) {
  if (typeof path !== 'string' || !path || !Number.isSafeInteger(atMs) || atMs < 0
    || !Number.isSafeInteger(maxAtMs) || maxAtMs < 1 || maxAtMs > 600_000 || atMs > maxAtMs) throw failed('VISUAL_REVIEW_REQUIRED');
  return new Promise((resolve, reject) => {
    const child = spawnImpl(ffmpeg, ['-v', 'error', '-nostdin', '-ss', (atMs / 1000).toFixed(3),
      '-protocol_whitelist', 'file,pipe', '-i', path, '-frames:v', '1', '-vf', 'scale=768:768:force_original_aspect_ratio=decrease',
      '-q:v', '3', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'], ...(signal ? { signal } : {}) });
    const chunks = []; let size = 0, over = false;
    const timer = setTimeout(() => { child.kill(); reject(failed('VISUAL_REVIEW_UNAVAILABLE')); }, 30_000);
    child.stdout.on('data', bytes => { size += bytes.length; if (size > 250_000) { over = true; child.kill(); } else chunks.push(bytes); });
    child.on('error', () => { clearTimeout(timer); reject(failed('VISUAL_REVIEW_UNAVAILABLE')); });
    child.on('close', code => { clearTimeout(timer); if (over || code !== 0 || size < 100) reject(failed('VISUAL_REVIEW_UNAVAILABLE'));
      else resolve(`data:image/jpeg;base64,${Buffer.concat(chunks).toString('base64')}`); });
  });
}
export function createRemoteVisualReview({ env = process.env, fetchImpl = fetch } = {}) {
  return async body => {
    if (!/^[a-f0-9]{64}$/.test(env.LINEAGE_WORKER_SECRET || '')) throw failed('VISUAL_REVIEW_UNAVAILABLE');
    const payload = JSON.stringify({ ...body, action: 'review-film-visuals', workerProtocol: 2 });
    if (Buffer.byteLength(payload) > 3_500_000) throw failed('VISUAL_REVIEW_REQUIRED');
    const response = await fetchImpl('https://lineagetheater.com/api/production-worker', { method: 'POST', redirect: 'error',
      credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(170_000),
      headers: { Authorization: `Bearer ${env.LINEAGE_WORKER_SECRET}`, 'Content-Type': 'application/json' },
      body: payload });
    if (!response.ok) {
      let result; try { result = await boundedVisualJson(response, 4096); } catch { /* Fixed fallback only. */ }
      throw failed(['VISUAL_REVIEW_UNCERTAIN', 'VISUAL_REVIEW_INVALID', 'VISUAL_REVIEW_AUTH_REQUIRED'].includes(result?.code)
        ? result.code : 'VISUAL_REVIEW_UNAVAILABLE');
    }
    return boundedVisualJson(response, 4096);
  };
}
export function createFilmVisualReviewer({ extract = extractVisualFrame, review = createRemoteVisualReview() } = {}) {
  return async ({ email, id, job, clips, ffmpeg, stillOwned, work, assembled, studioEditArtifact, reviewRemainingOriginals, continuitySelectionShotId }) => {
    if (!job.manifest.visualContinuity) return null;
    const assembledRecovery = job.assembledVisualReviewRecovery;
    if (Boolean(job.studioReviewEdit) !== Boolean(studioEditArtifact)
      || studioEditArtifact && !validStudioEditArtifact(studioEditArtifact, job.studioReviewEdit)) throw failed('VISUAL_REVIEW_REQUIRED');
    if (assembledRecovery && (assembledRecovery.policy !== 'assembled-ending-review-v6'
      || !assembled || typeof assembled.path !== 'string' || !assembled.path
      || !/^[a-f0-9]{64}$/.test(assembled.sha256 || '') || !Number.isSafeInteger(assembled.sizeBytes)
      || assembled.sizeBytes < 16 || assembled.sizeBytes > 250 * 1024 * 1024
      || !Number.isFinite(assembled.durationSeconds) || assembled.durationSeconds <= 0 || assembled.durationSeconds > 600
      || Math.abs(assembled.durationSeconds - job.manifest.targetDurationSeconds) > 1)) throw failed('VISUAL_REVIEW_REQUIRED');
    const allOriginals = reviewRemainingOriginals === true && job.mode === 'customer' && stagedFilm(job.manifest) && !assembledRecovery;
    const selecting = shot => allOriginals && !studioEditArtifact && shot.id === continuitySelectionShotId;
    const proofs = [], failures = [], history = new Map();
    const sources = job.manifest.shots.map((_,index) => continuitySources(job,index));
    const lastUse = new Map();
    const sampleKey = ({shotId,atMs}) => shotId + ':' + atMs;
    sources.forEach((rows,index) => rows.forEach(row => lastUse.set(sampleKey(row),index)));
    let previousFrame;
    const extractCurrent = async (index, shot, signal) => {
      const clip = clips[index]; if (clip?.shotId !== shot.id) throw failed('VISUAL_REVIEW_REQUIRED');
      const assembledTarget = assembledRecovery?.shotId === shot.id;
      const frames = [];
      for (const localAtMs of selecting(shot) ? dialogueSampleTimes(shot) : visualReviewSampleTimes(job, shot)) {
        signal?.throwIfAborted();
        const atMs = assembledTarget ? shot.startMs + localAtMs : localAtMs;
        let dataUrl = await extract({ path: assembledTarget ? assembled.path : clip.path,
          atMs, ffmpeg, ...(signal ? { signal } : {}), ...(assembledTarget ? { maxAtMs: Math.ceil(assembled.durationSeconds * 1000) } : {}) });
        // Keep the three original samples, boundary and both prior images
        // byte-identical for edits and replay. Only shrink unusually large
        // supplemental samples, keeping twelve images under the 3.5 MB cap.
        if (reviewsContinuity(job) && dataUrl.length > 220_000 && !visualSampleTimes(shot).includes(localAtMs)) {
          const bytes = await sharp(Buffer.from(dataUrl.slice(23),'base64'),{limitInputPixels:768*768})
            .resize({width:640,height:640,fit:'inside',withoutEnlargement:true}).jpeg({quality:80}).toBuffer();
          dataUrl = 'data:image/jpeg;base64,'+bytes.toString('base64');
        }
        frames.push({shotId:shot.id,atMs,dataUrl});
      }
      return frames;
    };
    let nextFrames;
    for (const [index, shot] of job.manifest.shots.entries()) {
      if (!await stillOwned()) throw failed('WORKER_CLAIM_EXPIRED');
      if (nextFrames?.status === 'rejected') throw nextFrames.reason;
      const frames = nextFrames ? nextFrames.value : await extractCurrent(index, shot);
      const assembledTarget = assembledRecovery?.shotId === shot.id;
      const previous = job.manifest.shots[index - 1], role = studioReviewRole(job, shot.id);
      if (previous && previous.sceneIndex === shot.sceneIndex) {
        if (assembledTarget) {
          const atMs = previous.startMs + visualSampleTimes(previous)[2];
          frames.push({ shotId: previous.id, atMs, dataUrl: await extract({ path: assembled.path, atMs, ffmpeg,
            maxAtMs: Math.ceil(assembled.durationSeconds * 1000) }) });
        } else frames.push(previousFrame);
      }
      previousFrame = frames.find(frame => frame.atMs === visualSampleTimes(shot)[2]);
      const continuityFrames = sources[index].map(source => {
        const key = sampleKey(source), prior = history.get(key);
        if (!prior) throw failed('VISUAL_REVIEW_REQUIRED');
        if (lastUse.get(key) === index) history.delete(key);
        return prior;
      });
      if (!await stillOwned()) throw failed('WORKER_CLAIM_EXPIRED');
      const reviewCurrent = review({ email, preparedId: id, manifestHash: job.manifestHash, shotId: shot.id, frames,
        ...(continuityFrames.length ? {continuityFrames} : {}),
        ...(selecting(shot) ? { continuitySelection:true } : {}),
        ...(role ? { studioEditArtifact } : {}),
        ...(assembledTarget ? { assembledArtifact: { sha256: assembled.sha256, sizeBytes: assembled.sizeBytes,
          durationSeconds: assembled.durationSeconds } } : {}) });
      // Only a definitive, authenticated review can be collected alongside later
      // cuts. A lost lease, malformed receipt or uncertain remote call stops work.
      const next = job.manifest.productionPlan?.provider === 'seedance' && job.manifest.shots[index + 1];
      const prefetch = new AbortController();
      const checked = Promise.resolve(reviewCurrent).then(proof => { if (!allOriginals && proof?.passed !== true) prefetch.abort(); return proof; },
        error => { prefetch.abort(); throw error; });
      const [reviewed, decoded] = await Promise.allSettled([checked, next ? extractCurrent(index + 1, next, prefetch.signal) : null]);
      nextFrames = next ? decoded : null;
      if (reviewed.status === 'rejected') throw reviewed.reason;
      const proof = reviewed.value;
      if (!await stillOwned()) throw failed('WORKER_CLAIM_EXPIRED');
      if (proof?.version !== 1 || proof.manifestHash !== job.manifestHash || proof.shotId !== shot.id
        || JSON.stringify(proof.studioInsert) !== JSON.stringify(studioInsertReviewBinding(job, shot, previous))
        || !/^[a-f0-9]{64}$/.test(proof.bindingHash || '') || typeof proof.receiptPath !== 'string') throw failed('VISUAL_REVIEW_REQUIRED');
      if (assembledTarget && (proof.reviewVersion !== 6 || proof.assembledArtifact?.sha256 !== assembled.sha256
        || proof.assembledArtifact?.sizeBytes !== assembled.sizeBytes
        || proof.assembledArtifact?.durationSeconds !== assembled.durationSeconds)) throw failed('VISUAL_REVIEW_REQUIRED');
      if (role && (proof.reviewVersion !== 7 || !validStudioEditArtifact(proof.studioEditArtifact, job.studioReviewEdit)
        || proof.studioEditArtifact.sha256 !== studioEditArtifact.sha256 || proof.studioEditArtifact.sourceSha256 !== studioEditArtifact.sourceSha256)
        || !role && (proof.studioEditArtifact || proof.reviewVersion === 7)) throw failed('VISUAL_REVIEW_REQUIRED');
      for (const frame of frames) {
        if (frame.shotId===shot.id && lastUse.has(sampleKey(frame)))
          history.set(sampleKey(frame), {...frame,bindingHash:proof.bindingHash});
      }
      if (proof.passed !== true) {
        const error = failed(proof.failureReason === 'VISUAL_EVIDENCE_INSUFFICIENT'
          ? 'VISUAL_EVIDENCE_INSUFFICIENT' : 'VISUAL_CONTINUITY_MISMATCH');
        if (proof.passed === false && proof.receiptPath === visualReceiptPath(digest(email), id, proof.bindingHash)) {
          error.reviewProof = { version: 1, passed: false, manifestHash: job.manifestHash, shotId: shot.id,
            bindingHash: proof.bindingHash, receiptPath: proof.receiptPath, ...(proof.reviewVersion ? { reviewVersion: proof.reviewVersion } : {}) };
        }
        if (!allOriginals || !error.reviewProof || !['VISUAL_EVIDENCE_INSUFFICIENT','VISUAL_CONTINUITY_MISMATCH'].includes(proof.failureReason)) throw error;
        failures.push(error);
        continue;
      }
      proofs.push(proof);
    }
    if (failures.length) {
      const [error] = failures;
      // A one-cut editorial change cannot authorize several unresolved changes.
      if (failures.length > 1) delete error.reviewProof;
      throw error;
    }
    const result = { version: 1, manifestHash: job.manifestHash, passed: true,
      sampling: assembledRecovery ? 'assembled-ending-and-retained-scene-evidence'
        : job.visualEditorialRecovery ? 'editorial-expanded-evidence-and-same-scene-boundary'
        : job.visualEvidenceRecovery ? 'expanded-evidence-and-same-scene-boundary'
        : reviewsContinuity(job) ? 'action-and-dialogue-samples-with-cross-shot-continuity'
        : job.manifest.productionPlan?.stagingVersion===1 ? 'action-and-dialogue-samples-with-same-scene-boundary'
        : 'three-frames-per-cut-and-same-scene-boundary', shots: proofs };
    if (work) await writeFile(join(work, 'visual-review.json'), JSON.stringify(result), { flag: 'wx' });
    return result;
  };
}
