import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../api/_lib/auth.mjs';
import { createFilmProductionService } from '../api/_lib/film-production.mjs';
import { createProductionQueue } from '../api/_lib/production-queue.mjs';
import { markFinishingFailure } from '../api/_lib/film-finishing-diagnostics.mjs';
import { selectContinuitySegment } from '../api/_lib/film-continuity-selection.mjs';
import { garmentGradeRegistrationPath } from '../api/_lib/studio-garment-grade.mjs';
import { splitCutFixture } from './fixtures/wordless-continuity.mjs';

const mismatch={stage:'visual-review',reason:'VISUAL_CONTINUITY_MISMATCH'};
const hash=value=>digest(JSON.stringify(value));

async function setup({wrongProof=false}={}) {
  const h=await splitCutFixture(), selection={shotId:h.shot.id,bindingHash:h.prior.bindingHash};
  await selectContinuitySegment({job:h.job,prior:h.prior,shotId:h.shot.id,frameHashes:h.frameHashes},
    {...h.deps,authorize:async()=>true,decide:async()=>'none'});
  h.seed(h.ticketPath,{...(await h.read(h.ticketPath)).value,state:'attention',lastFailure:mismatch,lastResult:'REVIEW_REQUIRED',
    nextAttemptAt:0,lease:null,studioEditChecked:true,continuitySelectionChecked:true,continuitySelection:selection});
  const registrationPath=garmentGradeRegistrationPath(h.job);
  let plans=0,assemblies=0;
  const film=createFilmProductionService({readRecordImpl:h.read,writeRecordImpl:h.deps.write,now:h.deps.now,
    planRegisteredGarmentGrade:async({job})=>{
      plans++;assert.equal(job.finishingFailure.state,'attention');
      const registration=(await h.read(registrationPath)).value;
      return {policy:'studio-garment-grade-v1',registrationHash:hash(registration),shotId:h.shot.id,
        priorBindingHash:wrongProof?digest('different refusal'):selection.bindingHash};
    }});
  const queue=createProductionQueue({film,read:h.read,write:h.deps.write,now:h.deps.now,listBlobs:h.deps.listBlobs,
    findSelectionFailure:async()=>assert.fail('A registration cannot reopen supplemental advice')});
  const assemble=async({job,continuitySelectionShotId})=>{
    assemblies++;assert.equal(continuitySelectionShotId,undefined);assert.equal(job.studioReviewEdit.policy,'studio-garment-grade-v1');
    assert.deepEqual(job.shots,h.job.shots);assert.deepEqual(job.studioInsert,h.job.studioInsert);
    throw markFinishingFailure(Object.assign(new Error('Definitive graded review mismatch'),{code:mismatch.reason}),mismatch.stage,mismatch.reason);
  };
  const run=()=>queue.runTicket(h.ticketPath,{assemble});
  return {...h,registrationPath,run,counts:()=>({plans,assemblies})};
}

test('a paused cut picks up its one registered grade after a none verdict; an unsuccessful graded review stays stopped',async()=>{
  const h=await setup(), before=await h.read(h.ticketPath);
  for(let i=0;i<3;i++) assert.equal((await h.run()).state,'skipped');
  assert.deepEqual(await h.read(h.ticketPath),before);assert.deepEqual(h.counts(),{plans:0,assemblies:0});
  const registration={fixture:'operator-selected matte',hash:digest('private verified bytes')};
  h.seed(h.registrationPath,registration);
  assert.equal((await h.run()).state,'attention');
  const ticket=(await h.read(h.ticketPath)).value;assert.equal(ticket.garmentGradeRegistrationHash,hash(registration));
  assert.deepEqual(h.counts(),{plans:1,assemblies:1});assert.equal((await h.read(h.jobPath)).value.media,undefined);
  h.seed(h.ticketPath,{...ticket,nextAttemptAt:0});assert.equal((await h.run()).state,'skipped');
  assert.deepEqual(h.counts(),{plans:1,assemblies:1});
});

test('a mismatched grade or an existing order cannot restart advice or pass the film to the editor',async()=>{
  for (const scenario of ['different-proof','order']) {
    const h=await setup({wrongProof:scenario==='different-proof'});
    h.seed(h.registrationPath,{fixture:'existing registration'});
    if(scenario==='order') h.seed('payments/orders/'+h.grant.orderId+'.json',{status:'captured'});
    assert.equal((await h.run()).state,'attention');
    const ticket=(await h.read(h.ticketPath)).value;h.seed(h.ticketPath,{...ticket,nextAttemptAt:0});
    assert.equal((await h.run()).state,'skipped');
    assert.deepEqual(h.counts(),{plans:scenario==='order'?0:1,assemblies:0});
    assert.equal((await h.read(h.jobPath)).value.studioReviewEdit,undefined);
  }
});
