import { cutGrounding } from './seedance-cut-grounding.mjs';
import { exclusiveBounds, shotEdit } from './shot-continuity.mjs';
import { buildVisualReferences } from './film-visual-references.mjs';
import { FILM_DISCLOSURE, parsedAssemblyOverlays } from './film-overlays.mjs';
import { stagedFilm as stagedSeedance } from './film-performance-review.mjs';

export { stagedSeedance };

// Use a screenplay's timings only when it supplies one complete contiguous edit.
export function authoredSceneWindows(scenes,totalSeconds) {
  let start = 0;
  const windows = [];
  for (const scene of scenes) {
    const m = /^\s*(\d{1,2}):([0-5]\d)\s*[-–—]\s*(\d{1,2}):([0-5]\d)(?=\s|\||$)/u.exec(scene.title);
    if (!m) return null;
    const from = (Number(m[1])*60+Number(m[2]))*1000, to = (Number(m[3])*60+Number(m[4]))*1000;
    if (from!==start || to<=from) return null;
    windows.push({startMs:from,targetDurationMs:to-from});
    start = to;
  }
  return start === totalSeconds*1000 ? windows : null;
}

const voiceLabel = line => /^([^:\n]{1,100}):\s*/u.exec(line)?.[1]?.trim();
const cleanName = label => label.normalize('NFKC').replace(/\s*[([]\s*(?:O\.?\s*S\.?|V\.?\s*O\.?|off[- ]?(?:screen|camera)|voice[- ]?over)\s*[)\]]/giu,'').trim().toLowerCase();
function performers(shot, cast, visual) {
  if (!shot.dialogue.trim()) return {speechMode:shot.narration.trim() ? 'narration' : 'none',speakerIds:[]};
  const labels=shot.dialogue.split(/\r?\n/u).map(voiceLabel);
  const speakerIds = [];
  let unidentified = false;
  for (const label of labels) {
    const key = cleanName(label ?? '');
    const exact = cast.filter(c => cleanName(c.name)===key || c.id.toLowerCase()===key);
    const matches = exact.length ? exact : cast.filter(c => cleanName(c.name).split(/\s+/u)[0]===key);
    if (matches.length!==1) { unidentified=true; continue; }
    if (!speakerIds.includes(matches[0].id)) speakerIds.push(matches[0].id);
  }
  const offscreen = labels.some(label => /\((?:O\.?\s*S\.?|V\.?\s*O\.?|off[- ]?(?:screen|camera)|voice[- ]?over)\)/iu.test(label || ''))
    || /\b(?:voice (?:comes |is heard )?from off[- ]?(?:screen|camera)|speaks? (?:from )?off[- ]?(?:screen|camera)|stay (?:with|on) the listener[^.!?]*while)/iu.test(visual);
  return {speechMode:unidentified ? 'unassigned' : speakerIds.length>1 ? 'exchange' : offscreen ? 'off-camera' : 'on-camera', speakerIds};
}
const soundOnly = /^(?:no (?:music|score|voice[- ]?over|dialogue)\b|(?:music|score|ambience|sound design|sound cue)\s*:|(?:a |the )?(?:(?:quiet|soft|low|solo|faint|gentle|single|distant)\s+)*(?:fiddle|violin|piano|cello|orchestral|instrumental|music|score)(?:\s+(?:phrase|cue|theme|motif|score))?\s+(?:comes|enters|begins|swells|fades|rises)|let\b[^.!?]*(?:sound|hiss|rattle|scrape)[^.!?]*(?:carry|bridge)[^.!?]*cut\b)|\b(?:is heard off[- ]?screen|(?:rattling|ringing|calling) somewhere ahead)\b/iu;
const lighting = /\b(?:daylight|moonlight|sunlight|candlelight|firelight|dawn|dusk|sunset|lamplight|(?:warm|cold|cool|dim|filtered|hearth|window|morning|afternoon|evening|winter|thin) light|shadows? (?:grow|lengthen|fall))\b/iu;
export const locationChange = /^(?:(?:(?:hard|match|jump|smash)\s+)?(?:cut|dissolve)(?:\s+back)?\s+to\b|(?:back|later|meanwhile|elsewhere)\s+(?:at|in|on|inside|outside)\b|in (?:a|the) (?:pew|church|hospital|station|classroom|parlor|office|cottage|kitchen|workshop|carriage|train|courtroom),)/iu;
const simpleSound = /^(?:the same rustle|one last rustle\b[^.]*|(?:the |a |an )?(?:church |distant )?(?:bell|chime)|the (?:silk rustles|lock clicks))\s*[.!]?$/iu;
const bareCamera = /^(?:(?:hold|stay|end|linger)(?:\s+on|\s+with)? (?:the |a )?(?:two[- ]shot|close[- ]up|wide shot|wide|reverse angle|medium shot)|(?:wait |hold )?a beat)\s*[.!]?$/iu;
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const spokenLine = line=>line.replace(/^[^:\n]{1,100}:\s*/u,'').trim();
export function sourceDialoguePositions(scenes,text,separate=false) {
  if (typeof text!=='string') return null;
  const headings=[...text.matchAll(/^\s*(\d{1,2}:[0-5]\d)\s*[-–—]\s*(\d{1,2}:[0-5]\d)[^\r\n]*$/gmu)];
  if (!headings.length || headings.length!==scenes.length) return null;
  const result=scenes.map((scene,i)=>{
    const heading=headings[i];
    if(!scene.title.startsWith(heading[1]) || !scene.title.slice(heading[1].length,heading[1].length+heading[2].length+4).includes(heading[2]))return null;
    const raw=normalize(text.slice(heading.index+heading[0].length,headings[i+1]?.index));
    const {actions}=sceneBeats(scene.visual,separate);
    const tokens=actions.map(normalize);
    let pos=0;
    const ends=[];
    for(const token of tokens){
      const start=raw.indexOf(token,pos);
      if(!token||start<0)return null;
      ends.push(start+token.length);pos=start+token.length;
    }
    const offsets=[];
    pos=0;
    for(const line of scene.dialogue.split(/\r?\n/u).filter(s=>s.trim())){
      const label=voiceLabel(line), words=normalize(spokenLine(line));
      if(!label||!words)return null;
      const start=raw.indexOf(words,pos);
      if(start<0 || raw.indexOf(words,start+words.length)!==-1)return null;
      offsets.push(ends.filter(end=>end<=start).length);pos=start+words.length;
    }
    return offsets.length ? offsets : null;
  });
  return result.some(value=>value!==null) ? result : null;
}

