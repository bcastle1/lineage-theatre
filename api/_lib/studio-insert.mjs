import { digest, readRecord, userPath } from './auth.mjs';
import { accessStatusForUser } from './access.mjs';
import { falRequestPath } from './fal-client.mjs';
import { textEndpoint } from './film-engine-routing.mjs';
import { falPlan, falShotInput, SEEDANCE_RECIPE_VERSION } from './fal-production.mjs';
import { policyMemoryPath, seedancePolicyBinding } from './fal-policy-cutaway.mjs';
import { parsedAssemblyOverlays } from './film-overlays.mjs';
import { stagedFilm } from './film-performance-review.mjs';
import { productionJobPath } from './film-production.mjs';
import { PRERENDER_FLOW, readPreRenderGrant } from './film-prerender.mjs';
import { productionQueuePath } from './production-queue.mjs';
import { validatePrerenderCutaway } from './prerender-cutaway.mjs';
import { STUDIO_INSERT_ASSET as asset } from './studio-insert-asset.mjs';

const sha = v => digest(JSON.stringify(v));
const hash = /^[a-f0-9]{64}$/;
const requestId = /^[\w-]{8,100}$/;
const policy = 'studio-contextual-material-insert-v1';
const requireProof = ok => {
  if (!ok) throw Object.assign(new Error('The studio insert could not be verified.'), { code:'STUDIO_INSERT_INVALID' });
};
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const sameWords = s => s.trim().toLowerCase().replace(/\s+/g,' ');
const fabric = /\bblack\s+taffeta\s+(?:skirt|dress|gown|fabric|cloth)\b/i;
const place = /\b(?:church|chapel|pew)\b/i;
const pew = '(?:in|on|at) (?:a|the|her|his|their) (?:church |chapel )?pew';
const leadingPlace = new RegExp('^' + pew + ',?\\s+', 'i');
const trailingPlace = new RegExp('(?:,?\\s+)' + pew + '$', 'i');
const quietGesture = /^([\p{L}][\p{L} .’'-]{0,70}?) (?:gently |slowly )?(?:smooths|straightens|arranges) (?:the|her|his|their) black (?:taffeta )?(?:skirt|dress|gown) (?:over|across|on) (?:her|his|their) (?:knees|lap)$/iu;

function actorInFabricBeat(beat) {
  const sentence = beat.trim().replace(/[.!]$/, '');
  const action = sentence.replace(leadingPlace, '').replace(trailingPlace, '');
  return action !== sentence ? quietGesture.exec(action)?.[1] : null;
}

function visiblyPresentFabric(visual) {
  return typeof visual === 'string' && visual.split(/[.!?\n]/).some(sentence =>
    fabric.test(sentence) && !/\b(?:not|never|without|instead of|unlike|imagines?)\b/i.test(sentence));
}

// This catalog entry depicts fabric in a chapel. Its use intentionally omits
// the original actor's quiet gesture. A spoken turn or a different event
// requires its own footage. The actor and textile must share source evidence.
export function studioInsertSubject(manifest, shotId) {
  const shot = manifest?.shots?.find(row => row.id === shotId);
  if (!stagedFilm(manifest) || !shot || shot.targetDurationMs !== asset.durationMs
    || shot.dialogue !== '' || shot.narration !== '' || shot.staging?.speechMode !== 'none'
    || !same(shot.staging.speakerIds, []) || typeof shot.visualBeat !== 'string') return null;
  const scene = manifest.screenplay.scenes[shot.sceneIndex];
  const actorName = actorInFabricBeat(shot.visualBeat);
  if (!actorName || !scene || typeof scene.visual !== 'string' || !scene.visual.includes(shot.visualBeat)
    || shot.visual !== scene.visual || !place.test(scene.visual) || parsedAssemblyOverlays(scene.visual).length
    || shot.staging.firstAction !== shot.visualBeat || shot.staging.lastAction !== shot.visualBeat
    || !same(shot.characterIds,scene.characterIds) || !same(shot.continuity?.characterIds,scene.characterIds)
    || !same(shot.sourceIds,scene.sourceIds) || !scene.sourceIds.length || !scene.dramatization?.trim()) return null;
  const sceneCast = manifest.screenplay.characters.filter(c => scene.characterIds.includes(c.id));
  const eligible = sceneCast.filter(c => c.basis === 'documented' && typeof c.name === 'string'
    && [c.name,c.name.split(/\s+/)[0]].some(name => sameWords(name) === sameWords(actorName)));
  if (sceneCast.length !== scene.characterIds.length || eligible.length !== 1 || sceneCast.some(c => c.referencePhotoId)) return null;
  const actor = eligible[0];
  const sourceIds = scene.sourceIds.filter(id => actor.sourceIds.includes(id)
    && manifest.sources.some(source => source.id === id && hash.test(source.evidenceHash)));
  const source = manifest.screenplay.scenes.find(s => s.characterIds.includes(actor.id)
    && visiblyPresentFabric(s.visual) && s.sourceIds.some(id => sourceIds.includes(id)));
  if (!source) return null;
  return {actorId:actor.id,sceneHash:sha(scene),subjectSourceSceneHash:sha(source),originalBeatHash:sha(shot.visualBeat),
    evidenceIds:source.sourceIds.filter(id=>sourceIds.includes(id))};
}

export function studioInsertOutput(marker) {
  requireProof(marker?.assetId === asset.id && marker.sha256 === asset.sha256);
  return {kind:'studio-insert',assetId:asset.id,sha256:asset.sha256,contentType:'video/mp4',sizeBytes:asset.sizeBytes,
    durationSeconds:asset.durationMs/1000,width:asset.width,height:asset.height};
}

async function verifiedMarker(email, id, job, originalShot, read) {
  const shotId=originalShot?.id, subject=studioInsertSubject(job.manifest,shotId);
  requireProof(subject && job.id === id && job.ownerHash === digest(email) && job.filmId === job.manifest.filmId
    && job.provider?.recipe === SEEDANCE_RECIPE_VERSION && job.prerenderCutaway?.state === 'completed'
    && job.prerenderCutaway.shotId !== shotId && !job.partialCorrection
    && originalShot.status === 'failed' && originalShot.failureCode === 'FAL_CONTENT_POLICY_VIOLATION'
    && !originalShot.output && !originalShot.recovery && !originalShot.studioInsert);
  const main=await readPreRenderGrant({email,id,job,read});
  requireProof(main && job.authorization?.environment === 'production' && job.authorization.manifestHash === job.manifestHash
    && job.authorization.budgetCents === main.maximumCostCents && job.authorization.quoteReference === main.quoteReference);
  const prior=await validatePrerenderCutaway({email,id,job,shotId:job.prerenderCutaway.shotId},{read});
  const key=digest([id,job.manifestHash,shotId].join(':')), identity=digest([job.provider.recipe,'seedance',key].join(':'));
  const providerShot=falPlan(job.manifest,'seedance').shots.find(s=>s.id===shotId);
  requireProof(originalShot.requestKey===key && originalShot.providerJobId==='fal-'+identity && textEndpoint(providerShot?.endpoint));
  const input=falShotInput(job.manifest,providerShot,'seedance',{});
  const inputHash=sha(input), binding=seedancePolicyBinding(email,providerShot.endpoint,input);
  const [receipt, memory]=await Promise.all([read(falRequestPath(identity)),read(policyMemoryPath(job.ownerHash,binding.fingerprint))]).then(x=>x.map(r=>r?.value));
  requireProof(receipt?.state==='failed' && receipt.identity===identity && receipt.endpoint===providerShot.endpoint
    && receipt.inputHash===inputHash && !receipt.result && !receipt.blockedBy && requestId.test(receipt.requestId||'')
    && receipt.failureCode==='FAL_RENDER_FAILED' && receipt.failureType==='content_policy_violation'
    && receipt.policy?.ownerHash===job.ownerHash && receipt.policy.fingerprint===binding.fingerprint
    && memory?.version===1 && memory.ownerHash===job.ownerHash && memory.fingerprint===binding.fingerprint
    && memory.endpoint===receipt.endpoint && requestId.test(memory.sourceRequestId||'') && hash.test(memory.sourceIdentity)
    && hash.test(memory.sourceInputHash));
  const source=memory.sourceIdentity===identity ? receipt : (await read(falRequestPath(memory.sourceIdentity)))?.value;
  requireProof(source?.identity===memory.sourceIdentity && source.requestId===memory.sourceRequestId && source.state==='failed'
    && !source.blockedBy && !source.result && source.inputHash===memory.sourceInputHash && source.endpoint===receipt.endpoint
    && (source===receipt || source.failureType==='content_policy_violation' && source.policy?.ownerHash===job.ownerHash
      && source.policy.fingerprint===binding.fingerprint));
  return {version:1,policy,ownerHash:job.ownerHash,productionId:id,filmId:job.filmId,manifestHash:job.manifestHash,shotId,
    originalGrantId:main.id,originalGrantHash:sha(main),priorCutawayGrantHash:sha(prior),originalShot:structuredClone(originalShot),
    originalIdentity:identity,originalRequestId:receipt.requestId,sourceIdentity:memory.sourceIdentity,sourceRequestId:memory.sourceRequestId,originalInputHash:inputHash,
    policyFingerprint:binding.fingerprint,policyRecordHash:sha(memory),originalReceiptHash:sha(receipt),subject,
    assetId:asset.id,sha256:asset.sha256,sizeBytes:asset.sizeBytes,width:asset.width,height:asset.height,
    durationMs:asset.durationMs,visual:asset.visual,addedProviderCostCents:0};
}

// Read-only diagnosis can check an existing refusal while the queue is held.
// Acquiring a valid queue lease and applying the result remain separate steps.
export async function verifyStudioInsertRefusal({email,id,job,shotId},{read=readRecord}={}) {
  const original=job.studioInsert?.shotId===shotId ? job.studioInsert.originalShot : job.shots.find(row=>row.id===shotId);
  return verifiedMarker(email,id,job,original,read);
}

export async function planStudioInsert({email,id,job,shotId,leaseToken},{read=readRecord,now=Date.now}={}) {
  if (job?.status!=='failed' || job.studioInsert || job.media || job.partialCorrection || job.prerenderCutaway?.state!=='completed'
    || job.shots.filter(s=>s.status==='failed').length!==1 || job.shots.some(s=>s.studioInsert)) return null;
  const row=job.shots.find(s=>s.id===shotId);
  if (row?.status!=='failed' || row.failureCode!=='FAL_CONTENT_POLICY_VIOLATION' || !studioInsertSubject(job.manifest,shotId)) return null;
  const owner=digest(email);
  const [saved,actor,ticket,active]=await Promise.all([read(productionJobPath(email,id)),read(userPath(email)),read(productionQueuePath(email,id)),
    read('production/prerenders/'+owner+'/active.json')]).then(x=>x.map(r=>r?.value));
  requireProof(saved && sha(saved)===sha(job) && !(saved.lease?.expiresAt>now())
    && actor?.email===email && !actor.mustChangePassword && accessStatusForUser(actor)==='approved'
    && active?.ownerHash===owner && active.preparedId===id && active.manifestHash===job.manifestHash
    && ticket?.version===1 && ticket.id===id && ticket.email===email && ticket.state==='pending'
    && ticket.manifestHash===job.manifestHash && ticket.authorizationKind===PRERENDER_FLOW
    && typeof leaseToken==='string' && leaseToken.length>0 && ticket.lease?.token===leaseToken && ticket.lease.expiresAt>now());
  const marker=await verifiedMarker(email,id,job,row,read);
  const grant=await readPreRenderGrant({email,id,job,read});
  requireProof(grant && sha(grant)===marker.originalGrantHash && ticket.preRenderGrantId===grant.id && ticket.orderId===grant.orderId);
  const orders=await Promise.all([grant.orderId,digest(email+':'+job.manifestHash)].map(key=>read('payments/orders/'+key+'.json')));
  requireProof(orders.every(order=>!order));
  return {marker,output:studioInsertOutput(marker),shotBinding:sha(marker)};
}

export async function validateStudioInsert({email,id,job,shotId},{read=readRecord}={}) {
  const marker=job?.studioInsert, row=job?.shots?.find(s=>s.id===shotId);
  requireProof(marker?.shotId===shotId && marker.originalShot?.id===shotId && row?.status==='completed'
    && row.providerJobId===marker.originalShot.providerJobId && row.requestKey===marker.originalShot.requestKey
    && !row.recovery && !row.failureCode && row.studioInsert===sha(marker) && job.shots.filter(s=>s.studioInsert).length===1);
  const expected=await verifiedMarker(email,id,job,marker.originalShot,read);
  requireProof(same(marker,expected) && same(row.output,studioInsertOutput(expected)));
  return expected;
}
