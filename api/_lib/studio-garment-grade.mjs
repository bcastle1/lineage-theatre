import {digest,readRecord,userPath,writeRecord} from './auth.mjs';
import {accessStatusForUser} from './access.mjs';
import {PRERENDER_FLOW} from './film-prerender.mjs';
import {storedFinishingFailure} from './film-finishing-diagnostics.mjs';
import {continuitySelectionPath} from './film-continuity-selection.mjs';
import {visualReceiptPath} from './film-visual-review.mjs';
import {productionJobPath} from './film-production.mjs';
import {GARMENT_GRADE} from './studio-edit-policy.mjs';
import {verifiedWordlessGradeContext} from './studio-review-edit.mjs';

const sha = value => digest(JSON.stringify(value));
const hash = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const range = (value,low,high) => Number.isSafeInteger(value) && value>=low && value<=high;
const need = ok => {if(!ok) throw Object.assign(new Error('The private garment correction could not be verified.'),{code:'STUDIO_GARMENT_GRADE_INVALID'});};
const recipe='black-taffeta-v1';
const root = job => {
  need(hash(job?.ownerHash) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(job?.id||''));
  return 'production/studio-garment-grades/'+job.ownerHash+'/'+job.id;
};
export const garmentGradeRegistrationPath = job => root(job)+'/v1.json';
export const garmentGradeMattePath = (job,matteSha256) => {need(hash(matteSha256));return root(job)+'/mattes/'+matteSha256+'.mkv';};
const timedFields = ['sourceSha256','sourceSizeBytes','matteSha256','matteSizeBytes','width','height','frameCount','frameRate','sourceDurationMs','frameTimelineMs','sourcePtsHash','mattePtsHash'];
const handling = /\b(?:folds?|packs?|lays?|smooths?|arranges?|unfolds?)\s+(?:(?:a|an|the|her|his|their|black|taffeta|silk|long|old)\s+){0,5}(?:dress|gown|skirt)\b/ig;
const blackTaffeta = /\bblack\s+taffeta\s+(?:dress|gown|skirt)\b/i;
const excluded = /\b(?:never|not|without|imagines?|instead|pretends?|white|cream|ivory|red|yellow|green|blue|brown|purple|pink|gray|grey)\b/i;
function handlesGarment(name,beat) {
  const words=name.trim().toLowerCase().split(/\s+/);
  const actions=[...beat.matchAll(handling)];
  if(actions.length!==1) return false;
  const before=beat.slice(0,actions[0].index).toLowerCase().replace(/\b(?:carefully|gently|slowly|neatly)\s*$/,'').trim();
  return [words[0],words.join(' ')].some(actor=>before===actor || before.endsWith(' '+actor));
}

// A pronoun or another scene's garment is insufficient. The actor and an
// affirmative black-taffeta source scene must share immutable source evidence.
export function garmentGradeSubject(manifest,shot) {
  const scene=manifest?.screenplay?.scenes?.[shot?.sceneIndex], beat=shot?.visualBeat;
  if(!scene || typeof beat!=='string' || excluded.test(beat)
    || !scene.visual?.includes(beat) || shot.visual!==scene.visual || !scene.dramatization?.trim()
    || !Array.isArray(scene.sourceIds) || !scene.sourceIds.length || sha(scene.sourceIds)!==sha(shot.sourceIds)
    || sha(scene.characterIds)!==sha(shot.characterIds) || sha(shot.continuity?.characterIds)!==sha(shot.characterIds)) return null;
  const actors=manifest.screenplay.characters.filter(c=>c.basis==='documented' && scene.characterIds.includes(c.id) && c.name && handlesGarment(c.name,beat));
  if(actors.length!==1) return null;
  const actor=actors[0], ids=scene.sourceIds.filter(id=>actor.sourceIds?.includes(id) && manifest.sources.some(s=>s.id===id && hash(s.evidenceHash)));
  for(const origin of manifest.screenplay.scenes) {
    if(!origin.characterIds.includes(actor.id)) continue;
    const evidenceIds=origin.sourceIds.filter(id=>ids.includes(id));
    if(!evidenceIds.length || !origin.visual?.split(/[.!?\n]/).some(sentence=>blackTaffeta.test(sentence) && !excluded.test(sentence))) continue;
    return {recipe,actorId:actor.id,sceneHash:sha(scene),sourceSceneHash:sha(origin),beatHash:sha(beat),
      evidence:evidenceIds.map(id=>({id,evidenceHash:manifest.sources.find(s=>s.id===id).evidenceHash}))};
  }
  return null;
}

