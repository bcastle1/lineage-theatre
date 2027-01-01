import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { digest } from '../api/_lib/auth.mjs';
import { buildFilmManifest, fictionalOperatorProject } from '../api/_lib/film-production.mjs';
import { planSeedanceShots } from '../api/_lib/kling-film-plan.mjs';
import { continuitySources, earlierFrameContext } from '../api/_lib/film-continuity-review.mjs';
import { VISUAL_REVIEW_MODEL, createFilmVisualReviewService, imageData, verifyFilmVisualReceipts,
  visualReceiptPath, visualSceneContext } from '../api/_lib/film-visual-review.mjs';
import { createFilmVisualReviewer, createRemoteVisualReview } from '../scripts/review-film-visuals.mjs';

// Synthetic decoded frames, in-memory receipts and deterministic review replies.
// No provider requests or family photos are used.
const email = 'example@example.invalid', id = '11111111-1111-4111-8111-111111111111';
const hash = value => digest(JSON.stringify(value));
const invalid = {code:'VISUAL_REVIEW_INVALID'};

function fixture({ legacy=false, performance=false, references=performance, overrides={} }={}) {
  const project = fictionalOperatorProject(), scene = project.scenes[0];
  const walker = performance ? 'Ada' : 'Alice';
  project.duration = 24;
  project.scenes = [
    {...scene,title:'00:00-00:12 | Garden',narration:'',visual:'Ada passes the seed packet to Alice. Alice answers. Alice turns toward the gate.',dialogue:'ALICE: Thank you, Ada.'},
    {...scene,title:'00:12-00:18 | River',narration:'',dialogue:'',characterIds:['ada'],visual:'At the river, Ada walks along the bank.'},
    {...scene,title:'00:18-00:24 | Bridge',narration:'',dialogue:'',characterIds:[walker.toLowerCase()],visual:'At the river, '+walker+' crosses a bridge.'},
  ];
  const manifest = planSeedanceShots(buildFilmManifest(project).manifest, {
    engineRoutingVersion:1,sceneSeparationVersion:1,...(legacy ? {} : {shotContinuityVersion:1}),
    ...(references ? {visualReferenceVersion:1} : {}),
    ...(performance ? {performanceContinuityVersion:1} : {}),
  });
  const manifestHash = hash(manifest);
  const job = {id,ownerHash:digest(email),mode:'customer',status:'awaiting-assembly',manifest,manifestHash,
    provider:{model:'seedance',recipe:manifest.productionPlan.recipe},
    shots:manifest.shots.map(shot=>({id:shot.id,status:'completed',output:{url:'https://v3.fal.media/'+shot.id+'.mp4'}}))};
  const jobPath = 'production/jobs/'+job.ownerHash+'/'+id+'.json';
  const records = new Map([[jobPath,{value:structuredClone(job),etag:'job'}]]);
  const read = async path=>structuredClone(records.get(path) ?? null);
  let etag=0;
  const write = async (path,value,expected)=>{
    assert.equal(records.get(path)?.etag,expected);
    records.set(path,{value:structuredClone(value),etag:String(++etag)});
  };
  const requests=[], prompts=[];
  const service = createFilmVisualReviewService({read,write,key:'test-key',authorize:async()=>true,
    fetchImpl:async (_url,options)=>{
      const i=prompts.push(JSON.parse(options.body))-1;
      const decision = {appearance:'consistent',wardrobe:'consistent',sceneAction:'consistent',imageIntegrity:'consistent',cast:'consistent',findings:[],
        ...(legacy ? {} : {actionOrder:'consistent',castContinuity:'consistent'}),
        ...(references ? {settingContinuity:'consistent'} : {}),
        ...(performance ? {faceContinuity:'consistent',actionPickup:'consistent'} : {}),
        ...(manifest.shots[i].dialogue ? {performance:{picture:'visible-speaker',speakers:[{id:'alice',firstSample:1,lastSample:6}]}} : {}),
        ...overrides[i]};
      return new Response(JSON.stringify({status:'completed',model:VISUAL_REVIEW_MODEL,output:[
        {type:'message',content:[{type:'output_text',text:JSON.stringify(decision)}]}]}));
    }});
  const reviewer = createFilmVisualReviewer({
    extract:async ({path,atMs})=>{
      const color='#'+digest(path+'/'+atMs).slice(0,6);
      const bytes=await sharp({create:{width:96,height:96,channels:3,background:color}}).jpeg().toBuffer();
      return 'data:image/jpeg;base64,'+bytes.toString('base64');
    },
    review:async input=>{requests.push(structuredClone(input));return service({...input,id,job});},
  });
  const run=()=>reviewer({email,id,job,clips:job.shots.map(shot=>({shotId:shot.id,path:shot.id})),stillOwned:async()=>true});
  const verify=review=>verifyFilmVisualReceipts({email,id,manifestHash,manifest,review},{read});
  return {job,requests,prompts,records,run,verify,service};
}

