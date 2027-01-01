import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { verifyPacedFilmSoundtrack } from '../scripts/paced-film-speech.mjs';
import { verifiedPacedSpeechReceipt } from '../api/_lib/paced-speech-receipt.mjs';
import { STUDIO_INSERT_ASSET } from '../api/_lib/studio-insert-asset.mjs';
import { makeDialoguePerformance, measureRetainedDialogue, selectStagedRepairs } from '../scripts/dialogue-performance.mjs';
import { verifyFilmMedia } from '../scripts/assemble-film.mjs';
import { synthesizePacedSoundtrack } from '../scripts/rebuild-film-soundtrack.mjs';
import { standardFilmVoices } from '../scripts/automatic-film-soundtrack.mjs';

const hash = value => createHash('sha256').update(value).digest('hex'), jhash = value => hash(JSON.stringify(value));
const execute = promisify(execFile), ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const manifest = {version:1,targetDurationSeconds:15,productionPlan:{provider:'seedance',pacingVersion:1,stagingVersion:1},
  screenplay:{characters:[{id:'alex',name:'Alex',description:'A man tending a vegetable garden.'}]},sound:{musicRequested:false},shots:[
    {id:'opening',startMs:0,targetDurationMs:5000,characterIds:['alex'],narration:'',dialogue:'Alex: Look at the sky.',
      staging:{speechMode:'on-camera',speakerIds:['alex']}},
    {id:'garden',startMs:5000,targetDurationMs:5000,characterIds:[],narration:'The garden is green.',dialogue:'',
      staging:{speechMode:'narration',speakerIds:[]}},
    {id:'end',startMs:10000,targetDurationMs:5000,characterIds:[],narration:'',dialogue:'',staging:{speechMode:'none',speakerIds:[]}}]};
const manifestHash=jhash(manifest), idHash=hash('reviewed frames');
const picture=(shot,index,version=manifestHash)=>({shotId:shot.id,passed:true,manifestHash:version,bindingHash:idHash,...(index===0 ? {performance:{
  version:1,picture:'visible-speaker',bindingHash:idHash,speakers:[{id:'alex',fromMs:750,toMs:1250}]}}:{})});
const visuals={passed:true,manifestHash,shots:manifest.shots.map((s,i)=>picture(s,i))};
const words='Look at the sky.'.split(' ').map((word,i)=>({word,fromMs:250+i*220,toMs:460+i*220}));
const cuts=manifest.shots.map(s=>({shotId:s.id,wordsSha256:hash('correct'),recognizedSha256:hash('correct')}));

test('native visible performance binds the named speaker, actual speech interval and saved visual proof', async t=>{
  const work=await mkdtemp(join(tmpdir(),'dialogue-timing-'));t.after(()=>rm(work,{recursive:true,force:true}));
  const bytes=Buffer.from('synthetic timing fixture MP4'),outputPath=join(work,'film.mp4');await writeFile(outputPath,bytes);
  const report={manifestHash,sha256:hash(bytes),sizeBytes:bytes.length};
  const result=await verifyPacedFilmSoundtrack({manifest,manifestHash,work,outputPath,report,stillOwned:async()=>true,visualReview:visuals},
    {transcribe:async()=>[{text:'Look at the sky.',words},'The garden is green.',null],build:()=>assert.fail()});
  const checked=result.audioReview.cuts[0].performance;assert.equal(checked.source,'native-pair');
  assert.equal(checked.timing,'sampled-articulation-overlaps-speech');assert.equal(checked.speakerWindows[0].id,'alex');
  assert.equal(verifiedPacedSpeechReceipt(result,manifest),true);
  const altered=structuredClone(result);altered.visualReview.shots[0].bindingHash=hash('other frames');
  assert.equal(verifiedPacedSpeechReceipt(altered,manifest),false);
  const late=words.map(w=>({...w,fromMs:w.fromMs+2400,toMs:w.toMs+2400}));
  assert.throws(()=>makeDialoguePerformance({manifest,manifestHash,index:0,visualReview:visuals,source:'native-pair',timed:late}));
  const wrong=structuredClone(visuals);wrong.shots[0].performance.speakers[0].id='a different speaker';
  assert.throws(()=>makeDialoguePerformance({manifest,manifestHash,index:0,visualReview:wrong,source:'native-pair',timed:words}));
});

