import { list } from '@vercel/blob';
import { digest, readRecord } from './auth.mjs';
import { FAL_MEDIA_HOSTS, falMediaUrl, falRequestPath } from './fal-client.mjs';
import { textEndpoint } from './film-engine-routing.mjs';
import { falPlan, falShotInput } from './fal-production.mjs';
import { SEEDANCE_RECIPE_VERSION } from './fal-qualification.mjs';
import { storedFinishingFailure } from './film-finishing-diagnostics.mjs';
import { parsedAssemblyOverlays } from './film-overlays.mjs';
import { readPreRenderGrant } from './film-prerender.mjs';
import { validateProviderOutput } from './film-production.mjs';
import { verifiedVisualDecision, visualReceiptPath, visualSampleTimes, VISUAL_REVIEW_MODEL } from './film-visual-review.mjs';
import { continuityBinding, validateContinuityDecision } from './film-continuity-review.mjs';
import { validatePrerenderCutaway } from './prerender-cutaway.mjs';
import { validateStudioInsert } from './studio-insert.mjs';
import { continuitySelectionPath, disjointContinuityCuts, wordlessContinuityCut, readContinuitySelection } from './film-continuity-selection.mjs';

import { STILL_EDIT, MOTION_EDIT, GARMENT_GRADE, studioEditPolicy } from './studio-edit-policy.mjs';
export const STUDIO_REVIEW_EDIT_POLICY = STILL_EDIT;
const HASH = /^[a-f0-9]{64}$/, UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = value => digest(JSON.stringify(value));
const ineligible = () => Object.assign(new Error('The visual review does not support a local continuity edit.'), { code: 'STUDIO_REVIEW_EDIT_INELIGIBLE' });
const need = value => { if (!value) throw ineligible(); };
const legacy = ['visualReviewRecovery', 'visualReviewPreclaimResumeHash', 'visualEvidenceRecovery', 'visualEditorialRecovery',
  'visualFinalEditorialRecovery', 'assembledVisualReviewRecovery'];
const expectedRejections = new Set(['STUDIO_REVIEW_EDIT_INELIGIBLE', 'VISUAL_REVIEW_INVALID', 'PRERENDER_INVALID', 'PRERENDER_CUTAWAY_INVALID',
  'OUTPUT_UNVERIFIED', 'PRODUCTION_REVIEW_REQUIRED', 'STUDIO_INSERT_INVALID']);

async function checkJob(email, id, job, read) {
  need(typeof email === 'string' && email === email.trim().toLowerCase() && UUID.test(id || '') && job?.id === id
    && job.ownerHash === digest(email) && job.mode === 'customer' && ['awaiting-assembly', 'completed'].includes(job.status)
    && job.provider?.id === 'fal' && job.provider.model === 'seedance' && job.provider.recipe === SEEDANCE_RECIPE_VERSION
    && job.manifest?.productionPlan?.provider === 'seedance' && job.manifest.visualContinuity?.version === 1
    && HASH.test(job.manifestHash || '') && sha(job.manifest) === job.manifestHash && !job.partialCorrection
    && legacy.every(key => !job[key]) && Array.isArray(job.shots) && job.shots.length > 0 && job.shots.length <= 200
    && job.shots.length === job.manifest.shots?.length && Array.isArray(job.manifest.screenplay?.characters));
  for (const [i, row] of job.shots.entries()) {
    need(row.id === job.manifest.shots[i].id && row.status === 'completed' && row.output);
    if (row.output.kind === 'studio-insert' || row.studioInsert !== undefined) {
      need(job.studioInsert?.shotId === row.id);
    } else validateProviderOutput(row.output, FAL_MEDIA_HOSTS);
  }
  if (job.studioInsert) await validateStudioInsert({ email, id, job, shotId:job.studioInsert.shotId }, { read });
}

function normalBinding(job, index, frameHashes, history) {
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
  return {...binding,...continuityBinding(job, index, history)};
}

function checkEditDecision(job, shot, prior) {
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
  need(scene && typeof shot.dialogue === 'string' && !shot.dialogue.trim()
    && (!scene.dialogue?.length || wordlessContinuityCut(job,shot))
    && typeof shot.visual === 'string' && !parsedAssemblyOverlays(shot.visual).length && !parsedAssemblyOverlays(scene.visual).length
    && Array.isArray(shot.characterIds) && Array.isArray(shot.continuity?.characterIds)
    && sha(shot.characterIds) === sha(shot.continuity.characterIds)
    && shot.characterIds.every(id => characters.some(c => c.id === id && (c.referencePhotoId || c.description?.trim())))
    && !characters.some(c => !shot.characterIds.includes(c.id) && c.name?.trim() && shot.visual.toLowerCase().includes(c.name.trim().toLowerCase())));
}

