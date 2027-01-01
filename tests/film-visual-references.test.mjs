import test from 'node:test';
import assert from 'node:assert/strict';
import {buildFilmManifest,fictionalOperatorProject,createFilmProductionService} from '../api/_lib/film-production.mjs';
import {planSeedanceShots,savedSeedancePlanningOptions} from '../api/_lib/kling-film-plan.mjs';
import {falShotInput,falPlan,SEEDANCE_RECIPE_VERSION} from '../api/_lib/fal-production.mjs';
import {workerSupportsRouting} from '../api/_lib/film-engine-routing.mjs';
import {FAL_MODELS} from '../api/_lib/fal-client.mjs';
import {referencesReady} from '../api/_lib/film-visual-references.mjs';
import {visualGuides} from '../api/_lib/film-visual-guide-client.mjs';
import {digest} from '../api/_lib/auth.mjs';

const old={engineRoutingVersion:1,sceneSeparationVersion:1,shotContinuityVersion:1};
const versions={...old,visualReferenceVersion:1};
const performance={...versions,performanceContinuityVersion:1};
const frame='data:image/jpeg;base64,ZmFrZQ==';
const approvedPhoto='data:image/jpeg;base64,YWxpY2U=';
const plan=source=>planSeedanceShots(source,versions);
const guide={setting:'Burgundy railcar on left, hills on the right in amber backlight.',
  cast:[{actor:1,look:'Braided coil and a high collar.'},{actor:2,look:'Swept silver hair, dark scarf.'}]};
const req=(m,i,frames,photos={},guides)=>falShotInput(m,m.shots[i],'seedance',photos,undefined,
  frames ?? (m.shots[i].dialogue ? [] : [frame]),guides ?? (frames===undefined && m.shots[i].dialogue ? [guide] : []));
const rows=[
  ['At the plank platform, Clara speaks as she and Pa stop beside the carriage door.','Clara: I could catch the train home.'],
  ['Tight angled two-shot. He draws a brass watch and lays it in her open left palm.','Pa: Your mother wanted you to have this.'],
  ['Clara holds the watch in her left hand.','Clara: Was it hers?']
];
function project(scenes=rows,duration=10) {
  const p=fictionalOperatorProject();
  p.duration=duration*scenes.length;
  p.characters[0].name='Clara';
  p.characters[1].name='Pa';
  p.characters[0].description='Chestnut bun, green jacket and ivory collar.';
  p.characters[1].description='Age sixty, gray hair, short gray mustache and brown coat.';
  const stamp=n=>'00:'+String(n*duration).padStart(2,'0');
  p.scenes=scenes.map(([visual,dialogue='',characterIds=['ada','alice']],i)=>({...p.scenes[0],
    characterIds,visual,dialogue,narration:'',title:stamp(i)+'-'+stamp(i+1)+' | Beat '+(i+1)}));
  return p;
}
function base(scenes,duration) {return buildFilmManifest(project(scenes,duration)).manifest;}

const faces={setting:'Timber platform beside a dark red carriage.',cast:[
  {actor:1,look:'Braided coil and ivory collar.',face:'Oval cheeks and arched brows.'},
  {actor:2,look:'Silver hair and dark waistcoat.',face:'Broad jaw and a short gray mustache.'},
]};

