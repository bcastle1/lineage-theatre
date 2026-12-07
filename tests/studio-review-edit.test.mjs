import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../api/_lib/auth.mjs';
import { preRenderPath } from '../api/_lib/film-prerender.mjs';
import { visualReceiptPath, visualSampleTimes } from '../api/_lib/film-visual-review.mjs';
import { findStudioReviewEditProof, planStudioReviewEdit, verifyExactStudioReviewEdit, findStudioReviewFailure, verifyContinuitySelectionCandidate } from '../api/_lib/studio-review-edit.mjs';
import { falRequestPath } from '../api/_lib/fal-client.mjs';
import { continuitySelectionPath, selectContinuitySegment } from '../api/_lib/film-continuity-selection.mjs';
import { splitCutFixture } from './fixtures/wordless-continuity.mjs';
import { studioReviewFixture } from './fixtures/studio-review-edit.mjs';

const sha = value => digest(JSON.stringify(value));
const plan = h => planStudioReviewEdit(h, h);
const find = h => findStudioReviewEditProof(h, h);
const verify = h => verifyExactStudioReviewEdit(h, h);
const verifiedCast = { appearance: 'consistent', cast: 'consistent', findings: ['wardrobe-change'] };

test('held wordless original after dialogue accepts only the separately authenticated exact selection and independently rechecks its disjoint insert',async()=>{
  const h=await splitCutFixture(), priorHash=sha(h.prior), insertHash=sha(h.job.studioInsert);
  assert.ok(await verifyContinuitySelectionCandidate(h.initial,h.deps));
  assert.deepEqual(await findStudioReviewFailure(h.initial,h.deps),h.proof);
  assert.equal(await planStudioReviewEdit(h.initial,h.deps),null);
  const input={job:h.job,prior:h.prior,shotId:h.shot.id,frameHashes:h.frameHashes};
  const selection=await selectContinuitySegment(input,{...h.deps,authorize:async()=>true,decide:async()=>'middle'});
  const marker=await planStudioReviewEdit(h.initial,h.deps);
  assert.equal(marker.sampleIndex,1);assert.equal(marker.policy,'studio-continuity-motion-v1');
  assert.equal(marker.selectionReceiptHash,selection.receiptHash);
  assert.equal(marker.studioInsertHash,insertHash);assert.equal(marker.priorReceiptHash,priorHash);
  assert.deepEqual(await findStudioReviewEditProof(h.initial,h.deps),h.proof);
  assert.equal(await findStudioReviewFailure(h.initial,h.deps),null);
  h.job.studioReviewEdit=marker;h.job.status='completed';
  assert.deepEqual(await verifyExactStudioReviewEdit(h.initial,h.deps),marker);
  const source=await h.read(h.path);assert.equal(sha(source.value),priorHash);
  h.job.studioInsert.sha256=digest('substituted local insert');
  await assert.rejects(verifyExactStudioReviewEdit(h.initial,h.deps));
});

test('original or supplemental none, other source bytes and altered decisions cannot authorize retiming',async()=>{
  for(const choice of ['none','first']){
    const h=await splitCutFixture();
    h.seed(h.path,{...h.prior,continuityEdit:choice,continuityEditVersion:2});
    assert.equal(await verifyContinuitySelectionCandidate(h.initial,h.deps),false);
    const marker=await planStudioReviewEdit(h.initial,h.deps);
    if(choice==='none') assert.equal(marker,null);
    else {assert.equal(marker.sampleIndex,0);assert.equal(marker.selectionReceiptHash,undefined);}
  }
  const h=await splitCutFixture();
  await selectContinuitySegment({job:h.job,prior:h.prior,shotId:h.shot.id,frameHashes:h.frameHashes},
    {...h.deps,authorize:async()=>true,decide:async()=>'none'});
  assert.equal(await planStudioReviewEdit(h.initial,h.deps),null);
  assert.equal(await findStudioReviewFailure(h.initial,h.deps),null);
  h.records.delete(continuitySelectionPath(h.job));
  h.seed(h.path,{...h.prior,decision:{...h.prior.decision,sceneAction:'unverifiable'}});
  assert.equal(await verifyContinuitySelectionCandidate(h.initial,h.deps),false);
  h.seed(h.path,h.prior);
  const opPath=falRequestPath(h.row.providerJobId.slice(4)), op=(await h.read(opPath)).value;
  h.seed(opPath,{...op,inputHash:digest('different scene payload')});
  assert.equal(await verifyContinuitySelectionCandidate(h.initial,h.deps),false);
});


