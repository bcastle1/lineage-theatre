import { cutCastIds } from './seedance-cut-grounding.mjs';
import { realisticCreativeText } from './film-visual-style.mjs';

// Keep the film's cast order even when a new scene lists the speakers in
// reverse order. Image numbers are local to one request. Actor numbers are
// stable for the entire film and never expose private source IDs.
export function castLayout(manifest,shot) {
  const ids=cutCastIds(shot);
  const cast=[], images=[];
  for (const [i,character] of manifest.screenplay.characters.entries()) {
    if (!ids.includes(character.id)) continue;
    let image=null;
    if (character.referencePhotoId!==undefined) {
      const prior=images.find(c=>c.referencePhotoId===character.referencePhotoId);
      if (!prior) images.push(character);
      image=images.indexOf(prior || character)+1;
    }
    cast.push({actor:i+1,character,image});
  }
  return {cast,images};
}

const clean = value => realisticCreativeText(value).replace(/@image_?\d+\b/giu,'the cast reference').replace(/\s+/gu,' ').trim();
const timeChange = /\b(?:years? later|decades? later|years? earlier|as (?:a child|an adult)|flashback|time jump|ages? to|now aged)\b/iu;
const restyle = /\b(?:removes?|changes?|replaces?|swaps?|sheds?|takes? off|puts? on|dons?|undresses?|different|new (?:outfit|clothes)|cuts? (?:his|her|their) hair|shaves?|dyes?)\b/iu;
const appearance = /\b(?:hair|beard|moustache|mustache|braid|bun|glasses|spectacles|dress|blouse|jacket|hat|skirt|shirt|overcoat|coat|vest|waistcoat|scarf|shawl|apron|uniform|collar|suit|bonnet|boots|trousers)$/iu;

// Carry only explicit static details, never another cut's choreography,
// predictions, dialogue or guessed traits. An explicit change releases the
// previous look. A new named description can then establish the next one.
export function appearanceCues(manifest,shot) {
  const known=new Map();
  const cast=manifest.screenplay.characters;
  const aliases=new Map();
  for (const c of cast) {
    const name=clean(c.name).toLowerCase();
    for (const alias of new Set([name,name.split(' ')[0]])) {
      if (alias) aliases.set(alias,aliases.has(alias) ? null : c.id);
    }
  }
  const ids=cutCastIds(shot);
  for (const prior of manifest.shots) {
    const line=prior.visualBeat;
    if (timeChange.test(line) || timeChange.test(prior.title)) known.clear();
    for (const sentence of line.split(/[.!?;\n]/u)) {
      if (restyle.test(sentence)) for (const id of cutCastIds(prior)) known.delete(id);
      const match=/^([\p{L}’' -]{1,90}?)\s+(wears|has|is wearing)\s+([\p{L}’' -]{1,90})$/iu.exec(sentence.trim());
      if (!match || !appearance.test(match[3]) || /\b(?:and|or|to|while|without|never|not|no|as|then|who|from|with|before|after)\b/iu.test(match[3])) continue;
      const id=aliases.get(match[1].toLowerCase());
      if (!id || !ids.includes(id) || !cutCastIds(prior).includes(id)) continue;
      const key=/\b(?:hair|beard|moustache|mustache|braid|bun)$/iu.test(match[3])?'features':'costume';
      if (prior.id===shot.id) {
        if (known.has(id)) delete known.get(id)[key];
      } else known.set(id,{...known.get(id),[key]:match[3]});
    }
    if (prior.id===shot.id) break;
  }
  return known;
}

export function castDirections(manifest,shot) {
  const {cast,images}=castLayout(manifest,shot);
  if (!cast.length) return [];
  const cues=appearanceCues(manifest,shot);
  const lines=cast.map(({actor,character:c,image})=>{
    const look=[...Object.values(cues.get(c.id) || {})];
    return 'Actor '+actor+' · '+clean(c.name)+(image?' (@Image'+(image+(shot.staging?.references?.leadIn ? 1 : 0))+')':'')+
      ': '+clean(c.description)+(look.length?' Established look: '+look.join(', ')+'.':'');
  });
  return [
    'Fixed cast for this film. Keep each performer’s facial structure, hairline, build, hairstyle, clothing layers and accessories consistent. Apply only explicit changes of age, grooming or costume. No swaps, doubles, or unrequested additions. Cast notes describe appearance, never actions.',
    ...lines,
    ...(images.length && shot.staging?.references?.leadIn ? ['Use the labeled cast photographs from @Image2 onward for appearance only. Keep the positions, pose and prop ownership from @Image1.']
      : images.length ? ['Use the labeled images for appearance only. Preserve the person, not the photograph’s composition, pose or prop positions. Start in the scripted state.'] : []),
  ];
}
