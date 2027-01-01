import { FAL_MODELS, ROUTED_ENDPOINTS } from './fal-client.mjs';

function validRouting(plan) {
  if (!plan) return true;
  if (Object.hasOwn(plan, 'performanceContinuityVersion') && (plan.performanceContinuityVersion!==1 || plan.visualReferenceVersion!==1)) return false;
  const separated = Object.hasOwn(plan, 'sceneSeparationVersion');
  if (Object.hasOwn(plan, 'visualReferenceVersion') && (plan.visualReferenceVersion!==1 || plan.shotContinuityVersion!==1)) return false;
  if (Object.hasOwn(plan, 'shotContinuityVersion') && (!separated || plan.shotContinuityVersion !== 1)) return false;
  if (!Object.hasOwn(plan, 'engineRoutingVersion')) return !separated;
  return plan.provider === 'seedance' && plan.pacingVersion === 1 && plan.stagingVersion === 1
    && plan.engineRoutingVersion === 1 && (!separated || (plan.sceneSeparationVersion === 1 && plan.cutGroundingVersion === 2));
}

export function routedFilm(manifest) {
  const plan = manifest?.productionPlan;
  if (!validRouting(plan)) throw new Error('Unsupported film engine routing version.');
  return plan?.engineRoutingVersion === 1;
}

// Quotes, funding and per-shot authorization all check the same saved capabilities.
export function workerSupportsRouting(manifest, worker) {
  const plan = manifest?.productionPlan;
  return validRouting(plan) && (plan?.engineRoutingVersion !== 1 || worker?.engineRoutingVersion === 1)
    && (plan?.sceneSeparationVersion !== 1 || worker?.sceneSeparationVersion === 1)
    && (plan?.shotContinuityVersion !== 1 || worker?.shotContinuityVersion === 1)
    && (plan?.visualReferenceVersion !== 1 || worker?.visualReferenceVersion === 1)
    && (plan?.performanceContinuityVersion !== 1 || worker?.performanceContinuityVersion === 1);
}

// Select once per final timed cut. A beat with both motion and speech needs native speech.
export function videoEndpoint(manifest, shot, photoCount) {
  if (!routedFilm(manifest)) return photoCount ? FAL_MODELS.seedance : FAL_MODELS.seedanceText;
  if (shot.dialogue.trim() || shot.narration.trim()) return photoCount ? FAL_MODELS.seedance26 : FAL_MODELS.seedance26Text;
  if (photoCount > 9) throw Object.assign(new Error('Use at most nine selected appearance photos in a single action shot.'), {
    status: 422, code: 'TOO_MANY_ACTION_REFERENCES',
  });
  return photoCount ? FAL_MODELS.kling45 : FAL_MODELS.kling45Text;
}

export const actionEndpoint = endpoint => endpoint === FAL_MODELS.kling45 || endpoint === FAL_MODELS.kling45Text;
export const textEndpoint = endpoint => [FAL_MODELS.seedanceText, FAL_MODELS.seedance26Text, FAL_MODELS.kling45Text].includes(endpoint);
export const replacementEndpoint = manifest => routedFilm(manifest) ? FAL_MODELS.kling45Text : FAL_MODELS.seedanceText;

// Only the render worker holds the scoped key. Web quotes require its fresh, private heartbeat.
export function workerRoutingCapability(env = process.env) {
  if (!env.FAL_ROUTED_VIDEO_KEY || !env.FILM_ROUTING_QUALIFICATION || env.FILM_ROUTING_QUALIFICATION.length > 8192) return {};
  let proof;
  try { proof = JSON.parse(env.FILM_ROUTING_QUALIFICATION); } catch { return {}; }
  if (proof?.version !== 1 || proof.account !== env.FAL_BILLING_ACCOUNT || !proof.account || proof.commercialUse !== true
    || proof.source !== 'production-account' || !Number.isFinite(Date.parse(proof.reviewedAt)) || !Array.isArray(proof.samples)
    || proof.samples.length !== ROUTED_ENDPOINTS.length || new Set(proof.samples.map(s => s?.requestId)).size !== 4
    || new Set(proof.samples.map(s => s?.mediaSha256)).size !== 4) return {};
  return ROUTED_ENDPOINTS.every(endpoint => proof.samples.some(s => s?.endpoint === endpoint
    && /^[\w-]{8,100}$/.test(s.requestId || '') && /^[a-f0-9]{64}$/.test(s.mediaSha256 || '')
    && s.width === 1920 && s.height === 1080 && s.videoCodec === 'h264' && s.audioCodec === 'aac'
    && Number.isSafeInteger(s.durationMs) && s.durationMs >= 2900 && s.durationMs <= 30500
    && s.nativeAudio === true && s.fullDecodePassed === true && s.browserPlaybackPassed === true))
    ? { engineRoutingVersion: 1, sceneSeparationVersion: 1, shotContinuityVersion: 1, visualReferenceVersion: 1, performanceContinuityVersion: 1 } : {};
}
