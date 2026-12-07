import { list } from '@vercel/blob';
import { digest, readRecord } from './auth.mjs';
import { FAL_MEDIA_HOSTS } from './fal-client.mjs';
import { SEEDANCE_RECIPE_VERSION } from './fal-qualification.mjs';
import { storedFinishingFailure } from './film-finishing-diagnostics.mjs';
import { parsedAssemblyOverlays } from './film-overlays.mjs';
import { readPreRenderGrant } from './film-prerender.mjs';
import { validateProviderOutput } from './film-production.mjs';
import { verifiedVisualDecision, visualReceiptPath, visualSampleTimes, VISUAL_REVIEW_MODEL } from './film-visual-review.mjs';
import { validatePrerenderCutaway } from './prerender-cutaway.mjs';

import { STILL_EDIT, MOTION_EDIT, studioEditPolicy } from './studio-edit-policy.mjs';
export const STUDIO_REVIEW_EDIT_POLICY = STILL_EDIT;
const HASH = /^[a-f0-9]{64}$/, UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = value => digest(JSON.stringify(value));
const ineligible = () => Object.assign(new Error('The visual review does not support a local continuity edit.'), { code: 'STUDIO_REVIEW_EDIT_INELIGIBLE' });
const need = value => { if (!value) throw ineligible(); };
const legacy = ['visualReviewRecovery', 'visualReviewPreclaimResumeHash', 'visualEvidenceRecovery', 'visualEditorialRecovery',
  'visualFinalEditorialRecovery', 'assembledVisualReviewRecovery'];
const expectedRejections = new Set(['STUDIO_REVIEW_EDIT_INELIGIBLE', 'VISUAL_REVIEW_INVALID', 'PRERENDER_INVALID', 'PRERENDER_CUTAWAY_INVALID',
  'OUTPUT_UNVERIFIED', 'PRODUCTION_REVIEW_REQUIRED']);

function checkJob(email, id, job) {
  need(typeof email === 'string' && email === email.trim().toLowerCase() && UUID.test(id || '') && job?.id === id
    && job.ownerHash === digest(email) && job.mode === 'customer' && ['awaiting-assembly', 'completed'].includes(job.status)
    && job.provider?.id === 'fal' && job.provider.model === 'seedance' && job.provider.recipe === SEEDANCE_RECIPE_VERSION
    && job.manifest?.productionPlan?.provider === 'seedance' && job.manifest.visualContinuity?.version === 1
    && HASH.test(job.manifestHash || '') && sha(job.manifest) === job.manifestHash && !job.partialCorrection
    && legacy.every(key => !job[key]) && Array.isArray(job.shots) && job.shots.length > 0 && job.shots.length <= 200
    && job.shots.length === job.manifest.shots?.length && Array.isArray(job.manifest.screenplay?.characters));
  for (const [i, row] of job.shots.entries()) {
    need(row.id === job.manifest.shots[i].id && row.status === 'completed' && row.output);
    validateProviderOutput(row.output, FAL_MEDIA_HOSTS);
  }
}

function normalBinding(job, index, frameHashes) {
  const source = job.shots[index], shot = job.manifest.shots[index];
  const preceding = index > 0 && job.manifest.shots[index - 1].sceneIndex === shot.sceneIndex ? job.shots[index - 1] : null;
  need(Array.isArray(frameHashes) && frameHashes.length === (preceding ? 4 : 3) && frameHashes.every(v => HASH.test(v)));
  const binding = { version: 1, manifestHash: job.manifestHash, shotId: shot.id, outputHash: sha(source.output),
    precedingOutputHash: preceding ? sha(preceding.output) : null, frameHashes };
  const cutaway = job.prerenderCutaway;
  if (cutaway && preceding?.id === cutaway.shotId) {
    binding.cutaway = { role: 'preceding', shotId: cutaway.shotId, alternativeId: cutaway.alternativeId,
      operationIdentity: cutaway.operationIdentity, inputHash: cutaway.inputHash, fingerprint: cutaway.fingerprint };
  }
  return binding;
}