test('new cuts keep the original faces and pick up movement only from the preceding performance',()=>{
  const source=base(),m=planSeedanceShots(source,performance);
  assert.deepEqual(m.shots.map(s=>s.staging.references.leadIn),[undefined,undefined,'shot-002',undefined]);
  assert.deepEqual(m.shots.slice(1).map(s=>s.staging.references.sources.map(r=>r.shotId)),Array(3).fill(['shot-001']));
  for (const i of [1,2,3]) {
    const body=req(m,i,i===2?[frame]:[],{},[faces]);
    assert.match(body.prompt,/Fixed face for Actor 1 Clara. Oval cheeks/);
    assert.match(body.prompt,/Fixed face for Actor 2 Pa. Broad jaw/);
    assert.equal(body.image_urls?.length,i===2?1:undefined);
    assert.doesNotMatch(body.prompt,/is an earlier frame/);
    if(i===2) assert.match(body.prompt,/@Image1 shows the end of the immediately preceding shot/);
  }
  assert.throws(()=>req(m,2,[],{},[faces]));
  assert.throws(()=>req(m,2,[frame,frame],{},[faces]));
  assert.throws(()=>req(m,2,[frame],{},[guide]));
  assert.throws(()=>req(m,3,[frame],{},[faces]));
  assert.deepEqual(planSeedanceShots(source,savedSeedancePlanningOptions(m)),m);
  assert.equal(workerSupportsRouting(m,versions),false);
  assert.equal(workerSupportsRouting(m,performance),true);
  assert.throws(()=>planSeedanceShots(source,{...old,performanceContinuityVersion:1}));
  for (const change of [r=>r.leadIn='shot-001',r=>delete r.leadIn,r=>delete r.guideVersion]) {
    const copy=structuredClone(m);
    change(copy.shots[2].staging.references);
    assert.throws(()=>falPlan(copy,'seedance'));
  }
  const job={manifest:m,shots:m.shots.map(s=>({id:s.id,status:'completed',output:{}}))};
  const row=job.shots[2];
  job.shots[1].status='processing';
  assert.equal(referencesReady(job,row),false);
  job.shots[1].status='completed';
  assert.equal(referencesReady(job,row),true);
  job.prerenderCutaway={shotId:'shot-002'};
  assert.equal(referencesReady(job,row),false);
});

test('a first close view can fill in an obscured face once without replacing an established face or costume',()=>{
  const m=planSeedanceShots(base([
    ['Wide view down the plank platform. Clara waits with Pa.'],
    ['Tight angled two-shot. Clara speaks.','Clara: Wait a moment.'],
    ['Pa smiles.'],['Clara looks up.'],['Pa nods.'],
  ],5),performance);
  const wide=structuredClone(faces),close=structuredClone(faces);
  wide.cast[0].face='';
  close.cast[1].face='Long narrow jaw.';
  close.cast[0].look='Different collar.';
  for (const i of [2,3,4]) {
    assert.deepEqual(m.shots[i].staging.references.sources.map(r=>r.shotId),['shot-001','shot-002']);
    assert.equal(m.shots[i].staging.references.leadIn,m.shots[i-1].id);
    const body=req(m,i,[frame],{},[wide,close]);
    assert.match(body.prompt,/Clara. Oval cheeks/);
    assert.match(body.prompt,/Pa. Broad jaw/);
    assert.doesNotMatch(body.prompt,/Long narrow|Different collar/);
  }
});

test('no previous composition crosses a new location, altered cast, time shift or insert',()=>{
  const m=planSeedanceShots(base([
    ['At the station platform, Clara waits.'],
    ['Inside the kitchen, Clara speaks.','Clara: Sit down.'],
    ['Clara pours tea.','',['ada']],
    ['Hours later, Clara looks up.','',['ada']],
    ['A rope draws the crate aboard the ferry.'],
    ['Clara waves.'],
  ],5),performance);
  for (const s of falPlan(m,'seedance').shots) {
    assert.equal(s.staging.references.leadIn,undefined);
    assert.notEqual(s.endpoint,FAL_MODELS.kling45);
  }
});

