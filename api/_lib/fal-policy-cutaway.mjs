import { digest } from './auth.mjs';

export const CUTAWAY_ID = 'unpopulated-landscape-v1';
const hash = /^[a-f0-9]{64}$/;

export function cutawayOperationIdentity(originalIdentity) {
  if (!hash.test(originalIdentity)) throw new Error('Invalid original video identity.');
  return digest(`lineage-prerender-cutaway-v1:${originalIdentity}:${CUTAWAY_ID}`);
}

export function cutawayInput(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 4 || seconds > 30) throw new Error('Invalid replacement duration.');
  return { prompt: 'A locked-off wide view of an unpopulated grassy valley in daylight. A breeze moves the grass. '
    + 'Natural wind ambience only. No people, buildings, reenactment, speech, music or lettering.',
    resolution: '1080p', aspect_ratio: '16:9', duration: String(seconds), generate_audio: true,
    codec: 'H264', output_format: 'mp4', bitrate_mode: 'high' };
}

// These are the exact provider-bound controls and normalized media. A seed
// identifies a render variation of the same content. Everything else, including
// the ordered reference bytes, must match before a previous refusal applies.
export function seedancePolicyBinding(email, endpoint, input) {
  if (typeof email !== 'string' || email !== email.trim().toLowerCase() || !email.includes('@')
    || !input || typeof input.prompt !== 'string' || !input.prompt) throw new Error('Invalid private video policy binding.');
  const ownerHash = digest(email);
  const content = Object.keys(input).filter(key => key !== 'seed').sort().map(key => [key, digest(JSON.stringify(input[key]))]);
  return { ownerHash, fingerprint: digest(JSON.stringify(['seedance-policy-v1', ownerHash, endpoint, content])) };
}

export function policyMemoryPath(ownerHash, fingerprint) {
  if (!hash.test(ownerHash) || !hash.test(fingerprint)) throw new Error('Invalid private video policy binding.');
  return `production/fal/policy/${ownerHash}/${fingerprint}.json`;
}