function editSample(job, shot, prior) {
  const d = verifiedVisualDecision(prior.decision, true);
  need(!d.passed && d.wardrobe === 'mismatch' && d.sceneAction === 'consistent' && d.imageIntegrity === 'consistent'
    && ['consistent','unverifiable'].includes(d.appearance) && ['consistent','unverifiable'].includes(d.cast)
    && d.findings.includes('wardrobe-change') && new Set(d.findings).size === d.findings.length
    && d.findings.every(f => f === 'wardrobe-change' || f === 'insufficient-visible-evidence'));
  const characters = job.manifest.screenplay.characters;
  const unknown = [d.appearance, d.cast].includes('unverifiable');
  need(!unknown || characters.length === 0);
  need(!d.findings.includes('insufficient-visible-evidence') || unknown);
  const scene = job.manifest.screenplay.scenes?.[shot.sceneIndex];
  need(scene && typeof shot.dialogue === 'string' && !shot.dialogue.trim() && !scene.dialogue?.length
    && typeof shot.visual === 'string' && !parsedAssemblyOverlays(shot.visual).length && !parsedAssemblyOverlays(scene.visual).length
    && Array.isArray(shot.characterIds) && Array.isArray(shot.continuity?.characterIds)
    && sha(shot.characterIds) === sha(shot.continuity.characterIds)
    && shot.characterIds.every(id => characters.some(c => c.id === id && (c.referencePhotoId || c.description?.trim())))
    && !characters.some(c => !shot.characterIds.includes(c.id) && c.name?.trim() && shot.visual.toLowerCase().includes(c.name.trim().toLowerCase())));
  if (prior.continuityEdit !== undefined || prior.continuityEditVersion !== undefined) {
    const index = ['first','middle','last'].indexOf(prior.continuityEdit);
    need(prior.continuityEditVersion === (studioEditPolicy(job.manifest) === MOTION_EDIT ? 2 : 1) && index >= 0);
    return index;
  }
  // Earlier reviews lack an editorial recommendation. The built-in, cast-free
  // reenactment has no scripted physical action and asks for gentle camera motion.
  const defaultVisual = `A respectful, photorealistic reenactment inspired by the supplied family material. Natural light, subtle camera movement. Period: ${job.manifest.era || 'use only confirmed period details'}.`;
  need(studioEditPolicy(job.manifest) === STILL_EDIT && !characters.length && !shot.characterIds.length && shot.visual === defaultVisual && !shot.providerContext);
  return 0;
}

async function markerFor({ email, id, job, proof }, read) {
  checkJob(email, id, job);
  need(proof && proof.passed === false && proof.version === 1 && proof.reviewVersion === undefined
    && proof.manifestHash === job.manifestHash && HASH.test(proof.bindingHash || '')
    && proof.receiptPath === visualReceiptPath(job.ownerHash, id, proof.bindingHash));
  const index = job.manifest.shots.findIndex(s => s.id === proof.shotId), shot = job.manifest.shots[index];
  need(shot && !job.shots[index].recovery && job.prerenderCutaway?.shotId !== shot.id);
  const [priorRecord, grant] = await Promise.all([read(proof.receiptPath), readPreRenderGrant({ email, id, job, read })]);
  const prior = priorRecord?.value;
  need(grant && job.authorization?.environment === 'production' && job.authorization.manifestHash === job.manifestHash
    && job.authorization.budgetCents === grant.maximumCostCents && job.authorization.quoteReference === grant.quoteReference);
  need(prior?.version === 1 && prior.state === 'reviewed' && prior.model === VISUAL_REVIEW_MODEL
    && [1,2].includes(prior.attempts) && Number.isFinite(Date.parse(prior.createdAt)) && Date.parse(prior.reviewedAt) >= Date.parse(prior.createdAt)
    && prior.binding?.version === 1 && prior.bindingHash === proof.bindingHash && sha(prior.binding) === proof.bindingHash);
  const originalBinding = normalBinding(job, index, prior.binding.frameHashes);
  need(sha(originalBinding) === prior.bindingHash);
  const sampleIndex = editSample(job, shot, prior);
  if (job.prerenderCutaway) {
    await validatePrerenderCutaway({ email, id, job, shotId: job.prerenderCutaway.shotId }, { read });
  } else need(!job.shots.some(s => s.recovery));
  return { version: 1, policy: studioEditPolicy(job.manifest), ownerHash: job.ownerHash, preparedId: id, manifestHash: job.manifestHash,
    shotId: shot.id, priorBindingHash: prior.bindingHash, priorReceiptHash: sha(prior), sourceOutputHash: originalBinding.outputHash,
    sourceFrameHashes: [...originalBinding.frameHashes], sampleIndex, sampleAtMs: visualSampleTimes(shot)[sampleIndex],
    sourceFrameHash: originalBinding.frameHashes[sampleIndex], originalGrantHash: sha(grant),
    shots: job.shots.map(row => ({shotId:row.id, outputHash:sha(row.output)})),
    ...(job.prerenderCutaway ? { cutawayHash: sha(job.prerenderCutaway) } : {}) };
}

