// Sampled pictures can identify a visible speaking performance. The audio
// worker checks the words and timing separately on the final encoded track.
export const stagedFilm = manifest => manifest?.productionPlan?.provider === 'seedance'
  && manifest.productionPlan.pacingVersion === 1 && manifest.productionPlan.stagingVersion === 1;
export const stagedDialogue = (manifest, shot) => stagedFilm(manifest) && Boolean(shot?.dialogue?.trim());

export const dialogueSampleTimes = shot => [.05,.15,.25,.35,.5,.65,.75,.85,.95]
  .map(fraction => Math.round(shot.targetDurationMs * fraction));

const speechSchema = {
  type:'object', additionalProperties:false, required:['picture','speakers'],
  properties:{
    picture:{type:'string',enum:['visible-speaker','offscreen','unverified','wrong-speaker']},
    speakers:{type:'array',maxItems:16,items:{type:'object',additionalProperties:false,
      required:['id','firstSample','lastSample'],properties:{id:{type:'string'},
        firstSample:{type:'integer',minimum:0,maximum:8},lastSample:{type:'integer',minimum:0,maximum:8}}}},
  },
};
export function withPerformanceSchema(schema) {
  return {...schema,properties:{...schema.properties,performance:speechSchema},required:[...schema.required,'performance']};
}
export const performanceInstructions = 'Inspect the nine numbered current-cut samples in time order. For performance.picture, use visible-speaker only when every assigned speaker can be distinguished and has visibly different articulating mouth shapes in at least two samples. For each such speaker give its saved id, firstSample and lastSample. Use offscreen and empty speakers when this is clearly a listener, an insert or off-camera performance and there is no competing mouth or visible speaking performance in any current sample. Use wrong-speaker for clearly contradictory speech by a listener or a different character. Otherwise use unverified. For either of those choices return empty speakers. Do not infer words, voice identity or frame-accurate lip sync from still images.';

export function performanceProof(observation, shot, bindingHash, frameHashes) {
  const fail = () => { throw Object.assign(new Error('Invalid film performance observation.'),{code:'VISUAL_REVIEW_INVALID'}); };
  if (!observation || Object.keys(observation).sort().join(',')!=='picture,speakers'
    || !Array.isArray(observation.speakers) || !speechSchema.properties.picture.enum.includes(observation.picture)) fail();
  const {picture,speakers}=observation;
  const proof={version:1,picture:picture==='wrong-speaker'?'unverified':picture,bindingHash,speakers:[]};
  if (picture !== 'visible-speaker') {
    if (speakers.length) fail();
    return proof;
  }
  const ids=shot.staging?.speakerIds ?? [], times=dialogueSampleTimes(shot);
  if (!ids.length || speakers.length!==ids.length || new Set(speakers.map(s=>s?.id)).size!==ids.length) fail();
  let distinctFrames = true;
  for (const id of ids) {
    const s=speakers.find(row=>row?.id===id);
    if (!s || Object.keys(s).sort().join(',') !== 'firstSample,id,lastSample' || !shot.characterIds.includes(id)
      || !Number.isInteger(s.firstSample) || !Number.isInteger(s.lastSample)
      || s.firstSample<0 || s.lastSample>8 || s.firstSample>=s.lastSample) fail();
    if (frameHashes?.[s.firstSample]===frameHashes?.[s.lastSample]) distinctFrames = false;
    proof.speakers.push({id,fromMs:times[s.firstSample],toMs:times[s.lastSample]});
  }
  return distinctFrames ? proof : {...proof,picture:'unverified',speakers:[]};
}
