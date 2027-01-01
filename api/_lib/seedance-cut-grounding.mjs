// Only reuse literal attributes of the same named object. The writer handles
// transformations, ambiguous pronouns and other relationships in the screenplay.
const colors = 'black white red blue green yellow orange purple violet pink brown gray grey silver golden scarlet indigo crimson cream ivory ochre';
const materials = 'taffeta silk wool woolen woollen cotton linen muslin velvet satin leather canvas denim brass bronze copper iron steel silver wooden oak pine walnut glass porcelain ceramic stone paper wicker';
const objects = 'dress skirt jacket cape shawl scarf apron cloak coat shirt hat ribbon blanket quilt box crate trunk satchel basket bowl cup locket ledger';
const choices = words => words.trim().split(/\s+/u).join('|');
const modifier = '(?:'+choices(colors+' '+materials)+')';
const noun = '(?:'+choices(objects)+')';
const described = new RegExp('\\b((?:'+modifier+'\\s+){1,3})('+noun+')\\b','giu');
const objectWords = new Set(objects.split(' '));
const colorWords = new Set(colors.split(' '));
const words = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

const handling = /\b(?:folds?|unfolds?|opens?|closes?|wears?|dons?|fastens?|secures?|touch(?:es)?|grips?|lifts?|holds?|marks?|measures?|sews?|cuts?|mends?|packs?|unpacks?|unwraps?|smooths?|ties|lays?|places?|lowers?|pulls?|tucks?|hangs?|carries)\b/iu;
const nonliteral = /\b(?:no|not|never|without|unlike|pretends?|imagine[ds]?|dreams?|could|would|might|as if|looks? like|photograph|portrait|painting|poster|drawings?|pictures?|illustration|depict(?:s|ed)?|sketch|photos?|reflection)\b/iu;
const physical = line => handling.test(line) && !nonliteral.test(line);
const sentences = text => text.split(/[.!?\n]+/u).map(line=>line.trim()).filter(Boolean);
// A physical verb elsewhere in a sentence proves nothing about an embedded
// depiction. Require a contiguous verb-to-object phrase at this exact mention.
const leadsToObject=new RegExp(handling.source
  +'\\s+(?:(?:over|across|under|onto)\\s+)?'
  +'(?:the (?:broad |loose |outer )?(?:back|front|hem|edge|sleeve|lid|handle|rim|spine|corner) of )?'
  +'(?:(?:a|an|the|her|his|their)\\s+)?$', 'iu');
function handledDescriptions(line) {
  if (!physical(line)) return [];
  return [...line.matchAll(described)].filter(m=>leadsToObject.test(line.slice(0,m.index)));
}

function titleIdentifiesProp(match, earlier, current) {
  const attributes = match[1].trim().toLowerCase();
  const object = match[2].toLowerCase();
  // A skirt can be part of a dress. Only a literal identification of the
  // pictured garment in the same source-backed scene establishes that link.
  const parts = { dress: 'skirt', gown: 'skirt' };
  return earlier.some(scene=>{
    if (!scene.sourceIds?.some(id=>current.sourceIds?.includes(id))) return false;
    if(nonliteral.test(scene.visual)) return false;
    const pictured=sentences(scene.visual).flatMap(handledDescriptions).filter(m=>m[1].trim().toLowerCase()===attributes);
    if (pictured.some(m=>m[2].toLowerCase()===object)) return true;
    if (!parts[object] || !pictured.some(m=>m[2].toLowerCase()===parts[object])) return false;
    const garments=words(scene.visual).filter(w=>/^(?:dress|gown|skirt|shirt|coat|jacket|cape|shawl|apron|cloak)$/u.test(w));
    if (garments.some(w=>w!==object && w!==parts[object])) return false;
    const identification=new RegExp("\\b(?:that['’]s|this is|that is|it['’]s) (?:my|your|the|her|his|our) (?:good |old |new )?"+object+"\\b",'iu');
    return identification.test([scene.visual,...[scene.dialogue].flat()].join(' '));
  });
}

