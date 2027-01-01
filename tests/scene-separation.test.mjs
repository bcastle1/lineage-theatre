import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFilmManifest, fictionalOperatorProject } from '../api/_lib/film-production.mjs';
import { planSeedanceShots, savedSeedancePlanningOptions } from '../api/_lib/kling-film-plan.mjs';
import { falPlan, falShotInput } from '../api/_lib/fal-production.mjs';
import { FAL_MODELS } from '../api/_lib/fal-client.mjs';
import { separateScene } from '../api/_lib/scene-separation.mjs';

const speech = FAL_MODELS.seedance26Text, action = FAL_MODELS.kling45Text;
const options = {engineRoutingVersion:1,sceneSeparationVersion:1};

function source(visual, dialogue, narration='') {
  const p = fictionalOperatorProject();
  p.characters[0].name='Ada';
  p.characters[1].name='Alice';
  p.scenes=[{...p.scenes[0],title:'00:00-00:15 | The gate',visual,dialogue,narration}];
  return buildFilmManifest(p).manifest;
}

function plan(base, expected, extra={}) {
  const manifest=planSeedanceShots(base,{...options,...extra});
  assert.deepEqual(falPlan(manifest,'seedance').shots.map(s=>s.endpoint),expected);
  assert.deepEqual(manifest.screenplay,base.screenplay);
  assert.equal(manifest.shots.map(s=>s.dialogue).filter(Boolean).join('\n'),base.shots[0].dialogue);
  let at=0;
  for (const shot of manifest.shots) {
    assert.equal(shot.startMs,at);
    assert.ok(shot.targetDurationMs>=4000);
    at+=shot.targetDurationMs;
    const input=falShotInput(manifest,shot,'seedance',{});
    if (!shot.dialogue && !shot.narration) {
      assert.match(input.prompt,/Nobody speaks/);
      for (const line of base.shots[0].dialogue.split('\n').filter(Boolean)) assert.ok(!input.prompt.includes(line));
    }
  }
  assert.equal(at,15000);
  assert.deepEqual(planSeedanceShots(base,{...savedSeedancePlanningOptions(manifest),...extra}),manifest);
  return manifest;
}

test('independent actions surround a line, synchronous movement stays with the speaker',()=>{
  const base=source('Alice opens the gate. Ada asks while raising her hand. Alice turns away.','Ada: Are you leaving?');
  const {shots}=plan(base,[action,speech,action]);
  assert.deepEqual(shots.map(s=>s.visualBeat),['Alice opens the gate.','Ada asks while raising her hand.','Alice turns away.']);
  assert.deepEqual(shots[1].staging.speakerIds,['ada']);
  assert.deepEqual(shots.map(s=>s.targetDurationMs),[5000,5000,5000]);
});

test('silent reaction between two lines keeps turns, effects and camera direction in order',()=>{
  const base=source('Ada asks. Alice catches the key. A bell. Hold on the close-up. After a pause Alice replies with a smile.','Ada: Ready?\nAlice: Yes, I am.');
  const {shots}=plan(base,[speech,action,speech]);
  assert.deepEqual(shots.map(s=>s.staging.speakerIds),[['ada'],[],['alice']]);
  assert.deepEqual(shots.map(s=>s.staging.audioCue),[null,'A bell.',null]);
  assert.deepEqual(shots.map(s=>s.coverage.includes('Hold on the close-up.')),[false,true,false]);
  assert.equal(shots[1].visualBeat,'Alice catches the key.');
});

test('relative directions and camera framing are not spoken turns or independent movements',()=>{
  const base=source('Intimate close two-shot. Ada asks. After her line, Alice turns. Alice responds.','Ada: Ready?\nAlice: Yes.');
  const {shots}=plan(base,[speech,action,speech]);
  assert.equal(shots[1].visualBeat,'After her line, Alice turns.');
  assert.equal(shots[2].dialogue,'Alice: Yes.');
});

