import { canonicalSpeech, expectedPacedCut, pacedSpeechMethod, speechSequenceHash } from '../../api/_lib/paced-speech-receipt.mjs';

// Synthetic final-audio evidence for tests whose media worker is mocked.
export function nativeSpeechReceipt(manifest, manifestHash, sha256) {
  const cuts = manifest.shots.map(shot => {
    const expected = expectedPacedCut(manifest, shot);
    return { ...expected, recognizedSha256: expected.wordsSha256, model: 'small.en' };
  });
  const opening=manifest.trailer?.opening, words=opening ? canonicalSpeech(opening.text) : [];
  return { passed: true, version: 1, source: 'seedance-native', verification: pacedSpeechMethod, transcriptVerified: true,
    ...(opening ? {trailerEndCard:{version:1,verified:true,samples:2,startMs:manifest.trailer.endCard.startMs,endMs:manifest.trailer.endCard.endMs},
      trailerOpening:{version:1,wordCount:words.length,wordsSha256:speechSequenceHash(words),firstWordMs:50,
      lastWordMs:opening.durationMs-100,nextWordMs:cuts.reduce((sum,c)=>sum+c.wordCount,0)>words.length?opening.durationMs:null}} : {}),
    manifestHash, artifactSha256: sha256, originalArtifactSha256: sha256, recognizer: 'faster-whisper',
    providerGenerationCalls: 0, repair: null, cuts };
}