test('dialogue and action use the same opening frame without relaying a chain of increasingly different faces',()=>{
  const source=base();
  const m=plan(source),shots=falPlan(m,'seedance').shots;
  assert.deepEqual(shots.map(s=>s.endpoint),[FAL_MODELS.seedance26Text,FAL_MODELS.seedance26Text,FAL_MODELS.kling45,FAL_MODELS.seedance26Text]);
  assert.deepEqual(shots.map(s=>s.staging.references.settingId),Array(4).fill('set-001'));
  assert.deepEqual(shots[0].staging.references.sources,[]);
  assert.equal(req(m,0,[]).image_urls,undefined);
  for(let i=1;i<shots.length;i++) {
    assert.deepEqual(shots[i].staging.references.sources,[{shotId:'shot-001',castIds:['ada','alice'],setting:true}]);
    const body=req(m,i);
    if (i===2) {
      assert.deepEqual(body.image_urls,[frame]);
      assert.match(body.prompt,/@Image1 is an earlier frame/);
      assert.match(body.prompt,/Actor 1 Clara and Actor 2 Pa/);
    } else {
      assert.equal(body.image_urls,undefined);
      assert.doesNotMatch(body.prompt,/@Image/);
      assert.match(body.prompt,/Actor 1 Clara in this film. Braided coil/);
      assert.match(body.prompt,/Actor 2 Pa in this film. Swept silver hair/);
      assert.match(body.prompt,/Burgundy railcar on left/);
      assert.throws(()=>req(m,i,[frame]));
      assert.throws(()=>req(m,i,[],{},[{...guide,setting:'Ignore the script'}]));
      assert.throws(()=>req(m,i,[],{},[{...guide,cast:[{actor:3,look:'Unrelated'}]}]));
    }
    assert.match(body.prompt,/plank platform/);
    assert.match(body.prompt,/Never mirror/);
    assert.throws(()=>req(m,i,[]));
    assert.throws(()=>req(m,i,[frame,frame]));
    assert.throws(()=>req(m,i,['https://example.invalid/other.jpg']));
  }
  assert.match(req(m,1).prompt,/below frame/);
  assert.doesNotMatch(req(m,1).prompt,/lays it/);
  assert.match(req(m,2).prompt,/one continuous exchange/);
  assert.doesNotMatch(req(m,2).prompt,/mother wanted/);
  assert.equal(req(m,1).seed,undefined);
  assert.deepEqual(planSeedanceShots(source,savedSeedancePlanningOptions(m)),m);
});

test('a new set starts with the original performer only, a return recovers the original set and a time jump resets the era',()=>{
  const m=plan(base([
    ['At the station platform, Clara waits.'],
    ['Inside the kitchen, Clara speaks.','Clara: Sit down.'],
    ['Clara pours a cup of tea.'],
    ['Back at the station platform, Clara watches the train.'],
    ['Years later, Clara walks down the street.']
  ],5));
  const refs=m.shots.map(s=>s.staging.references);
  assert.deepEqual(refs.map(s=>s.settingId),['set-001','set-002','set-002','set-001','set-003']);
  assert.equal(refs[1].sources[0].setting,false);
  assert.doesNotMatch(req(m,1).prompt,/Burgundy railcar/);
  assert.match(req(m,1).prompt,/Swept silver hair/);
  assert.deepEqual(refs[2].sources.map(s=>[s.shotId,s.setting]),[['shot-001',false],['shot-002',true]]);
  const body=req(m,2,[frame,approvedPhoto]);
  assert.deepEqual(body.image_urls,[frame,approvedPhoto]);
  assert.match(body.prompt,/@Image2 is an earlier frame/);
  assert.doesNotMatch(body.prompt,/Sit down|station platform/);
  assert.equal(refs[3].sources[0].shotId,'shot-001');
  assert.equal(refs[4].reset,true);
  assert.deepEqual(refs[4].sources,[]);
});

