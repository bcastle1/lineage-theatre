import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {fileURLToPath} from 'node:url';
import {digest} from '../api/_lib/auth.mjs';
import {createProductionWorkerHandler} from '../api/production-worker.mjs';
import {bindStudioEditArtifact} from '../api/_lib/studio-review-edit-artifact.mjs';
import {garmentGradeRegistrationPath} from '../api/_lib/studio-garment-grade.mjs';
import {createFilmVisualReviewService, imageData, verifyFilmVisualReceipts, visualSampleTimes, visualReviewSampleTimes,
  VISUAL_REVIEW_MODEL} from '../api/_lib/film-visual-review.mjs';
import {extractVisualFrame} from '../scripts/review-film-visuals.mjs';
import {garmentGradeFixture} from './fixtures/garment-grade.mjs';

const secret='7'.repeat(64), sha=value=>digest(JSON.stringify(value));
const asset=fileURLToPath(new URL('../deploy/worker/assets/black-taffeta-chapel-light-v1.mp4',import.meta.url));
const pictureHash=image=>digest(Buffer.from(image.split(',')[1],'base64'));
// A small fictional folding-and-packing sequence, with one controlled material
// color and no external footage. Each sample is decoded by the real review API.
async function foldingSample(i,color) {
  const x=36+i*2,y=15+i*2;
  const svg='<svg xmlns="http://www.w3.org/2000/svg" width="144" height="90"><rect width="144" height="90" fill="#a9987c"/>'
    +'<path d="M23 48H121V78H23Z" fill="#51341e"/><rect x="29" y="45" width="86" height="10" fill="#291b14"/>'
    +'<path d="M'+x+' '+y+' l'+(54-i*4)+' 2 -5 25 -34 -3Z" fill="'+color+'"/>'
    +'<path d="M8 30L'+x+' '+(y+7)+'" stroke="#b67d5c" stroke-width="7"/></svg>';
  return 'data:image/jpeg;base64,'+(await sharp(Buffer.from(svg)).jpeg().toBuffer()).toString('base64');
}
const at=[250,750,1250,1750,2500,3250,3750,4250,4750];
let insertSamples;
async function fixture(reported) {
  const before=await Promise.all(at.map((_,i)=>foldingSample(i,'#eee2c4')));
  const after=await Promise.all(at.map((_,i)=>foldingSample(i,'#201e22')));
  const boundary=await foldingSample(0,'#76968f');
  const h=await garmentGradeFixture('none',{frameHashes:[...before,boundary].map(pictureHash)});
  const {job,shot,media,initial:{email,id}}=h;
  const {marker}=await h.register(true);job.studioReviewEdit=marker;
  delete job.finishingFailure;h.seed(h.jobPath,job);
  const ticket=(await h.read(h.ticketPath)).value;
  h.seed(h.ticketPath,{...ticket,state:'pending',lease:{token:'registered-grade-lease',expiresAt:h.deps.now()+60000}});
  const artifact={policy:marker.policy,shotId:shot.id,sourceSha256:media.sourceSha256,sha256:digest('fictional graded video')};
  await bindStudioEditArtifact({email,id,job,studioEditArtifact:artifact}, h.deps);
  const inference=[];
  const handler=createProductionWorkerHandler({env:{LINEAGE_WORKER_SECRET:secret,OPENAI_API_KEY:'fixture'},read:h.read,now:h.deps.now,
    limiter:async()=>true,preRenderService:{authorize:async({manifestHash},{spending})=>{
      assert.equal(spending,false);assert.equal(manifestHash,job.manifestHash);
      return {allowed:true,manifestHash,environment:'production',expiresAt:new Date(h.deps.now()+60000).toISOString()};
    }},
    visualReviewFactory:options=>createFilmVisualReviewService({...options,write:h.deps.write,fetchImpl:async(_url,request)=>{
      const payload=JSON.parse(request.body),schema=payload.text.format.schema,props=schema.properties;
      const decision={appearance:'consistent',wardrobe:'consistent',sceneAction:'consistent',imageIntegrity:'consistent',findings:[],cast:'consistent'};
      if(props.performance) decision.performance={picture:'offscreen',speakers:[]};
      if(props.materialPerformance) {
        assert.match(payload.instructions,/cloth itself is visibly black while being folded and packed/);
        const supplied=payload.input[0].content.filter(part=>part.type==='input_image').map(part=>part.image_url);
        assert.deepEqual(supplied,await Promise.all([...after,boundary].map(imageData)));
        decision.materialPerformance=reported;
      }
      inference.push(Boolean(props.materialPerformance));
      return Response.json({status:'completed',model:VISUAL_REVIEW_MODEL,output:[{content:[{type:'output_text',text:JSON.stringify(decision)}]}]});
    }})});
  const samples=async(index)=>{
    const current=job.manifest.shots[index], previous=job.manifest.shots[index-1], times=visualReviewSampleTimes(job,current);
    let data=times.map(()=>boundary);
    if(current.id===job.studioInsert.shotId){
      insertSamples ||= Promise.all(times.map(atMs=>extractVisualFrame({path:asset,atMs})));data=await insertSamples;
    } else if(current.id===shot.id) data=after;
    const frames=times.map((atMs,i)=>({shotId:current.id,atMs,dataUrl:data[i]}));
    if(previous?.sceneIndex===current.sceneIndex) frames.push({shotId:previous.id,atMs:visualSampleTimes(previous)[2],dataUrl:boundary});
    return {action:'review-film-visuals',workerProtocol:2,email,preparedId:id,manifestHash:job.manifestHash,shotId:current.id,frames,
      ...(current.id===shot.id?{studioEditArtifact:artifact}:{})};
  };
  const invoke=async body=>{
    const res={setHeader(){},end(v){this.body=JSON.parse(v)}};
    await handler({method:'POST',headers:{authorization:'Bearer '+secret},body},res);return res;
  };
  const verify=proofs=>verifyFilmVisualReceipts({email,id,manifest:job.manifest,manifestHash:job.manifestHash,
    review:{version:1,manifestHash:job.manifestHash,passed:true,shots:proofs},artifact:{studioEditArtifact:artifact}},h.deps);
  return {...h,artifact,after,boundary,samples,invoke,verify,inference};
}

