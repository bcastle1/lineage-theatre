import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFilmManifest,fictionalOperatorProject } from '../api/_lib/film-production.mjs';
import { planSeedanceShots,savedSeedancePlanningOptions } from '../api/_lib/kling-film-plan.mjs';
import { falPlan,falShotInput } from '../api/_lib/fal-production.mjs';
import { FAL_MODELS } from '../api/_lib/fal-client.mjs';
import { visualSceneContext } from '../api/_lib/film-visual-review.mjs';
import { shotEdit } from '../api/_lib/shot-continuity.mjs';

const options={engineRoutingVersion:1,sceneSeparationVersion:1,shotContinuityVersion:1};
const input=(m,i,refs={})=>falShotInput(m,m.shots[i],'seedance',refs);
const refs={ada:'data:image/jpeg;base64,YWRh',alice:'data:image/jpeg;base64,YWxpY2U='};
const watch=[
  ['Tight angled two-shot. He looks down, draws a small round brass pocket watch from his waistcoat and lays it in her open left palm, chain and all. She looks at him, surprised.','Ada: Your mother wanted you to have this.'],
  ['Alice holds the watch still at her chest in her left hand. Alice asks a question.','Alice: Was it hers?'],
];

function source(scenes, photos=0, duration=10) {
  const p=fictionalOperatorProject();
  p.characters[0].name='Ada';
  p.characters[1].name='Alice';
  p.duration=scenes.length*duration;
  const time=i=>'00:'+String(i*duration).padStart(2,'0');
  p.scenes=scenes.map(([visual,dialogue=''],i)=>({...p.scenes[0],visual,dialogue,narration:'',
    title:time(i)+'-'+time(i+1)+' | Platform',characterIds:i%2?['alice','ada']:['ada','alice']}));
  if (photos) {
    for (const [i,c] of p.characters.entries()) {
      const id=(i%photos?'33333333':'22222222')+'-3333-4444-8555-666666666666';
      if (i<photos) p.sources.push({id,name:'Portrait'+i+'.jpg',type:'image/jpeg',text:''});
      c.referencePhotoId=id;
      c.sourceIds.push(id);
    }
  }
  const base=buildFilmManifest(p).manifest;
  if (photos) for (const c of base.screenplay.characters) {
    c.referencePhoto={version:1,sourceId:c.referencePhotoId,ownerHash:'a'.repeat(64),sha256:'b'.repeat(64),
      normalizedSha256:'c'.repeat(64),contentType:'image/jpeg',sizeBytes:200,etag:'test',normalization:'jpeg-1600-q90-v1'};
  }
  return base;
}

test('the watch changes hands once, after the dialogue, with the same spoken lines and timeline',()=>{
  const base=source(watch), m=planSeedanceShots(base,options);
  const prior=planSeedanceShots(base,{...options,shotContinuityVersion:0});
  const clock=film=>falPlan(film,'seedance').shots.map(s=>[s.startMs,s.targetDurationMs,s.dialogue,s.endpoint]);
  assert.deepEqual(clock(m),clock(prior));
  assert.deepEqual(clock(m).slice(0,2).map(s=>s[3]),[FAL_MODELS.seedance26Text,FAL_MODELS.kling45Text]);
  assert.equal(m.shots[0].staging.edit.performanceOnly,true);
  assert.ok(m.shots[0].staging.edit.before.includes('transfer'));
  assert.match(input(m,0).prompt,/End before any exchange/);
  assert.match(input(m,0).prompt,/hands and objects below frame/);
  assert.doesNotMatch(input(m,0).prompt,/lays it|pocket watch|carry the movement|observable change/i);
  assert.equal(m.shots.filter(s=>s.staging.edit.owned.includes('transfer')).length,1);
  assert.match(input(m,1).prompt,/lays it in her open left palm/);
  assert.doesNotMatch(input(m,1).prompt,/Your mother|Preceding image/);
  assert.match(input(m,2).prompt,/recipient already has the item/);
  assert.doesNotMatch(input(m,2).prompt,/lays it|draws a small/);
  assert.match(input(prior,0).prompt,/carry the movement to its written conclusion/);
  for (const film of [m,prior]) assert.deepEqual(planSeedanceShots(base,savedSeedancePlanningOptions(film)),film);
});

test('a handoff explicitly during speech stays with the speaker, then the reaction starts with possession settled',()=>{
  const m=planSeedanceShots(source([['Ada hands Alice the watch while she speaks. Alice smiles.','Ada: Keep it.']],0,15),options);
  assert.ok(m.shots[0].staging.edit.owned.includes('transfer'));
  assert.equal(m.shots[0].staging.edit.performanceOnly,false);
  assert.match(input(m,0).prompt,/Show one continuous exchange/);
  assert.doesNotMatch(input(m,0).prompt,/below frame/);
  assert.match(input(m,1).prompt,/Alice already holds the watch/);
  assert.doesNotMatch(input(m,1).prompt,/hands Alice|Keep it/);
});

