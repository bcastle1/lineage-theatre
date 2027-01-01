import { digest } from './auth.mjs';

export const CUTAWAY_ID = 'unpopulated-landscape-v1';
export const STORY_INSERT_ID = 'unpopulated-story-insert-v1';
const hash = /^[a-f0-9]{64}$/;

export function cutawayIdFor(manifest) {
  return manifest?.productionPlan?.provider === 'seedance' && manifest.productionPlan.pacingVersion === 1 ? STORY_INSERT_ID : CUTAWAY_ID;
}

// Only these independently authored visuals can reach the replacement endpoint.
// The rejected prompt, names, photographs and source text are never resubmitted.
const inserts = [
  [/\b(letter|letters|envelope|diary|journal|correspondence)\b/i, 'A close tracking shot follows the folded edge of a sheet of paper as a breeze lifts it, turns the page and lets it settle. Keep its face out of view.'],
  [/\b(wagon|cart|wheelbarrow)\b/i, 'Track beside a wooden wheel rolling across uneven ground. The rim dips into a rut, rises and leaves a fresh track. Frame only the turning wheel and ground.'],
  [/\b(river|creek|stream|crossing|ford)\b/i, 'Follow a leaf into a current. It catches against a stone, breaks free and drifts downstream out of frame.'],
  [/\b(ship|boat|sail|voyage|harbor)\b/i, 'In close-up a mooring rope pulls taut and drops slack as the hull rises with the water. Tilt down with it to the passing wake.'],
  [/\b(seeds?|sow|crops?|harvest|grain|wheat)\b/i, 'From ground level, follow loose grains as they spill into a furrow, scatter, and settle in the soil. Show the change at close range.'],
  [/\b(snow|blizzard|frost|ice)\b/i, 'Track a gust of loose snow over the ground. It spills over a low ridge, revealing a patch of dark earth beneath.'],
  [/\b(quilt|cloth|sew|fabric|weav\w*)\b/i, 'Move along the weave of folded cloth. One free edge lifts in a draft and drops, revealing a second layer.'],
  [/\b(train|railway|railroad|locomotive)\b/i, 'Track a turning steel wheel along a rail in close-up. The wheel rolls through the frame and the two rails recede.'],
];
const transition = 'An abstract transition in close-up. A narrow band of daylight moves across a textured surface, revealing its detail before the frame opens into light.';
export function storyInsertVisual(shot) {
  for (const text of [shot?.visualBeat, shot?.visual, shot?.narration, shot?.dialogue]) {
    if (typeof text !== 'string') continue;
    const insert = inserts.find(([subject]) => subject.test(text));
    if (insert) return insert[1];
  }
  return transition;
}
export function cutawayOperationIdentity(originalIdentity, alternativeId = CUTAWAY_ID) {
  if (!hash.test(originalIdentity) || ![CUTAWAY_ID, STORY_INSERT_ID].includes(alternativeId)) throw new Error('Invalid replacement identity.');
  return digest(`lineage-prerender-cutaway-v1:${originalIdentity}:${alternativeId}`);
}

export function cutawayInput(seconds, alternativeId = CUTAWAY_ID, shot, routed = false) {
  if (!Number.isSafeInteger(seconds) || seconds < 4 || seconds > 30) throw new Error('Invalid replacement duration.');
  if (![CUTAWAY_ID, STORY_INSERT_ID].includes(alternativeId)) throw new Error('Invalid replacement identity.');
  const prompt = alternativeId === STORY_INSERT_ID
    ? storyInsertVisual(shot) + ' Natural location ambience only. No people, likenesses, voices, music, or lettering.'
    : 'A locked-off wide view of an unpopulated grassy valley in daylight. A breeze moves the grass. '
      + 'Natural wind ambience only. No people, buildings, reenactment, speech, music or lettering.';
  if (routed) return { prompt, resolution: '1080p', aspect_ratio: '16:9', duration: seconds };
  return { prompt,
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