test('native speech sources are bound to the approved routing version and reviewed studio insert',async t=>{
  const work=await mkdtemp(join(tmpdir(),'dialogue-routing-'));t.after(()=>rm(work,{recursive:true,force:true}));
  const bytes=Buffer.from('synthetic routed audio fixture'),outputPath=join(work,'film.mp4');await writeFile(outputPath,bytes);
  const checks={transcribe:async()=>[{text:'Look at the sky.',words},'The garden is green.',null],build:()=>assert.fail()};
  const cases=[
    {source:'seedance-native'}, {source:'seedance-and-studio',insert:true},
    {source:'routed-native',routed:true}, {source:'routed-and-studio',routed:true,insert:true}
  ];
  for(const {source,routed,insert} of cases){
    const plan=structuredClone(manifest);
    if(routed) plan.productionPlan.engineRoutingVersion=1;
    const mh=jhash(plan),visualReview={passed:true,manifestHash:mh,shots:plan.shots.map((s,i)=>picture(s,i,mh))};
    if(insert) visualReview.shots[2].studioInsert={role:'current',shotId:'end',assetId:STUDIO_INSERT_ASSET.id,
      sha256:STUDIO_INSERT_ASSET.sha256,grantHash:hash('insert approval')};
    const report={manifestHash:mh,sha256:hash(bytes),sizeBytes:bytes.length,audioReview:{source}};
    const args={manifest:plan,manifestHash:mh,work,outputPath,report,stillOwned:async()=>true,visualReview};
    const result=await verifyPacedFilmSoundtrack(args,checks);
    assert.equal(result.audioReview.source,source);
    assert.equal(result.audioReview.cuts[0].performance.source,'native-pair');
    for(const {source:candidate} of cases){
      const audioReview={...result.audioReview,source:candidate};
      assert.equal(verifiedPacedSpeechReceipt({...result,audioReview},plan),candidate===source);
    }
    report.audioReview.source=routed ? 'seedance-native' : 'routed-native';
    await assert.rejects(verifyPacedFilmSoundtrack(args,checks));
    if(insert){
      visualReview.shots[2].studioInsert.sha256=hash('wrong insert');
      assert.equal(verifiedPacedSpeechReceipt(result,plan),false);
    }
  }
});

test('a genuine offscreen cut can be voiced locally while a visible or unverified mouth cannot',()=>{
  const bad=structuredClone(cuts);bad[0].recognizedSha256=hash('a missing line');
  assert.throws(()=>selectStagedRepairs(manifest,manifestHash,bad,visuals));
  for(const view of ['unverified','offscreen']) {
    const v=structuredClone(visuals);Object.assign(v.shots[0].performance,{picture:view,speakers:[]});
    if(view==='unverified') {
      assert.throws(()=>selectStagedRepairs(manifest,manifestHash,bad,v));
      assert.equal(makeDialoguePerformance({manifest,manifestHash,index:0,visualReview:v,source:'native-pair'}).timing,'native-timing-unassessed');
    } else {
      assert.deepEqual([...selectStagedRepairs(manifest,manifestHash,bad,v)],['opening']);
      assert.equal(makeDialoguePerformance({manifest,manifestHash,index:0,visualReview:v,source:'offscreen-local'}).timing,'offscreen');
    }
  }
  const m=structuredClone(manifest);Object.assign(m.shots[1],{characterIds:['alex'],narration:'',dialogue:'Alex: It looks like rain.',
    staging:{speechMode:'off-camera',speakerIds:['alex']}});
  const mh=jhash(m),v={passed:true,manifestHash:mh,shots:m.shots.map((s,i)=>picture(s,i,mh))};
  v.shots[1].performance={version:1,bindingHash:idHash,picture:'offscreen',speakers:[]};
  const mismatch=structuredClone(cuts);mismatch[1].recognizedSha256=hash('wrong second line');
  assert.throws(()=>selectStagedRepairs(m,mh,mismatch,v),'a character retains the native voice of a visible sibling');
});

