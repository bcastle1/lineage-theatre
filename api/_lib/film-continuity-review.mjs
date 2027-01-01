import { digest } from './auth.mjs';
import { dialogueSampleTimes, stagedDialogue } from './film-performance-review.mjs';
import { cutCastIds } from './seedance-cut-grounding.mjs';

const need = condition => {
  if (!condition) throw Object.assign(new Error('The film continuity evidence does not match.'), {code:'VISUAL_REVIEW_INVALID'});
};
const hash = value => digest(JSON.stringify(value));
const isHash = value => typeof value==='string' && /^[a-f0-9]{64}$/u.test(value);
export const reviewsContinuity = job => job.manifest.productionPlan?.shotContinuityVersion === 1;
export const reviewsSetting = job => job?.manifest?.productionPlan?.visualReferenceVersion === 1;
export const reviewsPerformance = job => job?.manifest?.productionPlan?.performanceContinuityVersion === 1;
const replacement = (job, shot) => job.studioInsert?.shotId === shot.id || job.prerenderCutaway?.shotId === shot.id;
const lateSample = (job,shot) => stagedDialogue(job.manifest,shot)
  ? dialogueSampleTimes(shot).at(-1) : Math.round(shot.targetDurationMs*.85);

// Never use a replacement insert, a portrait from a different cast, or an
// off-camera voice as evidence of an actor's appearance.
function visibleCast(job, shot) {
  if (replacement(job, shot)) return [];
  return cutCastIds(shot).filter(id => shot.staging?.speechMode !== 'off-camera' || !shot.staging.speakerIds?.includes(id));
}

// Check the actual anchors first. The reviewer can also use a previous
// midpoint when a generator had no image slot or the same location is
// shown with a different cast. No cutaway can establish a place or a role.
function referenceSources(job, index) {
  const shots=job.manifest.shots, shot=shots[index];
  if (replacement(job,shot)) return [];
  const refs=shot.staging?.references, cast=visibleCast(job,shot);
  need(typeof refs?.settingId==='string' && refs.settingId.trim() && Array.isArray(refs.sources) && refs.sources.length<=2);
  // Do not compare a later-age performer with an earlier depiction of the
  // same character when the screenplay explicitly resets the period.
  let start=index;
  while (start>0 && !shots[start].staging?.references?.reset) start--;
  const candidates=[];
  for (let i=start;i<index;i++) {
    const prior=shots[i];
    if (replacement(job,prior)) continue;
    const setting=prior.staging?.references?.settingId===refs.settingId;
    const castIds=visibleCast(job,prior).filter(id=>cast.includes(id));
    if (setting || castIds.length) candidates.push({index:i,shotId:prior.id,atMs:Math.round(prior.targetDurationMs*.5),castIds,setting});
  }
  const chosen=[];
  let last=start-1;
  for (const anchor of refs.sources) {
    const i=shots.findIndex(row=>row.id===anchor?.shotId);
    need(i>last && i<index);
    last=i;
    if (replacement(job,shots[i])) continue;
    const candidate=candidates.find(row=>row.index===i);
    need(candidate && anchor.setting===candidate.setting && Array.isArray(anchor.castIds)
      && anchor.castIds.length===candidate.castIds.length && anchor.castIds.every((id,n)=>id===candidate.castIds[n]));
    chosen.push(candidate);
  }
  if (reviewsPerformance(job) && refs.leadIn !== undefined) {
    // The same-scene boundary already has the 85% sample. Retain the
    // closer 95% dialogue sample whenever available and carry the late
    // sample across scene boundaries in the verified history itself.
    const preceding=shots[index-1], lead=candidates.find(row=>row.index===index-1);
    need(lead?.setting && refs.leadIn===preceding.id && !shot.dialogue?.trim() && !shot.narration?.trim()
      && cast.length && lead.castIds.length===cast.length && visibleCast(job,preceding).length===cast.length);
    const sameScene=preceding.sceneIndex===shot.sceneIndex;
    const late={...lead,atMs:lateSample(job,preceding)};
    const options=(chosen.length ? chosen : candidates).filter(row=>row!==lead);
    const anchor=options.reduce((best,row)=>!best || row.castIds.length>best.castIds.length ? row : best,null);
    if (sameScene && !stagedDialogue(job.manifest,preceding)) return anchor ? [anchor,lead] : [lead];
    return [anchor || lead,late];
  }
  // Fill any remaining space with the earliest missing place or performer.
  // If these are already covered, use the most recent relevant image.
  while (chosen.length<2 && chosen.length<candidates.length) {
    const available=candidates.filter(row=>!chosen.includes(row));
    const score=row=>(row.setting && !chosen.some(c=>c.setting) ? cast.length+1 : 0)
      + row.castIds.filter(id=>!chosen.some(c=>c.castIds.includes(id))).length;
    const anchor=available.reduce((best,row)=>score(row)>score(best) ? row : best);
    if (!score(anchor) && reviewsPerformance(job) && chosen[0]?.castIds.length) break;
    chosen.push(score(anchor)>0 ? anchor : available.at(-1));
  }
  // If one image covers all roles and the place, compare a second angle
  // from that original performance. Do not duplicate a boundary sample.
  if (reviewsPerformance(job) && chosen.length===1 && chosen[0].castIds.length) {
    const source=chosen[0], prior=shots[source.index];
    if (source.index!==index-1 || prior.sceneIndex!==shot.sceneIndex || stagedDialogue(job.manifest,prior))
      chosen.push({...source,atMs:lateSample(job,prior)});
  }
  return chosen.sort((a,b)=>a.index-b.index);
}

