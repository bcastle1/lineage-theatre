import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readFile,writeFile} from 'node:fs/promises';
import {digest} from '../api/_lib/auth.mjs';
import {planStudioInsert} from '../api/_lib/studio-insert.mjs';
import {STUDIO_INSERT_ASSET as asset} from '../api/_lib/studio-insert-asset.mjs';
import {studioInsertReviewBinding} from '../api/_lib/studio-insert-review-binding.mjs';
import {createFilmVisualReviewService, verifyFilmVisualReceipts, visualReviewSampleTimes, verifyStudioInsertMotion,
  VISUAL_REVIEW_MODEL} from '../api/_lib/film-visual-review.mjs';
import {verifiedPacedSpeechReceipt} from '../api/_lib/paced-speech-receipt.mjs';
import {nativeSpeechReceipt} from './fixtures/paced-speech.mjs';
import {studioInsertFixture} from './fixtures/studio-insert.mjs';
import {extractVisualFrame} from '../scripts/review-film-visuals.mjs';
import {readPackagedStudioInsert} from '../scripts/studio-insert-clip.mjs';
import {createWorkerAssembly} from '../scripts/production-worker.mjs';

const assetPath = fileURLToPath(new URL('../' + asset.filename,import.meta.url));
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const skip = !process.env.FFMPEG_PATH && spawnSync(ffmpeg,['-version'],{windowsHide:true}).error?.code === 'ENOENT';
const decision = {appearance:'consistent',wardrobe:'consistent',imageIntegrity:'consistent',sceneAction:'consistent',cast:'consistent',findings:[]};

async function assembledFixture() {
  const h = await studioInsertFixture();
  const plan = await planStudioInsert(h.params,h.deps);
  h.job.studioInsert = plan.marker;
  Object.assign(h.row,{status:'completed',output:plan.output,studioInsert:plan.shotBinding});
  delete h.row.failureCode;
  for (const row of h.job.shots.filter(row => row.status === 'prepared'))
    Object.assign(row,{status:'completed',output:{...h.job.shots[0].output,url:'https://v3b.fal.media/files/sibling.mp4'}});
  h.job.status = 'awaiting-assembly';
  h.seed(h.jobPath,h.job);
  return h;
}

test('leased assembly reads the actual packaged clip without a provider call and refuses changed bytes after review', async () => {
  const h = await assembledFixture(), siblingGets = [];
  const options = {adapter:{available:true,outputHosts:['v3b.fal.media']}, read:h.read,
    fetchImpl:async url => { siblingGets.push(url); return new Response(Buffer.alloc(1024),{headers:{'content-type':'video/mp4'}}); },
    reviewVisuals:async ({clips}) => {
      const clip = clips.find(row => row.shotId === h.row.id);
      assert.equal(clip.studioInsert,h.row.studioInsert);
      assert.equal(digest(await readFile(clip.path)),asset.sha256);
      await writeFile(clip.path,'different bytes after visual review'); return {passed:true};
    }, assemble:async () => assert.fail('unreviewed material cannot enter assembly'),
    putBlob:async () => assert.fail('unreviewed material cannot be published')};
  const input = {...h.params,stillOwned:async()=>true};
  await assert.rejects(createWorkerAssembly(options)(input),error => error.finishingReason === 'STORED_CHECKSUM_MISMATCH'
    || /reviewed studio insert changed/i.test(error.message));
  assert.deepEqual(siblingGets,h.job.shots.filter(row=>row!==h.row).map(row=>row.output.url));
  siblingGets.length=0;
  h.row.output.url = 'https://v3b.fal.media/files/forged.mp4';
  await assert.rejects(createWorkerAssembly(options)(input));
  delete h.row.output.url;
  delete h.job.studioInsert;
  await assert.rejects(createWorkerAssembly(options)(input));
  assert.equal(siblingGets.length,0);
  assert.equal(digest(await readPackagedStudioInsert()),asset.sha256);
});