function originalSample(job, shot, prior) {
  if (Object.hasOwn(prior,'continuityEdit') || Object.hasOwn(prior,'continuityEditVersion')) {
    const index = ['first','middle','last'].indexOf(prior.continuityEdit);
    need(prior.continuityEditVersion === (studioEditPolicy(job.manifest) === MOTION_EDIT ? 2 : 1) && index >= 0);
    return index;
  }
  // Earlier reviews lack an editorial recommendation. The built-in, cast-free
  // reenactment has no scripted physical action and asks for gentle camera motion.
  const defaultVisual = `A respectful, photorealistic reenactment inspired by the supplied family material. Natural light, subtle camera movement. Period: ${job.manifest.era || 'use only confirmed period details'}.`;
  need(studioEditPolicy(job.manifest) === STILL_EDIT && !job.manifest.screenplay.characters.length && !shot.characterIds.length && shot.visual === defaultVisual && !shot.providerContext);
  return 0;
}

async function editContext({ email, id, job, proof }, read) {
  await checkJob(email, id, job, read);
  need(proof && proof.passed === false && proof.version === 1 && proof.reviewVersion === undefined
    && proof.manifestHash === job.manifestHash && HASH.test(proof.bindingHash || '')
    && proof.receiptPath === visualReceiptPath(job.ownerHash, id, proof.bindingHash));
  const index = job.manifest.shots.findIndex(s => s.id === proof.shotId), shot = job.manifest.shots[index];
  need(shot && !job.shots[index].recovery && !job.shots[index].studioInsert && !job.shots[index].output.kind
    && job.prerenderCutaway?.shotId !== shot.id
    && (!job.studioInsert || disjointContinuityCuts(job,shot.id,job.studioInsert.shotId)));
  const [priorRecord, grant] = await Promise.all([read(proof.receiptPath), readPreRenderGrant({ email, id, job, read })]);
  const prior = priorRecord?.value;
  need(grant && job.authorization?.environment === 'production' && job.authorization.manifestHash === job.manifestHash
    && job.authorization.budgetCents === grant.maximumCostCents && job.authorization.quoteReference === grant.quoteReference);
  need(prior?.version === 1 && prior.state === 'reviewed' && prior.model === VISUAL_REVIEW_MODEL
    && [1,2].includes(prior.attempts) && Number.isFinite(Date.parse(prior.createdAt)) && Date.parse(prior.reviewedAt) >= Date.parse(prior.createdAt)
    && prior.binding?.version === 1 && prior.bindingHash === proof.bindingHash && sha(prior.binding) === proof.bindingHash);
  validateContinuityDecision(job, prior);
  const originalBinding = normalBinding(job, index, prior.binding.frameHashes, prior.binding.continuity);
  need(sha(originalBinding) === prior.bindingHash);
  checkEditDecision(job,shot,prior);
  if (job.prerenderCutaway) {
    await validatePrerenderCutaway({ email, id, job, shotId: job.prerenderCutaway.shotId }, { read });
  } else need(!job.shots.some(s => s.recovery));
  const sourceProviderReceiptHash=wordlessContinuityCut(job,shot) ? await verifyNativeSource(job,shot,job.shots[index],read) : null;
  return {index, shot, prior, grant, originalBinding, sourceProviderReceiptHash};
}

async function verifyNativeSource(job, shot, row, read) {
  const key=digest([job.id,job.manifestHash,shot.id].join(':')), identity=digest([job.provider.recipe,'seedance',key].join(':'));
  need(row.requestKey===key && row.providerJobId==='fal-'+identity);
  const contract=falPlan(job.manifest,'seedance').shots.find(s=>s.id===shot.id);
  const provider=(await read(falRequestPath(identity)))?.value, video=provider?.result?.video;
  need(provider?.state==='completed' && provider.identity===identity && HASH.test(provider.inputHash||'')
    && contract && provider.endpoint===contract.endpoint
    && typeof provider.requestId==='string' && provider.requestId.length>0 && video?.url
    && falMediaUrl(video.url)===row.output.url && row.output.contentType==='video/mp4'
    && (!video.file_size || video.file_size===row.output.sizeBytes));
  if (textEndpoint(contract.endpoint)) need(provider.inputHash===sha(falShotInput(job.manifest,contract,'seedance',{})));
  return sha(provider);
}

// The bounded supplementary review is restricted to a native wordless cut.
// An original decision of "none" cannot open a second selection request.
function checkMissingAdvice(job, {shot,prior}) {
  need(!Object.hasOwn(prior,'continuityEdit') && !Object.hasOwn(prior,'continuityEditVersion')
    && wordlessContinuityCut(job,shot) && prior.decision.findings.length===1
    && prior.decision.findings[0]==='wardrobe-change' && prior.decision.cast==='consistent'
    && prior.decision.appearance==='consistent');
}