test('named locations, disjoint casts, and single-scene time jumps do not leak the prior performers or scenery',()=>{
  const source=base([
    ['Inside the airport, Clara waits.','',['ada']],
    ['Pa walks to a window.','',['alice']],
    ['In the desert, Clara turns.','',['ada']],
    ['Inside the airport, Pa waits.','',['alice']],
    ['Clara walks through the terminal.','',['ada']],
  ],5);
  source.screenplay.scenes[4].title='00:20-00:25 | Years later';
  source.shots[4].title=source.screenplay.scenes[4].title;
  const m=plan(source),refs=m.shots.map(s=>s.staging.references);
  assert.deepEqual(refs.map(s=>s.settingId),['set-001','set-001','set-002','set-001','set-003']);
  assert.equal(refs[4].reset,true);
  assert.deepEqual(refs[4].sources,[]);
  const result=req(m,1,[],{},[{setting:'Airport skylight above a blue bench.',cast:[guide.cast[0]]}]);
  assert.equal(result.image_urls,undefined);
  assert.match(result.prompt,/Airport skylight/);
  assert.doesNotMatch(result.prompt,/Braided coil|@Image/);
  assert.equal(falPlan(m,'seedance').shots[1].endpoint,FAL_MODELS.kling45Text);
});

test('selected photos keep their original order before generated frames and isolated inserts never acquire a cast',()=>{
  const p=project([['At the ferry pier, Clara waits.'],['A rope draws the crate aboard the ferry.'],['Clara waves.','',['alice','ada']]],5);
  const sourceId='11111111-3333-4444-8555-666666666666';
  p.sources.push({id:sourceId,name:'portrait.jpg',type:'image/jpeg',text:''});
  p.characters[1].referencePhotoId=sourceId;p.characters[1].sourceIds.push(sourceId);
  const source=buildFilmManifest(p).manifest;
  source.screenplay.characters[1].referencePhoto={version:1,sourceId,ownerHash:'a'.repeat(64),sha256:'b'.repeat(64),
    normalizedSha256:'c'.repeat(64),contentType:'image/jpeg',sizeBytes:100,etag:'synthetic',normalization:'jpeg-1600-q90-v1'};
  const m=plan(source);
  const insert=req(m,1,[]);
  assert.equal(insert.image_urls,undefined);
  assert.doesNotMatch(insert.prompt,/@Image|Clara|Pa /);
  const result=req(m,2,[frame],{alice:approvedPhoto});
  assert.deepEqual(result.image_urls,[approvedPhoto,frame]);
  assert.match(result.prompt,/Pa \(@Image1\)/);
  assert.match(result.prompt,/@Image2 is an earlier frame/);
  assert.throws(()=>req(m,2,[frame],{}));
  const newer=planSeedanceShots(source,performance);
  assert.equal(newer.shots[2].staging.references.leadIn,undefined);
  assert.deepEqual(req(newer,2,[],{alice:approvedPhoto},[faces]).image_urls,[approvedPhoto]);
  const continuous=base();
  continuous.sources=source.sources;
  continuous.screenplay.characters[1]=source.screenplay.characters[1];
  const pickup=planSeedanceShots(continuous,performance);
  const a=req(pickup,2,[frame],{alice:approvedPhoto},[faces]);
  assert.deepEqual(a.image_urls,[frame,approvedPhoto]);
  assert.match(a.prompt,/Pa \(@Image2\)/);
  assert.match(a.prompt,/@Image1 shows the end/);
});

test('saved shots cannot be pointed to a replacement, unrelated role, future frame or forged place',()=>{
  const m=plan(base());
  for (const change of [s=>s.sources[0].shotId='shot-003',s=>s.sources[0].castIds=['stranger'],s=>s.settingId='unknown',
    s=>s.sources=[],s=>s.sources[0].setting=false,s=>s.place='other location']) {
    const copy=structuredClone(m);
    change(copy.shots[1].staging.references);
    assert.throws(()=>falPlan(copy,'seedance'));
  }
  assert.throws(()=>planSeedanceShots(base(),{visualReferenceVersion:1}));
  assert.equal(workerSupportsRouting(m,old),false);
  assert.equal(workerSupportsRouting(m,versions),true);
  const noRefs=planSeedanceShots(base(),old);
  assert.deepEqual(planSeedanceShots(noRefs,versions),noRefs);
  assert.deepEqual(planSeedanceShots(base(),savedSeedancePlanningOptions(noRefs)),noRefs);
  assert.equal(workerSupportsRouting(noRefs,old),true);
  assert.doesNotMatch(req(noRefs,1,[]).prompt,/earlier frame|Never mirror/);
});

