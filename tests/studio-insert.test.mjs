import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../api/_lib/auth.mjs';
import { FAL_FUNDING_PATH } from '../api/_lib/fal-funding.mjs';
import { preRenderPath } from '../api/_lib/film-prerender.mjs';
import { STUDIO_INSERT_ASSET } from '../api/_lib/studio-insert-asset.mjs';
import { planStudioInsert, validateStudioInsert, studioInsertSubject } from '../api/_lib/studio-insert.mjs';
import { studioInsertFixture } from './fixtures/studio-insert.mjs';

test('eligible source-linked silent gesture uses one known zero-cost asset and retains durable original grant and two distinct provider refusals', async()=>{
  const h=await studioInsertFixture(), snapshot=structuredClone(h.records);
  const grant=await planStudioInsert(h.params,h.deps);
  assert.ok(grant);
  assert.equal(grant.marker.originalInputHash,h.receipt.inputHash);
  assert.equal(grant.marker.originalIdentity,h.receipt.identity);
  assert.equal(grant.marker.addedProviderCostCents,0);
  assert.equal(grant.marker.visual,STUDIO_INSERT_ASSET.visual);
  assert.equal(grant.marker.subject.actorId,'ada');
  assert.deepEqual(grant.marker.originalShot,h.row);
  assert.equal(grant.output.kind,'studio-insert');
  assert.equal(grant.output.sha256,STUDIO_INSERT_ASSET.sha256);
  assert.equal(grant.output.url,undefined);
  assert.deepEqual(h.records,snapshot);
  const first=structuredClone(h.job.shots[0]), manifest=structuredClone(h.job.manifest);
  Object.assign(h.row,{status:'completed',output:grant.output,studioInsert:grant.shotBinding});
  delete h.row.failureCode;
  h.job.studioInsert=grant.marker;h.job.status='completed';h.seed(h.jobPath,h.job);
  h.records.delete(h.ticketPath);h.records.delete(FAL_FUNDING_PATH);
  h.seed('payments/orders/'+h.grant.orderId+'.json',{status:'captured'});
  assert.deepEqual(await validateStudioInsert(h.params,{read:h.read}),grant.marker);
  assert.deepEqual(h.job.shots[0],first);
  assert.deepEqual(h.job.manifest,manifest);
  h.row.output.sha256=digest('other file');
  await assert.rejects(validateStudioInsert(h.params,h.deps),{code:'STUDIO_INSERT_INVALID'});
});
test('only the supported silent fabric gesture in its original evidenced scene and identified cast can qualify',async()=>{
  const h=await studioInsertFixture(), good=h.job.manifest, shotId=h.shot.id;
  assert.ok(studioInsertSubject(good,shotId));
  const equivalent=structuredClone(good), alternative=equivalent.shots.find(s=>s.id===shotId);
  const reordered='Ada gently smooths her black skirt over her lap in the church pew.';
  alternative.visualBeat=alternative.visual=alternative.staging.firstAction=alternative.staging.lastAction=
    equivalent.screenplay.scenes[alternative.sceneIndex].visual=reordered;
  assert.ok(studioInsertSubject(equivalent,shotId));
  for(const change of [
    (m,s)=>{s.dialogue='Ada: Hello.';},(m,s)=>{s.narration='She sat down.';},(m,s)=>{s.targetDurationMs=4000;},
    (m,s)=>{s.sceneIndex=2;},(m,s)=>{s.sourceIds=[];},(m,s)=>{s.characterIds=[];},
    (m,s)=>{m.screenplay.characters[0].sourceIds=[];},(m,s)=>{m.screenplay.characters[0].name='Marie';},
    m=>{m.sources[0].evidenceHash='';},m=>{m.screenplay.scenes[0].visual='Ada folds a blue cotton skirt.';},
    m=>{m.screenplay.scenes[0].visual='Ada never owned a black taffeta skirt.';},
    (m,s)=>{s.visualBeat+=' Ada calls to her sister.';},(m,s)=>{s.staging.speechMode='off-camera';},
    (m,s)=>{s.visual=m.screenplay.scenes[s.sceneIndex].visual+=' Title: "A return"';},
  ]) {
    const copy=structuredClone(good), s=copy.shots.find(v=>v.id===shotId);change(copy,s);
    assert.equal(studioInsertSubject(copy,shotId),null);
  }
});
test('replay, wrong owner or lease, substituted screenshot, changed payment, generic and nonmatching provider refusals fail closed',async()=>{
  for(const change of [
    h=>{h.params.email='different@example.invalid';},h=>{h.params.leaseToken='different';},
    h=>{h.records.get(h.ticketPath).value.lease.expiresAt=0;}, h=>{h.records.get(h.jobPath).value.status='processing';},
    h=>{h.records.get(h.receiptPath).value.inputHash=digest('other provider input');},
    h=>{delete h.records.get(h.receiptPath).value.failureType;},h=>{h.records.get(h.memoryPath).value.sourceInputHash=digest('wrong');},
    h=>{h.records.get(preRenderPath(h.input.email,h.job.id)).value.amountCents++;},
    h=>{h.seed('payments/orders/'+h.grant.orderId+'.json',{status:'captured'});},
  ]){
    const h=await studioInsertFixture();change(h);await assert.rejects(planStudioInsert(h.params,h.deps));
  }
  const h=await studioInsertFixture();h.job.studioInsert={};
  assert.equal(await planStudioInsert(h.params,h.deps),null);
});