function mediaShape(job,shot,media) {
  need(media && Object.keys(media).length===timedFields.length && timedFields.every(k=>Object.hasOwn(media,k)));
  const {sourceSha256,sourceSizeBytes,matteSha256,matteSizeBytes,width,height,frameCount,frameRate,sourceDurationMs,frameTimelineMs,sourcePtsHash,mattePtsHash}=media;
  const row=job.shots.find(r=>r.id===shot.id);
  need(hash(sourceSha256) && hash(matteSha256) && sourceSha256!==matteSha256 && hash(sourcePtsHash) && hash(mattePtsHash)
    && row.output?.sizeBytes===sourceSizeBytes && range(sourceSizeBytes,1,150*1024*1024) && (!row.output.sha256 || row.output.sha256===sourceSha256)
    && range(matteSizeBytes,1,32*1024*1024) && width===1920 && height===1080
    && range(frameCount,8,1200) && range(sourceDurationMs,200,16000) && range(frameTimelineMs,200,16000));
  const fraction=/^([1-9]\d{0,5})\/([1-9]\d{0,4})$/.exec(frameRate||'');
  const fps=fraction && Number(fraction[1])/Number(fraction[2]);
  need(fps>=12 && fps<=60 && Math.abs(frameTimelineMs-frameCount*1000/fps)<=2
    && Math.abs(frameTimelineMs-sourceDurationMs)<=120 && Math.abs(frameTimelineMs-shot.targetDurationMs)<=250);
  return Object.fromEntries(timedFields.map(k=>[k,media[k]]));
}

async function bound(input,read) {
  const {email,id,job}=input, selection=(await read(continuitySelectionPath(job)))?.value;
  need(selection?.state==='reviewed' && selection.choice==='none' && hash(selection.binding?.priorBindingHash));
  const {shotId,priorBindingHash}=selection.binding;
  need(shotId===input.shotId);
  const proof={version:1,passed:false,manifestHash:job.manifestHash,shotId,bindingHash:priorBindingHash,receiptPath:visualReceiptPath(job.ownerHash,id,priorBindingHash)};
  const context=await verifiedWordlessGradeContext({email,id,job,proof},{read});
  const subject=garmentGradeSubject(job.manifest,context.shot);
  need(subject && context.prior.decision.wardrobe==='mismatch');
  return {...context,subject};
}

function registrationFor(job,context,media) {
  const {shot,grant,prior,selectionReceiptHash,subject,originalBinding,sourceProviderReceiptHash}=context;
  need(hash(sourceProviderReceiptHash));
  return {version:1,policy:GARMENT_GRADE,ownerHash:job.ownerHash,preparedId:job.id,filmId:job.filmId,
    manifestHash:job.manifestHash,shotId:shot.id,priorBindingHash:prior.bindingHash,priorReceiptHash:sha(prior),selectionReceiptHash,
    sourceOutputHash:originalBinding.outputHash,sourceProviderReceiptHash,originalGrantHash:sha(grant),subjectHash:sha(subject),recipe,addedProviderCostCents:0,
    media:mediaShape(job,shot,media),mattePath:garmentGradeMattePath(job,media.matteSha256)};
}

function markerFor(job,context,registration) {
  const {media,...base}=registration;
  return {...base,...media,registrationHash:sha(registration),durationMs:context.shot.targetDurationMs,
    sourceFrameHashes:[...context.originalBinding.frameHashes],shots:job.shots.map(s=>({shotId:s.id,outputHash:sha(s.output)})),
    ...(job.studioInsert?{studioInsertHash:sha(job.studioInsert)}:{}),...(job.prerenderCutaway?{cutawayHash:sha(job.prerenderCutaway)}:{})};
}

function held(job) {
  const failure=storedFinishingFailure(job);
  return job?.status==='awaiting-assembly' && !job.media && !job.studioReviewEdit && failure?.stage==='visual-review'
    && failure.reason==='VISUAL_CONTINUITY_MISMATCH' && failure.state==='attention';
}

