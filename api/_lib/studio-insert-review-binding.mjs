import {digest} from './auth.mjs';
import {STUDIO_INSERT_ASSET as asset} from './studio-insert-asset.mjs';

export function studioInsertReviewBinding(job, shot, previous) {
  const marker = job.studioInsert;
  if (!marker || shot.id !== marker.shotId && !(previous?.id === marker.shotId && previous.sceneIndex === shot.sceneIndex)) return undefined;
  if (marker.assetId !== asset.id || marker.sha256 !== asset.sha256 || marker.visual !== asset.visual)
    throw Object.assign(new Error('The studio insert direction changed.'), {code:'VISUAL_REVIEW_INVALID'});
  return {role: shot.id === marker.shotId ? 'current' : 'preceding', shotId: marker.shotId,
    assetId: marker.assetId, sha256: marker.sha256, grantHash: digest(JSON.stringify(marker)), directionHash: digest(marker.visual)};
}