test('new productions require explicit advice for an excerpt with motion', async () => {
  const h=studioReviewFixture({pacingVersion:1,continuityEdit:'middle'});
  assert.equal((await plan(h))?.policy,'studio-continuity-motion-v1');
  h.seed(h.receiptPath,{...h.prior,continuityEditVersion:1});
  assert.equal(await plan(h),null);
  assert.equal(await plan(studioReviewFixture({pacingVersion:1})),null);
});

test('authentic legacy wardrobe failure binds the first sampled image and every unchanged provider clip', async () => {
  const h = studioReviewFixture();
  const original = structuredClone(h.records);
  assert.deepEqual(await find(h), h.proof);
  const grant = await plan(h);
  assert.equal(grant.policy, 'studio-continuity-still-v1');
  assert.equal(grant.ownerHash, digest(h.email));
  assert.equal(grant.priorBindingHash, h.prior.bindingHash);
  assert.equal(grant.priorReceiptHash, sha(h.prior));
  assert.equal(grant.originalGrantHash, sha(h.grant));
  assert.equal(grant.sampleIndex, 0);
  assert.equal(grant.sampleAtMs, visualSampleTimes(h.job.manifest.shots[0])[0]);
  assert.equal(grant.sourceFrameHash, h.prior.binding.frameHashes[0]);
  assert.deepEqual(grant.shots, h.job.shots.map(s => ({shotId:s.id,outputHash:sha(s.output)})));
  assert.deepEqual(h.records, original);
  assert.deepEqual(await plan(h), grant);
});

test('model advice enables other portrait-compatible directions and chooses only an original ordinary sample', async () => {
  const visual = 'A quiet portrait of the gardeners in their doorway.';
  assert.equal(await plan(studioReviewFixture({visual})), null);
  for (const [index, advice] of ['first', 'middle', 'last'].entries()) {
    const h = studioReviewFixture({visual, continuityEdit:advice});
    const marker = await plan(h);
    assert.equal(marker.sampleIndex,index);
    assert.equal(marker.sampleAtMs,visualSampleTimes(h.job.manifest.shots[0])[index]);
    assert.equal(marker.sourceFrameHash,h.prior.binding.frameHashes[index]);
  }
  for (const advice of ['none','unspecified',4,null]) {
    assert.equal(await plan(studioReviewFixture({continuityEdit:advice})), null);
  }
  for (const version of [undefined,2]) {
    const h = studioReviewFixture({continuityEdit:'first'});
    h.seed(h.receiptPath,{...h.prior,continuityEditVersion:version});
    assert.equal(await plan(h),null);
  }
});

test('named cast requires original consistent appearance and cast and explicit positive compositional advice', async () => {
  const settings = {namedCast:true,visual:'Fictional Ada poses in the garden.',decision:verifiedCast};
  assert.equal((await plan(studioReviewFixture({...settings,continuityEdit:'last'})))?.sampleIndex,2);
  assert.equal(await plan(studioReviewFixture(settings)),null);
  for (const dimension of ['appearance','cast']) {
    for (const value of ['unverifiable','mismatch']) {
      assert.equal(await plan(studioReviewFixture({...settings,continuityEdit:'last',decision:{...verifiedCast,[dimension]:value}})),null);
    }
  }
});

test('action, integrity, dialogue, overlays and other unresolved findings disqualify even explicit advice', async () => {
  for (const decision of [
    {wardrobe:'unverifiable'}, {sceneAction:'unverifiable'}, {sceneAction:'mismatch'}, {imageIntegrity:'mismatch'},
    {appearance:'mismatch'}, {cast:'mismatch'}, {findings:['wardrobe-change','wrong-action']},
    {findings:['wardrobe-change','wardrobe-change']}, {findings:['insufficient-visible-evidence']},
    {...verifiedCast,findings:['wardrobe-change','insufficient-visible-evidence']},
  ]) assert.equal(await plan(studioReviewFixture({decision,continuityEdit:'middle'})),null);
  assert.equal(await plan(studioReviewFixture({dialogue:'The garden is ready.',continuityEdit:'first'})),null);
  assert.equal(await plan(studioReviewFixture({visual:'Opening title: "Gardeners". A still portrait.',continuityEdit:'first'})),null);
});