function establishedProps(manifest, shot) {
  const scenes = manifest.screenplay.scenes;
  const current = scenes[shot.sceneIndex];
  const before = current.visual.indexOf(shot.visualBeat);
  const concreteBeat=sentences(shot.visualBeat).filter(physical).join(' ');
  if (!words(concreteBeat).some(word=>objectWords.has(word))) return [];
  const earlier=scenes.slice(0,shot.sceneIndex).filter(scene=>scene.sourceIds?.some(id=>current.sourceIds?.includes(id)));
  const history = earlier.map(scene=>scene.visual).concat(before < 0 ? '' : current.visual.slice(0,before)).join('\n');
  const visuals = scenes.map(scene=>scene.visual).join('\n');
  const details = [];
  // A descriptive title can corroborate an already pictured attribute. A
  // metaphorical or unsupported title alone does not establish a prop color.
  const historic=sentences(history).flatMap(handledDescriptions);
  for (const match of (manifest.title || '').matchAll(described)) {
    if (titleIdentifiesProp(match,earlier,current)) historic.push(match);
  }
  for (const head of new Set(words(concreteBeat).filter(word=>objectWords.has(word)))) {
    // Possession, another/new objects and changed properties require author direction.
    const currentMention=new RegExp('\\bthe\\s+(?:'+modifier+'\\s+)*'+head+'\\b','giu');
    if (!sentences(shot.visualBeat).some(line=>physical(line) && [...line.matchAll(currentMention)].some(m=>leadsToObject.test(line.slice(0,m.index))))) continue;
    const candidates = historic.filter(match=>match[2].toLowerCase()===head);
    if (!candidates.length) continue;
    const descriptor = candidates.reduce((best, item)=>item[1].length>best[1].length ? item : best)[1].trim().toLowerCase();
    const qualifiers = '(?:'+modifier+'|old|little|large|small|faded|worn|polished|plain|striped)';
    // An unrecognized adjective might be a conflicting color or material.
    const attributed=new RegExp('\\b(?:a|an|the|her|his|their)\\s+([\\p{L}-]+)\\s+'+head+'\\b','giu');
    if([...visuals.matchAll(attributed)].some(m=>!new RegExp('^'+qualifiers+'$','iu').test(m[1]))) continue;
    const mentions = [...visuals.matchAll(new RegExp('\\b(a|an|another|second|different|other|new)\\s+(?:'+qualifiers+'\\s+){0,3}'+head+'\\b','giu'))];
    if (mentions.length>1 || mentions.some(m=>!['a','an'].includes(m[1].toLowerCase()))) continue;
    const all = [...visuals.matchAll(described),...candidates].filter(m=>m[2].toLowerCase()===head);
    if (all.some(m=>words(m[1]).some(w=>!words(descriptor).includes(w)))) continue;
    // A conflicting color or material state, even after the noun, is ambiguous.
    const state=new RegExp('\\b'+head+'\\s+(?:is|was|looks|seems|turns?|becomes?|dyed|painted|changes?)\\s+([^.!?;\\n]+)','giu');
    const knownStates=new Set([...words(descriptor),'new','old','closed','shut','open','empty','full']);
    if ([...visuals.matchAll(state)].some(m=>words(m[1]).some(w=>!knownStates.has(w)))) continue;
    if (/\b(?:dyes?|dyed|repaints?|repainted|bleaches?|bleached)\b/iu.test(visuals)) continue;
    const possessors = new RegExp('\\b([\\p{L}]+[’\u0027]s|his|her|their)\\s+(?:'+qualifiers+'\\s+){0,3}'+head+'\\b','giu');
    if (new Set([...visuals.matchAll(possessors)].map(m=>m[1].toLowerCase())).size>1) continue;
    if (words(descriptor).filter(w=>colorWords.has(w)).length>1) continue;
    details.push(descriptor+' '+head);
  }
  return details;
}

const insertSubjects = new Set('rope cable chain wheel wheels cart wagon trunk crate box door gate shutter shutters water waves wave tide rain snow wind light sunlight lantern candle flame smoke shadow shadows bell gear gears clock needle thread flag leaves branches'.split(' '));
const insertVerbs = new Set('draws hauls lifts pulls rolls turns spins rocks swings opens closes rattles rings strikes slaps ripples glints catches moves drifts streams rises falls flutters crosses brushes'.split(' '));
const insertWords = new Set([...insertSubjects,...objectWords,...words(colors),
  ...words('a an the of to into onto from under over past across along through against toward towards in on at aboard'),
  ...words('slowly upward down up ashore forward backward gently cold rough clear pale dark still bright narrow empty wet nearby'),
  ...words('hull deck pier dock quay ferry hold rail river harbor harbour bank track rails road bridge meadow field wall frame sill floor sky glass current spray foam stones grass reeds ship')]);