test('registered garment review binds nine corrected pictures, the original location boundary and the exact material decision through delivery',async()=>{
  for(const outcome of ['black-fabric-folded-and-packed','edge-or-skin-artifact','color-mismatch']) {
    const h=await fixture(outcome),i=h.job.manifest.shots.findIndex(shot=>shot.id===h.shot.id),request=await h.samples(i);
    assert.equal(request.frames.length,10);assert.equal(new Set(request.frames.slice(0,9).map(f=>f.dataUrl)).size,9);
    const forged=structuredClone(request);forged.frames.at(-1).dataUrl=h.after[0];
    assert.notEqual((await h.invoke(forged)).statusCode,200);
    assert.notEqual((await h.invoke({...request,frames:request.frames.filter((_,n)=>[1,4,7,9].includes(n))})).statusCode,200);
    assert.notEqual((await h.invoke({...request,studioEditArtifact:{...h.artifact,sourceSha256:digest('foreign footage')}})).statusCode,200);
    assert.notEqual((await h.invoke({...await h.samples(i-1),studioEditArtifact:h.artifact})).statusCode,200);
    const ticket=(await h.read(h.ticketPath)).value;
    h.seed(h.ticketPath,{...ticket,lease:{...ticket.lease,expiresAt:h.deps.now()-1}});
    assert.notEqual((await h.invoke(request)).statusCode,200);
    h.seed(h.ticketPath,ticket);
    assert.equal(h.inference.length,0);
    const proofs=[];
    for(const [index] of h.job.manifest.shots.entries()) {
      const result=await h.invoke(await h.samples(index));
      assert.equal(result.statusCode,200,JSON.stringify({index,outcome,reply:result.body,calls:h.inference}));proofs.push(result.body);
    }
    const target=proofs[i],passed=outcome==='black-fabric-folded-and-packed';
    assert.equal(target.passed,passed);assert.equal(target.reviewVersion,7);
    assert.deepEqual((await h.invoke(request)).body,target);assert.equal(h.inference.filter(Boolean).length,1);
    if(!passed){
      proofs[i]={...target,passed:true};await assert.rejects(h.verify(proofs));continue;
    }
    await h.verify(proofs);
    const other=[...proofs];other[i]={...h.proof,passed:true};await assert.rejects(h.verify(other));
    const old=(await h.read(target.receiptPath)).value;
    h.seed(target.receiptPath,{...old,materialPerformance:'color-mismatch'});await assert.rejects(h.verify(proofs));
    h.seed(target.receiptPath,old);
    const path=garmentGradeRegistrationPath(h.job),registration=(await h.read(path)).value;
    h.seed(path,{...registration,subjectHash:digest('other material')});await assert.rejects(h.verify(proofs));
    h.seed(path,registration);
    const saved=(await h.read(h.jobPath)).value;saved.shots[i].output.sizeBytes++;h.seed(h.jobPath,saved);
    await assert.rejects(h.verify(proofs));assert.equal(sha(h.prior),sha((await h.read(h.path)).value));
  }
});