export function stagedCutCount(scene) {
  const {actions}=sceneBeats(scene.visual);
  const speakers=new Set(scene.dialogue.split(/\r?\n/u).map(voiceLabel).filter(Boolean));
  const changes=actions.slice(1).filter(s=>locationChange.test(s)).length;
  const hasReply=speakers.size>1 || (speakers.size===1 && actions.length>=3);
  return Math.min(Math.floor(scene.targetDurationMs/4000),Math.max(1+changes,hasReply?2:1));
}

function visualBounds(actions,count,hardOnly=false,cuts=[]) {
  const hard=actions.flatMap((action,i)=>i>0 && locationChange.test(action)?[i]:[]);
  if (!hard.length && !hardOnly) return actionBounds(actions,cuts);
  const bounds=[0,...hard,actions.length];
  // Preserve each authored change of location before subdividing longer runs.
  while(bounds.length>count+1)bounds.splice(bounds.length-2,1);
  while(bounds.length<count+1){
    let longest=0;
    for(let i=1;i<bounds.length-1;i++)
      if(bounds[i+1]-bounds[i]>bounds[longest+1]-bounds[longest])longest=i;
    bounds.splice(longest+1,0,Math.floor((bounds[longest]+bounds[longest+1])/2));
  }
  return bounds;
}

export function stagedDialogueSlots(scene,count,offsets) {
  if (!offsets) return null;
  const {actions}=sceneBeats(scene.visual);
  const hasHard=actions.slice(1).some(s=>locationChange.test(s));
  if(!hasHard && offsets.length>1)return null;
  const bounds=visualBounds(actions,count,true);
  return offsets.map(offset=>{
    const anchor=Math.max(0,offset-1);
    const next=bounds.findIndex((from,i)=>i>0 && from>anchor);
    return Math.max(0,next-1);
  });
}

