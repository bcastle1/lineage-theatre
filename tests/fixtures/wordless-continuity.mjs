import assert from 'node:assert/strict';
import { digest } from '../../api/_lib/auth.mjs';
import { falPlan, falShotInput } from '../../api/_lib/fal-production.mjs';
import { falRequestPath } from '../../api/_lib/fal-client.mjs';
import { planStudioInsert } from '../../api/_lib/studio-insert.mjs';
import { VISUAL_REVIEW_MODEL, visualReceiptPath } from '../../api/_lib/film-visual-review.mjs';
import { studioInsertFixture } from './studio-insert.mjs';
const sha = value => digest(JSON.stringify(value));

export async function splitCutFixture(adjust = () => {}, {frameHashes: suppliedHashes}={}) {
  const h=await studioInsertFixture(project=>{
    project.duration=20;
    Object.assign(project.scenes[2],{title:'00:10–00:20 | Returning to the orchard',narration:'',
      dialogue:'Ada Reed: Here are the seeds.',
      visual:'Ada holds a seed jar up for her sister. In the kitchen, Ada tips the seeds into a bowl.'});
    adjust(project);
  });
  const binding=await planStudioInsert(h.params,h.deps);
  h.job.studioInsert=binding.marker;
  Object.assign(h.row,{status:'completed',output:binding.output,studioInsert:binding.shotBinding});delete h.row.failureCode;
  const job=h.job, manifestHash=job.manifestHash, {email,id}=h.input;
  const plan=falPlan(job.manifest,'seedance');
  for(const [i,row] of job.shots.entries()) if(row.status==='prepared'){
    const shot=job.manifest.shots[i], original=plan.shots[i], key=digest([id,manifestHash,shot.id].join(':'));
    const identity=digest([job.provider.recipe,'seedance',key].join(':'));
    Object.assign(row,{status:'completed',requestKey:key,providerJobId:'fal-'+identity,
      output:{url:'https://v3b.fal.media/files/'+row.id+'.mp4',sizeBytes:4811,contentType:'video/mp4',durationSeconds:original.seconds}});
    h.seed(falRequestPath(identity),{identity,state:'completed',requestId:'original-film-'+row.id,endpoint:original.endpoint,
      inputHash:sha(falShotInput(job.manifest,original,'seedance',{})),result:{video:{url:row.output.url,file_size:4811}}});
  }
  const index=job.manifest.shots.findIndex(s=>s.sceneIndex===2&&!s.dialogue),shot=job.manifest.shots[index],row=job.shots[index];
  assert.equal(index,3);assert.equal(shot.staging.speechMode,'none');assert.ok(job.manifest.shots[index-1].dialogue);
  const frameHashes=suppliedHashes ?? Array.from({length:10},(_,idx)=>digest('sample '+idx));
  const original={version:1,manifestHash,shotId:shot.id,outputHash:sha(row.output),
    precedingOutputHash:sha(job.shots[index-1].output),frameHashes:[1,4,7,9].map(i=>frameHashes[i])};
  const prior={version:1,state:'reviewed',attempts:1,model:VISUAL_REVIEW_MODEL,binding:original,bindingHash:sha(original),
    createdAt:h.grant.createdAt,reviewedAt:h.grant.createdAt,decision:{appearance:'consistent',cast:'consistent',wardrobe:'mismatch',
      sceneAction:'consistent',imageIntegrity:'consistent',findings:['wardrobe-change']}};
  const path=visualReceiptPath(job.ownerHash,id,prior.bindingHash), proof={version:1,passed:false,manifestHash,shotId:shot.id,
    receiptPath:path,bindingHash:prior.bindingHash,failureReason:'VISUAL_CONTINUITY_MISMATCH'};
  h.seed(path,prior);
  job.status='awaiting-assembly';job.finishingFailure={version:1,manifestHash,stage:'visual-review',reason:proof.failureReason,state:'attention',recordedAt:prior.reviewedAt};
  h.seed(h.jobPath,job);
  const deps={...h.deps,listBlobs:async({prefix})=>({hasMore:false,blobs:[...h.records.keys()].filter(path=>path.startsWith(prefix)).map(pathname=>({pathname}))})};
  return {...h,initial:{email,id,job,proof},row,shot,prior,proof,frameHashes,path,deps};
}