export async function verifyContinuitySelectionCandidate(input,{read=readRecord}={}) {
  const {job}=input;
  if (job?.status!=='awaiting-assembly' || job.studioReviewEdit) return false;
  const failure=storedFinishingFailure(job);
  if (job.finishingFailure && (failure?.stage!=='visual-review' || failure.reason!=='VISUAL_CONTINUITY_MISMATCH')) return false;
  try {
    const context=await editContext(input,read);
    checkMissingAdvice(job,context);
    return true;
  } catch(error) { if(expectedRejections.has(error?.code)) return false; throw error; }
}

// Used both when the studio registers a matte and later when the purchased film
// is opened. Only the first of those operations requires an active unpaid queue.
export async function verifiedWordlessGradeContext(input,{read=readRecord}={}) {
  const context=await editContext(input,read);
  checkMissingAdvice(input.job,context);
  const selection=await readContinuitySelection({job:input.job,shotId:context.shot.id,prior:context.prior},{read});
  need(selection?.choice==='none' && HASH.test(selection.receiptHash));
  return {...context,selectionReceiptHash:selection.receiptHash};
}

async function markerFor(input, read) {
  const {id,job}=input, context=await editContext(input,read);
  const {shot,prior,grant,originalBinding}=context;
  let sampleIndex, selectionReceiptHash;
  if (!Object.hasOwn(prior,'continuityEdit') && !Object.hasOwn(prior,'continuityEditVersion') && wordlessContinuityCut(job,shot)) {
    checkMissingAdvice(job,context);
    const selection=await readContinuitySelection({job,shotId:shot.id,prior},{read});
    sampleIndex=['first','middle','last'].indexOf(selection?.choice);
    need(sampleIndex>=0 && HASH.test(selection.receiptHash||''));
    selectionReceiptHash=selection.receiptHash;
  } else sampleIndex=originalSample(job,shot,prior);
  return { version: 1, policy: studioEditPolicy(job.manifest), ownerHash: job.ownerHash, preparedId: id, manifestHash: job.manifestHash,
    shotId: shot.id, priorBindingHash: prior.bindingHash, priorReceiptHash: sha(prior), sourceOutputHash: originalBinding.outputHash,
    sourceFrameHashes: [...originalBinding.frameHashes], sampleIndex, sampleAtMs: visualSampleTimes(shot)[sampleIndex],
    sourceFrameHash: originalBinding.frameHashes[sampleIndex], originalGrantHash: sha(grant),
    shots: job.shots.map(row => ({shotId:row.id, outputHash:sha(row.output)})),
    ...(job.studioInsert ? {studioInsertHash:sha(job.studioInsert)} : {}),
    ...(selectionReceiptHash ? {selectionReceiptHash} : {}),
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
  if (marker?.policy === GARMENT_GRADE) {
    const { verifyRegisteredGarmentGrade } = await import('./studio-garment-grade.mjs');
    return verifyRegisteredGarmentGrade({email,id,job},{read});
  }
  need(marker?.version === 1 && marker.policy === studioEditPolicy(job.manifest) && HASH.test(marker.priorBindingHash || ''));
  const proof = { version: 1, passed: false, shotId: marker.shotId, manifestHash: job.manifestHash,
    bindingHash: marker.priorBindingHash, receiptPath: visualReceiptPath(job.ownerHash, id, marker.priorBindingHash) };
  const verified = await markerFor({ email, id, job, proof }, read);
  need(sha(verified) === sha(marker));
  return verified;
}

// Older finishing diagnostics did not include a shot ID. Search only this
// owner's one film and require a single authentic failed normal review.
async function failedReviewProof({ email, id, job }, { read = readRecord, listBlobs = list } = {}) {
  const failure = storedFinishingFailure(job);
  if (failure?.stage !== 'visual-review' || failure.state !== 'attention' || failure.reason !== 'VISUAL_CONTINUITY_MISMATCH' || job.studioReviewEdit) return null;
  try { await checkJob(email,id,job,read); } catch (error) { if (expectedRejections.has(error?.code)) return null; throw error; }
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
  return proof ?? null;
}

export async function findStudioReviewFailure(input,deps={}) {
  const proof=await failedReviewProof(input,deps);
  if (!proof || !await verifyContinuitySelectionCandidate({...input,proof},deps)) return null;
  const read=deps.read || readRecord;
  return await read(continuitySelectionPath(input.job)) ? null : proof;
}

export async function findStudioReviewEditProof(input,deps={}) {
  const proof=await failedReviewProof(input,deps);
  return proof && await planStudioReviewEdit({...input,proof},deps) ? proof : null;
}