test('a dialogue cut compares the prior handoff and later scenes use real samples of the same cast without portraits',async()=>{
  const {job,requests,prompts,records,run,verify}=fixture();
  const review=await run();
  assert.equal(prompts.length,5);
  assert.ok(review.passed);
  await verify(review);
  const [first,answer,turn,river,bridge]=requests;
  assert.equal(first.continuityFrames,undefined);
  assert.equal(answer.frames.length,10);
  assert.equal(answer.frames[9].dataUrl,first.frames[2].dataUrl);
  assert.equal(answer.continuityFrames[0].dataUrl,first.frames[1].dataUrl);
  assert.equal(turn.continuityFrames[1].dataUrl,answer.frames[4].dataUrl);
  assert.equal(river.frames.length,3);
  assert.deepEqual(bridge.continuityFrames.map(x=>x.shotId),[first.shotId,turn.shotId]);
  assert.equal(river.continuityFrames.length,2);
  const content=prompts[3].input[0].content;
  assert.ok(content.some(part=>part.text?.includes('"sharedRoles":["ada"]')));
  assert.ok(!content.some(part=>part.text?.includes('Approved reference')));
  assert.equal(content.find(part=>part.type==='input_image').image_url,await imageData(first.frames[1].dataUrl));
  const schema=prompts[1].text.format.schema;
  for (const key of ['actionOrder','castContinuity','performance']) assert.ok(schema.required.includes(key));
  assert.ok(!schema.required.includes('settingContinuity'));
  assert.match(prompts[1].instructions,/repeated exchange/);
  assert.match(prompts[1].instructions,/change of age/);
  assert.ok(job.manifest.shots[1].staging.edit.after.includes('transfer'));
  const stored=records.get(review.shots[3].receiptPath).value;
  assert.deepEqual(stored.binding.continuity[0].castIds,['ada']);
  assert.equal(stored.binding.continuity[0].outputHash,hash(job.shots[0].output));
  assert.equal(stored.binding.continuity[0].frameHash,records.get(review.shots[0].receiptPath).value.binding.frameHashes[1]);
  assert.deepEqual(await run(),review);
  assert.equal(prompts.length,5);
});