export function sceneBeats(visual,separate=false) {
  let text=visual.replaceAll(FILM_DISCLOSURE,'');
  for (const overlay of parsedAssemblyOverlays(text).reverse()) text=text.slice(0,overlay.start)+' '+text.slice(overlay.end);
  text=text.replace(/\s+with the (?:disclosure|caption)\s*:\s*(?=$|[.!?])/giu,'')
    .replace(/\b(?:opening title|title over (?:movement|motion)|end title|disclosure)\s*:\s*(?:["“][^"”]*["”]|[^.!?\n]*)/giu,'');
  const actions=[], cues=[], camera=[];
  const parts=text.split(/(?<=[.!?])\s+|[\r\n]+/u).filter(Boolean);
  for (let i=0; i<parts.length; i++) {
    let line=parts[i].trim();
    while (i+1<parts.length && /(?:\b(?:Mr|Mrs|Ms|Dr|St|Jr|Sr)|\b[A-Z])\.$/u.test(line)) line+=' '+parts[++i].trim();
    if (!/[\p{L}\p{N}]/u.test(line) || /^SAMPLE ONLY\s*[-–—]\s*FICTIONAL DATA[.!]?$/iu.test(line)) continue;
    if (soundOnly.test(line)||simpleSound.test(line)) { cues.push({after:actions.length,line}); continue; }
    if (bareCamera.test(line)) { camera.push({after:actions.length,line}); continue; }
    if (separate) {
      // Keep synchronous motion in its sentence. A sequential clause can be its own cut.
      actions.push(...line.split(/(?<=;)\s+|(?<=,)\s+(?=then\b|after (?:his|her|the|their) (?:line|reply|answer)\b)/iu).filter(Boolean));
    } else actions.push(line);
  }
  if (!actions.length) throw Object.assign(new Error('Add a visible subject or action to this scene before preparing production.'),{status:422,code:'FILM_ACTION_REQUIRED'});
  return {actions,cues,camera};
}
function lightFrom(line) {
  // Retain the source wording, never infer a lighting change from a scene index.
  const match=lighting.exec(line);
  if (!match) return null;
  const before=line.slice(0,match.index).match(/(?:(?:warm|cool|thin|cold|late|soft|fading|golden|blue|pale|dimming|first|bright)\s+)+$/iu)?.[0] || '';
  const after=line.slice(match.index+match[0].length).match(/^\s+(?:[^,;:.!?]{0,42}\s+)?(?:has faded|dims|fades|grows dim|lengthens)\b/iu)?.[0] || '';
  return before+match[0]+after;
}

function actionBounds(actions,cuts) {
  const anchors=[[0,0]], replies=actions.flatMap((line,i)=>/^(?:at|on|after|with)\s+(?:(?:his|her|their|the)\s+(?:answer|reply|response)|hearing (?:this|the answer))\b/iu.test(line)?[i]:[]);
  let lastSpeaker='';
  cuts.forEach((cut,part)=>{
    const label=voiceLabel(cut.dialogue.split(/\r?\n/u)[0]);
    if (!label) return;
    if (lastSpeaker && label!==lastSpeaker && replies.length && replies[0]>anchors.at(-1)[1] && part>anchors.at(-1)[0])
      anchors.push([part,replies.shift()]);
    lastSpeaker=label;
  });
  anchors.push([cuts.length,actions.length]);
  const bounds=[];
  for (let i=1;i<anchors.length;i++) {
    const [start,from]=anchors[i-1], [finish,to]=anchors[i];
    for(let part=start;part<finish;part++) bounds.push(from+Math.floor((part-start)*(to-from)/(finish-start)));
  }
  return [...bounds,actions.length];
}

export function stagedCoverage(shot, characters, previous = null, cuts=[shot], continuityVersion=0) {
  const parts=shot.sceneParts ?? 1, part=(shot.scenePart ?? 1)-1;
  const separated = shot.actionStart !== undefined;
  const {actions,cues,camera}=sceneBeats(shot.visual,separated);
  const rawBounds=separated ? [...cuts.map(c=>c.actionStart),actions.length] : visualBounds(actions,parts,false,cuts);
  const bounds=continuityVersion===1 && !separated ? exclusiveBounds(rawBounds,actions,cuts) : rawBounds;
  const first=bounds[part];
  const end=separated || continuityVersion===1 ? bounds[part+1] : Math.max(first+1,bounds[part+1]);
  const cast=characters.filter(c=>shot.characterIds.includes(c.id));
  const edit=continuityVersion===1 ? shotEdit(actions,first,end,shot,locationChange,previous,cast) : null;
  const slice=actions.slice(first,end);
  // When a line falls between two physical actions, give it its own performance
  // shot. Replaying either neighboring action would change the story.
  if (edit?.continuation) slice.push('Stay with the resulting view. Preserve the setting and current positions without replaying the movement.');
  else if (edit && !slice.length && !shot.dialogue && !shot.narration) slice.push('Establish the setting and starting positions. Wait before any movement.');
  else if ((separated || edit) && !slice.length) slice.push('Stay with the established cast for the assigned words. Preserve the setting and current positions.');
  const firstAction=slice[0],lastAction=slice.at(-1),visualBeat=slice.join(' ');
  const transition=!previous ? 'opening' : previous.sceneIndex!==shot.sceneIndex ? 'new-scene'
    : first>0 && (edit || separated || first!==bounds[part-1]) && locationChange.test(firstAction) ? 'scripted-cut' : 'same-scene';
  const previousAction=previous?.staging?.lastAction ?? null;
  const {speechMode,speakerIds}=performers(shot,cast,visualBeat);
  const names=speakerIds.map(id=>cast.find(c=>c.id===id).name);
  const lastLocation=actions.slice(0,first+1).findLastIndex((action,i)=>i>0 && locationChange.test(action));
  const lightingCue=actions.slice(Math.max(0,lastLocation),end).map(lightFrom).filter(Boolean).at(-1) || null;
  const here=c => {
    const neigh=Math.max(0,c.after-1);
    // A cue is heard once, including when one physical action spans several shots.
    const next=bounds.findIndex((from,index)=>index>0 && from>neigh);
    return Math.max(0,next-1)===part;
  };
  const audioCue=cues.filter(here).map(c=>c.line).join(' ') || null;
  let coverage;
  if (speechMode==='on-camera') coverage=`Frame ${names[0]} delivering the assigned line. Keep the speaking mouth readable; if the script includes a listener, preserve their eyeline and let the listener's physical response land.`;
  else if (speechMode==='exchange') coverage=`Keep the exchange legible in order: ${names.join(' then ')}. Place the actors across a stable eyeline. Show the performer responsible for each line and the listener's scripted response.`;
  else if (speechMode==='off-camera') coverage='Keep the assigned performer off camera during the line. Stay with the scripted visible response and leave the listener’s mouth at rest.';
  else if (/\b(?:both faces|looks? (?:at|from|to|back)|catches? (?:his|her|their) eye|shakes? (?:his|her|their) head|smiles? back|nods?|listening)\b/iu.test(visualBeat)) coverage='Frame the look or gesture and the person receiving it in geographic continuity; hold long enough to see the response.';
  else if (edit ? edit.owned.includes('transfer') : /\b(?:offers?|gives?|hands? (?:it|him|her|them|over)|passes?|takes? (?:the|it)|together|from hand to hand)\b/iu.test(visualBeat)) coverage='Keep both sides of the exchange readable. Follow the object or shared task from the first person to the second and finish on its new position.';
  else if (previousAction && firstAction===previousAction) coverage=part===parts-1 ? 'Show the result of the same ongoing beat from a closer angle; keep the existing action advancing.' : 'Pick up the same beat already in motion, changing distance or viewpoint without repeating the start.';
  else if (transition==='same-scene') coverage='Cut in on the continuing movement or its visible consequence. Keep screen direction, positions and the state of the objects consistent across the edit.';
  else coverage='Establish the people or subject, their surroundings, and the first visible action together. Move the framing with the action, respecting the camera direction in the approved beat.';
  if (edit && speechMode==='on-camera') coverage='Frame '+names[0]+' delivering the assigned line. Keep the mouth readable and preserve the listener’s eyeline.';
  if (edit && speechMode==='exchange') coverage='Show the speakers in order: '+names.join(' then ')+'. Preserve their eyelines and perform only the described gestures.';
  if (edit?.continuation) coverage='Hold on the established outcome from another angle. Keep the same arrangement and screen direction.';
  if (edit?.performanceOnly && speechMode==='on-camera') coverage='Stay close on '+names[0]+' speaking. Keep the mouth visible and the eyeline steady. End on the face.';
  if (edit?.performanceOnly && speechMode==='exchange') coverage='Show the speaking faces in order: '+names.join(' then ')+'. Keep hands below frame and preserve eyelines.';
  const authoredCamera=camera.filter(here).map(c=>c.line).join(' ');
  if (authoredCamera) coverage+=' '+authoredCamera;
  return {visualBeat,coverage,staging:{firstAction,lastAction,previousAction,transition,lightingCue,audioCue,speechMode,speakerIds,
    ...(edit ? {edit} : {})}};
}

export function validateStagedCoverage(manifest) {
  const bad=()=>{throw new Error('The saved shot staging does not match its screenplay.');};
  const version=manifest?.productionPlan?.cutGroundingVersion;
  const separation=manifest?.productionPlan?.sceneSeparationVersion;
  const continuity=manifest?.productionPlan?.shotContinuityVersion;
  const references=manifest?.productionPlan?.visualReferenceVersion;
  const performance=manifest?.productionPlan?.performanceContinuityVersion;
  if (performance!==undefined && (performance!==1 || references!==1)) bad();
  if (references!==undefined && (references!==1 || continuity!==1)) bad();
  if (continuity!==undefined && (continuity!==1 || separation!==1)) bad();
  if (separation !== undefined && (separation !== 1 || version !== 2 || manifest.productionPlan.engineRoutingVersion !== 1)) bad();
  if (version!==undefined && (version!==2 || !stagedSeedance(manifest))) bad();
  if (!stagedSeedance(manifest)) {
    if (manifest?.productionPlan?.stagingVersion!==undefined || manifest?.shots?.some(shot=>shot.staging!==undefined)) bad();
    return;
  }
  const bindings=references===1 ? buildVisualReferences(manifest) : null;
  const byScene=new Map();
  for(const shot of manifest.shots){
    if(!Number.isSafeInteger(shot.sceneIndex)||shot.sceneIndex<0||!manifest.screenplay.scenes?.[shot.sceneIndex])bad();
    if(!byScene.has(shot.sceneIndex))byScene.set(shot.sceneIndex,[]);
    byScene.get(shot.sceneIndex).push(shot);
  }
  for(const [index,shot] of manifest.shots.entries()){
    const cuts=byScene.get(shot.sceneIndex), part=shot.scenePart??1, previous=manifest.shots[index-1];
    if((shot.sceneParts??1)!==cuts.length || cuts[part-1]!==shot ||
      (index===0 ? shot.sceneIndex!==0 : previous.sceneIndex!==shot.sceneIndex && shot.sceneIndex!==previous.sceneIndex+1)) bad();
    if (part===1 && cuts.some(c=>Object.hasOwn(c,'actionStart'))) {
      if (separation!==1 || cuts[0].actionStart!==0 || cuts.length<2) bad();
      const {actions}=sceneBeats(shot.visual,true);
      for (const [i,cut] of cuts.entries()) {
        const end=i+1===cuts.length ? actions.length : cuts[i+1].actionStart;
        if (!Number.isSafeInteger(cut.actionStart) || cut.actionStart>end || cut.visual!==shot.visual
          || (cut.actionStart===end && !cut.dialogue.trim() && !cut.narration.trim())) bad();
      }
    }
    const expected=stagedCoverage(shot,manifest.screenplay.characters,previous,cuts,continuity);
    if(version===2) expected.staging.grounding=cutGrounding(manifest,{...shot,...expected},previous);
    if(bindings) expected.staging.references=bindings[index];
    if(shot.visualBeat!==expected.visualBeat || shot.coverage!==expected.coverage || JSON.stringify(shot.staging)!==JSON.stringify(expected.staging))bad();
  }
}
