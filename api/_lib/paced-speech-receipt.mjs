import { createHash } from 'node:crypto';
import { intendedSpeechText, repairCardinalSpan } from '../../shared/film-speech-words.mjs';
import { nativeAudioSource, verifiedDialoguePerformance } from './dialogue-performance.mjs';
import { verifiedTrailerScore } from './trailer-score.mjs';
import { validateTrailerFormat } from './trailer-format.mjs';
import { STUDIO_INSERT_ASSET } from './studio-insert-asset.mjs';

const jsonHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const speechWordHash = word => createHash('sha256').update(word).digest('hex');
export const speechSequenceHash = words => jsonHash(words.map(speechWordHash));
const isHash = value => /^[a-f0-9]{64}$/.test(value || '');
const zeroBlock = Buffer.alloc(65536);
function zeroStereoPcmHash(durationMs) {
  const h=createHash('sha256');
  for(let bytes=durationMs*48*8;bytes>0;bytes-=zeroBlock.length) h.update(zeroBlock.subarray(0,Math.min(bytes,zeroBlock.length)));
  return h.digest('hex');
}
export const pacedSpeechMethod = 'final-aac-shot-transcription-v1';
export const pacedSeedance = manifest => manifest?.productionPlan?.provider === 'seedance' && manifest.productionPlan.pacingVersion === 1;

export { nativeAudioSource };

export function verifiedTrailerOpening(proof,manifest,cuts) {
  let trailer;
  try { trailer = validateTrailerFormat(manifest); } catch { return false; }
  if (!trailer) return proof === undefined;
  const words = canonicalSpeech(trailer.opening.text);
  const hasNext = cuts.reduce((sum,cut)=>sum+cut.wordCount,0)>words.length;
  return proof?.version === 1 && proof.wordsSha256 === speechSequenceHash(words) && proof.wordCount === words.length
    && Number.isInteger(proof.firstWordMs) && proof.firstWordMs >= 0 && proof.firstWordMs <= 1200
    && Number.isInteger(proof.lastWordMs) && proof.lastWordMs > proof.firstWordMs && proof.lastWordMs <= trailer.opening.durationMs+350
    && (hasNext ? Number.isInteger(proof.nextWordMs) && proof.nextWordMs >= Math.max(proof.lastWordMs-100,trailer.opening.durationMs-350)
      && proof.nextWordMs <= manifest.targetDurationSeconds*1000 : proof.nextWordMs === null);
}

export function verifiedTrailerEndCard(proof,manifest) {
  const card = manifest.trailer?.endCard;
  return !card ? proof === undefined : proof?.version === 1 && proof.verified === true && proof.samples === 2
    && proof.startMs === card.startMs && proof.endMs === card.endMs;
}

export function canonicalSpeech(text) {
  const tokens = text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(/\s+/).filter(Boolean);
  const words = [];
  for (let i = 0; i < tokens.length;) {
    const span = repairCardinalSpan(tokens, i);
    if (span) { words.push(String(span.value)); i = span.end; }
    else { words.push(tokens[i]); i++; }
  }
  return words;
}

export function expectedPacedCut(manifest, shot) {
  const words = canonicalSpeech(intendedSpeechText(shot, { manifest }));
  return { shotId: shot.id, startMs: shot.startMs, durationMs: shot.targetDurationMs,
    scriptSha256: jsonHash([shot.narration, shot.dialogue, shot.characterIds]),
    wordsSha256: jsonHash(words), wordCount: words.length };
}

export function pacedNameTokens(manifest, shot) {
  const text = intendedSpeechText(shot, { manifest });
  const saved = [manifest.ancestor, ...(manifest.screenplay?.characters || []).map(person => person.name)].filter(Boolean);
  // A named place or person may occur only in the approved narration.
  // Accept a capitalized name after an explicit place/name construction.
  for (const match of text.matchAll(/\b(?:[Ii]n|[Aa]t|[Ff]rom|[Nn]ear|[Nn]amed|[Cc]alled|[Nn]ame is)\s+([A-Z][a-z]{2,48}(?:\s+[A-Z][a-z]{2,48}){0,2})\b/gu))
    saved.push(match[1]);
  return { words: canonicalSpeech(text), names: new Set(saved.flatMap(value => canonicalSpeech(value))) };
}

function verifiedNameReads(cut, manifest, shot) {
  if (!Array.isArray(cut.nameEvidence) || !cut.nameEvidence.length || cut.nameEvidence.length > 32) return false;
  const { words, names } = pacedNameTokens(manifest, shot);
  const first = words.map(speechWordHash), second = [...first];
  let prior = -1;
  for (const span of cut.nameEvidence) {
    if (!span || !Number.isSafeInteger(span.index) || span.index <= prior || !names.has(words[span.index])
      || span.expected !== first[span.index] || span.small?.word === span.expected && span.medium?.word === span.expected) return false;
    for (const [seen, hashes] of [[span.small,first],[span.medium,second]]) {
      if (!seen || !isHash(seen.word)) return false;
      if (seen.word === span.expected ? seen.proof !== null : !['misaki-exact','cmudict-exact'].includes(seen.proof?.method)
        || !isHash(seen.proof.phonemeHash) || !isHash(seen.proof.evidenceHash)) return false;
      hashes[span.index] = seen.word;
    }
    prior = span.index;
  }
  return cut.recognizedSha256 === jsonHash(first) && cut.secondReadSha256 === jsonHash(second);
}

