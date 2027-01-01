import { castLayout } from './film-cast-appearance.mjs';
import { cutCastIds } from './seedance-cut-grounding.mjs';
import { realisticCreativeText } from './film-visual-style.mjs';
import { validateVisualGuide } from './film-visual-guide.mjs';

// Compare stable, authored places, not shot numbers or dramatic scene titles.
// A scene can continue a location, and a cut within a scene can change it.
const timeShift=/\b(?:years? (?:later|earlier)|decades? (?:later|earlier)|flashback|time jump|as (?:a child|an adult)|now aged)\b/iu;
const change=/^(?:(?:(?:hard|match|jump|smash)\s+)?(?:cut|dissolve)(?:\s+back)?\s+to\b|(?:back|later|meanwhile|elsewhere)\s+(?:at|in|on|inside|outside)\b)/iu;
const places=/\b(?:platform|station|depot|harbor|harbour|dock|pier|beach|shore|river|meadow|field|woods|forest|farm|orchard|garden|road|street|square|bridge|bank|camp|barn|porch|yard|courtyard|house|cottage|homestead|cabin|kitchen|room|parlor|parlour|bedroom|hall|school|classroom|office|workshop|shop|church|chapel|courtroom|hospital|mill|market|factory|saloon|hotel|train|carriage|ship|deck|theater|theatre|cemetery|gate|library|warehouse)\b/iu;
const visible = shot => cutCastIds(shot).filter(id=>shot.staging.speechMode!=='off-camera' || !shot.staging.speakerIds.includes(id));
const clean = s => realisticCreativeText(s).replace(/@image_?\d+/giu,'').replace(/\s+/gu,' ').trim();
function settingCue(shot) {
  const opening=shot.scenePart===1 || !shot.scenePart;
  const first=shot.staging.firstAction.trim();
  if (!opening && shot.staging.transition!=='scripted-cut' && !change.test(first)) return null;
  const heading=opening && /^(?:\d\d:\d\d\s*[-–—]\s*\d\d:\d\d\s*\|\s*)?(INT|EXT)\.?\s+([^–—|\n]{1,80}?)(?:\s+[-–—]\s+|$)/iu.exec(shot.title);
  if (heading) return (heading[1].toLowerCase()==='int'?'inside ':'outside ')+clean(heading[2]);
  const line=first.replace(/^(?:(?:hard|match|jump|smash)\s+)?(?:cut|dissolve)(?:\s+back)?\s+to\s+|^(?:back|later|meanwhile|elsewhere)\s+/iu,'');
  const at=/^(?:(?:wide|establishing|opening) (?:view|shot) (?:of |down )?)?(?:(inside|outside|at|in|on|beside)\s+)?(?:the |a |an )?((?:[\p{L}’'-]+ ){0,5}[\p{L}’'-]+)(?=[,.:;]|$)/iu.exec(line);
  const explicit=at && at[1] && !/\b(?:first|last|once|dawn|sunset|midnight|night|sunrise|noon|daybreak|morning|afternoon|evening|light|dark|time|years?|moment|distance|silence|response|unison|voice|frame|view|profile|shot|focus|camera|close[- ]?up|left|right|foreground|background|contrast|turn|return|hands?|face)\b/iu.test(at[2]);
  if (at && (explicit || places.test(at[2]) && (at[1] || change.test(first) || /^(?:wide|establishing|opening) (?:view|shot)\b/iu.test(line)))
    && !/\b(?:walks?|looks?|leaves?|crosses?|runs?|approaches?|sees?|stands?|opens?|enters?|waits?|reaches?|says?|speaks?|holds?)\b/iu.test(at[2]))
    return (['inside','outside'].includes(at[1]?.toLowerCase())?at[1].toLowerCase()+' ':'')+clean(at[2]);
  const named=/^(?:the |a |an )?((?:[\p{L}’'-]+ ){0,3}[\p{L}’'-]+)\s+(?:where|with)\b/iu.exec(line);
  if (named && places.test(named[1])) return clean(named[1]);
  return null;
}

// Keep appearance anchored to the first evidence for each performer and place.
// Only continuous action gets motion from the end of the adjacent shot.
const interruption=/\b(?:flash[- ]?(?:back|forward)|time (?:jump|lapse)|(?:moments?|minutes?|hours?|days?|weeks?|months?|years?|decades?) (?:later|earlier)|the next (?:day|morning|night)|montage|fade(?:s)? (?:in|out|to)|dissolve to)\b/iu;
function continuesAction(shot,previous) {
  if (!previous || shot.dialogue.trim() || shot.narration.trim() || previous.staging.grounding.objectOnly
    || shot.staging.transition==='scripted-cut' || change.test(shot.staging.firstAction)
    || interruption.test(shot.staging.firstAction) || interruption.test(previous.staging.lastAction)
    || (shot.sceneIndex!==previous.sceneIndex && interruption.test(shot.title))) return false;
  const cast=visible(shot), prior=visible(previous);
  return cast.length>0 && cast.length===prior.length && cast.every(id=>prior.includes(id));
}

// Only save shot IDs and roles. Pixels are resolved from this job at execution.
export function buildVisualReferences(manifest) {
  const performance=manifest.productionPlan?.performanceContinuityVersion===1;
  const sets=new Map(), owners=new Map(), closeups=new Map(), refs=[];
  let set, generation=0;
  const makeSet=label=>({id:'set-'+String(++generation).padStart(3,'0'),label,shots:[]});
  for (const [i,shot] of manifest.shots.entries()) {
    const label=settingCue(shot);
    const reset=timeShift.test(shot.staging.firstAction) || ((shot.scenePart ?? 1)===1 && timeShift.test(shot.title));
    if (reset) {sets.clear(); owners.clear(); closeups.clear(); set=null;}
    if (label) {
      const key=label.toLowerCase().normalize('NFKC');
      if (!sets.has(key)) sets.set(key,makeSet(label));
      set=sets.get(key);
    } else if (!set || change.test(shot.staging.firstAction) || shot.staging.transition==='scripted-cut') set=makeSet('');
    const ids=visible(shot);
    const info={settingId:set.id,...(performance ? {guideVersion:2} : {}),...(reset ? {reset:true} : {}),...(set.label ? {place:set.label} : {}),sources:[]};
    refs.push(info);
    if (shot.staging.grounding.objectOnly) continue;
    const count=castLayout(manifest,shot).images.length;
    if (performance && count<9 && refs[i-1]?.settingId===set.id && continuesAction(shot,manifest.shots[i-1]))
      info.leadIn=manifest.shots[i-1].id;
    const limit=performance ? 2 : Math.min(2,(shot.dialogue.trim()||shot.narration.trim()?30:9)-count);
    const selected=new Map();
    function include(index) {
      if (index===undefined || selected.has(index) || selected.size>=limit) return;
      const prior=manifest.shots[index];
      const castIds=visible(prior).filter(id=>ids.includes(id));
      const setting=refs[index].settingId===set.id;
      if (castIds.length || setting) selected.set(index,{shotId:prior.id,castIds,setting});
    }
    // Keep the original actor when moving to a different set. Prefer one
    // source that covers the entire cast, with a second for a missing role.
    const roots=[...new Set(ids.map(id=>owners.get(id)).filter(index=>index!==undefined))];
    const overlap=index=>visible(manifest.shots[index]).filter(id=>ids.includes(id)).length;
    roots.sort((a,b)=>overlap(b)-overlap(a)||a-b);
    include(roots[0]);
    const place=set.shots[0];
    if (![...selected.values()].some(row=>row.setting)) include(place);
    for(const index of roots.slice(1)) include(index);
    // A distant establishing view may not resolve a face. Keep the first
    // scripted close view as a fixed fallback, never the latest rendition.
    if (performance) {
      for (const id of ids) include(closeups.get(id));
      if (/\b(?:close[- ]?up|tight (?:angled )?(?:two[- ]shot|shot)|intimate close)\b/iu.test(shot.staging.firstAction))
        for (const id of ids) {
          const root=manifest.shots[owners.get(id)];
          if (root && !closeups.has(id) && /\b(?:wide|establishing|distant|long shot)\b/iu.test(root.staging.firstAction))
            closeups.set(id,i);
        }
    }
    info.sources=[...selected].sort(([a],[b])=>a-b).map(([,source])=>source);
    for (const id of ids) if (!owners.has(id)) owners.set(id,i);
    set.shots.push(i);
  }
  return refs;
}

export function referencesReady(job, row) {
  if (job.manifest.productionPlan?.visualReferenceVersion!==1) return true;
  const plan=job.manifest.shots.find(s=>s.id===row.id);
  const refs=plan?.staging?.references;
  const ready=id=>job.shots.some(s=>s.id===id && s.status==='completed' && s.output)
    && id!==job.studioInsert?.shotId && id!==job.prerenderCutaway?.shotId;
  return refs?.sources?.every(source=>ready(source.shotId))===true && (!refs.leadIn || ready(refs.leadIn));
}

// Speech routes use written observations from the source. Use the same
// strategy for a shared location with no shared actors, to avoid recasting.
export const usesVisualGuide = (shot,source) => Boolean(shot.staging?.references?.guideVersion===2 || shot.dialogue.trim() || shot.narration.trim() || !source.castIds.length);
export const guideSources = shot => (shot.staging?.references?.sources || []).filter(s=>usesVisualGuide(shot,s));

export function visualDirections(manifest,shot,guides) {
  const refs=shot.staging?.references;
  if (!refs || shot.staging.grounding.objectOnly) return [];
  const offset=castLayout(manifest,shot).images.length;
  const directions=['Keep the same physical set'+(refs.place?' ('+refs.place+')':'')+'. Keep architecture, landmarks, distances, horizon, light direction and palette fixed in world space. Preserve screen direction and the camera side of the action axis unless the script changes it. Never mirror the setting.'];
  const described=new Set();
  const faces=new Set();
  if (refs.guideVersion===2) {
    if (refs.leadIn) directions.push('@Image1 shows the end of the immediately preceding shot. Start in that exact physical state. Continue the motion with the same hand positions, prop ownership, eyelines and direction of travel. Respect a scripted change of angle. Do not freeze, rewind, cut back to the opening view or repeat an earlier gesture.');
    if (visible(shot).length) directions.push('Give each visible performer a distinct, consistent face. Preserve facial proportions across angles, expressions and lighting. Show natural facial detail where the scripted framing allows. Keep off-camera roles out of view.');
  }
  let located=false, guideIndex=0, frameIndex=offset;
  refs.sources.forEach(source=>{
    const {castIds,setting,shotId}=source;
    if (usesVisualGuide(shot,source)) {
      // Plan validation happens before footage exists. Require the guides
      // when constructing the actual request, never for a quote.
      if (!guides) return;
      const guide=validateVisualGuide(guides[guideIndex++],manifest,shotId);
      if (setting && !located) {
        directions.push('Established setting in this film, silent visual detail only. '+guide.setting);
        located=true;
      }
      for (const {actor,look,face} of guide.cast) {
        const role=manifest.screenplay.characters[actor-1];
        if (!castIds.includes(role.id)) continue;
        if (face && !faces.has(actor)) {
          directions.push('Fixed face for Actor '+actor+' '+clean(role.name)+'. '+face);
          faces.add(actor);
        }
        if (described.has(actor)) continue;
        directions.push('Established appearance of Actor '+actor+' '+clean(role.name)+' in this film. '+look);
        described.add(actor);
      }
      return;
    }
    const actors=castIds.map(id=>{
      const n=manifest.screenplay.characters.findIndex(c=>c.id===id);
      return 'Actor '+(n+1)+' '+clean(manifest.screenplay.characters[n].name);
    });
    directions.push('@Image'+(++frameIndex)+' is an earlier frame of this film. '+
      (actors.length ? 'Match only '+actors.join(' and ')+', including face shape, age, hair, facial hair and clothing except for written changes. ' : '')+
      (setting ? 'Match the same physical setting and light.' : 'Use only for the recurring performers. Ignore that background and use the new location.')+
      ' Do not reproduce the pose, movement, earlier prop positions or other people. Begin in the assigned state.');
  });
  if (guides?.length) directions.push('Carry these visual details into the new shot. The current script takes priority for movement, framing, changes of dress, position and time. Never speak these notes or replay earlier action.');
  return directions;
}
