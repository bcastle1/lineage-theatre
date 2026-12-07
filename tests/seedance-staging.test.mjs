import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {buildFilmManifest,fictionalOperatorProject} from '../api/_lib/film-production.mjs';
import {planSeedanceShots,savedSeedancePlanningOptions} from '../api/_lib/kling-film-plan.mjs';
import {falPlan,falShotInput} from '../api/_lib/fal-production.mjs';
import {authoredSceneWindows} from '../api/_lib/seedance-staging.mjs';

const sha=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function workshop(){
  const p=fictionalOperatorProject();
  p.duration=60;
  const scene=p.scenes[0];
  p.scenes=[
    {...scene,title:'00:00–00:14 | Opening the shutters',narration:'A small workshop opens.',
      visual:'In thin daylight: Ada opens the workshop shutters. Alice brings the work inside. Title over movement: The Press.',dialogue:''},
    {...scene,title:'00:14–00:28 | Setting the type',narration:'They work side by side.',
      visual:'Alice turns the type toward Ada. Ada steadies the metal frame. Let the rattle carry the cut. No music yet.',dialogue:''},
    {...scene,title:'00:28–00:45 | Proof',narration:'',
      visual:'Alice looks at the loose type. At her answer Alice loosens the clamp. Ada gives her the proof and they read it together.',
      dialogue:'Fictional Alice: Shall I reset it?\nFictional Ada: Turn that letter, please.'},
    {...scene,title:'00:45–01:00 | Last sheet',narration:'The press gets the last word.',
      visual:'In warm lamplight Ada unfolds a page. Alice passes it to her. A quiet fiddle phrase comes in under the scrape of the press. Hold the two-shot with the disclosure: Based on a true story. Some scenes, dialogue and supporting characters are dramatized.',dialogue:''},
  ];return p;
}

test('a timed biography moves from action to reaction with motivated light, prop continuity and separate dialogue turns',()=>{
  const p=workshop(),m=planSeedanceShots(buildFilmManifest(p).manifest);
  assert.equal(m.productionPlan.stagingVersion,1);
  assert.deepEqual(m.shots.map(s=>s.startMs),[0,7000,14000,21000,28000,37000,45000,53000]);
  const plan=falPlan(m,'seedance');
  assert.equal(plan.generatedSeconds,60);
  const [opening,inside,work,clamp,question,answer,lighting,last]=plan.shots;
  assert.equal(opening.staging.transition,'opening');
  assert.equal(inside.staging.previousAction,opening.staging.lastAction);
  assert.equal(work.staging.transition,'new-scene');
  assert.equal(inside.staging.lightingCue,'thin daylight');
  assert.equal(lighting.staging.lightingCue,'warm lamplight');assert.equal(last.staging.lightingCue,'warm lamplight');
  assert.equal(question.staging.speechMode,'on-camera');assert.deepEqual(question.staging.speakerIds,['alice']);
  assert.deepEqual(answer.staging.speakerIds,['ada']);assert.equal(answer.staging.speechMode,'on-camera');
  assert.equal(question.staging.lastAction,'Alice looks at the loose type.');
  assert.match(answer.staging.firstAction,/At her answer/);assert.match(answer.staging.lastAction,/proof/);
  assert.ok(!plan.shots.some(s=>/title over movement|disclosure|fiddle|no music/i.test(s.visualBeat)));
  assert.equal(clamp.staging.audioCue,'Let the rattle carry the cut. No music yet.');
  assert.match(last.staging.audioCue,/fiddle/);assert.doesNotMatch(last.visualBeat,/with the$/);
  const questionInput=falShotInput(m,question,'seedance',{}),answerInput=falShotInput(m,answer,'seedance',{});
  assert.match(questionInput.prompt,/Frame Fictional Alice delivering/);assert.match(answerInput.prompt,/Frame Fictional Ada delivering/);
  assert.equal(questionInput.prompt.includes('Turn that letter, please.'),false);
  assert.match(answerInput.prompt,/Preceding image, continuity reference only: Alice looks at the loose type/);
  assert.doesNotMatch(answerInput.prompt,/A small workshop opens/);
  assert.match(falShotInput(m,last,'seedance',{}).prompt,/Source lighting cue: warm lamplight\./);
  for(const mutate of [s=>s.staging.speakerIds.reverse().push('other'),s=>s.staging.previousAction='Another scene',s=>s.staging.lightingCue='rainbow']) {
    const changed=structuredClone(m);mutate(changed.shots[4]);assert.throws(()=>falPlan(changed,'seedance'));
  }
});