async function currentTicket({email,id,job},context,read) {
  const {grant,shot,prior}=context, {manifestHash}=job;
  const [actor,ticket,active,order,priorOrder]=await Promise.all([
    read(userPath(email)),read('production/queue/'+job.ownerHash+'/'+id+'.json'),
    read('production/prerenders/'+job.ownerHash+'/active.json'),read('payments/orders/'+grant.orderId+'.json'),
    read('payments/orders/'+digest(email+':'+manifestHash)+'.json')
  ]).then(rows=>rows.map(r=>r?.value));
  need(actor?.email===email && !actor.mustChangePassword && accessStatusForUser(actor)==='approved'
    && active?.ownerHash===job.ownerHash && active.preparedId===id && active.manifestHash===manifestHash && !order && !priorOrder
    && ticket?.version===1 && ticket.id===id && ticket.email===email && ticket.manifestHash===manifestHash && ticket.authorizationKind===PRERENDER_FLOW
    && ticket.preRenderGrantId===grant.id && ticket.orderId===grant.orderId
    && ticket.continuitySelection?.shotId===shot.id && ticket.continuitySelection.bindingHash===prior.bindingHash);
  return ticket;
}

async function authored(input,read,requireUnpaid=false) {
  const {job,email,id}=input, saved=await read(garmentGradeRegistrationPath(job));
  if(!saved) return null;
  const registered=saved.value;
  need(saved.etag && registered?.policy===GARMENT_GRADE);
  const claim=await read(root(job)+'/claim-v1.json');
  need(claim?.etag && sha(claim.value)===sha(registered));
  const context=await bound({email,id,job,shotId:registered.shotId},read);
  if(requireUnpaid) {
    const current=await currentTicket(input,context,read);
    need(['attention','pending'].includes(current.state));
  }
  const expected=registrationFor(job,context,registered.media);
  need(sha(registered)===sha(expected));
  return markerFor(job,context,expected);
}

export async function planRegisteredGarmentGrade(input,{read=readRecord}={}) {
  if(!held(input.job)) return null;
  return authored(input,read,true);
}
export async function verifyRegisteredGarmentGrade(input,{read=readRecord}={}) {
  const marker=input.job.studioReviewEdit;
  need(marker?.policy===GARMENT_GRADE);
  const expected=await authored(input,read);
  need(expected && sha(expected)===sha(marker));
  return expected;
}

// Private operator command only. A durable first-write claim reserves the one
// identity before uploading bytes; interrupted uploads resume for that identity.
export async function registerGarmentGrade(input,{read=readRecord,write=writeRecord,confirmMedia,storeMatte,now=Date.now}={}) {
  const {email,id,shotId,manifestHash}=input;
  const snapshot=async()=>{
    const {value:job}=await read(productionJobPath(email,id))||{};
    need(job && held(job) && job.id===id && job.ownerHash===digest(email) && job.manifestHash===manifestHash);
    const context=await bound({email,id,job,shotId},read);
    const ticket=await currentTicket({email,id,job},context,read);
    need(ticket.state==='attention' && !(ticket.lease?.expiresAt>now()));
    return {job,context};
  };
  const {job,context}=await snapshot();
  const output=job.shots.find(row=>row.id===shotId).output;
  const media=await confirmMedia(output);
  const registration=registrationFor(job,context,media), path=garmentGradeRegistrationPath(job);
  const marker=markerFor(job,context,registration);
  if(input.apply!==true) return {marker,registered:false};
  const fixed=async at=>{
    if(!await read(at)) { try{await write(at,registration);}catch{/* Reconcile only identical attempted writes. */} }
    const saved=await read(at);need(saved?.etag && sha(saved.value)===sha(registration));
  };
  await snapshot();
  await fixed(root(job)+'/claim-v1.json');
  await storeMatte(registration.mattePath,media);
  const latest=await snapshot();
  need(sha(registrationFor(latest.job,latest.context,media))===sha(registration));
  await fixed(path);
  const verified=await planRegisteredGarmentGrade({email,id,job:latest.job},{read});
  need(verified && sha(verified)===sha(marker));
  return {marker,registered:true};
}
