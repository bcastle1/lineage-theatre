const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const CURRENT_TRAILER_SCORE = 2;
export const TRAILER_SCORE_VERSIONS = Object.freeze([1,2]);
const recipes = new Map([[1,'original-chamber-score-v1'],[2,'original-orchestral-trailer-v2']]);
export const trailerScoreRecipe = version => recipes.get(version);

export const trailerScoreEligible = manifest => manifest?.style === 'Cinematic'
  && manifest.factuality === 'based-on-a-true-story' && manifest.sound?.musicRequested === true
  && Number.isSafeInteger(manifest.targetDurationSeconds) && manifest.targetDurationSeconds >= 15 && manifest.targetDurationSeconds <= 120;

export function usesTrailerScore(manifest) {
  if (manifest?.productionPlan?.trailerScoreVersion === undefined) return false;
  const plan = manifest.productionPlan;
  if (!recipes.has(plan.trailerScoreVersion) || plan.provider !== 'seedance' || plan.stagingVersion !== 1
    || plan.pacingVersion !== 1 || !trailerScoreEligible(manifest)) throw new Error('Unsupported trailer score plan.');
  return true;
}

export function trailerScoreWorkerSupports(manifest,heartbeat) {
  const version = manifest?.productionPlan?.trailerScoreVersion;
  if (version === undefined) return true;
  if (!recipes.has(version)) return false;
  // v1 workers predate the version list. New workers also advertise the old
  // capability so already deployed web clients can continue their v1 films.
  return heartbeat?.trailerScoreVersions === undefined ? version===1 && heartbeat?.trailerScoreVersion===1
    : Array.isArray(heartbeat.trailerScoreVersions) && heartbeat.trailerScoreVersions.includes(version);
}

export function verifiedTrailerScore(report, manifest) {
  const cue = report.audioReview?.trailerScore;
  try { if (!usesTrailerScore(manifest)) return cue === undefined; } catch { return false; }
  const version = manifest.productionPlan.trailerScoreVersion;
  return cue?.version === version && cue.recipe === trailerScoreRecipe(version) && cue.manifestHash === report.manifestHash
    && cue.durationMs === manifest.targetDurationSeconds * 1000 && cue.outputSha256 === report.sha256
    && cue.providerGenerationCalls === 0 && [cue.inputSha256,cue.videoStreamSha256,cue.midiSha256,cue.cueSha256,cue.soundfontSha256].every(hash)
    && cue.inputSha256 !== cue.outputSha256;
}
