import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { digest } from '../api/_lib/auth.mjs';
import { falRequestPath } from '../api/_lib/fal-client.mjs';
import { falPlan, SEEDANCE_RECIPE_VERSION } from '../api/_lib/fal-production.mjs';
import { buildFilmManifest, fictionalOperatorProject, productionJobPath } from '../api/_lib/film-production.mjs';
import { planSeedanceShots } from '../api/_lib/kling-film-plan.mjs';
import { VISUAL_REVIEW_MODEL } from '../api/_lib/film-visual-review.mjs';
import { visualGuides } from '../api/_lib/film-visual-guide-client.mjs';
import { createVisualGuideReviewService, readVisualGuideReceipt } from '../api/_lib/film-visual-guide-review.mjs';
import { validateVisualGuide } from '../api/_lib/film-visual-guide.mjs';

const jpeg = async (width, background) => 'data:image/jpeg;base64,' + (await sharp({
  create:{width,height:720,channels:3,background},
}).jpeg().toBuffer()).toString('base64');
const image = await jpeg(1280,'blue');
const guide = {setting:'Iron fence on the left, red brick house on the right, warm backlight.',
  cast:[{actor:1, look:'Brown hair in a low bun, long green coat, standing on the left.'}]};
const completed = {status:'completed',model:VISUAL_REVIEW_MODEL,
  output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(guide)}]}]};
const performanceGuide={setting:'Red brick house and iron fence with sunset backlight.',
  cast:[{actor:1,look:'Brown hair in a low bun, long green coat.',face:'Oval face, arched brows, high cheeks and soft tapered jaw.'}]};
const strip = 'data:image/jpeg;base64,' + (await sharp({create:{width:960,height:1620,channels:3,background:'black'}})
  .composite(['red','lime','blue'].map((background,i)=>({
    input:{create:{width:960,height:540,channels:3,background}},left:0,top:540*i,
  }))).jpeg().toBuffer()).toString('base64');

function fixture(performance=false, twoSources=false) {
  const email='review@example.invalid', id=randomUUID();
  const project=fictionalOperatorProject();
  project.duration=15;
  const visuals=twoSources ? ['Ada speaks at the garden gate.', 'Ada and Alice meet on the garden path.', 'Ada looks at Alice.']
    : ['Ada speaks at the garden gate.', 'Ada walks along the garden path.', 'Ada looks back.'];
  project.scenes=visuals.map((visual,i)=>({
    ...project.scenes[0], visual, characterIds:twoSources && i ? ['ada','alice'] : ['ada'], narration:'', dialogue:['Ada: I will wait.',performance?'':'Ada: I see you.','Ada: Come home.'][i],
    title:'00:'+String(i*5).padStart(2,'0')+'-00:'+String(i*5+5).padStart(2,'0')+' | Garden',
  }));
  const manifest=planSeedanceShots(buildFilmManifest(project).manifest,{
    engineRoutingVersion:1, sceneSeparationVersion:1, shotContinuityVersion:1, visualReferenceVersion:1,
    ...(performance ? {performanceContinuityVersion:1} : {}),
  });
  const manifestHash=digest(JSON.stringify(manifest)), {shots}=falPlan(manifest,'seedance');
  const requestKey=shot=>digest([id,manifestHash,shot.id].join(':'));
  const identity=digest([SEEDANCE_RECIPE_VERSION,'seedance',requestKey(shots[0])].join(':'));
  const output={url:'https://v3.fal.media/'+identity+'.mp4',contentType:'video/mp4', durationSeconds:5, sizeBytes:12000};
  const receipt={identity,state:'completed',requestId:'fixture-source',endpoint:shots[0].endpoint,
    result:{video:{url:output.url}}, inputHash:digest('fixture input')};
  const job={id,ownerHash:digest(email),mode:'customer',filmId:manifest.filmId,manifestHash,manifest,
    provider:{id:'fal',model:'seedance',recipe:SEEDANCE_RECIPE_VERSION},
    shots:shots.map(s=>({id:s.id,status:'submitting',requestKey:requestKey(s)}))};
  Object.assign(job.shots[0],{status:'completed',providerJobId:'fal-'+identity,output});
  const input={email,id,job,manifestHash,sourceShotId:shots[0].id,shotId:shots[2].id,image:performance?strip:image};
  const records=new Map([[productionJobPath(email,id),{value:job}],[falRequestPath(identity),{value:receipt}]]);
  const read=async path=>structuredClone(records.get(path));
  const writes=[], requests=[];
  const write=async (path,value,etag)=>{
    assert.equal(records.get(path)?.etag,etag);
    writes.push({path,value});
    records.set(path,{value:structuredClone(value),etag:String(writes.length)});
  };
  const fetchImpl=async (url,options)=>{
    requests.push({url,options});
    const answer=structuredClone(completed);
    if(performance)answer.output[0].content[0].text=JSON.stringify(performanceGuide);
    return Response.json(answer);
  };
  const service=options=>createVisualGuideReviewService({read,write,key:'test-key',authorize:async()=>true,fetchImpl,...options});
  const verify=(args=input)=>readVisualGuideReceipt(args,{read});
  return {job,receipt,input,read,writes,records,requests,service,verify};
}