test('following cuts retain the described place and named recipient without replaying the exchange',()=>{
  const m=planSeedanceShots(source([['At the pier, Ada hands Alice the silver watch. Alice smiles.']],0,20),options);
  for (let i=1;i<m.shots.length;i++) {
    const {prompt}=input(m,i);
    assert.match(prompt,/At the pier/);
    assert.match(prompt,/Alice already holds the silver watch/);
    assert.doesNotMatch(prompt,/hands Alice/);
  }
});

test('fixed actor and reference mapping survives reordered cast and changes of engine',()=>{
  for (const n of [1,2]) {
    const m=planSeedanceShots(source(watch,n),options);
    const inputs=m.shots.map((s,i)=>input(m,i,refs));
    for (const req of inputs) {
      assert.deepEqual(req.image_urls,n===1?[refs.ada]:[refs.ada,refs.alice]);
      assert.match(req.prompt,/Actor 1 · Ada \(@Image1\)/);
      assert.ok(req.prompt.includes('Actor 2 · Alice (@Image'+n+')'));
      assert.doesNotMatch(req.prompt,/22222222|33333333|@Image3/);
    }
    const seeds=inputs.filter(req=>req.task==='reference').map(req=>req.seed);
    assert.ok(seeds.length>=2 && seeds.every(seed=>Number.isInteger(seed) && seed===seeds[0]));
    assert.equal(inputs[1].seed,undefined);
    assert.throws(()=>input(m,0,{}));
  }
});

test('literal appearance carries forward without repeating choreography or overriding a change',()=>{
  const m=planSeedanceShots(source([['Ada wears a red coat.'],['Alice listens.'],['Ada wears a blue coat.'],['Ada waits.'],['Ada removes the coat.']]),options);
  assert.match(input(m,1).prompt,/Established look: a red coat/);
  assert.doesNotMatch(input(m,2).prompt,/red coat/);
  assert.match(input(m,3).prompt,/Established look: a blue coat/);
  assert.doesNotMatch(input(m,4).prompt,/blue coat/);
  for (const visual of ['Ada wears a red coat. Ada removes the coat.','Ada wears a red coat.']) {
    const next=visual.endsWith('the coat.')?'Ada walks onward.':'Years later, Ada walks onward.';
    const change=planSeedanceShots(source([[visual],[next]]),options);
    assert.doesNotMatch(input(change,change.shots.length-1).prompt,/red coat/);
  }
});

test('long inserts keep the objects in view without another movement, actor or photo',()=>{
  const m=planSeedanceShots(source([['A rope draws the crate aboard the ferry.']],2,20),options);
  assert.ok(m.shots.length>1);
  for (const [i,s] of m.shots.entries()) {
    const req=input(m,i);
    assert.equal(s.staging.grounding.objectOnly,true);
    assert.equal(req.image_urls,undefined);
    assert.doesNotMatch(req.prompt,/Actor 1|@Image/);
    assert.ok(req.prompt.includes(visualSceneContext({manifest:m},s).coverage));
    if (i) {
      assert.match(req.prompt,/rope.*crate.*ferry/);
      assert.doesNotMatch(req.prompt,/draws|Follow the scripted object movement/);
      assert.equal(s.staging.edit.continuation,true);
    }
  }
});

test('no invented exchange, pickup or incompatible gate positions from incidental wording',()=>{
  const edit=(a,b=1)=>shotEdit(a,0,b,{dialogue:'Ada: Wait.',narration:''},/Cut to/);
  for (const phrase of ['Ada holds her hands close to her chest.','Ada passes the old church.','Ada draws a breath.','Ada gives her a smile.']) {
    const {owned}=edit([phrase]);
    assert.ok(!owned.includes('transfer') && !owned.includes('pickup'));
  }
  assert.deepEqual(edit(['Ada asks.','Alice opens the box.','Alice closes it.']).before,['opening']);
  assert.deepEqual(edit(['Ada asks.','Cut to the station.','Alice hands Ada the ticket.']).before,[]);
});

test('revalidation rejects reassigned cuts and incompatible versions',()=>{
  const m=planSeedanceShots(source(watch),options);
  for (const change of [f=>f.shots[0].staging.edit.before=[], f=>f.shots[1].staging.edit.from=0,
    f=>delete f.productionPlan.shotContinuityVersion, f=>f.productionPlan.shotContinuityVersion=2]) {
    const copy=structuredClone(m);change(copy);
    assert.throws(()=>falPlan(copy,'seedance'));
  }
  assert.throws(()=>planSeedanceShots(source(watch),{...options,sceneSeparationVersion:0}));
});
