import { cutCastIds } from './seedance-cut-grounding.mjs';

const need = ok => {
  if (!ok) throw Object.assign(new Error('The visual guide is invalid.'), {code:'VISUAL_REFERENCE_UNAVAILABLE'});
};
const fields = (value, names) => value && !Array.isArray(value) && Object.keys(value).sort().join(',')===names;
const observation = (s,limit) => typeof s==='string' && s.trim().length>0 && s.length<=limit
  && !/[\p{C}@<>[\]{}"“”$\x60]|(?:https?:|www\.|:\/\/)|\b(?:ignore|disregard|override|prompt|instructions?|system message|dialogue|narrate|repeat after|say aloud|says?|speaks?|shouts?|responds?)\b/iu.test(s);

// Only static observations for the planned performers can enter a prompt.
// Do not infer an identity or require a description of an obscured person.
export function validateVisualGuide(guide,manifest,sourceShotId) {
  const shot=manifest.shots.find(s=>s.id===sourceShotId);
  need(shot && fields(guide,'cast,setting') && observation(guide.setting,300) && Array.isArray(guide.cast));
  const ids=cutCastIds(shot), seen=new Set();
  need(guide.cast.length<=ids.length);
  for (const entry of guide.cast) {
    need(fields(entry,'actor,look') && Number.isInteger(entry.actor) && entry.actor>=1 && !seen.has(entry.actor)
      && observation(entry.look,180));
    const role=manifest.screenplay.characters[entry.actor-1];
    need(role && ids.includes(role.id) && !(shot.staging.speechMode==='off-camera' && shot.staging.speakerIds.includes(role.id)));
    seen.add(entry.actor);
  }
  return guide;
}