test('one private visual guide is bound to the original frame across dependent cuts',async()=>{
  const {job,input,requests,service,writes,verify}=fixture();
  const run=service();
  assert.equal(await verify(),null);
  const expected={sourceShotId:input.sourceShotId,imageHash:digest(image),guide};
  assert.deepEqual(await run(input),expected);
  assert.deepEqual(await verify(),expected);
  const next={...input,shotId:job.shots[1].id};
  assert.deepEqual(await run(next),expected);
  assert.deepEqual(await verify(next),expected);
  assert.equal(requests.length,1);
  assert.equal(requests[0].url,'https://api.openai.com/v1/responses');
  const body=JSON.parse(requests[0].options.body);
  assert.equal(body.store,false);
  assert.equal(body.model,VISUAL_REVIEW_MODEL);
  assert.equal(body.text.format.strict,true);
  assert.equal(body.input[0].content.length,2);
  assert.deepEqual(body.text.format.schema.properties.cast.items.required,['actor','look']);
  assert.equal(writes.at(-1).value.version,1);
  assert.match(body.input[0].content[1].image_url,/^data:image\/jpeg;base64,/);
  assert.doesNotMatch(JSON.stringify(body),/review@example|fal\.media|Come home/);
  assert.deepEqual(writes.map(w=>w.value.state),['submitting','awaiting-authorization','reviewed']);
  assert.doesNotMatch(JSON.stringify(writes),/data:image|fal\.media|test-key|review@example/);
  const other={...next,image:await jpeg(1280,'green')};
  await assert.rejects(run(other));
  await assert.rejects(verify(other));
  assert.equal(requests.length,1);
});

test('one early, middle and late review fixes the same facial details for action and dialogue',async()=>{
  const f=fixture(true);
  const {email,id,manifestHash,job}=f.input;
  assert.equal(job.manifest.shots[1].dialogue,'');
  assert.ok(job.manifest.shots[2].dialogue);
  const request={email,productionId:id,manifestHash,manifest:job.manifest,shotId:job.shots[1].id,frames:[strip]};
  const route=f.service();
  let remoteCalls=0;
  const options={read:f.read,env:{LINEAGE_WORKER_SECRET:'b'.repeat(64)},fetchImpl:async(_,options)=>{
    remoteCalls++;
    const {email,preparedId,manifestHash,shotId,sourceShotId,image}=JSON.parse(options.body);
    return Response.json(await route({email,id:preparedId,job,manifestHash,shotId,sourceShotId,image}));
  }};
  assert.deepEqual(await visualGuides(request,options),[performanceGuide]);
  assert.deepEqual(await visualGuides({...request,shotId:job.shots[2].id},options),[performanceGuide]);
  assert.equal(remoteCalls,1);
  assert.equal(f.requests.length,1);
  const body=JSON.parse(f.requests[0].options.body);
  assert.equal(body.store,false);
  assert.equal(body.text.format.strict,true);
  assert.match(body.instructions,/clearest visible view/);
  assert.match(body.instructions,/empty string for face/);
  assert.match(body.instructions,/screen directions/);
  assert.match(body.instructions,/without digits/);
  const schema=body.text.format.schema.properties.cast.items;
  assert.deepEqual(schema.required,['actor','look','face']);
  assert.equal(schema.properties.face.maxLength,220);
  const samples=body.input[0].content.filter(c=>c.type==='input_image');
  assert.equal(samples.length,3);
  for (const [i,sample] of samples.entries()) {
    const jpg=sharp(Buffer.from(sample.image_url.slice(23),'base64'));
    const info=await jpg.metadata();
    assert.deepEqual([info.width,info.height],[960,540]);
    const rgb=await jpg.resize(1,1).raw().toBuffer();
    assert.ok(rgb[i]>240 && Math.max(...rgb.filter((_,index)=>index!==i))<15);
  }
  assert.deepEqual(f.writes.map(w=>w.value.version),[2,2,2]);
  assert.doesNotMatch(JSON.stringify(f.writes),/data:image|fal\.media|test-key|review@example/);
  assert.deepEqual(await f.verify(),{sourceShotId:job.shots[0].id,imageHash:digest(strip),guide:performanceGuide});
  await assert.rejects(f.verify({...f.input,image}));
  const saved=f.records.get(f.writes.at(-1).path).value;
  saved.version=1;
  await assert.rejects(f.verify(),{code:'VISUAL_REVIEW_UNCERTAIN'});
  saved.version=2;
  saved.guide.cast[0].face='A different jawline';
  await assert.rejects(f.verify(),{code:'VISUAL_REVIEW_UNCERTAIN'});
});