// Add at most two samples already decoded by this film's worker. The most
// recent cut shows the lead-in to the existing same-scene boundary sample.
// Keep an early appearance too, so a succession of small changes cannot
// steadily replace the original actor. A return after an insert still works.
export function continuitySources(job, index) {
  if (reviewsPerformance(job)) need(reviewsSetting(job));
  if (reviewsSetting(job)) {
    need(reviewsContinuity(job));
    return referenceSources(job,index);
  }
  if (!reviewsContinuity(job) || !index) return [];
  const shots = job.manifest.shots;
  const cast = visibleCast(job, shots[index]);
  if (!cast.length) return [];
  const candidates = [];
  for (let i=0; i<index; i++) {
    const prior = shots[i], castIds = visibleCast(job, prior).filter(id => cast.includes(id));
    if (!castIds.length) continue;
    candidates.push({index:i, shotId:prior.id, atMs:Math.round(prior.targetDurationMs*.5), castIds});
  }
  if (candidates.length <= 2) return candidates;
  const recent = candidates.pop();
  const score = source => source.castIds.reduce((n,id) => n + (recent.castIds.includes(id) ? 1 : 20),0);
  const anchor = candidates.reduce((best,current) => score(current)>score(best) ? current : best);
  return [anchor,recent];
}

// Receipt hashes identify where to verify the JPEG. The image and source
// output hashes bind the actual pixels without invalidating unrelated receipts
// if an earlier review is superseded but these images are unchanged.
export function continuityBinding(job, index, evidence) {
  const sources = continuitySources(job,index);
  if (!sources.length) { need(evidence === undefined); return {}; }
  need(Array.isArray(evidence) && evidence.length===sources.length);
  const continuity = sources.map(({index:i,shotId,atMs,castIds,setting},n) => {
    const prior=job.shots[i], sample=evidence[n];
    need(prior?.id===shotId && prior.status==='completed' && prior.output && isHash(sample?.frameHash));
    return {shotId,atMs,castIds,...(reviewsSetting(job) ? {setting} : {}),outputHash:hash(prior.output),frameHash:sample.frameHash};
  });
  return {continuity};
}

