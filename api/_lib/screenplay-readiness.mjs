export const outlineMessage = 'This outline needs a screenplay before rendering. Open Develop the film and generate a screenplay from your sources, or write the action and spoken lines in Review script & cast.';

const words = value => String(value || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const stockVisual = /^(?:A respectful, photorealistic reenactment inspired by the supplied family material\.|A slow, restrained move across the original family photograph\.)/i;

export function isUnwrittenOutline(manifest) {
  const scenes = manifest.screenplay?.scenes;
  if (!Array.isArray(scenes) || !scenes.length) return false;
  if (scenes.some(scene => scene.dialogue?.trim())) return false;
  const directions = scenes.map(scene => String(scene.visual || '').trim());
  if (scenes.length > 1 && directions.every(direction => stockVisual.test(direction))) return true;
  if (new Set(directions.filter(Boolean)).size > 1) return false;
  const speech = scenes.flatMap(scene => words(scene.narration)), name = words(manifest.ancestor);
  if (!speech.length) return directions.every(direction => !direction || stockVisual.test(direction));
  return name.length > 0 && speech.length >= 2 * name.length && speech.length % name.length === 0
    && speech.every((word, index) => word === name[index % name.length]);
}
