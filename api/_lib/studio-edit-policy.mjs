export const STILL_EDIT = 'studio-continuity-still-v1';
export const MOTION_EDIT = 'studio-continuity-motion-v1';
export const GARMENT_GRADE = 'studio-garment-grade-v1';
export function studioEditPolicy(manifest) {
  return manifest?.productionPlan?.provider === 'seedance' && manifest.productionPlan.pacingVersion === 1 ? MOTION_EDIT : STILL_EDIT;
}
export function matchesStudioEditPolicy(marker, manifest) {
  return marker?.policy === studioEditPolicy(manifest) || marker?.policy === GARMENT_GRADE
    && studioEditPolicy(manifest) === MOTION_EDIT && manifest?.productionPlan?.stagingVersion === 1;
}
