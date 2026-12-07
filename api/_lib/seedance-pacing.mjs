import { parsedAssemblyOverlays } from './film-overlays.mjs';
import { stagedCutCount, stagedDialogueSlots } from './seedance-staging.mjs';

// The original scene remains the continuity contract. Each new cut draws its
// picture and spoken material from this scene, in the approved order.
const countWords = text => text.trim().split(/\s+/u).filter(Boolean).length;
const sentences = text => {
  const result = [];
  for (const piece of text.trim().split(/(?<=[.!?])\s+/u).filter(Boolean)) {
    if (result.length && /(?:\b(?:Mr|Mrs|Ms|Dr|St|Jr|Sr)|\b[A-Z])\.$/u.test(result.at(-1))) result[result.length-1] += ' ' + piece;
    else result.push(piece);
  }
  return result;
};

function spokenEvents(scene) {
  const events = sentences(scene.narration).map(text => ({ text, kind: 'narration', speaker: '' }));
  let speaker = '';
  for (const line of scene.dialogue.split(/\r?\n/u).map(s => s.trim()).filter(Boolean)) {
    const match = line.match(/^([^:\n]{1,100}):\s*(.*)$/u);
    if (match) speaker = match[1];
    const text = match ? match[2] : line;
    if (text) events.push({ text, kind: 'dialogue', speaker });
  }
  // An utterance longer than the provider's maximum clip must continue in the
  // next clip. Retain every word and its speaker, preferring sentence breaks.
  return events.flatMap(event => {
    if (countWords(event.text) <= 95) return [event];
    const parts = [];
    for (const sentence of sentences(event.text)) {
      const words = sentence.split(/\s+/u);
      for (let i = 0; i < words.length; i += 95) parts.push({ ...event, text: words.slice(i, i + 95).join(' ') });
    }
    return parts;
  });
}

export function seedanceSpokenWords(shot) {
  return countWords(shot.narration) + shot.dialogue.split(/\r?\n/u).reduce((n,line) => n + countWords(line.replace(/^[^:\n]{1,100}:\s*/u,'')),0);
}

const angles = [
  'In a medium view follow the scripted action already underway; let the subject or camera cross the frame.',
  'Cut closer to an existing detail as the action changes it. Keep enough context to recognize what is happening.',
  'Frame the consequence of the preceding action from a new angle. Follow its visible change through the cut.',
  'Use a wider moving view to show the spatial relationship already described. End nearer the next point of attention.',
  'Track alongside the named action or shift focus between two existing details as it unfolds.',
  'Stay close to the subject of this beat. Let a gesture, change of focus or change in the setting carry the ending.',
];
export function seedanceCoverage(shot) {
  const parts = shot.sceneParts ?? 1, part = (shot.scenePart ?? 1) - 1;
  let visual = shot.visual;
  // Captions are authored separately in assembly. A caption is not a new
  // piece of scene action that can occupy one of the production cuts.
  for (const overlay of parsedAssemblyOverlays(visual).reverse())
    visual = visual.slice(0,overlay.start) + visual.slice(overlay.end);
  const pieces = sentences(visual).flatMap(sentence => sentence.split(/;\s+|,\s+(?=then\b)/iu))
    .filter(piece => /[\p{L}\p{N}]/u.test(piece) && !/^SAMPLE ONLY\s*[-–—]\s*FICTIONAL DATA[.!]?$/i.test(piece));
  if (!pieces.length) pieces.push(shot.visual);
  const from = Math.floor(part * pieces.length / parts);
  const to = Math.max(from + 1, Math.floor((part + 1) * pieces.length / parts));
  const visualBeat = pieces.slice(from, to).join(' ');
  const angle = angles[(shot.sceneIndex * 3 + part) % angles.length];
  const coverage = shot.dialogue ? angle + ' At the assigned words, show the speaking character or the scripted listener. Other mouths remain still.' : angle;
  return { visualBeat, coverage };
}

