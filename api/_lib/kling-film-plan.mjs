import { createVisualContinuity, validateVisualContinuity } from './film-visual-continuity.mjs';
import { buildVisualReferences } from './film-visual-references.mjs';
import { paceSeedanceScene } from './seedance-pacing.mjs';
import { separateScene } from './scene-separation.mjs';
import { cutGrounding } from './seedance-cut-grounding.mjs';
import { TRAILER_SCORE_VERSIONS, trailerScoreEligible, usesTrailerScore } from './trailer-score.mjs';
import { applyTrailerFormat, trailerFormatEligible, validateTrailerFormat } from './trailer-format.mjs';
import { authoredSceneWindows, stagedCoverage, sourceDialoguePositions, validateStagedCoverage } from './seedance-staging.mjs';
import { hasKlingCharacterBinding, KLING_CHARACTER_BINDING_VERSION, KlingCharacterBindingError } from './kling-character-binding.mjs';

// Plan new films before pricing/payment. Never rewrite an already-paid manifest.
// The reviewed screenplay remains intact; these are consecutive production cuts.
// visualContinuity:false is only for reproducing historical immutable plans.
export function planKlingShots(manifest, { visualContinuity = true, characterBinding = visualContinuity,
  characterBindingVersion = KLING_CHARACTER_BINDING_VERSION } = {}) {
  return planShots(manifest, 'kling', { visualContinuity, characterBinding, characterBindingVersion });
}

export function savedSeedancePlanningOptions(manifest) {
  const plan = manifest.productionPlan;
  if (Object.hasOwn(plan ?? {}, 'performanceContinuityVersion') && (plan.performanceContinuityVersion !== 1 || plan.visualReferenceVersion !== 1))
    throw new Error('Unsupported performance continuity version.');
  if (Object.hasOwn(plan ?? {}, 'visualReferenceVersion') && (plan.visualReferenceVersion !== 1 || plan.shotContinuityVersion !== 1))
    throw new Error('Unsupported visual reference version.');
  if (Object.hasOwn(plan ?? {}, 'shotContinuityVersion') && (plan.shotContinuityVersion !== 1
    || plan.sceneSeparationVersion !== 1 || plan.pacingVersion !== 1 || plan.stagingVersion !== 1))
    throw new Error('Unsupported shot continuity version.');
  if (Object.hasOwn(plan ?? {}, 'sceneSeparationVersion') && (plan.sceneSeparationVersion !== 1
    || plan.engineRoutingVersion !== 1 || plan.cutGroundingVersion !== 2))
    throw new Error('Unsupported scene separation version.');
  if (Object.hasOwn(manifest.productionPlan ?? {}, 'engineRoutingVersion') && manifest.productionPlan.engineRoutingVersion !== 1)
    throw new Error('Unsupported film engine routing version.');
  return { ...(manifest.productionPlan?.engineRoutingVersion === 1 ? { engineRoutingVersion: 1 } : {}),
    ...(plan?.sceneSeparationVersion === 1 ? { sceneSeparationVersion: 1 } : {}),
    ...(plan?.shotContinuityVersion === 1 ? { shotContinuityVersion: 1 } : {}),
    ...(plan?.visualReferenceVersion === 1 ? { visualReferenceVersion: 1 } : {}),
    ...(plan?.performanceContinuityVersion === 1 ? { performanceContinuityVersion: 1 } : {}),
    pacingVersion: manifest.productionPlan?.pacingVersion ?? 0, stagingVersion: manifest.productionPlan?.stagingVersion ?? 0,
    ...(manifest.productionPlan?.stagingVersion === 1 ? {cutGroundingVersion: manifest.productionPlan.cutGroundingVersion ?? 0,
      trailerScoreVersion: manifest.productionPlan.trailerScoreVersion ?? 0, trailerVersion: manifest.productionPlan.trailerVersion ?? 0} : {}) };
}