test('recovery belongs to exactly one ordinary original pre-render film and never targets a provider cutaway', async () => {
  for (const mutate of [
    h => h.email='someone-else@example.invalid',
    h => h.job.mode='operator',
    h => h.job.partialCorrection={version:1},
    h => h.job.visualReviewRecovery={version:1},
    h => h.job.visualEvidenceRecovery={version:1},
    h => h.job.visualFinalEditorialRecovery={version:1},
    h => h.job.finishingFailure.reason='SPEECH_REVIEW_REQUIRED',
    h => h.job.studioReviewEdit={version:1},
    h => h.job.shots[0].recovery={},
    h => h.job.prerenderCutaway={state:'completed',shotId:h.job.shots[0].id},
    h => h.job.shots[1].recovery={},
    h => h.job.prerenderCutaway={state:'completed',shotId:h.job.shots[1].id},
    h => h.records.delete(preRenderPath(h.email,h.id)),
    h => h.job.authorization.budgetCents-=1,
    h => h.job.manifest.shots[0].visual='changed after authorization',
    h => h.job.shots[0].output.sizeBytes+=100,
    h => h.proof.reviewVersion=7,
    h => h.proof.passed=true,
    h => h.proof.receiptPath=h.jobPath,
    h => h.seed(h.receiptPath,{...h.prior,state:'running'}),
    h => h.seed(h.receiptPath,{...h.prior,version:7}),
    h => h.seed(h.receiptPath,{...h.prior,model:'other-model'}),
  ]) {
    const h=studioReviewFixture();
    mutate(h);
    assert.equal(await plan(h),null,mutate.toString());
  }
});

test('finishing and delivery revalidate source receipt, original grant and siblings after purchase without another attempt', async () => {
  const h=studioReviewFixture(), marker=await plan(h);
  h.job.studioReviewEdit=marker;
  assert.equal(await plan(h),null);
  h.job.status='completed';
  h.records.delete(h.queuePath);
  h.records.delete(`production/prerenders/${h.job.ownerHash}/active.json`);
  h.seed('billing/orders/'+h.grant.orderId+'.json',{status:'paid'});
  assert.deepEqual(await verify(h),marker);
  h.job.studioReviewEdit={...marker,sampleAtMs:0};
  await assert.rejects(verify(h),{code:'STUDIO_REVIEW_EDIT_INELIGIBLE'});
  h.job.studioReviewEdit=marker;
  h.job.shots[1].output.sizeBytes+=1;
  await assert.rejects(verify(h),{code:'STUDIO_REVIEW_EDIT_INELIGIBLE'});
  h.job.shots[1].output.sizeBytes-=1;
  h.seed(h.receiptPath,{...h.prior,attempts:2});
  await assert.rejects(verify(h),{code:'STUDIO_REVIEW_EDIT_INELIGIBLE'});
  h.seed(h.receiptPath,h.prior);
  h.seed(preRenderPath(h.email,h.id),{...h.grant,pricingRevision:5});
  await assert.rejects(verify(h),{code:'STUDIO_REVIEW_EDIT_INELIGIBLE'});
});

test('legacy discovery rejects ambiguity, foreign or malformed entries, excessive listing and unavailable records', async () => {
  const h=studioReviewFixture();
  const binding={...h.prior.binding,frameHashes:h.prior.binding.frameHashes.map(hash=>digest(hash))}, bindingHash=sha(binding);
  h.seed(visualReceiptPath(h.job.ownerHash,h.id,bindingHash),{...h.prior,binding,bindingHash});
  assert.equal(await find(h),null);
  const other=studioReviewFixture();
  const foreign='production/visual-reviews/'+digest('other')+'/'+other.id+'/'+bindingHash+'.json';
  for (const page of [
    {blobs:[{pathname:foreign}]}, {blobs:Array(201).fill({pathname:other.receiptPath})},
    {blobs:[{pathname:other.receiptPath}],hasMore:true},
  ]) {
    assert.equal(await findStudioReviewEditProof(other,{read:other.read,listBlobs:async ({prefix,limit})=>{
      assert.equal(prefix,`production/visual-reviews/${other.job.ownerHash}/${other.id}/`);
      assert.ok(limit<=100); return page;
    }}),null);
  }
  other.seed(other.receiptPath,{...other.prior,bindingHash:'bad'});
  assert.equal(await find(other),null);
  other.job.finishingFailure.state='retrying';
  assert.equal(await findStudioReviewEditProof(other,{listBlobs:()=>{throw Error('unexpected listing');}}),null);
  const clean=studioReviewFixture(), offline=Object.assign(Error('storage unavailable'),{code:'ECONNRESET'});
  await assert.rejects(planStudioReviewEdit(clean,{read:async()=>{throw offline;}}),e=>e===offline);
  await assert.rejects(findStudioReviewEditProof(clean,{read:clean.read,listBlobs:async()=>{throw offline;}}),e=>e===offline);
});
