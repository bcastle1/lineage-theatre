import { createHash } from 'node:crypto';
import { intendedSpeechText, repairCardinalSpan } from '../../shared/film-speech-words.mjs';

const jsonHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isHash = value => /^[a-f0-9]{64}$/.test(value || '');
export const pacedSpeechMethod = 'final-aac-shot-transcription-v1';
export const pacedSeedance = manifest => manifest?.productionPlan?.provider === 'seedance' && manifest.productionPlan.pacingVersion === 1;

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

export function verifiedPacedSpeechReceipt(report, manifest) {
  const review = report?.audioReview;
  if (!pacedSeedance(manifest) || !Array.isArray(manifest.shots) || !manifest.shots.length || manifest.shots.length > 200
    || !review || !isHash(report.sha256) || report.manifestHash !== jsonHash(manifest) || review.version !== 1 || review.passed !== true
    || review.verification !== pacedSpeechMethod || review.transcriptVerified !== true || review.recognizer !== 'faster-whisper-small.en'
    || review.manifestHash !== report.manifestHash || review.artifactSha256 !== report.sha256
    || !isHash(review.originalArtifactSha256) || !['seedance-native', 'local-authored'].includes(review.source)
    || review.providerGenerationCalls !== 0 || !Array.isArray(review.cuts) || review.cuts.length !== manifest.shots.length) return false;
  if (review.source === 'seedance-native' ? review.repair !== null || review.originalArtifactSha256 !== report.sha256
    : !review.repair || review.repair.attempts !== 1 || !isHash(review.repair.provenanceSha256)
      || !isHash(review.repair.voiceAssignmentsSha256) || !isHash(review.repair.videoStreamSha256)
      || review.originalArtifactSha256 === report.sha256) return false;
  return review.cuts.every((cut, i) => {
    const expected = expectedPacedCut(manifest, manifest.shots[i]);
    return cut && Object.entries(expected).every(([key, value]) => cut[key] === value)
      && cut.recognizedSha256 === expected.wordsSha256;
  });
}