test('the final offscreen replacement binds the same visual receipt through the publish check',async t=>{
  const work=await mkdtemp(join(tmpdir(),'dialogue-offscreen-'));t.after(()=>rm(work,{recursive:true,force:true}));
  const original=Buffer.from('synthetic pre-repair cut'), repaired=Buffer.from('synthetic post-repair cut');
  const outputPath=join(work,'film.mp4'), replacement=join(work,'repaired.mp4');
  await writeFile(outputPath,original);await writeFile(replacement,repaired);
  const report={manifestHash,sha256:hash(original),sizeBytes:original.length,width:320,height:180,frameRate:24};
  const visualReview=structuredClone(visuals);
  Object.assign(visualReview.shots[0].performance,{picture:'offscreen',speakers:[]});
  const result=await verifyPacedFilmSoundtrack({manifest,manifestHash,work,outputPath,report,stillOwned:async()=>true,visualReview},{
    transcribe:async path=>[path===replacement?{text:'Look at the sky.',words}:null,'The garden is green.',null],
    build:async ({repairShots})=>{assert.deepEqual([...repairShots],['opening']);return {path:replacement,repair:{attempts:1,
      provenanceSha256:hash('mix'),voiceAssignmentsSha256:hash('cast'),videoStreamSha256:hash('original video')}};},
    inspect:async()=>({...report,sha256:hash(repaired),sizeBytes:repaired.length})});
  assert.equal(verifiedPacedSpeechReceipt(result,manifest),true);
  assert.equal(result.audioReview.cuts[0].performance.source,'offscreen-local');
  const stagedCasting=structuredClone(result);
  Object.assign(stagedCasting.audioReview.repair,{casting:'screenplay-role-stock-voices-v1',ageLikeness:'unassessed'});
  assert.equal(verifiedPacedSpeechReceipt(stagedCasting,manifest),true);
  stagedCasting.audioReview.repair.ageLikeness='verified';
  assert.equal(verifiedPacedSpeechReceipt(stagedCasting,manifest),false);
  assert.equal(result.audioReview.cuts[0].performance.bindingHash,idHash);
  assert.equal(verifiedPacedSpeechReceipt({...result,visualReview:visuals},manifest),false);
});

test('staged dialogue preserves the native speaker timeline across a genuine local sibling repair and rejects delayed AAC',
  {skip:process.env.LINEAGE_TEST_PACED_SPEECH!=='1',timeout:10*60_000}, async t=>{
  const work=await mkdtemp(join(tmpdir(),'lineage-real-dialogue-')); t.after(()=>rm(work,{recursive:true,force:true}));
  const directory=join(work,'actor');await mkdir(directory);
  const voices=standardFilmVoices(manifest,manifestHash,{stable:true});
  const original=await synthesizePacedSoundtrack({manifest,manifestHash,voices,directory,ffmpeg,repairShots:new Set(['opening'])});
  const outputPath=join(work,'film.mp4'),baseline=join(work,'baseline.mp4');
  await execute(ffmpeg,['-v','error','-f','lavfi','-i','color=c=blue:s=320x180:r=24:d=15','-i',join(directory,original.provenance.scenes[0].mix.file),
    '-filter_complex','[1:a]apad=whole_len=720000[a]','-map','0:v:0','-map','[a]','-t','15','-ar','48000','-c:v','libx264','-c:a','aac','-b:a','320k',outputPath]);
  await execute(ffmpeg,['-v','error','-i',outputPath,'-map','0','-c','copy',baseline]);
  const report=await verifyFilmMedia({manifest,manifestHash,path:outputPath,ffmpeg});
  const result=await verifyPacedFilmSoundtrack({manifest,manifestHash,report,outputPath,work,ffmpeg,stillOwned:async()=>true,visualReview:visuals});
  assert.equal(result.audioReview.source,'local-authored');assert.equal(verifiedPacedSpeechReceipt(result,manifest),true);
  const perf=result.audioReview.cuts[0].performance;
  assert.equal(perf.source,'retained-native');assert.equal(perf.timing,'sampled-articulation-overlaps-speech');
  assert.ok(perf.measurement.correlationMilli>=980);assert.ok(perf.measurement.minCorrelationMilli>=930);
  const shifted=join(work,'delayed.mp4');
  await execute(ffmpeg,['-v','error','-i',baseline,'-map','0:v','-map','0:a','-c:v','copy','-af','adelay=220:all=1,atrim=duration=15',
    '-c:a','aac','-b:a','320k',shifted]);
  await assert.rejects(measureRetainedDialogue(baseline,shifted,manifest.shots[0],ffmpeg));
});