test('verified source turn between actions gets its own shot without replaying either action',()=>{
  const base=source('Alice folds a note. Ada crosses the yard.','Alice: Keep this safe.');
  const screenplayText='00:00-00:15 | The gate\nAlice folds a note.\nAlice: Keep this safe.\nAda crosses the yard.';
  const {shots}=plan(base,[action,speech,action],{screenplayText});
  assert.equal(shots[0].visualBeat,'Alice folds a note.');
  assert.doesNotMatch(shots[1].visualBeat,/folds|crosses/);
  assert.equal(shots[2].visualBeat,'Ada crosses the yard.');
  assert.equal(shots[1].staging.speechMode,'on-camera');
});

test('wordless insert and scripted change of location keep separate framing and casts',()=>{
  const base=source('A rope draws the crate aboard the ferry. Green water slaps the hull. Cut to the meadow where Ada asks her sister.','Ada: Did you see that?');
  const {shots}=plan(base,[action,speech]);
  assert.equal(shots[0].staging.grounding.objectOnly,true);
  assert.equal(shots[1].staging.transition,'scripted-cut');
  assert.deepEqual(shots[1].staging.speakerIds,['ada']);
});

test('a required location cut wins when there is no time for a second insert',()=>{
  const base=source('Ada raises her hand. Cut to the train where Alice lifts her bag. Alice asks her sister.','Alice: Are you going?');
  const cuts=separateScene({...base.shots[0],targetDurationMs:10000},null,null,base);
  assert.deepEqual(cuts.map(c=>[c.actionStart,c.dialogue]),[[0,''],[1,'Alice: Are you going?']]);
});

test('a simultaneous gesture never gets replayed without its line',()=>{
  plan(source('Ada smiles as she says the words.','Ada: Come inside.'),[speech]);
  plan(source('Ada smiles as she says the words, then Alice runs down the hill.','Ada: Come inside.'),[speech,action]);
});

test('keep the trailer introduction, title and dialogue in sequence',()=>{
  const base=source('Ada says goodbye. Alice boards the train.','Ada: Take care.');
  const m=plan(base,[speech,action],{trailerVersion:1});
  assert.equal(m.shots[0].narration,m.trailer.opening.text);
  assert.ok(m.shots[0].targetDurationMs>m.trailer.opening.durationMs);
  assert.equal(m.trailer.endCard.endMs,15000);
  assert.equal(m.shots[1].narration,'');
});

test('short or crowded scenes keep their words, fractional seconds do not increase billed time',()=>{
  const base=source('Ada smiles. She admits the truth. Alice walks away.','Ada: All six of the letters in that box were meant for you alone.');
  const timed=ms=>separateScene({...base.shots[0],targetDurationMs:ms},null,null,base);
  assert.equal(timed(7999),null);
  assert.equal(timed(8500).length,1);
  const cuts=timed(10500);
  assert.deepEqual(cuts.map(c=>c.dialogue),[base.shots[0].dialogue,'']);
  assert.deepEqual(cuts.map(c=>c.targetDurationMs),[6000,4500]);
  assert.equal(cuts.reduce((n,c)=>n+Math.ceil(c.targetDurationMs/1000),0),11);
  assert.throws(()=>planSeedanceShots(source('Ada asks. Alice runs.','Ada: '+'why '.repeat(60)),options),{code:'FILM_SPEECH_TOO_LONG'});
});

test('separation requires versioned grounding and rejects changed or missing action ranges',()=>{
  const base=source('Alice opens the gate. Ada replies. Alice shuts the gate.','Ada: Leave it open.');
  const m=plan(base,[action,speech,action]);
  for (const value of [-1,0,1.5,4,undefined]) {
    const changed=structuredClone(m);
    changed.shots[1].actionStart=value;
    assert.throws(()=>planSeedanceShots(changed),/staging/);
  }
  assert.throws(()=>planSeedanceShots(base,{sceneSeparationVersion:1}),/separation/);
  assert.throws(()=>planSeedanceShots(base,{...options,cutGroundingVersion:0}),/separation/);
  delete m.productionPlan.sceneSeparationVersion;
  assert.throws(()=>planSeedanceShots(m),/staging/);
});
