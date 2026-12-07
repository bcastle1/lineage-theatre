import { expectedPacedCut, pacedSpeechMethod } from '../../api/_lib/paced-speech-receipt.mjs';

// Synthetic final-audio evidence for tests whose media worker is mocked.
export function nativeSpeechReceipt(manifest, manifestHash, sha256) {
  const cuts = manifest.shots.map(shot => {
    const expected = expectedPacedCut(manifest, shot);
    return { ...expected, recognizedSha256: expected.wordsSha256, model: 'small.en' };
  });
  return { passed: true, version: 1, source: 'seedance-native', verification: pacedSpeechMethod, transcriptVerified: true,
    manifestHash, artifactSha256: sha256, originalArtifactSha256: sha256, recognizer: 'faster-whisper',
    providerGenerationCalls: 0, repair: null, cuts };
}
