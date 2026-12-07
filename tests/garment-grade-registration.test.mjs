import test from 'node:test';
import assert from 'node:assert/strict';
import {digest} from '../api/_lib/auth.mjs';
import {GARMENT_GRADE} from '../api/_lib/studio-edit-policy.mjs';
import {garmentGradeRegistrationPath,garmentGradeSubject,planRegisteredGarmentGrade,registerGarmentGrade} from '../api/_lib/studio-garment-grade.mjs';
import {verifyExactStudioReviewEdit} from '../api/_lib/studio-review-edit.mjs';
import {bindStudioEditArtifact,verifyStudioEditArtifact} from '../api/_lib/studio-review-edit-artifact.mjs';
import {continuitySelectionPath} from '../api/_lib/film-continuity-selection.mjs';
import {garmentGradeFixture as fixture} from './fixtures/garment-grade.mjs';

const sha=v=>digest(JSON.stringify(v));

test('registers one private grade for a documented source-bound wordless garment only after an actual refusal of the trim',async()=>{
  const h=await fixture(), path=garmentGradeRegistrationPath(h.job);
  const before=sha(h.job), priorHash=sha(h.prior), insertHash=sha(h.job.studioInsert);
  assert.equal(await planRegisteredGarmentGrade(h.input,h.deps),null);
  const preview=await h.register(false);
  assert.equal(preview.registered,false);assert.equal(await h.read(path),null);assert.equal(h.uploaded(),0);
  const {marker}=await h.register(true);
  assert.equal(marker.registrationHash,sha((await h.read(path)).value));assert.equal(marker.policy,GARMENT_GRADE);
  assert.deepEqual(marker,preview.marker);assert.equal(marker.addedProviderCostCents,0);assert.equal(marker.priorReceiptHash,priorHash);assert.equal(marker.studioInsertHash,insertHash);
  assert.equal(marker.durationMs,5000);assert.equal(marker.frameTimelineMs,4958);assert.equal(marker.sourceDurationMs,4960);
  assert.equal(await h.uploaded(),1);assert.equal(sha(h.job),before);assert.equal(h.job.media,undefined);
  assert.deepEqual(await planRegisteredGarmentGrade(h.input,h.deps),marker);
  h.job.studioReviewEdit=marker;h.job.status='completed';delete h.job.finishingFailure;
  h.seed('payments/orders/'+h.grant.orderId+'.json',{status:'captured'});
  assert.deepEqual(await verifyExactStudioReviewEdit(h.input,h.deps),marker);
  const studioEditArtifact={policy:GARMENT_GRADE,shotId:h.shot.id,sha256:digest('verified final encoded clip'),sourceSha256:h.media.sourceSha256};
  await bindStudioEditArtifact({...h.input,studioEditArtifact},h.deps);
  assert.equal((await verifyStudioEditArtifact({...h.input,studioEditArtifact},h.deps)).sha256,studioEditArtifact.sha256);
  await assert.rejects(verifyStudioEditArtifact({...h.input,studioEditArtifact:{...studioEditArtifact,sourceSha256:digest('another clip')}},h.deps));
  h.seed(path,{...(await h.read(path)).value,subjectHash:digest('another fabric')});
  await assert.rejects(verifyExactStudioReviewEdit(h.input,h.deps));
});

test('refuses second matte, missing or positive selection, wrong grant, unrelated material, or a changed prior verdict',async()=>{
  for(const choice of [null,'first']){
    const h=await fixture(choice);
    await assert.rejects(h.register(true));assert.equal(h.uploaded(),0);
  }
  const h=await fixture();
  const source=h.job.manifest.screenplay.scenes;
  assert.ok(garmentGradeSubject(h.job.manifest,h.shot));
  for(const beat of ['In the kitchen, Ada folds a white dress.','In the kitchen, Ada folds the seeds.','In the kitchen, Ada drinks water.'])
    assert.equal(garmentGradeSubject({...h.job.manifest,screenplay:{...h.job.manifest.screenplay,scenes:source.map((s,i)=>i===h.shot.sceneIndex?{...s,visual:beat}:s)}},{...h.shot,visual:beat,visualBeat:beat}),null);
  await h.register(true);
  h.media.matteSha256=digest('second artist attempt');
  await assert.rejects(h.register(true));assert.equal(h.uploaded(),1);
  const t=(await h.read(h.ticketPath)).value;h.seed(h.ticketPath,{...t,preRenderGrantId:'wrong'});
  await assert.rejects(h.register(false));
  h.seed(h.path,{...h.prior,decision:{...h.prior.decision,cast:'unverifiable'}});
  await assert.rejects(planRegisteredGarmentGrade(h.input,h.deps));
  const sourceReceipt=(await h.read(continuitySelectionPath(h.job))).value;
  assert.equal(sourceReceipt.choice,'none');
});

test('an interrupted private upload leaves only its immutable claim and the same registration can recover',async()=>{
  const h=await fixture();
  const failing={...h.deps,storeMatte:async()=>{throw Error('network unavailable');}};
  await assert.rejects(registerGarmentGrade({...h.input,apply:true},failing));
  assert.equal(await planRegisteredGarmentGrade(h.input,h.deps),null);
  assert.equal((await h.register(true)).registered,true);
});