export function verifiedPacedSpeechReceipt(report, manifest) {
  const review = report?.audioReview;
  if (!pacedSeedance(manifest) || !Array.isArray(manifest.shots) || !manifest.shots.length || manifest.shots.length > 200
    || !review || !isHash(report.sha256) || report.manifestHash !== jsonHash(manifest) || !verifiedTrailerScore(report, manifest) || review.version !== 1 || review.passed !== true
    || review.verification !== pacedSpeechMethod || review.transcriptVerified !== true || review.recognizer !== 'faster-whisper'
    || review.manifestHash !== report.manifestHash || review.artifactSha256 !== report.sha256
    || !isHash(review.originalArtifactSha256)
    || review.providerGenerationCalls !== 0 || !Array.isArray(review.cuts) || review.cuts.length !== manifest.shots.length) return false;
  if (!verifiedTrailerOpening(review.trailerOpening,manifest,review.cuts) || !verifiedTrailerEndCard(review.trailerEndCard,manifest)) return false;
  const inserted = report.visualReview?.shots?.filter(shot => shot.studioInsert?.role === 'current') || [];
  let nativeSource;
  try { nativeSource = nativeAudioSource(manifest, inserted.length > 0); } catch { return false; }
  if (review.source !== nativeSource && review.source !== 'local-authored') return false;
  if (inserted.length) {
    const proof = inserted[0], shot = manifest.shots.find(shot => shot.id === proof?.shotId);
    if (inserted.length !== 1 || !shot || proof.passed !== true || proof.studioInsert.shotId !== shot.id
      || proof.studioInsert.assetId !== STUDIO_INSERT_ASSET.id || proof.studioInsert.sha256 !== STUDIO_INSERT_ASSET.sha256
      || !isHash(proof.studioInsert.grantHash) || shot.dialogue !== '' || shot.narration !== ''
      || shot.targetDurationMs !== STUDIO_INSERT_ASSET.durationMs) return false;
  }
  if (review.source !== 'local-authored' ? review.repair !== null || review.originalArtifactSha256 !== report.sha256
    : !review.repair || review.repair.attempts !== 1 || !isHash(review.repair.provenanceSha256)
      || !isHash(review.repair.voiceAssignmentsSha256) || !isHash(review.repair.videoStreamSha256)
      || review.originalArtifactSha256 === report.sha256) return false;
  if (review.repair && ('casting' in review.repair || 'ageLikeness' in review.repair)
    && (manifest.productionPlan.stagingVersion !== 1 || review.repair.casting !== 'screenplay-role-stock-voices-v1'
      || review.repair.ageLikeness !== 'unassessed')) return false;
  return review.cuts.every((cut, i) => {
    const expected = expectedPacedCut(manifest, manifest.shots[i]);
    if (!cut || !Object.entries(expected).every(([key, value]) => cut[key] === value)
      || !verifiedDialoguePerformance(report,manifest,cut,i)) return false;
    if (cut.model === 'scored-wordless-cross-check-v1') {
      const observed = cut.wordlessScore, cue = review.trailerScore;
      return expected.wordCount===0 && cue && cue.version===manifest.productionPlan.trailerScoreVersion && observed?.cueSha256===cue.cueSha256
        && observed.dryArtifactSha256===cue.inputSha256 && isHash(cut.firstReadSha256) && cut.firstReadSha256!==expected.wordsSha256
        && [observed.drySmallSha256,observed.dryMediumSha256,observed.finalMediumSha256,cut.recognizedSha256].every(value=>value===expected.wordsSha256);
    }
    if (cut.model === 'instrumental-pcm-reconstruction-v1') {
      const observed=cut.wordlessScore, cue=review.trailerScore;
      return expected.wordCount===0 && cue && cue.version===manifest.productionPlan.trailerScoreVersion && observed?.cueSha256===cue.cueSha256
        && observed.dryArtifactSha256===cue.inputSha256 && observed.finalArtifactSha256===report.sha256
        && observed.startMs===expected.startMs && observed.durationMs===expected.durationMs && expected.durationMs<=30000
        && observed.zeroStereoFrames===expected.durationMs*48 && observed.dryPcmSha256===zeroStereoPcmHash(expected.durationMs)
        && isHash(observed.expectedPcmSha256) && observed.expectedPcmSha256!==observed.dryPcmSha256 && observed.expectedPcmSha256===observed.finalPcmSha256
        && [cut.firstReadSha256,cut.secondReadSha256].every(h=>isHash(h)&&h!==expected.wordsSha256) && cut.recognizedSha256===expected.wordsSha256;
    }
    if (cut.model === 'small.en+medium.en-name-proof') return review.source === 'local-authored' && cut.performance?.source!=='retained-native'
      && verifiedNameReads(cut, manifest, manifest.shots[i]);
    return (cut.model === 'small.en' && cut.firstReadSha256 === undefined || cut.model === 'medium.en'
      && expected.wordCount > 0 && isHash(cut.firstReadSha256) && cut.firstReadSha256 !== expected.wordsSha256)
      && cut.recognizedSha256 === expected.wordsSha256;
  });
}