export async function planStudioReviewEdit({ email, id, job, proof }, { read = readRecord } = {}) {
  if (job?.status !== 'awaiting-assembly' || job.studioReviewEdit) return null;
  if (job.finishingFailure) {
    const f = storedFinishingFailure(job);
    if (f?.stage !== 'visual-review' || f.reason !== 'VISUAL_CONTINUITY_MISMATCH') return null;
  }
  try { return await markerFor({ email, id, job, proof }, read); }
  catch (error) { if (expectedRejections.has(error?.code)) return null; throw error; }
}

export async function verifyExactStudioReviewEdit({ email, id, job }, { read = readRecord } = {}) {
  const marker = job?.studioReviewEdit;
  need(marker?.version === 1 && marker.policy === studioEditPolicy(job.manifest) && HASH.test(marker.priorBindingHash || ''));
  const proof = { version: 1, passed: false, shotId: marker.shotId, manifestHash: job.manifestHash,
    bindingHash: marker.priorBindingHash, receiptPath: visualReceiptPath(job.ownerHash, id, marker.priorBindingHash) };
  const verified = await markerFor({ email, id, job, proof }, read);
  need(sha(verified) === sha(marker));
  return verified;
}

// Older finishing diagnostics did not include a shot ID. Search only this
// owner's one film and require a single authentic failed normal review.
export async function findStudioReviewEditProof({ email, id, job }, { read = readRecord, listBlobs = list } = {}) {
  const failure = storedFinishingFailure(job);
  if (failure?.stage !== 'visual-review' || failure.state !== 'attention' || failure.reason !== 'VISUAL_CONTINUITY_MISMATCH' || job.studioReviewEdit) return null;
  try { checkJob(email,id,job); } catch (error) { if (expectedRejections.has(error?.code)) return null; throw error; }
  const prefix = `production/visual-reviews/${job.ownerHash}/${id}/`, paths = new Set(), cursors = new Set();
  let cursor, proof;
  do {
    const page = await listBlobs({prefix, limit:Math.min(100,201-paths.size), ...(cursor ? {cursor} : {})});
    if (!Array.isArray(page?.blobs) || page.blobs.length + paths.size > 200) return null;
    for (const {pathname} of page.blobs) {
      if (!pathname?.startsWith(prefix) || !/^[a-f0-9]{64}\.json$/.test(pathname.slice(prefix.length)) || paths.has(pathname)) return null;
      paths.add(pathname);
      const row = (await read(pathname))?.value;
      if (!row || row.version !== 1 || row.state !== 'reviewed' || row.model !== VISUAL_REVIEW_MODEL
        || row.binding?.manifestHash !== job.manifestHash || !HASH.test(row.bindingHash || '') || sha(row.binding) !== row.bindingHash
        || pathname !== visualReceiptPath(job.ownerHash,id,row.bindingHash)) return null;
      let decision;
      try { decision = verifiedVisualDecision(row.decision, true); } catch (error) { if (error?.code === 'VISUAL_REVIEW_INVALID') return null; throw error; }
      if (decision.passed) continue;
      if (proof) return null;
      proof = { version:1, passed:false, manifestHash:job.manifestHash, shotId:row.binding.shotId,
        bindingHash:row.bindingHash, receiptPath:pathname, failureReason:'VISUAL_CONTINUITY_MISMATCH' };
    }
    if (page.hasMore && (!page.blobs.length || !page.cursor || cursors.has(page.cursor) || paths.size >= 200)) return null;
    cursor = page.hasMore ? page.cursor : null;
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return proof && await planStudioReviewEdit({email,id,job,proof},{read}) ? proof : null;
}