test('real decoded pictures and ordinary review bind the exact alternate action, checksum, original refusal and all other cuts', {skip}, async () => {
  const h = await assembledFixture();
  const frames = [];
  for(const atMs of visualReviewSampleTimes(h.job,h.shot))
    frames.push({shotId:h.shot.id,atMs,dataUrl:await extractVisualFrame({path:assetPath,atMs,ffmpeg})});
  assert.equal(frames.length,9);
  await verifyStudioInsertMotion(frames);
  await assert.rejects(verifyStudioInsertMotion(frames.map(frame=>({...frame,dataUrl:frames[0].dataUrl}))));
  await assert.rejects(verifyStudioInsertMotion([...frames].reverse()));
  // Same decoded picture, distinct JPEG byte hashes.
  const reencoded = frames.map((frame,i)=>({...frame,dataUrl:'data:image/jpeg;base64,'+
    Buffer.concat([Buffer.from(frames[0].dataUrl.split(',')[1],'base64'),Buffer.of(i)]).toString('base64')}));
  await assert.rejects(verifyStudioInsertMotion(reencoded));
  const {job}=h, {email,id}=h.params;
  let calls=0;
  const review = createFilmVisualReviewService({...h.deps,key:'fixture',authorize:async()=>true,fetchImpl:async (_url,request)=>{
    calls++;
    const payload=JSON.parse(request.body), context=JSON.parse(payload.input[0].content[0].text);
    if(context.scene.visual===asset.visual) {
      assert.deepEqual(context.characters,[]);
      assert.ok(context.scene.originalDirectionSuperseded.includes('smooths'));
      assert.match(payload.instructions,/original performed gesture was replaced/i);
      assert.equal(payload.input[0].content.filter(item=>item.type==='input_image').length,9);
    }
    return Response.json({status:'completed',model:VISUAL_REVIEW_MODEL,output:[{content:[{type:'output_text',text:JSON.stringify(decision)}]}]});
  }});
  const proofs = [];
  for(const shot of job.manifest.shots) {
    const samples=shot.id===h.shot.id ? frames : visualReviewSampleTimes(job,shot).map(atMs=>({shotId:shot.id,atMs,dataUrl:frames[0].dataUrl}));
    proofs.push(await review({email,id,job,shotId:shot.id,frames:samples}));
  }
  const target=proofs.find(proof=>proof.shotId===h.shot.id);
  assert.equal(target.studioInsert.grantHash,h.row.studioInsert);
  assert.equal(target.studioInsert.sha256,asset.sha256);
  assert.equal(studioInsertReviewBinding(job,{id:'next',sceneIndex:h.shot.sceneIndex},h.shot).role,'preceding');
  assert.equal(studioInsertReviewBinding(job,{id:'new-scene',sceneIndex:h.shot.sceneIndex+1},h.shot),undefined);
  assert.deepEqual(await review({email,id,job,shotId:h.shot.id,frames}),target);
  assert.equal(calls,job.shots.length);
  const visualReview={version:1,manifestHash:job.manifestHash,passed:true,shots:proofs};
  const input={email,id,manifestHash:job.manifestHash,manifest:job.manifest,review:visualReview};
  await verifyFilmVisualReceipts(input,h.deps);
  const sha256=digest('final film fixture');
  const report={sha256,manifestHash:job.manifestHash,visualReview,audioReview:nativeSpeechReceipt(job.manifest,job.manifestHash,sha256)};
  assert.equal(verifiedPacedSpeechReceipt(report,job.manifest),false);
  report.audioReview.source='seedance-and-studio';
  assert.equal(verifiedPacedSpeechReceipt(report,job.manifest),true);
  delete target.studioInsert;
  assert.equal(verifiedPacedSpeechReceipt(report,job.manifest),false);
  await assert.rejects(verifyFilmVisualReceipts(input,h.deps));
  target.studioInsert=studioInsertReviewBinding(job,h.shot);
  h.seed(h.receiptPath,{...h.receipt,state:'completed'});
  await assert.rejects(verifyFilmVisualReceipts(input,h.deps));
});
