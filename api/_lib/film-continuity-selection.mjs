import {randomUUID} from 'node:crypto';
import {digest, readRecord} from './auth.mjs';
import {dialogueSampleTimes, stagedFilm} from './film-performance-review.mjs';
import {STORY_MODEL} from './story.mjs';
import {parsedAssemblyOverlays} from './film-overlays.mjs';

const policy = 'wordless-motion-selection-v1';
const choices = ['first','middle','last','none'];
const hash = value => digest(JSON.stringify(value));
const isHash = value => /^[a-f0-9]{64}$/.test(value || '');
const need = value => { if (!value) throw Object.assign(new Error('The editorial selection needs verification.'), {code:'VISUAL_REVIEW_INVALID'}); };
const uncertain = () => Object.assign(new Error('The editorial selection is unconfirmed.'),{code:'VISUAL_REVIEW_UNCERTAIN'});
export const continuitySelectionPath = job => `production/continuity-selections/${job.ownerHash}/${job.id}/v1.json`;

export function disjointContinuityCuts(job, a, b) {
  if (!a || !b) return true;
  const shots = job.manifest.shots;
  const i = shots.findIndex(shot=>shot.id===a), j = shots.findIndex(shot=>shot.id===b);
  return i>=0 && j>=0 && i!==j && (Math.abs(i-j)>1 || shots[i].sceneIndex!==shots[j].sceneIndex);
}

export function wordlessContinuityCut(job, shot) {
  if (!stagedFilm(job?.manifest) || !shot) return false;
  return shot.dialogue === '' && shot.narration === '' && shot.staging?.speechMode === 'none'
    && Array.isArray(shot.staging.speakerIds) && shot.staging.speakerIds.length === 0
    && typeof shot.visual === 'string' && !parsedAssemblyOverlays(shot.visual).length
    && disjointContinuityCuts(job,shot.id,job.studioInsert?.shotId)
    && disjointContinuityCuts(job,shot.id,job.prerenderCutaway?.shotId);
}

export function splitContinuitySelectionFrames(job, shotId, frames) {
  const shots=job.manifest.shots, index=shots.findIndex(s=>s.id===shotId), shot=shots[index], previous=shots[index-1];
  need(wordlessContinuityCut(job,shot));
  const boundary=previous?.sceneIndex === shot.sceneIndex;
  const expected=dialogueSampleTimes(shot).map(atMs=>({id:shotId,atMs}));
  if(boundary) expected.push({id:previous.id,atMs:Math.round(previous.targetDurationMs*.85)});
  need(Array.isArray(frames) && frames.length===expected.length);
  const frameHashes=frames.map((f,i)=>{
    need(f && Object.keys(f).sort().join(',')==='atMs,dataUrl,shotId' && f.shotId===expected[i].id && f.atMs===expected[i].atMs
      && typeof f.dataUrl==='string' && f.dataUrl.length<350_000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(f.dataUrl));
    const bytes=Buffer.from(f.dataUrl.slice(23),'base64');
    need(bytes.length>=100 && bytes.length<=250_000);
    return digest(bytes);
  });
  return {original:[frames[1],frames[4],frames[7],...(boundary?[frames[9]]:[])],frameHashes};
}

function selectionBinding(job, shotId, prior, frameHashes) {
  const shot=job.manifest.shots.find(s=>s.id===shotId);
  need(wordlessContinuityCut(job,shot) && prior?.version===1 && prior.state==='reviewed'
    && prior.binding?.shotId===shotId && prior.binding.manifestHash===job.manifestHash && prior.bindingHash===hash(prior.binding)
    && prior.continuityEdit===undefined && prior.continuityEditVersion===undefined && Array.isArray(frameHashes)
    && frameHashes.length === prior.binding.frameHashes.length+6 && frameHashes.every(isHash)
    && hash([frameHashes[1],frameHashes[4],frameHashes[7],...(frameHashes.length===10?[frameHashes[9]]:[])])===hash(prior.binding.frameHashes));
  return {version:1,policy,ownerHash:job.ownerHash,id:job.id,manifestHash:job.manifestHash,shotId,
    priorBindingHash:prior.bindingHash,priorReceiptHash:hash(prior),shotHash:hash(shot),
    insertHash:hash(job.studioInsert || null),cutawayHash:hash(job.prerenderCutaway || null),frameHashes};
}

function checkedSelection(value, input) {
  if(value?.state==='submitting') throw uncertain();
  need(value?.version===1 && value.state==='reviewed' && value.attempts===1 && value.model===STORY_MODEL && choices.includes(value.choice)
    && isHash(value.bindingHash) && Number.isFinite(Date.parse(value.createdAt)) && Date.parse(value.reviewedAt)>=Date.parse(value.createdAt));
  const binding=selectionBinding(input.job,input.shotId,input.prior,value.binding?.frameHashes);
  need(hash(binding)===value.bindingHash && hash(value.binding)===value.bindingHash);
  return {choice:value.choice,receiptHash:hash(value)};
}

export async function readContinuitySelection(input,{read=readRecord}={}) {
  const record=await read(continuitySelectionPath(input.job));
  return record ? checkedSelection(record.value,input) : null;
}

// The first claim consumes the film's allowance. Lost replies, re-encodings or
// another target may never obtain a second selection from the model.
export async function selectContinuitySegment(input, {read,write,authorize,prepare,decide,now=Date.now}) {
  const {job,shotId,prior,frameHashes}=input, path=continuitySelectionPath(job);
  const binding=selectionBinding(job,shotId,prior,frameHashes), bindingHash=hash(binding);
  const current=async()=>{ if(!await authorize()) throw Object.assign(new Error('Editorial authorization expired.'),{code:'VISUAL_REVIEW_AUTH_REQUIRED'}); };
  await current();
  const existing=await read(path);
  if(existing) {
    need(existing.value.bindingHash===bindingHash);
    return checkedSelection(existing.value,input);
  }
  const prepared=await prepare?.();
  const claim={version:1,state:'submitting',attempts:1,model:STORY_MODEL,token:randomUUID(),binding,bindingHash,createdAt:new Date(now()).toISOString()};
  await current();
  try { await write(path,claim); }
  catch {
    const winner=await read(path);
    if(winner?.value.state==='reviewed' && winner.value.bindingHash===bindingHash) return checkedSelection(winner.value,input);
    throw uncertain();
  }
  const stored=await read(path);
  need(stored?.etag && hash(stored.value)===hash(claim));
  await current();
  const choice=await decide(prepared);
  need(choices.includes(choice));
  await current();
  const result={...claim,state:'reviewed',choice,reviewedAt:new Date(now()).toISOString()};
  try { await write(path,result,stored.etag); } catch { /* Adopt only the exact final record. */ }
  const after=await read(path);
  if(!after || hash(after.value)!==hash(result)) throw uncertain();
  return checkedSelection(after.value,input);
}