export function planSeedanceShots(manifest, { pacingVersion = 1, stagingVersion = pacingVersion, cutGroundingVersion = stagingVersion ? 2 : 0,
  trailerScoreVersion = 0, trailerVersion = 0, screenplayText, engineRoutingVersion = 0, sceneSeparationVersion = 0, shotContinuityVersion = 0, visualReferenceVersion = 0, performanceContinuityVersion = 0 } = {}) {
  if (![0,1].includes(performanceContinuityVersion) || (performanceContinuityVersion && visualReferenceVersion!==1))
    throw new Error('Unsupported performance continuity version.');
  if (![0,1].includes(visualReferenceVersion) || (visualReferenceVersion && shotContinuityVersion!==1))
    throw new Error('Unsupported visual reference version.');
  if (![0,1].includes(shotContinuityVersion) || (shotContinuityVersion && sceneSeparationVersion !== 1))
    throw new Error('Unsupported shot continuity version.');
  if (![0,1].includes(sceneSeparationVersion) || (sceneSeparationVersion && (engineRoutingVersion !== 1 || cutGroundingVersion !== 2)))
    throw new Error('Unsupported scene separation version.');
  if (![0, 1].includes(engineRoutingVersion) || (engineRoutingVersion && !stagingVersion))
    throw new Error('Unsupported film engine routing version.');
  if (![0,1].includes(pacingVersion) || ![0,1].includes(stagingVersion) || stagingVersion>pacingVersion || ![0,2].includes(cutGroundingVersion) || (cutGroundingVersion && !stagingVersion))
    throw new Error('Unsupported Seedance staging or pacing version.');
  if (trailerScoreVersion !== 0 && (!TRAILER_SCORE_VERSIONS.includes(trailerScoreVersion) || !stagingVersion || !trailerScoreEligible(manifest)))
    throw new Error('Unsupported trailer score plan.');
  if (![0,1].includes(trailerVersion) || trailerVersion && (!stagingVersion || !trailerFormatEligible(manifest))) throw new Error('Unsupported trailer format.');
  const source = trailerVersion && !manifest.productionPlan ? applyTrailerFormat(manifest) : manifest;
  const planned = planShots(source, 'seedance', { visualContinuity: true, characterBinding: false, pacingVersion, stagingVersion,
    cutGroundingVersion, trailerScoreVersion, trailerVersion, screenplayText, sceneSeparationVersion, shotContinuityVersion });
  // The route is part of the immutable manifest hash, not a runtime preference.
  if (engineRoutingVersion && !manifest.productionPlan) planned.productionPlan.engineRoutingVersion = engineRoutingVersion;
  if (sceneSeparationVersion && !manifest.productionPlan) planned.productionPlan.sceneSeparationVersion = sceneSeparationVersion;
  if (shotContinuityVersion && !manifest.productionPlan) planned.productionPlan.shotContinuityVersion = shotContinuityVersion;
  if (visualReferenceVersion && !manifest.productionPlan) {
    planned.productionPlan.visualReferenceVersion=1;
    if (performanceContinuityVersion) planned.productionPlan.performanceContinuityVersion=1;
    const bindings=buildVisualReferences(planned);
    planned.shots.forEach((shot,i)=>{shot.staging.references=bindings[i];});
  }
  validateTrailerFormat(planned);
  return planned;
}

