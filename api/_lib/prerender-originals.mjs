import { digest } from './auth.mjs';

export function remainingInsertShot(job) {
  if (job?.status !== 'failed' || job.studioInsert || job.prerenderCutaway?.state !== 'completed') return null;
  const failures = job.shots.filter(row => row.status === 'failed');
  return failures.length === 1 && failures[0].id !== job.prerenderCutaway.shotId
    && failures[0].failureCode === 'FAL_CONTENT_POLICY_VIOLATION' ? failures[0] : null;
}

// Only a never-submitted original may receive the existing whole-film allowance.
// A claim in this worker's own dispatch may refresh its short-lived grant.
export function pendingPolicyOriginal(job, claimedShotId) {
  if (job?.status !== 'failed' || job.mode !== 'customer' || job.partialCorrection || job.media
    || job.provider?.id !== 'fal' || job.provider.model !== 'seedance' || job.manifest?.productionPlan?.provider !== 'seedance'
    || !job.authorization || job.authorization.manifestHash !== job.manifestHash || job.authorization.environment !== 'production'
    || job.prerenderCutaway?.state === 'uncertain' || !Array.isArray(job.shots)
    || job.shots.length !== job.manifest.shots?.length) return null;
  let next = null, refusals = 0;
  for (const [i,shot] of job.shots.entries()) {
    if (shot.id !== job.manifest.shots[i].id || shot.requestKey !== digest(`${job.id}:${job.manifestHash}:${shot.id}`)) return null;
    const providerId = 'fal-' + digest(`${job.provider.recipe}:seedance:${shot.requestKey}`);
    if (shot.status === 'failed') {
      if (shot.failureCode !== 'FAL_CONTENT_POLICY_VIOLATION' || shot.providerJobId !== providerId || shot.output || shot.recovery) return null;
      refusals++;
    } else if (shot.status === 'prepared' || (claimedShotId && shot.id === claimedShotId && shot.status === 'submitting')) {
      if (shot.providerJobId || shot.output || shot.recovery || shot.status === 'prepared' && shot.submittedAt) return null;
      next ||= shot;
    } else if (['queued','processing'].includes(shot.status)) {
      if (shot.providerJobId !== providerId) return null;
    } else if (shot.status !== 'completed') return null;
  }
  return refusals && next && (!claimedShotId || next.id === claimedShotId) ? next : null;
}