function onlyObjects(shot, characters) {
  if (shot.dialogue || shot.narration) return false;
  const beat=shot.visualBeat;
  const named=characters.filter(c=>shot.characterIds.includes(c.id)).flatMap(c=>words(c.name)).filter(w=>w.length>2);
  if (words(beat).some(w=>named.includes(w))) return false;
  // Positive, narrow recognition: unrecognized roles, environments or actions
  // keep the full scene casting. A vessel may have its own proper name.
  const lines=beat.split(/[.!?]+/u).map(s=>s.trim()).filter(Boolean);
  return lines.length>0 && lines.every(line=>{
    const tokens=words(line.replace(/\baboard (?:the |HMS |SS )[\p{Lu}][\p{L}-]*\b/gu,'aboard the ship'));
    const verb=tokens.findIndex(w=>insertVerbs.has(w));
    return verb>0 && insertSubjects.has(tokens[verb-1]) && tokens.slice(0,verb-1).every(w=>insertWords.has(w))
      && tokens.slice(verb+1).every(w=>insertWords.has(w));
  });
}

function wornWardrobe(manifest, shot) {
  if (shot.staging.transition!=='same-scene') return [];
  const scene=manifest.screenplay.scenes[shot.sceneIndex].visual;
  const at=scene.indexOf(shot.visualBeat);
  if (at<1) return [];
  const prior=scene.slice(0,at);
  // Never repeat a state after an undressing, exchange, or location change.
  const passage=prior+' '+shot.visualBeat;
  if (nonliteral.test(passage)) return [];
  if (/\b(?:off|removes?|unbuttons?|undresses?|sheds?|discards?|gives?|changes?|replaces?|receives?|accepts?|gets?|borrows?|buys?|obtains?|acquires?|trades?|swaps?|picks? up|hands? over|new|second|another|different|cut to|back at|meanwhile)\b/iu.test(passage)) return [];
  if ((passage.match(/\b(?:wears|dons|puts on|slips\b[^.!?;]{0,48}?\binto)\b/giu)||[]).length!==1) return [];
  const direction=[];
  for(const c of manifest.screenplay.characters.filter(c=>shot.characterIds.includes(c.id))){
    const names=words(c.name);
    const used=names.filter(w=>w.length>2 && words(shot.visualBeat).includes(w)
      && manifest.screenplay.characters.filter(other=>words(other.name).includes(w)).length===1);
    if(!used.length) continue;
    const wearer=new RegExp('\\b('+used.join('|')+')\\s+(?:wears|dons|puts on|slips(?: (?:both|one|the|other|left|right|her|his|their|arm|arms|leg|legs|then),?){0,8} into)\\s+(?:a|an|the|her|his|their)\\s+((?:'+modifier+'\\s+){1,3}(?:jacket|cape|shawl|scarf|apron|cloak|coat|shirt|hat|dress|skirt))\\b','iu').exec(prior);
    if(wearer) direction.push(c.name+' wears the '+wearer[2]+'.');
  }
  return direction;
}

export function cutGrounding(manifest, shot, previous) {
  if (shot.staging?.edit?.continuation && previous?.sceneIndex===shot.sceneIndex && previous.staging?.grounding?.objectOnly) {
    // Preserve the subject and setting of an insert without restaging the
    // movement. A prior hold already carries these same details.
    const props=new Set(previous.staging.grounding.props);
    if (!previous.staging.edit.continuation) {
      for (const sentence of previous.visualBeat.split(/[.!?]+/u)) {
        const subject=words(sentence).filter(w=>insertWords.has(w) && !insertVerbs.has(w)).join(' ');
        if (subject) props.add(subject);
      }
    }
    return {props:[...props],wardrobe:[],objectOnly:true};
  }
  return { props: establishedProps(manifest,shot), wardrobe: wornWardrobe(manifest,shot),
    objectOnly: onlyObjects(shot,manifest.screenplay.characters) };
}

export const OBJECT_COVERAGE = 'Follow the scripted object movement and show its visible consequence.';
export const cutCastIds = shot => shot.staging?.grounding?.objectOnly === true ? [] : shot.characterIds;