test('new reviews compare the named performer and the physical setting independently, including a change of cast',async()=>{
  const {requests,prompts,records,run,verify}=fixture({references:true});
  const review=await run();
  await verify(review);
  assert.deepEqual(await run(),review);
  assert.equal(prompts.length,5);
  assert.ok(prompts.every(prompt=>prompt.text.format.schema.required.includes('settingContinuity')));
  assert.ok(prompts.every(prompt=>!prompt.text.format.schema.required.includes('faceContinuity')
    && !prompt.text.format.schema.required.includes('actionPickup')));
  assert.ok(requests.every(request=>(request.continuityFrames?.length || 0)<=2));
  const [first,dialogue,,river,bridge]=requests;
  assert.deepEqual(bridge.continuityFrames.map(frame=>frame.shotId),[first.shotId,river.shotId]);
  assert.equal(bridge.continuityFrames[1].dataUrl,river.frames[1].dataUrl);
  const messages=prompts[4].input[0].content;
  assert.equal(JSON.parse(messages[0].text).characters[0].name,'Fictional Alice');
  const [actor,location]=messages.filter(c=>c.text?.includes('"earlierCut"')).map(c=>JSON.parse(c.text));
  assert.deepEqual(actor.sharedRoleNames,[{id:'alice',name:'Fictional Alice'}]);
  assert.equal(actor.sameSetting,false);
  assert.equal(actor.priorDirection,undefined);
  assert.deepEqual(location.sharedRoleNames,[]);
  assert.equal(location.sameSetting,true);
  assert.equal(location.priorDirection,undefined);
  assert.match(prompts[4].instructions,/reverse angles/);
  assert.match(prompts[4].instructions,/opposite side of a platform/);
  assert.equal(dialogue.continuityFrames[0].dataUrl,first.frames[1].dataUrl);
  assert.ok(prompts[1].input[0].content.some(c=>c.text?.includes('Preceding same-scene')&&c.text.includes('"sameSetting":true')));
  const stored=records.get(review.shots[4].receiptPath).value;
  assert.deepEqual(stored.binding.continuity.map(({setting,castIds})=>[setting,castIds]),[[false,['alice']],[true,[]]]);
  assert.equal(stored.continuityDecision.settingContinuity,'consistent');
  delete stored.continuityDecision.settingContinuity;
  await assert.rejects(verify(review),invalid);
  await assert.rejects(run(),invalid);
});

test('face and pickup checks use the last verified dialogue and action samples across a continuing set',async()=>{
  const {job,requests,prompts,records,run,verify}=fixture({performance:true});
  const review=await run();
  await verify(review);
  assert.deepEqual(await run(),review);
  assert.equal(prompts.length,5);
  for (const prompt of prompts) {
    for (const key of ['faceContinuity','actionPickup']) assert.ok(prompt.text.format.schema.required.includes(key));
    assert.match(prompt.instructions,/Matching costumes/);
    assert.match(prompt.instructions,/reset to the opening shot/);
    assert.match(prompt.instructions,/Never identify anyone/);
  }
  const [first,dialogue,turn,river,bridge]=requests;
  assert.ok(requests.every(request=>(request.continuityFrames?.length || 0)<=2));
  assert.equal(turn.frames.at(-1).dataUrl,dialogue.frames[7].dataUrl);
  assert.deepEqual(turn.continuityFrames.map(frame=>frame.dataUrl),[first.frames[1].dataUrl,dialogue.frames[8].dataUrl]);
  assert.deepEqual(river.continuityFrames.map(frame=>frame.dataUrl),[first.frames[1].dataUrl,first.frames[2].dataUrl]);
  assert.equal(bridge.frames.length,3);
  assert.deepEqual(bridge.continuityFrames.map(frame=>frame.dataUrl),[first.frames[1].dataUrl,river.frames[2].dataUrl]);
  for (const [i,prior,sample] of [[2,dialogue,8],[4,river,2]]) {
    assert.equal(job.manifest.shots[i].staging.references.leadIn,prior.shotId);
    const messages=prompts[i].input[0].content;
    const [anchor,lead]=messages.filter(c=>c.text?.includes('"earlierCut"')).map(c=>JSON.parse(c.text));
    assert.equal(anchor.establishingReference,true);
    assert.equal(anchor.leadIn,false);
    assert.equal(lead.leadIn,true);
    assert.equal(lead.establishingReference,false);
    assert.equal(lead.earlierCut,prior.shotId);
    assert.equal(lead.atMs,prior.frames[sample].atMs);
    const stored=records.get(review.shots[i].receiptPath).value;
    assert.equal(stored.binding.continuity.at(-1).frameHash,records.get(review.shots[i-1].receiptPath).value.binding.frameHashes[sample]);
    assert.equal(stored.continuityDecision.actionPickup,'consistent');
    assert.equal(stored.continuityDecision.faceContinuity,'consistent');
  }
});