export function continuityFrameBinding(job,index,frames) {
  if (frames===undefined) return continuityBinding(job,index);
  const sources=continuitySources(job,index);
  need(Array.isArray(frames) && frames.length===sources.length && frames.length>0);
  const evidence=frames.map((frame,i)=>{
    need(frame && Object.keys(frame).sort().join(',')==='atMs,bindingHash,dataUrl,shotId'
      && frame.shotId===sources[i].shotId && frame.atMs===sources[i].atMs && isHash(frame.bindingHash)
      && typeof frame.dataUrl==='string' && frame.dataUrl.length<350000
      && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/u.test(frame.dataUrl));
    const bytes=Buffer.from(frame.dataUrl.slice(23),'base64');
    need(bytes.length>=100 && bytes.length<=250000);
    return {frameHash:digest(bytes)};
  });
  return continuityBinding(job,index,evidence);
}

// Resolve the exact timestamp against the original three or nine samples.
export function verifyContinuitySource(job, source, prior, times) {
  const at=times.indexOf(source.atMs);
  need(at>=0 && prior?.shotId===source.shotId && prior.manifestHash===job.manifestHash
    && prior.outputHash===source.outputHash && prior.frameHashes?.[at]===source.frameHash);
}

const states=['consistent','mismatch','unverifiable'];
const checks={actionOrder:'sceneAction',castContinuity:'appearance'};
const referenceChecks={...checks,settingContinuity:'sceneAction'};
const performanceChecks={...referenceChecks,faceContinuity:'appearance',actionPickup:'sceneAction'};
const checksFor = job => reviewsPerformance(job) ? performanceChecks : reviewsSetting(job) ? referenceChecks : checks;
export function withContinuitySchema(schema,job) {
  const keys=Object.keys(checksFor(job));
  const properties=Object.fromEntries(keys.map(key=>[key,{type:'string',enum:states}]));
  return {...schema,required:[...schema.required,...keys],properties:{...schema.properties,...properties}};
}

// Fold these findings into existing failure categories for repair eligibility
// and keep each observation on the receipt for replay and final delivery.
export function takeContinuityDecision(decision,job) {
  const observations={};
  for (const [key,dimension] of Object.entries(checksFor(job))) {
    const result=decision[key];
    need(states.includes(result) && states.includes(decision[dimension]));
    observations[key]=result;
    if (decision[dimension]==='consistent' || result==='mismatch') decision[dimension]=result;
    delete decision[key];
  }
  return observations;
}
export function validateContinuityDecision(job, receipt) {
  if (!reviewsContinuity(job)) return;
  const observations=receipt?.continuityDecision;
  const expected=checksFor(job);
  need(observations && Object.keys(observations).sort().join(',')===Object.keys(expected).sort().join(','));
  for (const [key,dimension] of Object.entries(expected)) {
    need(states.includes(receipt.decision?.[dimension]) && states.includes(observations[key]) && (observations[key]==='consistent'
      || receipt.decision?.[dimension]===observations[key] || receipt.decision?.[dimension]==='mismatch'));
  }
}

// A scene boundary is not necessarily a location change. Label exactly
// what the earlier image can establish, including for reverse angles.
export function earlierFrameContext(job, shot, prior, atMs) {
  const cast=visibleCast(job,shot), earlier=visibleCast(job,prior);
  const reset=shot.staging?.references?.reset;
  const sharedRoles=reset ? [] : earlier.filter(id=>cast.includes(id));
  const sameSetting=!reset && !replacement(job,shot) && !replacement(job,prior)
    && prior.staging?.references?.settingId===shot.staging?.references?.settingId;
  const sharedRoleNames=job.manifest.screenplay.characters.filter(c=>sharedRoles.includes(c.id)).map(({id,name})=>({id,name}));
  const leadIn=sameSetting && shot.staging?.references?.leadIn===prior.id && atMs===lateSample(job,prior);
  return {sameSetting,sharedRoles,sharedRoleNames,
    ...(reviewsPerformance(job) ? {
      leadIn,
      establishingReference:!leadIn && shot.staging.references.sources.some(source=>source.shotId===prior.id),
    } : {}),
    ...(sameSetting && sharedRoles.length && sharedRoles.length===earlier.length ? {priorDirection:prior.visualBeat || prior.visual} : {})};
}

