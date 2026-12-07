import test from 'node:test';
import assert from 'node:assert/strict';
import {speechEdit,reviewFilmSpeech} from '../scripts/review-film-speech.mjs';
import {productionProgressSnapshot} from '../api/_lib/production-progress.mjs';
import {localVideoHandler,aiVideoHandler} from '../api/_lib/local-video-handler.mjs';
import {createFalProductionAdapter, SEEDANCE_RECIPE_VERSION} from '../api/_lib/fal-production.mjs';
import {planSeedanceShots} from '../api/_lib/kling-film-plan.mjs';
import {testSeedanceQualification} from './fixtures/seedance-qualification.mjs';
import {buildFilmManifest,fictionalOperatorProject} from '../api/_lib/film-production.mjs';

test('speech verification rejects missing, changed and truncated narration; trims only trailing extra speech',()=>{
 const shot={narration:'They returned home.',dialogue:'',targetDurationMs:5000};
 const words=[{word:'They',start:.1,end:.4},{word:'returned',start:.5,end:1},{word:'home.',start:1.1,end:1.5}];
 assert.equal(speechEdit(shot,{duration:5,words}),null);
 const edit=speechEdit(shot,{duration:5,words:[...words,{word:'extra',start:2,end:2.4}]});
 assert.equal(edit.removedExtraSpeech,true);assert.ok(edit.cut<2&&edit.fadeStart>1.5);
 for(const transcript of [{duration:4,words},{duration:5,words:words.slice(1)},
  {duration:5,words:words.map((w,i)=>i===1?{...w,word:'never'}:w)},
  {duration:5,words:[...words.slice(0,2),{...words[2],end:5}]},
  {duration:5,words:[...words,{word:'extra',start:1.55,end:2}]}])
  assert.throws(()=>speechEdit(shot,transcript),{code:'FILM_SPEECH_REVIEW_REQUIRED'});
});

test('a local context-silence pass can recover a boundary word without relaxing exact speech verification',async()=>{
 const shot={id:'one',narration:'They tend the garden together.',dialogue:'',targetDurationMs:5000};
 const words=shot.narration.split(' ').map((word,i)=>({word,start:i*.3,end:(i+1)*.3}));
 const contexts=[];
 const report=await reviewFilmSpeech({manifest:{shots:[shot]},clips:[{shotId:'one',path:'synthetic.mp4'}],transcribe:async(path,{contextSilence})=>{contexts.push(contextSilence);return {duration:5,words:contextSilence?words:words.slice(1)};}});
 assert.deepEqual(contexts,[false,true]);assert.equal(report.passed,true);assert.equal(report.shots[0].contextSilence,true);
 await assert.rejects(reviewFilmSpeech({manifest:{shots:[shot]},clips:[{shotId:'one',path:'synthetic.mp4'}],transcribe:async()=>({duration:5,words:words.slice(1)})}),{code:'FILM_SPEECH_REVIEW_REQUIRED'});
});

test('new realistic films receive an explicitly initial estimate that cannot drift or pretend completion',()=>{
 const now=Date.parse('2026-10-19T00:00:00Z'),at=new Date(now).toISOString();
 const job={provider:{id:'fal',model:'wan'},status:'processing',productionStartedAt:at,lastCheckedAt:at,
  manifest:{shots:[{id:'one',targetDurationMs:30000,characterIds:['person']}]},shots:[{id:'one',status:'processing',submittedAt:at}]};
 const first=productionProgressSnapshot({job,now});assert.equal(first.estimate.source,'initial');assert.equal(first.estimate.sampleCount,0);
 const next=productionProgressSnapshot({job:{...job,lastCheckedAt:new Date(now+60000).toISOString()},now:now+60000});
 assert.equal(first.estimate.latestAt,next.estimate.latestAt);assert.ok(next.percent>first.percent&&next.percent<90);
 const delayed=productionProgressSnapshot({job:{...job,lastCheckedAt:new Date(now+3600000).toISOString()},now:now+3600000});
 assert.equal(delayed.estimate,null);assert.equal(delayed.timing,'delayed');assert.ok(delayed.percent<90);
});

test('retired public video handlers cannot submit with any previously configured key',async()=>{
 for(const handler of [localVideoHandler,aiVideoHandler])for(const query of ['local=1','local=ltx&worker=1']){
  let status,body;await handler({method:'POST',url:`/api/studio?${query}`,headers:{host:'lineagetheater.com'},body:{action:'poll'}},
   {setHeader(){},set statusCode(v){status=v},end(v){body=JSON.parse(v)}});
  assert.equal(status,410);assert.match(body.message,/retired/);
 }
});

test('checkout cannot obtain a quote with missing, stale, wrong-model or future worker health',async()=>{
 const now=Date.parse('2026-10-19T03:00:00Z'),manifest=planSeedanceShots(buildFilmManifest(fictionalOperatorProject()).manifest);
 const good={version:1,ready:true,model:'seedance',recipe:SEEDANCE_RECIPE_VERSION,deliveryChecksVersion:1,visualChecksVersion:1,
   referencePhotoVersion:1,pacedSpeechVersion:1,stagingVersion:1,cutGroundingVersion:2,trailerVersion:1,trailerScoreVersion:1,checkedAt:new Date(now).toISOString()};
 let pricingCalls=0;
 const validation = health => createFalProductionAdapter({key:'synthetic',qualification:testSeedanceQualification(),
   requireWorker:true,now:()=>now,read:async()=>({value:health}),pricing:async()=>{
     pricingCalls++; return {videoMicroUsdPerSecond:1200000,referenceMicroUsd:0,expiresAt:new Date(now+60000).toISOString()};
   }}).validateManifest(manifest);
 for(const health of [null,{...good,ready:false},{...good,model:'kling'},{...good,recipe:'retired'},{...good,checkedAt:new Date(now-181000).toISOString()},
   {...good,checkedAt:new Date(now+1).toISOString()},{...good,pacedSpeechVersion:undefined},{...good,pacedSpeechVersion:2},
   {...good,stagingVersion:undefined},{...good,stagingVersion:2},{...good,cutGroundingVersion:undefined},{...good,cutGroundingVersion:3}]) await assert.rejects(validation(health));
 assert.equal(pricingCalls,0);
 assert.equal((await validation(good)).ready,true);
 assert.equal(pricingCalls,1);
});