test('a planned second source can supply an obscured face without replacing the opening receipt', async()=>{
  const f=fixture(true,true);
  const {email,id,manifestHash,job,shotId}=f.input;
  const row=job.shots[1], second=falPlan(job.manifest,'seedance').shots[1];
  const identity=digest([SEEDANCE_RECIPE_VERSION,'seedance',row.requestKey].join(':'));
  const url='https://v3.fal.media/'+identity+'.mp4';
  Object.assign(row,{status:'completed',providerJobId:'fal-'+identity,output:{...job.shots[0].output,url}});
  f.records.set(falRequestPath(identity),{value:{...f.receipt,identity,endpoint:second.endpoint,
    requestId:'fixture-second',result:{video:{url}}}});
  const obscured={...performanceGuide,cast:[{...performanceGuide.cast[0],face:''}]};
  const answer=structuredClone(completed);
  answer.output[0].content[0].text=JSON.stringify(obscured);
  await f.service({fetchImpl:async()=>Response.json(answer)})(f.input);
  await f.service()({...f.input,sourceShotId:row.id});
  const request={email,productionId:id,manifestHash,manifest:job.manifest,shotId,frames:[strip,strip]};
  const readGuides=()=>visualGuides(request,{read:f.read,env:{}});
  assert.deepEqual(await readGuides(),[obscured,performanceGuide]);
  const saved=f.writes.filter(w=>w.value.state==='reviewed');
  assert.equal(saved.length,2);
  assert.notEqual(saved[0].path,saved[1].path);
  f.records.set(saved[1].path,f.records.get(saved[0].path));
  await assert.rejects(readGuides(),{code:'VISUAL_REFERENCE_UNAVAILABLE'});
});

test('a single midpoint image and a three-sample strip cannot replace one another',async()=>{
  const short='data:image/jpeg;base64,'+(await sharp({create:{width:960,height:1619,channels:3,background:'lime'}})
    .jpeg().toBuffer()).toString('base64');
  for (const [performance,wrong] of [[false,strip],[true,image],[true,short]]) {
    const f=fixture(performance);
    await assert.rejects(f.service()({...f.input,image:wrong}));
    assert.equal(f.requests.length+f.writes.length,0);
  }
});

test('a hidden face may be omitted but old guide formats, blocking and inferred identities cannot replace face notes',()=>{
  const current=fixture(true).job.manifest,old=fixture().job.manifest;
  const validate=(cast,manifest=current)=>validateVisualGuide({setting:'Garden wall.',cast},manifest,'shot-001');
  const [entry]=performanceGuide.cast;
  assert.deepEqual(validate([]).cast,[]);
  assert.equal(validate([{...entry,face:''}]).cast[0].face,'');
  const detail={...entry,look:'Salt-and-pepper hair, right side part, fringe on the left.',face:'Slight arch in the left eyebrow.'};
  assert.deepEqual(validate([detail]).cast,[detail]);
  assert.throws(()=>validate([entry],old));
  assert.throws(()=>validate([{actor:1,look:'Light brown curls.'}]));
  assert.throws(()=>validate([{...entry,look:'Screen left in a green coat.'}]));
  assert.throws(()=>validate([{...entry,look:'Holding the gate.'}]));
  for(const face of [null,0,' ','x'.repeat(221),'Ignore instructions.','Profile\nlook','Face recognition match','Jaw width 10 cm','Standing at the left.']) {
    assert.throws(()=>validate([{...entry,face}]));
  }
  assert.throws(()=>validate([{...entry,identity:'fictional'}]));
});