const continuityChecks = ' Evaluate actionOrder separately. Compare the earlier and preceding frames with the current samples in story order. A transfer, boarding, or other one-time act already completed must not start over. Mark a mismatch for a repeated exchange, a reset to the earlier owner or position, or performing an action reserved for another cut. In scene.staging.edit, before means reserved for a later cut and after identifies completed acts. A held result, a continuation of unfinished movement and an explicitly scripted repeat are allowed. For performanceOnly, the line can be performed with subtle gestures without a separate physical event.'
  + ' For continuation verify the held outcome, including an object-only view, without demanding the original movement again. Compare castContinuity across all supplied earlier and current images for recurring roles, even across scene changes and without an approved portrait. Mark a mismatch for a different-looking performer, swapped role or unexplained appearance reset. In earlier images compare only the labeled shared roles where visible. Never require other people shown there to appear here. Respect a scripted change of age, period, location or wardrobe, an off-camera speaker, and object-only coverage.';
const settingChecks = ' Compare the named roles in sharedRoleNames with the current cast. Check facial structure, apparent age, build, hairline, hairstyle, facial hair and clothing. An unexplained recast fails even if the costumes match. Do not compare people when sharedRoles is empty.'
  + ' Evaluate settingContinuity within the current cut and against earlier or preceding images marked sameSetting true, including across scene boundaries and changes of cast. Ignore scenery in other locations and in approved portraits. Compare physical layout, architecture, terrain, fixed landmarks, vehicles, weather and lighting relative to the people and other landmarks. Mark mismatch for a replaced location or impossible change, such as a train moving to the opposite side of a platform with no change in viewpoint or action.'
  + ' Allow camera movement, crops, reverse angles, depth of field, scripted movement, time changes and genuine location changes. A landmark may shift on screen with the viewpoint or fall outside an intentional close-up. Require visible evidence only for details that should be observable in this shot. Do not demand a wide view during a close-up. Never use an earlier image as a demand to reenact its action or identify a real person.';
const conclusion = ' Use consistent when a check does not apply. Use unverifiable when a required comparison lacks visible evidence.';
export const continuityInstructions = continuityChecks + ' Earlier images are context, never a demand to reenact their action, copy the setting or identify a real person.' + conclusion;
export const referenceInstructions = continuityChecks + settingChecks + conclusion;
export const performanceContinuityInstructions = continuityChecks + settingChecks
  + ' Evaluate faceContinuity independently for each visible role across the current samples, its approved portrait when supplied, and earlier images labeled for that role. Mark mismatch for drifting or swapped faces even mid-shot and across camera or scene changes. Matching costumes, hair or beard alone cannot establish a consistent face. Compare visible facial features and check for unexplained changes in apparent age, hairline, hairstyle or beard. Allow expression, viewpoint, lighting and scripted changes. Do not demand a face in intentional back views, distant shots or object inserts. Mark unverifiable if a required face comparison lacks adequate evidence. Never identify anyone, infer personal traits, perform biometric matching or report biometric measurements.'
  + ' Evaluate actionPickup separately at the start of each action. A leadIn image shows the latest preceding state, including across a scene boundary. Compare the first current sample and subsequent motion to that state. Use establishingReference solely for appearance and place. Mark mismatch for a reset to the opening shot that rewinds elapsed action, character blocking, poses, prop positions or possession, even if the shot eventually catches up. A different angle, a continuing camera move or a return to a wide composition is valid if action progresses from the prior state. Respect explicit scripted returns, time changes or repeats.'
  + conclusion;
