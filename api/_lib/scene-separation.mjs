import { intendedSpeechText } from '../../shared/film-speech-words.mjs';
import { seedanceSpokenWords } from './seedance-pacing.mjs';
import { locationChange, sceneBeats } from './seedance-staging.mjs';

// A sentence containing delivery and movement is a single performance. A
// direction such as "after her reply" describes a boundary, not a second line.
const delivery = /\b(?:says?|asks?|answers?|speaks?|repl(?:y|ies)|whispers?|shouts?|murmurs?|admits?|tells?|calls? out|cr(?:y|ies) out|yells?|responds?|explains?|saying|speaking|asking|replying|delivers? (?:the|a|his|her|their) line)\b/iu;
const relative = /\b(?:before|after|once)\s+(?:(?:(?:his|her|the|their|[\p{L}]+['’]s)\s+)?(?:lines?|words?|question|reply|answer)|[\p{L}]+\s+(?:speaks?|says?|replies|asks?|answers?))\b/iu;
const exit = /\b(?:boards?|departs?|leaves?|walks? away|steps? (?:up|out|away|into)|disappears?|rides? off)\b/iu;
const transfer = /\b(?:hands?|passes?|gives?|offers?) (?:it|the|a|him|her|them|over)\b|\b(?:lays?|places?|slips?|presses?|puts?)\b[^.!?]*\b(?:in|into) (?:his|her|their) (?:open |left |right )*(?:hand|palm)s?\b/iu;
const framing = /^(?:(?:a|an|the|intimate|tight|angled|medium|reverse|wide|close|tracking|static) )*(?:two-shot|close[- ]up|view|shot|angle|camera|pan)\b/iu;
const motion = /\b(?:walks?|runs?|turns?|moves?|raises?|lifts?|lowers?|opens?|closes?|shuts?|draws?|lays?|places?|passes?|hands? (?:it|over|him|her)|offers?|gives?|takes?|catches?|drops?|reaches?|pulls?|pushes?|fastens?|crosses?|climbs?|jumps?|falls?|rushes?|hugs?|embraces?|kneels?|rubs?|breaks?|drives?|squeezes?)\b/iu;
const reaction = /\b(?:looks?|smiles?|nods?|laughs?|laughter|sighs?|tears?|frowns?|glances?|wipes?|winces?|blinks?|flinches?|gasps?|recoils?|listens?|reacts?)\b/iu;
const countWords = text => text.trim().split(/\s+/u).filter(Boolean).length;

function actionWeight(line) {
  line = line.replace(framing,'');
  if (exit.test(line) || transfer.test(line) || locationChange.test(line)) return 5;
  if (/\b(?:laughter|tears|laughs?|weeps?)\b/iu.test(line)) return 4;
  if (motion.test(line)) return 3;
  if (reaction.test(line) || relative.test(line)) return 2;
  return 0;
}

// Even slots are between actions. Odd slots play the words during an action.
// Use verified screenplay positions first, then visible delivery cues. Without
// either, prefer a marked pause, a departure, or the end of a physical action.
function dialogueSlots(actions, turns, offsets, cues) {
  if (offsets?.length === turns.length) {
    return offsets.map(n => cues.includes(n-1) ? 2*n-1 : cues.includes(n) ? 2*n+1 : 2*n);
  }
  if (cues.length) {
    return turns.map((_,i) => 2*cues[Math.floor(i*cues.length/turns.length)]+1);
  }
  const after = actions.findIndex(line => relative.test(line) && /\bafter\b/iu.test(line));
  const before = actions.findLastIndex(line => relative.test(line) && /\bbefore\b/iu.test(line));
  const consequence = actions.findIndex(line => exit.test(line) || transfer.test(line));
  const movement = actions.findIndex(line => actionWeight(line)>0);
  const gap = after>=0 ? after : before>=0 ? before+1 : consequence>=0 ? consequence : movement+1;
  return turns.map(() => 2*gap);
}

function sceneEvents(scene, actions, offsets) {
  const turns = scene.dialogue.trim().split(/\r?\n(?=\s*[^:\r\n]{1,100}:)/u).filter(Boolean);
  const cues = actions.flatMap((line,i) => delivery.test(line.replace(relative,'')) ? [i] : []);
  const slots = dialogueSlots(actions,turns,offsets,cues);
  const events = new Map(actions.map((line,i) => [2*i+1, {
    index:i, line, dialogue:[], narration:'', cue:cues.includes(i),
  }]));
  for (const [i,turn] of turns.entries()) {
    const slot = slots[i];
    if (!events.has(slot)) events.set(slot,{index:slot/2,line:'',dialogue:[],narration:''});
    events.get(slot).dialogue.push(turn);
  }
  const ordered = [...events].sort(([a],[b])=>a-b).map(([,event])=>event);
  ordered[0].narration = scene.narration;
  return ordered;
}

const voiced = event => Boolean(event.narration || event.dialogue.length);
function intervals(events, anchored) {
  const result = [];
  for (let i=0; i<events.length;) {
    if (voiced(events[i]) || events[i].cue) { i++; continue; }
    const start = i;
    let weight = 0;
    while (i<events.length && !voiced(events[i]) && !events[i].cue) {
      const {line} = events[i++];
      weight = Math.max(weight,actionWeight(line),anchored && !framing.test(line) ? 1 : 0);
    }
    if (weight) result.push({start,end:i,weight});
  }
  return result.sort((a,b)=>b.weight-a.weight);
}

function timedCuts(scene, events, boundaries, opening, manifest) {
  const edges = [...boundaries].sort((a,b)=>a-b);
  const billed = Math.ceil(scene.targetDurationMs/1000);
  const trim = billed*1000-scene.targetDurationMs;
  const groups = [];
  for (const [i,start] of edges.slice(0,-1).entries()) {
    const group = events.slice(start,edges[i+1]);
    // An unmatched speaking direction must never end up on a wordless route.
    if (group.some(e=>e.cue) && !group.some(voiced)) return null;
    const turns = group.flatMap(e=>e.dialogue);
    const narration = group[0].narration, dialogue = turns.join('\n');
    const text = intendedSpeechText({narration,dialogue,characterIds:scene.characterIds},{manifest});
    const intro = !i && opening ? opening : null;
    const words = countWords(text) - (intro ? countWords(intro.text) : 0);
    const speechMs = (intro?.durationMs ?? 0) + (words ? 250 + words*1000/2.65 : 0) + Math.max(0,turns.length-1)*200;
    const tail = edges[i+1]===events.length ? trim : 0;
    const seconds = Math.ceil((Math.max(4000,speechMs)+tail)/1000);
    if (seconds>30) return null;
    groups.push({actionStart:group[0].index,narration,dialogue,seconds,tail});
  }
  let extra = billed-groups.reduce((sum,g)=>sum+g.seconds,0);
  if (extra<0 || billed>30*groups.length) return null;
  // Only trim the last handle, keeping the exact scene clock and the same
  // total number of generated seconds even for fractional scene durations.
  while (extra-- > 0) {
    const shortest = groups.reduce((a,b)=>a.seconds<=b.seconds ? a : b);
    shortest.seconds++;
  }
  let startMs = scene.startMs;
  return groups.map(({seconds,tail,...group},i)=>{
    const targetDurationMs = seconds*1000-tail;
    const cut = {...scene,...group,startMs,targetDurationMs,scenePart:i+1,sceneParts:groups.length};
    startMs += targetDurationMs;
    return cut;
  });
}

export function separateScene(scene, offsets, opening, manifest) {
  if (scene.targetDurationMs<8000 || !(scene.dialogue.trim() || scene.narration.trim())) return null;
  const {actions} = sceneBeats(scene.visual,true);
  const events = sceneEvents(scene,actions,offsets);
  const anchored = Boolean(offsets) || events.some(e=>e.cue);
  const candidates = intervals(events,anchored);
  if (!candidates.length && !anchored) return null;
  const edges = new Set([0,events.length]);
  for (const [i,event] of events.entries()) {
    if (event.index>0 && locationChange.test(event.line)) edges.add(i);
  }
  // Keep location changes. Fit the strongest independent beats first, then
  // give any remaining time to smaller reactions. Never cut a word to fit.
  let cuts = edges.size>2 ? timedCuts(scene,events,edges,opening,manifest) : null;
  for (const {start,end} of candidates) {
    const trial = new Set([...edges,start,end]);
    if ((trial.size-1)*4000>scene.targetDurationMs) continue;
    const result = timedCuts(scene,events,trial,opening,manifest);
    if (!result) continue;
    edges.add(start);
    edges.add(end);
    cuts = result;
  }
  if (cuts) return cuts;
  // A tight exchange may need the whole shot. Longer or denser passages
  // still use the existing planner's speech limits and continuation rules.
  if (edges.size===2 && scene.targetDurationMs<=30000
      && seedanceSpokenWords(scene)<=scene.targetDurationMs*3.2/1000) return [{...scene}];
  return null;
}