test('a same-scene action uses its existing late boundary exactly once, even if it also established the set',()=>{
  const {job}=fixture({performance:true}), [first,,,river,bridge]=job.manifest.shots;
  bridge.sceneIndex=river.sceneIndex;
  const midpoint=Math.round(river.targetDurationMs*.5), late=Math.round(river.targetDurationMs*.85);
  assert.deepEqual(continuitySources(job,4).map(({shotId,atMs})=>[shotId,atMs]),
    [[first.id,Math.round(first.targetDurationMs*.5)],[river.id,midpoint]]);
  assert.equal(earlierFrameContext(job,bridge,river,midpoint).leadIn,false);
  const boundary=earlierFrameContext(job,bridge,river,late);
  assert.equal(boundary.leadIn,true);
  assert.equal(boundary.establishingReference,false);
  job.studioInsert={shotId:river.id};
  assert.throws(()=>continuitySources(job,4),invalid);
});

test('face drift, opening-shot resets and inadequate evidence block delivery independently',async()=>{
  for (const [index,key] of [[1,'faceContinuity'],[2,'actionPickup']]) {
    for (const [value,code] of [
      [undefined,'VISUAL_REVIEW_UNCERTAIN'],['unverifiable','VISUAL_EVIDENCE_INSUFFICIENT'],['mismatch','VISUAL_CONTINUITY_MISMATCH'],
    ]) {
      const f=fixture({performance:true,overrides:{[index]:{[key]:value}}});
      await assert.rejects(f.run(),{code});
      if(value) await assert.rejects(f.run(),{code});
      assert.equal(f.prompts.length,index+1);
    }
  }
});

test('the review and delivery reject substituted lead-in images and incomplete new decisions',async()=>{
  const {job,requests,prompts,records,run,service,verify}=fixture({performance:true});
  const review=await run();
  for(const index of [2,4]) {
    const prior=requests[index-1];
    for(const mutate of [
      frame=>frame.atMs=prior.frames[1].atMs,
      frame=>frame.dataUrl=prior.frames[1].dataUrl,
      frame=>frame.bindingHash=review.shots[0].bindingHash,
    ]) {
      const req=structuredClone({...requests[index],id,job});
      mutate(req.continuityFrames.at(-1));
      await assert.rejects(service(req),invalid);
    }
  }
  const stored=records.get(review.shots[4].receiptPath).value;
  for (const key of ['faceContinuity','actionPickup']) {
    delete stored.continuityDecision[key];
    await assert.rejects(verify(review),invalid);
    await assert.rejects(run(),invalid);
    stored.continuityDecision[key]='consistent';
  }
  assert.equal(prompts.length,5);
  const forged=structuredClone(review), proof=forged.shots[4];
  stored.binding.continuity.at(-1).frameHash=records.get(review.shots[3].receiptPath).value.binding.frameHashes[1];
  stored.bindingHash=proof.bindingHash=hash(stored.binding);
  proof.receiptPath=visualReceiptPath(job.ownerHash,id,proof.bindingHash);
  records.set(proof.receiptPath,{value:stored});
  await assert.rejects(verify(forged),invalid);
  job.manifest.shots[4].staging.references.leadIn=job.manifest.shots[0].id;
  assert.throws(()=>continuitySources(job,4),invalid);
});

test('missing, inconclusive or mismatched location evidence never clears a new review',async()=>{
  for (const [value,code] of [
    [undefined,'VISUAL_REVIEW_UNCERTAIN'],['unverifiable','VISUAL_EVIDENCE_INSUFFICIENT'],['mismatch','VISUAL_CONTINUITY_MISMATCH'],
  ]) {
    const f=fixture({references:true,overrides:{1:{settingContinuity:value}}});
    await assert.rejects(f.run(),{code});
    assert.equal(f.prompts.length,2);
    if(value) {
      await assert.rejects(f.run(),{code});
      assert.equal(f.prompts.length,2);
    }
  }
});

