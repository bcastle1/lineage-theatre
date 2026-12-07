const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export const trailerScoreEligible = manifest => manifest?.style === 'Cinematic'
  && manifest.factuality === 'based-on-a-true-story' && manifest.sound?.musicRequested === true
  && Number.isSafeInteger(manifest.targetDurationSeconds) && manifest.targetDurationSeconds >= 15 && manifest.targetDurationSeconds <= 120;

export function usesTrailerScore(manifest) {
  if (manifest?.productionPlan?.trailerScoreVersion === undefined) return false;
  const plan = manifest.productionPlan;
  if (plan.trailerScoreVersion !== 1 || plan.provider !== 'seedance' || plan.stagingVersion !== 1
    || plan.pacingVersion !== 1 || !trailerScoreEligible(manifest)) throw new Error('Unsupported trailer score plan.');
  return true;
}

export function verifiedTrailerScore(report, manifest) {
  const cue = report.audioReview?.trailerScore;
  try { if (!usesTrailerScore(manifest)) return cue === undefined; } catch { return false; }
  return cue?.version === 1 && cue.recipe === 'original-chamber-score-v1' && cue.manifestHash === report.manifestHash
    && cue.durationMs === manifest.targetDurationSeconds * 1000 && cue.outputSha256 === report.sha256
    && cue.providerGenerationCalls === 0 && [cue.inputSha256,cue.videoStreamSha256,cue.midiSha256,cue.cueSha256,cue.soundfontSha256].every(hash)
    && cue.inputSha256 !== cue.outputSha256;
}