function timedGroups(events, count, totalMs, stageTurns, dialogueSlots) {
  const groups = Array.from({length:count}, () => ({ events:[], words:0 }));
  const totalWords = events.reduce((sum,event) => sum + countWords(event.text),0);
  let consumed = 0, spokenIndex=0, priorIndex=0;
  for (const [position,event] of events.entries()) {
    const words = countWords(event.text);
    // Place a whole line near its natural position in the scene. Speaker labels
    // identify performers and use no part of the speaking-time budget.
    // Allow dialogue to play on both sides of a cut when there is room for
    // each intact turn. Dense and single-cut scenes follow their speech load.
    const preferred = stageTurns && events.length>1 && events.length<=count && events.some(e=>e.kind==='dialogue')
      ? Math.round(position*(count-1)/(events.length-1)) : Math.min(count - 1, Math.floor(consumed * count / totalWords));
    const index=event.kind==='dialogue' && dialogueSlots ? Math.max(priorIndex,dialogueSlots[spokenIndex++]??preferred) : preferred;
    priorIndex=index;
    groups[index].events.push(event);
    groups[index].words += words;
    consumed += words;
  }
  const billed = Math.ceil(totalMs / 1000), trimMs = billed * 1000 - totalMs;
  const lengths = groups.map((group,index) => {
    const trim = index === count-1 ? trimMs : 0;
    return Math.ceil((Math.max(count === 1 ? totalMs : 4000, group.words * 1000 / 3.2) + trim) / 1000);
  });
  let remaining = billed - lengths.reduce((sum,n) => sum+n,0);
  if (remaining < 0 || lengths.some(s => s > 30)) return null;
  // Share the remaining whole provider seconds. Only the original scene's
  // final fractional second is trimmed, so new cuts do not inflate its quote.
  while (remaining-- > 0) {
    const index=lengths.indexOf(Math.min(...lengths));
    if (lengths[index]>=30) return null;
    lengths[index]++;
  }
  return groups.map((group,index) => ({ events:group.events, ms:lengths[index]*1000 - (index===count-1 ? trimMs : 0) }));
}

export function paceSeedanceScene(scene, stageTurns = false, dialoguePositions = null) {
  const events = spokenEvents(scene), ms = scene.targetDurationMs;
  const minimum = Math.ceil(ms / 30000), desired = Math.max(minimum,Math.round(ms / 7500),stageTurns ? stagedCutCount(scene) : 1);
  let groups;
  for (let count=desired; count>=minimum && !groups; count--)
    groups=timedGroups(events,count,ms,stageTurns,dialoguePositions ? stagedDialogueSlots(scene,count,dialoguePositions) : null);
  if (!groups) {
    // Dense, otherwise executable speech can straddle a provider boundary.
    // Try each whole word in order only after all whole-line layouts fail.
    const words = events.flatMap((event, eventId) => event.text.split(/\s+/u).map(text => ({ ...event, text, eventId })));
    for (let count=desired; count>=minimum && !groups; count--) groups=timedGroups(words,count,ms);
    if (!groups) throw Object.assign(new Error('The spoken script needs more time. Increase the film length or shorten the spoken lines before preparing production.'),{code:'FILM_SPEECH_TOO_LONG',status:422});
    for (const group of groups) {
      const merged=[];
      for (const event of group.events) {
        if (merged.length && merged.at(-1).eventId===event.eventId) merged.at(-1).text+=' '+event.text;
        else merged.push({...event});
      }
      group.events=merged;
    }
  }
  let position = scene.startMs;
  return groups.map((group,index) => {
    const lines = group.events.filter(e=>e.kind==='dialogue').map(e=>e.speaker ? e.speaker+': '+e.text : e.text);
    const cut = { ...scene, startMs:position, targetDurationMs:group.ms, narration:group.events.filter(e=>e.kind==='narration').map(e=>e.text).join(' '),
      dialogue:lines.join('\n'), ...(groups.length>1 ? {scenePart:index+1,sceneParts:groups.length} : {}) };
    position += group.ms;
    return { ...cut, ...seedanceCoverage(cut) };
  });
}