test('setting evidence omits independent replacements and never assigns a missing or off-camera cast',()=>{
  const {job}=fixture({references:true}), shots=job.manifest.shots;
  shots[1].staging.grounding.objectOnly=true;
  shots[1].staging.references.sources=[];
  assert.deepEqual(continuitySources(job,1).map(s=>[s.index,s.setting,s.castIds]),[[0,true,[]]]);
  shots[2].staging.speechMode='off-camera';
  shots[2].staging.speakerIds=['ada'];
  shots[2].staging.references.sources[0].castIds=['alice'];
  assert.deepEqual(continuitySources(job,2).map(s=>s.castIds),[['alice'],[]]);
  job.studioInsert={shotId:shots[0].id};
  assert.deepEqual(continuitySources(job,0),[]);
  assert.deepEqual(continuitySources(job,2).map(s=>s.index),[1]);
  job.prerenderCutaway={shotId:shots[1].id};
  assert.deepEqual(continuitySources(job,2),[]);
});

test('review fallback respects an explicit period or age reset',()=>{
  const {job}=fixture({references:true}), shots=job.manifest.shots;
  shots[3].staging.references={settingId:shots[4].staging.references.settingId,reset:true,sources:[]};
  shots[4].staging.references.sources=[];
  assert.deepEqual(continuitySources(job,3),[]);
  assert.deepEqual(continuitySources(job,4).map(s=>[s.index,s.castIds]),[[3,[]]]);
  shots[4].staging.references.sources=[{shotId:shots[0].id,castIds:['alice'],setting:false}];
  assert.throws(()=>continuitySources(job,4),invalid);
});

test('new reviews reject wrong-place or unrelated cast anchors and unverified location samples',async()=>{
  const {job,requests,service,run,verify,records}=fixture({references:true});
  const review=await run(), saved=records.get(review.shots[4].receiptPath).value;
  const req=structuredClone({...requests[4],id,job});
  req.continuityFrames[1].dataUrl=req.continuityFrames[0].dataUrl;
  await assert.rejects(service(req),invalid);
  saved.binding.continuity[1].setting=false;
  const forged=structuredClone(review), proof=forged.shots[4];
  saved.bindingHash=proof.bindingHash=hash(saved.binding);
  proof.receiptPath=visualReceiptPath(job.ownerHash,id,saved.bindingHash);
  records.set(proof.receiptPath,{value:saved});
  await assert.rejects(verify(forged),invalid);
  const anchor=job.manifest.shots[4].staging.references.sources[0];
  anchor.setting=true;
  assert.throws(()=>continuitySources(job,4),invalid);
  anchor.setting=false;
  anchor.castIds=['ada'];
  assert.throws(()=>continuitySources(job,4),invalid);
});

test('unrelated, off-camera, object-only and replaced shots are excluded from cast evidence',()=>{
  const {job}=fixture(), shots=job.manifest.shots;
  shots[0].staging={speechMode:'off-camera',speakerIds:['ada']};
  shots[1].staging.grounding={objectOnly:true};
  assert.deepEqual(continuitySources(job,1),[]);
  assert.deepEqual(continuitySources(job,3).map(s=>s.index),[2]);
  job.studioInsert={shotId:shots[2].id};
  assert.deepEqual(continuitySources(job,3),[]);
  assert.deepEqual(continuitySources(job,4).map(s=>s.index),[0]);
  job.prerenderCutaway={shotId:shots[0].id};
  assert.deepEqual(continuitySources(job,4),[]);
});

test('review of an object-only hold preserves the outcome without asking for the movement again',()=>{
  const project=fictionalOperatorProject();
  project.duration=20;
  project.scenes=[{...project.scenes[0],title:'00:00-00:20 | Ferry',narration:'',dialogue:'',visual:'A rope draws the crate aboard the ferry.'}];
  const manifest=planSeedanceShots(buildFilmManifest(project).manifest,{
    engineRoutingVersion:1,sceneSeparationVersion:1,shotContinuityVersion:1,
  });
  const hold=manifest.shots[1];
  assert.ok(hold.staging.edit.continuation && hold.staging.grounding.objectOnly);
  const context=visualSceneContext({manifest},hold);
  assert.deepEqual(context.castIds,[]);
  assert.equal(context.coverage,hold.coverage);
  assert.notEqual(context.coverage,visualSceneContext({manifest},manifest.shots[0]).coverage);
});

