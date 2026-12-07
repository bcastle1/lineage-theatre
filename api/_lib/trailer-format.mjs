import { isDeepStrictEqual } from 'node:util';

const compact = text => String(text || '').replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim();
const words = text => compact(text).match(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu) || [];
const invalid = () => { throw Object.assign(new Error('The saved trailer opening or end title does not match its screenplay.'), {status:422, code:'INVALID_TRAILER_FORMAT'}); };

export function trailerFormatEligible(manifest) {
  const seconds = manifest?.targetDurationSeconds;
  return manifest?.style === 'Cinematic' && manifest.factuality === 'based-on-a-true-story'
    && Number.isInteger(seconds) && seconds >= 15 && seconds < 120;
}

const narratorLine = /^\s*(?:narrator|narration|voice[ -]?over)\s*:\s*([^\r\n]+)/iu;
function firstSentence(text) {
  const pieces = compact(text).split(/(?<=[.!?])\s+/u);
  let sentence = pieces.shift();
  while (pieces.length && /(?:\b(?:Mr|Mrs|Ms|Dr|St|Jr|Sr)|\b[A-Z])\.$/u.test(sentence)) sentence += ' ' + pieces.shift();
  return words(sentence).length >= 3 && words(sentence).length <= 17 ? sentence : '';
}
function subjectOpening(sentence, manifest) {
  if (!sentence) return false;
  const tokens = words(sentence.toLowerCase());
  const names = words(compact(manifest.ancestor).toLowerCase());
  const title = words(compact(manifest.title).toLowerCase());
  const complete = group => group.length && tokens.some((_,i) => group.every((word,j) => word === tokens[i+j])) && tokens.length > group.length;
  if (complete(names) || complete(title)) return true;
  if (names.length < 2 || !tokens.includes(names[0]) || /^(?:a|an|the|our|my|two|family|village|town)$/u.test(names[0])) return false;
  if (names.slice(1).some(word => tokens.includes(word))) return true;
  // An opening that uses a unique first-name variant followed by its action
  // need not repeat the ancestor's full formal name before that same sentence.
  const matches = (manifest.screenplay?.characters || []).filter(person => words(compact(person.name).toLowerCase())[0] === names[0]);
  return matches.length <= 1 && tokens[0] === names[0] && tokens.length >= 4;
}
function openingFor(manifest) {
  const scene = manifest.screenplay?.scenes?.[0];
  if (!scene || typeof scene.narration !== 'string' || typeof scene.dialogue !== 'string') invalid();
  const title = compact(manifest.title);
  const primary = compact(manifest.ancestor) || title;
  const narration = firstSentence(scene.narration), voice = narratorLine.exec(scene.dialogue);
  let source, text;
  if (subjectOpening(narration, manifest)) {
    source = 'scene-narration'; text = narration;
  } else if (!words(scene.narration).length && voice && subjectOpening(firstSentence(voice[1]), manifest)) {
    source = 'narrator-dialogue'; text = firstSentence(voice[1]);
  } else {
    source = compact(manifest.ancestor) ? 'subject-introduction' : 'title-introduction';
    // Project titles can describe a family, place or event. They make no
    // additional factual claim about a person's route or relationships.
    const subject = primary.replace(/[.!?]+$/u,'');
    text = /^the (?:story|life|journey) of /iu.test(subject) ? subject + '.' : 'The story of ' + subject + '.';
  }
  const durationMs = Math.max(3000, Math.ceil(words(text).length / 2.8 * 10) * 100);
  return {source, text, durationMs};
}
function descriptor(manifest) {
  const title = compact(manifest.title);
  if (!title || [...title].length > 200) invalid();
  const endMs = manifest.targetDurationSeconds * 1000;
  const cardMs = Math.min(5500, Math.max(3000, Math.round([...title].length / 20) * 1000));
  return {version:1, opening:openingFor(manifest), endCard:{title, subtitle:'Full Film Coming Soon', startMs:endMs-cardMs, endMs}};
}

// Preserve the reviewed screenplay. Only the production track gains a spoken
// introduction when the original first line did not identify this story.
export function applyTrailerFormat(manifest) {
  if (!trailerFormatEligible(manifest) || manifest.productionPlan || manifest.trailer || !manifest.shots?.length) invalid();
  const trailer = descriptor(manifest), [first,...remaining] = manifest.shots;
  if (trailer.opening.source === 'scene-narration') return {...manifest,trailer};
  let narration = [trailer.opening.text,first.narration].filter(Boolean).join(' '), dialogue = first.dialogue;
  if (trailer.opening.source === 'narrator-dialogue') {
    const lines = String(first.dialogue).trimStart().split(/\r?\n/u);
    narration = lines.shift().replace(/^[^:]+:\s*/u,'');
    dialogue = lines.join('\n');
  }
  return {...manifest,trailer,shots:[{...first,narration,dialogue},...remaining]};
}

export function validateTrailerFormat(manifest) {
  const version = manifest?.productionPlan?.trailerVersion;
  if (version === undefined && manifest?.trailer === undefined) return null;
  if (version !== 1 || !trailerFormatEligible(manifest) || manifest.productionPlan.provider !== 'seedance'
    || manifest.productionPlan.pacingVersion !== 1 || manifest.productionPlan.stagingVersion !== 1) invalid();
  const expected = descriptor(manifest);
  if (!isDeepStrictEqual(expected,manifest.trailer)) invalid();
  const first = manifest.shots?.[0], intro = words(expected.opening.text.toLowerCase());
  const actual = words(first?.narration?.toLowerCase());
  if (first?.startMs !== 0 || first.sceneIndex !== 0 || !intro.length || !intro.every((word,index) => word === actual[index])) invalid();
  if (first.targetDurationMs < expected.opening.durationMs) {
    throw Object.assign(new Error('Give the opening scene more time for its spoken introduction before preparing the trailer.'),{status:422,code:'FILM_SPEECH_TOO_LONG'});
  }
  return expected;
}
