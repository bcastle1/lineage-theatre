import { stagedDialogue, dialogueSampleTimes } from './film-performance-review.mjs';
import { routedFilm } from './film-engine-routing.mjs';
export { stagedFilm, stagedDialogue } from './film-performance-review.mjs';

// The source records the approved routing policy, even for films using only one of its engines.
export function nativeAudioSource(manifest, hasInsert = false) {
  if (routedFilm(manifest)) return hasInsert ? 'routed-and-studio' : 'routed-native';
  return hasInsert ? 'seedance-and-studio' : 'seedance-native';
}

const hash = value => /^[a-f0-9]{64}$/.test(value || '');
const modes = new Set(['on-camera','off-camera','exchange','unassigned']);
export function dialoguePicture(visualReview, manifestHash, shot, index) {
  const visual = visualReview?.shots?.[index], evidence = visual?.performance;
  const ids = shot.staging?.speakerIds;
  if (visualReview?.passed !== true || visualReview.manifestHash !== manifestHash || visual?.passed !== true
    || visual.shotId !== shot.id || visual.manifestHash !== manifestHash || !hash(visual.bindingHash)
    || evidence?.version !== 1 || evidence.bindingHash !== visual.bindingHash
    || !modes.has(shot.staging?.speechMode) || !Array.isArray(ids)
    || !['visible-speaker','offscreen','unverified'].includes(evidence.picture) || !Array.isArray(evidence.speakers)) return null;
  if (evidence.picture === 'visible-speaker') {
    const samples=dialogueSampleTimes(shot);
    if (!evidence.speakers.length || evidence.speakers.length !== ids.length
      || new Set(evidence.speakers.map(s => s.id)).size !== evidence.speakers.length
      || !evidence.speakers.every(s => ids.includes(s.id) && Number.isSafeInteger(s.fromMs) && Number.isSafeInteger(s.toMs)
        && s.fromMs < s.toMs && samples.includes(s.fromMs) && samples.includes(s.toMs))) return null;
  } else if (evidence.speakers.length) return null;
  return evidence;
}

export function usefulAudioOverlap(left, right) {
  // Both ASR word timing and sampled visual evidence are approximate. A real
  // interval must intersect within 150 ms, not just belong to the same cut.
  return Math.min(left.toMs + 150, right.toMs) - Math.max(left.fromMs - 150, right.fromMs) >= 40;
}

export function verifiedNativeAudioMeasurement(value) {
  return value?.method === 'zero-lag-pcm-v1' && hash(value.sourcePcmSha256) && hash(value.finalPcmSha256)
    && Number.isSafeInteger(value.activeWindows) && value.activeWindows > 0 && value.activeWindows <= 300
    && Number.isSafeInteger(value.minCorrelationMilli) && value.minCorrelationMilli >= 930 && value.minCorrelationMilli <= 1000
    && Number.isSafeInteger(value.correlationMilli) && value.correlationMilli >= 980 && value.correlationMilli <= 1000;
}

export function verifiedDialoguePerformance(report, manifest, cut, index) {
  const shot = manifest.shots[index], value = cut?.performance;
  if (!stagedDialogue(manifest,shot)) return value === undefined;
  const picture = dialoguePicture(report.visualReview, report.manifestHash, shot, index);
  if (!picture || value?.version !== 1 || value.bindingHash !== picture.bindingHash || value.picture !== picture.picture
    || !['native-pair','retained-native','offscreen-local'].includes(value.source)
    || !Array.isArray(value.speakerWindows) || value.speakerWindows.length > 64) return false;
  if (value.source === 'native-pair') {
    const hasInsert = report.visualReview.shots.some(shot => shot.studioInsert?.role === 'current');
    if (report.audioReview.source !== nativeAudioSource(manifest, hasInsert) || value.measurement !== undefined) return false;
  } else if (report.audioReview.source !== 'local-authored') return false;
  if (value.source === 'retained-native' && !verifiedNativeAudioMeasurement(value.measurement)) return false;
  if (value.source === 'offscreen-local' && (picture.picture !== 'offscreen' || value.measurement !== undefined)) return false;
  const ids = shot.staging.speakerIds;
  if (!value.speakerWindows.every(s => s && ids.includes(s.id) && Number.isSafeInteger(s.fromMs) && Number.isSafeInteger(s.toMs)
    && s.fromMs >= 0 && s.toMs > s.fromMs && s.toMs <= cut.durationMs)) return false;
  if (picture.picture === 'visible-speaker') return value.timing === 'sampled-articulation-overlaps-speech'
    && picture.speakers.every(seen => value.speakerWindows.some(spoken => spoken.id === seen.id && usefulAudioOverlap(spoken, seen)));
  return value.speakerWindows.length === 0 && value.timing === (picture.picture === 'offscreen' ? 'offscreen' : 'native-timing-unassessed');
}