test('the worker keeps the existing upload cap even for a ten-frame review with two prior images',async()=>{
  let calls=0;
  const remote=createRemoteVisualReview({env:{LINEAGE_WORKER_SECRET:'a'.repeat(64)},fetchImpl:async()=>{
    calls++;
    return new Response('{}');
  }});
  const frame={dataUrl:'a'.repeat(300_000)};
  await assert.rejects(remote({frames:Array(10).fill(frame),continuityFrames:[frame,frame]}),{code:'VISUAL_REVIEW_REQUIRED'});
  assert.equal(calls,0);
});

test('a repeated exchange, a recast performer and insufficient evidence stop delivery',async()=>{
  for(const [i,key,value,code] of [
    [1,'actionOrder','mismatch','VISUAL_CONTINUITY_MISMATCH'],
    [3,'castContinuity','mismatch','VISUAL_CONTINUITY_MISMATCH'],
    [3,'castContinuity','unverifiable','VISUAL_EVIDENCE_INSUFFICIENT'],
    [1,'actionOrder',undefined,'VISUAL_REVIEW_UNCERTAIN'],
  ]) {
    const f=fixture({overrides:{[i]:{[key]:value}}});
    await assert.rejects(f.run(),{code});
    assert.equal(f.prompts.length,i+1);
    if(value) {
      await assert.rejects(f.run(),{code});
      assert.equal(f.prompts.length,i+1);
    }
  }
});

test('wrong, omitted, unbound or substituted prior frames fail before any new inference or replay',async()=>{
  const {job,service,requests,prompts,run}=fixture();
  await run();
  for(const mutate of [
    req=>delete req.continuityFrames,
    req=>req.continuityFrames.reverse(),
    req=>req.continuityFrames[0].bindingHash=digest('someone else'),
    req=>req.continuityFrames[0].atMs++,
    req=>req.continuityFrames[0].dataUrl=req.frames[0].dataUrl,
    req=>req.continuityFrames[0].shotId=req.shotId,
    req=>req.job.shots[0].output.url='https://v3.fal.media/substitute.mp4',
    req=>req.id=req.job.id='22222222-2222-4222-8222-222222222222',
  ]) {
    const req=structuredClone({...requests[3],id,job});
    mutate(req);
    await assert.rejects(service(req),invalid);
  }
  assert.equal(prompts.length,5);
});

test('delivery rechecks original sampled pixels and decisions even with self-consistent receipt hashes',async()=>{
  const {run,verify,records,job}=fixture();
  const review=await run();
  for(const mutate of [
    receipt=>delete receipt.continuityDecision,
    receipt=>receipt.continuityDecision.actionOrder='mismatch',
    receipt=>receipt.binding.continuity[0].frameHash=digest('unrelated image'),
    receipt=>receipt.binding.continuity[0].outputHash=digest('unrelated output'),
    receipt=>receipt.binding.continuity[0].castIds=['ada'],
    receipt=>delete receipt.binding.continuity,
  ]) {
    const forged=structuredClone(review), proof=forged.shots.at(-1);
    const receipt=structuredClone(records.get(proof.receiptPath).value);
    mutate(receipt);
    receipt.bindingHash=proof.bindingHash=hash(receipt.binding);
    proof.receiptPath=visualReceiptPath(job.ownerHash,id,proof.bindingHash);
    const prior=records.get(proof.receiptPath);
    records.set(proof.receiptPath,{value:receipt});
    await assert.rejects(verify(forged),invalid);
    if(prior) records.set(proof.receiptPath,prior);
  }
});

test('earlier automatic separation plans retain their review format and replay without new inference',async()=>{
  const {run,verify,requests,prompts,records}=fixture({legacy:true});
  const review=await run();
  await verify(review);
  assert.deepEqual(await run(),review);
  assert.equal(prompts.length,review.shots.length);
  assert.ok(requests.every(req=>!Object.hasOwn(req,'continuityFrames')));
  for(const prompt of prompts) assert.ok(!prompt.text.format.schema.required.includes('castContinuity'));
  for(const shot of review.shots) assert.equal(records.get(shot.receiptPath).value.continuityDecision,undefined);
});
