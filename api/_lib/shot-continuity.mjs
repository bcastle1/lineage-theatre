// Use half-open spans of the approved visual directions. Never copy a
// neighboring action into the provider prompt, even as a negative example.
const events = [
  ['transfer', /\b(?:(?:hands|passes|gives) (?![^.!?]{0,35}\b(?:hug|look|smile|nod|glance|kiss|wave|wink|sigh|answer|permission)\b)(?:it\b|(?:him|her|them|[\p{L}'’-]+) (?:the|a|an|his|her|their|it)\b|(?:over |back )?(?:the|a|an|his|her|their) [^.!?]{1,55} to\b)|hands (?:over|back) (?:the|a|an|his|her|their)\b|hand[- ]?off|changes? hands|(?:lays?|places?|slips?|presses?|puts?)\b[^.!?]{0,120}\b(?:in|into|onto) (?:his|her|their|[\p{L}]+['’]s) (?:open |left |right )*(?:hand|palm)s?)\b/iu],
  ['departure', /\b(?:boards?|departs?|exits?|leaves? (?:the|for|on)|walks? away|steps? (?:up|out|away|into)|disappears?|rides? off)\b/iu],
  ['contact', /\b(?:hugs?|embraces?|kisses?|shakes? hands|squeezes? (?:his|her|their))\b/iu],
  ['pickup', /\b(?:picks? up (?!speed|pace)|(?:lifts?|takes?|draws?) (?:the|a|an) (?:[\p{L}-]+ ){0,4}(?:watch|key|ring|box|letter|bag|case|satchel|basket|book|ticket|parcel|coat|photo|note|cup|envelope))\b/iu],
  ['opening', /\bopens?\s+(?:a|an|the|his|her|their)\b/iu],
  ['closing', /\b(?:closes?|shuts?)\s+(?:a|an|the|his|her|their|it)\b/iu],
  ['reaction', /\b(?:smiles?|laughs?|laughter|frowns?|winces?|flinches?|gasps?|recoils?|reacts?|nods?)\b/iu],
];
const framing = /^(?:(?:a|an|the|intimate|tight|angled|medium|reverse|wide|close|static) )*(?:two[- ]shot|close[- ]up|view|shot|angle|camera|pan)\b/iu;
const delivery = /\b(?:says?|asks?|answers?|speaks?|repl(?:y|ies)|whispers?|shouts?|murmurs?|admits?|tells?|responds?|explains?|saying|speaking|asking|replying)\b/iu;
const concurrent = /\b(?:as|while|during|and|then|walks?|runs?|hands?|reaches?|moves?|raises?|lowers?|takes?|holds?|turns?|hugs?|pulls?|pushes?|opens?|closes?|steps?|places?|draws?|lays?|rubs?|lifts?)\b/iu;
const kinds = lines => events.filter(([,pattern])=>lines.some(line=>pattern.test(line))).map(([name])=>name);
function adjacentEvents(lines, owned) {
  // Use the closest state change in each direction. Holding before
  // "opens the box, then closes it" cannot require two opposite states.
  const result=[];
  for (const line of lines) {
    for (const key of kinds([line])) {
      if (owned.includes(key) || result.includes(key)) continue;
      if ((key==='opening' || key==='closing') && [...owned,...result].some(k=>k==='opening'||k==='closing')) continue;
      result.push(key);
    }
  }
  return result;
}

// A later request cannot see an earlier engine's output. Preserve a named
// result when the screenplay states it directly. Never resolve pronouns by
// guessing, and never send a previous line of action to be performed again.
function settledTransfer(lines, cast) {
  const event=lines.findLast(line=>kinds([line]).includes('transfer'));
  if (!event) return null;
  const match=/\b(?:hands|gives|passes) ([\p{L}’'-]+) (?:the|a|an) ((?:[\p{L}-]+ ){0,4}(?:watch|ring|ticket|key|letter|note|parcel|box|bag|basket|book|photo|envelope|cup|scarf|coat|valise))\b/iu.exec(event);
  if (!match) return null;
  const recipients=cast.filter(c=>c.name.toLowerCase()===match[1].toLowerCase());
  return recipients.length===1 ? recipients[0].name+' already holds the '+match[2]+'.' : null;
}

// The old paced fallback could use the same sentence on several cuts when
// there were fewer sentences than shots. Give it one owner. A longer hold
// continues from the result instead of issuing the instruction again.
export function exclusiveBounds(bounds, actions, cuts) {
  const result=[...bounds];
  for (let i=0;i<cuts.length;i++) {
    if (bounds[i]!==bounds[i+1]) continue;
    let last=i+1;
    while(last<cuts.length-1 && bounds[last+1]===bounds[i]) last++;
    const spoken = delivery.test(actions[bounds[i]]) ?
      cuts.slice(i,last+1).findIndex(c=>c.dialogue.trim()) : -1;
    const owner=spoken>0 ? i+spoken : i;
    for(let n=owner+1;n<=last;n++) result[n]=bounds[i]+1;
    i=last;
  }
  return result;
}

export function shotEdit(actions, from, to, shot, changesLocation, previous, cast=[]) {
  const assigned=actions.slice(from,to);
  const owned=kinds(assigned);
  const performanceOnly=Boolean(shot.dialogue.trim()) && !owned.length && assigned.every(line=>
    (framing.test(line) || delivery.test(line)) && !concurrent.test(line));
  let start=from, end=to;
  while(start>0 && !changesLocation.test(actions[start] || '')) start--;
  while(end<actions.length && !changesLocation.test(actions[end])) end++;
  const after=adjacentEvents(actions.slice(start,from).reverse(),owned);
  const location=actions[start].match(/^(?:At|On|Inside|Outside|Beside|In) (?:the|a|an) (?:[\p{L}-]+ ){0,3}[\p{L}-]+(?=,)/iu)?.[0];
  // Carry the settled state across a scene boundary only for returning
  // participants, without repeating the earlier choreography or setting.
  if (previous && previous.sceneIndex!==shot.sceneIndex && previous.staging?.edit?.owned.includes('transfer')
    && !owned.includes('transfer') && !changesLocation.test(actions[0])
    && !/\b(?:later|earlier|flashback|meanwhile)\b/iu.test(shot.title+' '+actions[0])
    && shot.characterIds.filter(id=>previous.characterIds.includes(id)).length>=2) after.push('transfer');
  const result=after.includes('transfer') ? settledTransfer(from ? actions.slice(start,from) : [previous.visualBeat],cast) : null;
  return {
    from,to,performanceOnly,
    ...(result ? {result} : {}),
    ...(from>start && location ? {location} : {}),
    before:adjacentEvents(actions.slice(to,end),owned),
    after,
    continuation:from===to && from>0 && !shot.dialogue.trim() && !shot.narration.trim(),
    owned,
  };
}

const pending = {
  transfer:'The original holder keeps possession throughout. End before any exchange.',
  departure:'Keep everyone on the starting side of the threshold. Nobody leaves yet.',
  contact:'End before physical contact.',
  pickup:'Leave the item in its original place.',
  opening:'Keep the closed object closed.',
  closing:'Keep the open object open.',
  reaction:'Keep the listener poised. Reserve the change of expression for the next cut.',
};
const completed = {
  transfer:'The recipient already has the item. If visible, keep it with them unless the script specifies a change.',
  departure:'The departure is complete. Preserve the resulting positions without a second crossing.',
  contact:'Continue from the end of the physical contact.',
  pickup:'The item is already in hand.',
  opening:'Begin with the object already open.',
  closing:'Begin with the object already closed.',
  reaction:'Start in the resulting expression. Let it settle.',
};

export function editDirection(shot) {
  const {before,after,owned,continuation,performanceOnly}=shot.staging.edit;
  const instructions=['Perform only this cut. Never repeat a completed gesture, anticipate the next event or turn the meaning of a spoken line into an extra action.'];
  if (continuation) instructions.push('Hold the existing outcome. Only the viewpoint or ambient motion may change.');
  if (shot.staging.grounding?.objectOnly) return instructions.join(' ');
  if (performanceOnly) instructions.push(shot.staging.speechMode==='off-camera'
    ? 'Voice only off camera. Stay on the established view. Keep visible mouths still.'
    : 'Dialogue only. Frame the speaking face and eyeline; keep hands and objects below frame. Use only lip motion, breath and small eye movements.');
  if (owned.includes('transfer')) instructions.push('Show one continuous exchange. Start with the original holder in possession and finish with the recipient holding the item alone. Never reset or repeat it.');
  if (shot.staging.edit.location) instructions.push('Setting: '+shot.staging.edit.location+'.');
  for (const key of after) instructions.push(key==='transfer' && shot.staging.edit.result || completed[key]);
  for (const key of before) if (!after.includes(key)) instructions.push(pending[key]);
  return instructions.join(' ');
}