function planShots(manifest, provider, { visualContinuity, characterBinding, characterBindingVersion, pacingVersion, stagingVersion, cutGroundingVersion, trailerScoreVersion, trailerVersion, screenplayText, sceneSeparationVersion, shotContinuityVersion }) {
  if (typeof visualContinuity !== 'boolean' || typeof characterBinding !== 'boolean') throw new KlingCharacterBindingError();
  // A prepared/paid plan is already an immutable contract. In particular, do
  // not upgrade a legacy plan or turn the cuts of one scene into new scenes.
  if (manifest.productionPlan) {
    if (manifest.productionPlan.provider !== provider || manifest.productionPlan.version !== 1
      || (provider === 'seedance' && (manifest.productionPlan.visualContinuityVersion !== 1 || manifest.productionPlan.characterBindingVersion !== undefined
        || ![undefined,1].includes(manifest.productionPlan.pacingVersion)))
      || (manifest.productionPlan.stagingVersion!==undefined && !(provider==='seedance' && manifest.productionPlan.pacingVersion===1 && manifest.productionPlan.stagingVersion===1)))
      throw new Error('The saved production plan belongs to a different film recipe.');
    validateVisualContinuity(manifest);
    usesTrailerScore(manifest);
    validateStagedCoverage(manifest);
    hasKlingCharacterBinding(manifest);
    return manifest;
  }
  if (characterBinding && !visualContinuity) throw new KlingCharacterBindingError();
  if (characterBinding && ![1, 2, KLING_CHARACTER_BINDING_VERSION].includes(characterBindingVersion)) throw new KlingCharacterBindingError();
  const contract = visualContinuity ? createVisualContinuity(manifest, provider) : null;
  const shots = [];
  const windows = stagingVersion===1 ? authoredSceneWindows(manifest.shots,manifest.targetDurationSeconds) : null;
  const dialoguePositions=windows ? sourceDialoguePositions(manifest.shots,screenplayText,sceneSeparationVersion===1) : null;
  for (const [scenePosition, original] of manifest.shots.entries()) {
    const scene = contract ? { ...original, continuity: { ...original.continuity,
      sourceSceneId: contract.scenes[scenePosition].sceneId } } : original;
    if (provider === 'kling' && scene.targetDurationMs < 3000) throw new Error("Each scene needs at least three seconds. Increase the film length or combine short scenes.");
    // Seedance renders at least four seconds. The paid plan bills that minimum
    // and the final assembly trims the edit handle to the screenplay timeline.
    if (provider === 'seedance' && scene.targetDurationMs < 1000) throw new Error("Each scene needs at least one second. Increase the film length or combine short scenes.");
    if (provider === 'seedance' && pacingVersion === 1) {
      const timed = windows ? {...scene,...windows[scenePosition]} : scene;
      const positions = dialoguePositions?.[scenePosition];
      const separated = sceneSeparationVersion === 1
        ? separateScene(timed, positions, scenePosition === 0 ? manifest.trailer?.opening : null, manifest)
        : null;
      const cuts = separated ?? paceSeedanceScene(timed,stagingVersion===1,positions);
      for (const cut of cuts) {
        if (stagingVersion===1) Object.assign(cut,stagedCoverage(cut,manifest.screenplay.characters,shots.at(-1),cuts,shotContinuityVersion));
        if (cutGroundingVersion===2) cut.staging.grounding=cutGrounding(manifest,cut,shots.at(-1));
        shots.push(cut);
      }
      continue;
    }
    const count = Math.ceil(scene.targetDurationMs / (provider === 'seedance' ? 30000 : 15000));
    if (count === 1) { shots.push({ ...scene }); continue; }
    let speaker = "";
    const blocks = [
      { kind: "narration", prefix: "", words: scene.narration.trim().split(/\s+/).filter(Boolean) },
      ...scene.dialogue.split(/\r?\n/).filter(line => line.trim()).map(line => {
        const match = line.match(/^([^:\n]{1,100}:)\s*(.*)$/);
        if (match) speaker = match[1];
        return { kind: "dialogue", prefix: speaker, words: (match?.[2] ?? line).trim().split(/\s+/).filter(Boolean) };
      }),
    ];
    const totalWords = blocks.reduce((sum, block) => sum + block.words.length, 0);
    let wordPosition = 0, elapsed = 0;
    for (let part = 0; part < count; part++) {
      const end = Math.round(scene.targetDurationMs * (part + 1) / count);
      const wordEnd = Math.round(totalWords * (part + 1) / count);
      let offset = 0;
      const narration = [], dialogue = [];
      for (const block of blocks) {
        const from = Math.max(0, wordPosition - offset), to = Math.min(block.words.length, wordEnd - offset);
        if (to > from) {
          const words = block.words.slice(from, to).join(" ");
          (block.kind === "narration" ? narration : dialogue).push(block.prefix ? `${block.prefix} ${words}` : words);
        }
        offset += block.words.length;
      }
      shots.push({ ...scene, startMs: scene.startMs + elapsed, targetDurationMs: end - elapsed,
        narration: narration.join(" "), dialogue: dialogue.join("\n"), scenePart: part + 1, sceneParts: count });
      elapsed = end; wordPosition = wordEnd;
    }
  }
  // Keep the existing production service's maximum number of cuts.
  if (shots.length > 200) throw new Error("This film has too many production cuts.");
  return { ...manifest, ...(contract ? { visualContinuity: contract } : {}),
    ...(provider === 'seedance' ? { sound: { ...manifest.sound, narration: 'provider-native-audio', dialogue: 'provider-native-audio' } } : {}),
    productionPlan: { provider, version: 1, ...(contract ? { visualContinuityVersion: 1 } : {}),
      ...(pacingVersion === 1 ? { pacingVersion } : {}),
      ...(stagingVersion === 1 ? { stagingVersion } : {}),
      ...(cutGroundingVersion ? {cutGroundingVersion} : {}),
      ...(trailerScoreVersion ? {trailerScoreVersion} : {}),
      ...(trailerVersion ? {trailerVersion} : {}),
      ...(characterBinding ? { characterBindingVersion } : {}) },
    shots: shots.map((shot, index) => ({ ...shot, id: `shot-${String(index + 1).padStart(3, "0")}`,
      continuity: { ...shot.continuity, precedingShotId: index ? `shot-${String(index).padStart(3, "0")}` : null } })) };
}
