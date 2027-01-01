import { digest } from './auth.mjs';
import { cutCastIds } from './seedance-cut-grounding.mjs';

const need = condition => {
  if (!condition) throw Object.assign(new Error('The film continuity evidence does not match.'), {code:'VISUAL_REVIEW_INVALID'});
};
const hash = value => digest(JSON.stringify(value));
const isHash = value => typeof value==='string' && /^[a-f0-9]{64}$/u.test(value);
export const reviewsContinuity = job => job.manifest.productionPlan?.shotContinuityVersion === 1;

// Never use a replacement insert, a portrait from a different cast, or an
// off-camera voice as evidence of an actor's appearance.
function visibleCast(job, shot) {
  if (job.studioInsert?.shotId === shot.id || job.prerenderCutaway?.shotId === shot.id) return [];
  return cutCastIds(shot).filter(id => shot.staging?.speechMode !== 'off-camera' || !shot.staging.speakerIds?.includes(id));
}

// Add at most two midpoints already decoded by this film's worker. The most
// recent cut shows the lead-in to the existing same-scene boundary sample.
// Keep an early appearance too, so a succession of small changes cannot
// steadily replace the original actor. A return after an insert still works.
export function continuitySources(job, index) {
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
  const continuity = sources.map(({index:i,shotId,atMs,castIds},n) => {
    const prior=job.shots[i], sample=evidence[n];
    need(prior?.id===shotId && prior.status==='completed' && prior.output && isHash(sample?.frameHash));
    return {shotId,atMs,castIds,outputHash:hash(prior.output),frameHash:sample.frameHash};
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

// Both the three- and the nine-sample reviews include exactly the midpoint.
export function verifyContinuitySource(job, source, prior, times) {
  const at=times.indexOf(source.atMs);
  need(at>=0 && prior?.shotId===source.shotId && prior.manifestHash===job.manifestHash
    && prior.outputHash===source.outputHash && prior.frameHashes?.[at]===source.frameHash);
}

const states=['consistent','mismatch','unverifiable'];
const checks={actionOrder:'sceneAction',castContinuity:'appearance'};
export function withContinuitySchema(schema) {
  return {...schema,required:[...schema.required,...Object.keys(checks)],properties:{
    ...schema.properties,actionOrder:{type:'string',enum:states},castContinuity:{type:'string',enum:states},
  }};
}

// Fold these findings into existing failure categories for repair eligibility
// and keep both observations on the receipt for replay and final delivery.
export function takeContinuityDecision(decision) {
  const observations={};
  for (const [key,dimension] of Object.entries(checks)) {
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
  need(observations && Object.keys(observations).sort().join(',')==='actionOrder,castContinuity');
  for (const [key,dimension] of Object.entries(checks)) {
    need(states.includes(receipt.decision?.[dimension]) && states.includes(observations[key]) && (observations[key]==='consistent'
      || receipt.decision?.[dimension]===observations[key] || receipt.decision?.[dimension]==='mismatch'));
  }
}

export const continuityInstructions = ' Evaluate actionOrder separately. Compare the earlier and preceding frames with the current samples in story order. A transfer, boarding, or other one-time act already completed must not start over. Mark a mismatch for a repeated exchange, a reset to the earlier owner or position, or performing an action reserved for another cut. In scene.staging.edit, before means reserved for a later cut and after identifies completed acts. A held result, a continuation of unfinished movement and an explicitly scripted repeat are allowed. For performanceOnly, the line can be performed with subtle gestures without a separate physical event.'
  + ' For continuation verify the held outcome, including an object-only view, without demanding the original movement again. Compare castContinuity across all supplied earlier and current images for recurring roles, even across scene changes and without an approved portrait. Mark a mismatch for a different-looking performer, swapped role or unexplained appearance reset. In earlier images compare only the labeled shared roles where visible. Never require other people shown there to appear here. Respect a scripted change of age, period, location or wardrobe, an off-camera speaker, and object-only coverage. Earlier images are context, never a demand to reenact their action, copy the setting or identify a real person. Use consistent when a check does not apply. Use unverifiable when a required comparison lacks visible evidence.';