test('off-camera lines, unmatched labels and an unsplit exchange retain their distinct staging modes',()=>{
  const p=workshop();p.duration=15;
  p.scenes=p.scenes.slice(0,3).map((s,i)=>({...s,title:'Cut '+i,narration:'',visual:'Ada holds the page. Alice checks the margin.',
    dialogue:['Fictional Alice (O.S.): A spot.','Unknown Reader: A mark.','Fictional Ada: Which?\nFictional Alice: Here.'][i]}));
  const m=planSeedanceShots(buildFilmManifest(p).manifest);
  assert.deepEqual(m.shots.map(s=>s.staging.speechMode),['off-camera','unassigned','exchange']);
  assert.deepEqual(m.shots[2].staging.speakerIds,['ada','alice']);
  assert.match(falShotInput(m,m.shots[0],'seedance',{}).prompt,/assigned performer off camera/);
  assert.equal(authoredSceneWindows([{title:'00:00–00:05 First'},{title:'00:06–00:15 Gap'}],15),null);
});

test('short scenes respect an explicit move between settings and a source-timed line even after an action-only opening',()=>{
  const p=workshop();p.duration=30;
  p.scenes=p.scenes.slice(0,3).map((s,i)=>({...s,narration:'',...[
    {title:'00:00–00:09 | The order',visual:'Ada sets down the paper. Alice opens the order. Back at the workshop, Ada folds the paper.',
      dialogue:'Fictional Ada: Is it ready?\nFictional Alice: It is.'},
    {title:'00:09–00:19 | Transport',visual:'The box rolls onto a ferry. Cut to a red cart crossing the green meadow.',dialogue:''},
    {title:'00:19–00:30 | At the door',visual:'Ada laces her boots. Alice picks up the box. Ada holds out her hand. Alice takes it.',
      dialogue:'Fictional Ada: Come along.'},
  ][i]}));
  p.script='00:00–00:09 THE ORDER\nAda sets down the paper. Alice opens the order.\nADA  Is it ready?\nALICE  It is.\nBack at the workshop, Ada folds the paper.\n'
    +'00:09–00:19 TRANSPORT\nThe box rolls onto a ferry. Cut to a red cart crossing the green meadow.\n'
    +'00:19–00:30 AT THE DOOR\nAda laces her boots. Alice picks up the box. Ada holds out her hand.\nADA  Come along.\nAlice takes it.';
  const m=planSeedanceShots(buildFilmManifest(p).manifest,{screenplayText:p.script});
  assert.equal(falPlan(m,'seedance').generatedSeconds,30);
  assert.deepEqual(m.shots.map(s=>s.staging.speechMode),['exchange','none','none','none','none','on-camera']);
  assert.deepEqual(m.shots.filter(s=>s.staging.transition==='scripted-cut').map(s=>s.id),['shot-002','shot-004']);
  assert.doesNotMatch(m.shots[2].visualBeat,/cart/);assert.doesNotMatch(m.shots[3].visualBeat,/ferry/);
  assert.equal(m.shots[5].dialogue,'Fictional Ada: Come along.');
  const corrupt=structuredClone(m);corrupt.shots[1].staging.speechMode='on-camera';
  assert.throws(()=>planSeedanceShots(corrupt));assert.throws(()=>falPlan(corrupt,'seedance'));
});

test('saved paced films reproduce the deployed previous manifest and provider payload bytes',()=>{
  const project={...fictionalOperatorProject(),duration:60},base=buildFilmManifest(project).manifest;
  const old=planSeedanceShots(base,{pacingVersion:1,stagingVersion:0});
  assert.deepEqual(savedSeedancePlanningOptions(old),{pacingVersion:1,stagingVersion:0});
  assert.equal(planSeedanceShots(old),old);
  assert.equal(sha(old),'0d7bf741225f94de8b5c7e283ed7bdf90083eef8214327546e8fcdea7ee51ea3');
  assert.equal(sha(old.shots.map(s=>falShotInput(old,s,'seedance',{}))),'7c1fda73cac88dc38b76d311e8472ec4c413988e4a41b12653d4ce29162abc02');
  for(const version of [0,2,'1']){
    const changed=structuredClone(old);changed.productionPlan.stagingVersion=version;assert.throws(()=>falPlan(changed,'seedance'));
    assert.throws(()=>planSeedanceShots(changed));
  }
});