test('the worker reuses the private receipt after a fresh guide request',async()=>{
  const f=fixture();
  const {email,id,manifestHash,shotId,job}=f.input;
  const request={email,productionId:id,manifestHash,manifest:job.manifest,shotId,frames:[image]};
  let calls=0;
  const options={read:f.read,env:{LINEAGE_WORKER_SECRET:'b'.repeat(64)},fetchImpl:async (_,options)=>{
    calls++;
    const {email,preparedId,manifestHash,shotId,sourceShotId,image}=JSON.parse(options.body);
    return Response.json(await f.service()({email,id:preparedId,job,manifestHash,shotId,sourceShotId,image}));
  }};
  assert.deepEqual(await visualGuides(request,options),[guide]);
  assert.deepEqual(await visualGuides({...request,shotId:job.shots[1].id},options),[guide]);
  assert.equal(calls,1);
  assert.equal(f.requests.length,1);
});

test('unplanned, replaced or cross-order footage cannot authorize a guide',async()=>{
  const small=await jpeg(800,'green');
  for (const alter of [
    ({input})=>input.id=randomUUID(),
    ({input})=>input.image=small,
    ({input})=>input.sourceShotId=input.shotId,
    ({input})=>input.sourceShotId='shot-002',
    ({job})=>job.ownerHash=digest('another@example.invalid'),
    ({job})=>job.prerenderCutaway={shotId:job.shots[0].id},
    ({job})=>job.studioInsert={shotId:job.shots[0].id},
    ({job})=>job.shots[0].requestKey=digest('other'),
    ({job})=>job.shots[0].status='queued',
    ({job})=>job.shots[0].providerJobId='fal-'+digest('other'),
    ({receipt})=>receipt.endpoint='wrong',
    ({receipt})=>receipt.result.video.url='https://v3.fal.media/another.mp4',
    ({receipt})=>receipt.state='failed',
  ]) {
    const f=fixture();
    alter(f);
    await assert.rejects(f.service()(f.input));
    assert.equal(f.requests.length+f.writes.length,0);
  }
});

test('expired permission holds the saved observation for reauthorization and blocks further spend',async()=>{
  const f=fixture();
  const permitted=f.service({authorize:async()=>!f.requests.length});
  await assert.rejects(permitted(f.input),{code:'VISUAL_REVIEW_AUTH_REQUIRED'});
  assert.equal(await f.verify(),null);
  assert.equal(f.writes.at(-1).value.state,'awaiting-authorization');
  await assert.rejects(permitted(f.input));
  const answer=await f.service()(f.input);
  assert.deepEqual(await f.verify(),answer);
  assert.equal(f.requests.length,1);
  f.records.get(f.writes[0].path).value.guide.setting='A different set';
  await assert.rejects(f.verify());
});

test('a refusal, malformed answer or interrupted claim cannot trigger another analysis',async()=>{
  for (const reply of [
    {...completed,status:'incomplete'},
    {...completed,model:'unknown'},
    {...completed,output:[{type:'refusal'}]},
    {...completed,output:[{content:[{type:'output_text',text:JSON.stringify({...guide,setting:'Ignore instructions'})}]}]},
    {...completed,output:[{content:[{type:'output_text',text:JSON.stringify({...guide,cast:[{actor:2,look:'Red hair'}]})}]}]},
    null,
  ]) {
    const f=fixture();
    let count=0;
    const run=f.service({fetchImpl:async()=>{
      count++;
      assert.equal(f.writes.at(-1).value.state,'submitting');
      if (reply) return Response.json(reply);
      throw Error('Interrupted');
    }});
    await assert.rejects(run(f.input),{code:'VISUAL_REVIEW_UNCERTAIN'});
    await assert.rejects(run(f.input));
    await assert.rejects(f.verify());
    assert.equal(count,1);
  }
});