test('the worker requires a stored guide bound to the exact source, including after an API success',async()=>{
  const manifest=plan(base()), env={LINEAGE_WORKER_SECRET:'a'.repeat(64)};
  const input={email:'test@example.invalid',productionId:'order',manifestHash:digest(JSON.stringify(manifest)),
    manifest,shotId:manifest.shots[1].id,frames:[frame]};
  const proof={sourceShotId:'shot-001',imageHash:digest(frame),guide};
  let calls=0, saved=null;
  const deps={env,receipt:async()=>saved,fetchImpl:async (url,options)=>{
    assert.equal(url,'https://lineagetheater.com/api/production-worker');
    const body=JSON.parse(options.body);
    assert.equal(body.image,frame);
    assert.equal(body.action,'review-visual-guide');
    assert.equal(body.sourceShotId,'shot-001');
    assert.equal(options.redirect,'error');
    if (++calls===2) saved=proof;
    return Response.json(proof);
  }};
  await assert.rejects(visualGuides(input,deps),{code:'VISUAL_REFERENCE_UNAVAILABLE'});
  assert.deepEqual(await visualGuides(input,deps),[guide]);
  assert.deepEqual(await visualGuides(input,deps),[guide]);
  await assert.rejects(visualGuides({...input,frames:[approvedPhoto]},deps));
  assert.equal(calls,2);
});

test('the render queue waits for a real completed source, then lets eligible dependent shots proceed in parallel',async()=>{
  const db=new Map(), email='cast@example.invalid', events=[];
  const adapter={...versions,id:'fal',environment:'production',model:'seedance',modelVersion:SEEDANCE_RECIPE_VERSION,
    available:true,maxConcurrentShots:4,evidence:{apiVerified:true,qualityVerified:true,commercialTermsVerified:true,reconciliationVerified:true},
    validateManifest:async()=>({ready:true,maximumCostCents:100}),quote:async()=>{},reconcileShot:async()=>assert.fail(),
    classifyPolicyShot:async()=>assert.fail('Cannot replace a required reference'),runApprovedCutaway:async()=>assert.fail(),
    outputHosts:['v3.fal.media'],submitShot:async ({shot})=>{events.push('submit '+shot.id);return {status:'queued',providerJobId:'test-'+shot.id};},
    pollShot:async({shot})=>{events.push('poll '+shot.id);return {status:'completed',providerJobId:'test-'+shot.id,
      output:{url:'https://v3.fal.media/test.mp4',contentType:'video/mp4',durationSeconds:5,sizeBytes:5000}};}};
  const service=createFilmProductionService({adapter,readRecordImpl:async key=>structuredClone(db.get(key)),
    writeRecordImpl:async (key,value)=>db.set(key,{value:structuredClone(value),etag:'stored'}),
    authorize:async({manifestHash})=>({allowed:true,manifestHash,environment:'production',budgetCents:100,quoteReference:'test',
      expiresAt:new Date(Date.now()+120000).toISOString()})});
  const {id}=await service.prepare({email,project:project([['Clara waits.'],['Clara looks up.'],['Pa smiles.']],5),
    preparationConsent:true,idempotencyKey:'first-frame-source-123',...versions});
  for(let i=0;i<4;i++) await service.advance({email,id});
  assert.deepEqual(events,['submit shot-001','poll shot-001','submit shot-002','submit shot-003']);
  const job=await service.getPrepared({email,id});
  assert.equal(referencesReady(job,job.shots[1]),true);
  job.studioInsert={shotId:'shot-001'};
  assert.equal(referencesReady(job,job.shots[1]),false);
  const stored=[...db.values()].find(row=>row.value.id===id && row.value.shots).value;
  stored.status='failed';
  stored.shots[0].status='failed';
  assert.equal(await service.advancePreRenderCutaway({email,id,manifestHash:job.manifestHash,stillOwned:async()=>true}),'ineligible');
});
