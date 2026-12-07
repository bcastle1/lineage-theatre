import assert from 'node:assert/strict';
import {digest} from '../../api/_lib/auth.mjs';
import {registerGarmentGrade} from '../../api/_lib/studio-garment-grade.mjs';
import {selectContinuitySegment} from '../../api/_lib/film-continuity-selection.mjs';
import {splitCutFixture} from './wordless-continuity.mjs';
export async function garmentGradeFixture(choice='none',{frameHashes}={}) {
  const h=await splitCutFixture(p=>{p.scenes[2].visual='Ada holds a seed jar up for her sister. In the kitchen, Ada folds the dress into a basket.';},{frameHashes});
  const {job,shot,proof}=h;
  const selection={job,prior:h.prior,shotId:shot.id,frameHashes:h.frameHashes};
  if(choice) await selectContinuitySegment(selection,{...h.deps,authorize:async()=>true,decide:async()=>choice});
  const t=(await h.read(h.ticketPath)).value;
  h.seed(h.ticketPath,{...t,lease:null,state:'attention',continuitySelection:{shotId:shot.id,bindingHash:proof.bindingHash}});
  const media={sourceSha256:digest('source'),sourceSizeBytes:h.row.output.sizeBytes,matteSha256:digest('matte'),matteSizeBytes:2346,width:1920,height:1080,
    frameCount:119,frameRate:'24/1',sourceDurationMs:4960,frameTimelineMs:4958,sourcePtsHash:digest('source pts'),mattePtsHash:digest('matte pts')};
  const input={...h.initial,manifestHash:job.manifestHash,shotId:shot.id};
  let uploaded=0;
  const deps={...h.deps,confirmMedia:async output=>{assert.deepEqual(output,h.row.output);return media;},storeMatte:async()=>{uploaded++;}};
  return {...h,input,media,deps,uploaded:()=>uploaded,register:(apply)=>registerGarmentGrade({...input,apply},deps)};
}
