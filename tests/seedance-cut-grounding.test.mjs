import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {buildFilmManifest, fictionalOperatorProject} from '../api/_lib/film-production.mjs';
import {planSeedanceShots,savedSeedancePlanningOptions} from '../api/_lib/kling-film-plan.mjs';
import {falPlan,falShotInput} from '../api/_lib/fal-production.mjs';
import {visualReferenceContext,visualSceneContext} from '../api/_lib/film-visual-review.mjs';
import {FAL_MODELS} from '../api/_lib/fal-client.mjs';

const sha = value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function project(visuals, title='The workshop'){
  const p=fictionalOperatorProject();
  p.duration=30; p.title=title;
  p.scenes=visuals.map((visual,i)=>({...p.scenes[0],id:'scene-'+i,title:'Work '+i,visual,narration:'',dialogue:''}));
  return p;
}
const plan=p=>planSeedanceShots(buildFilmManifest(p).manifest);
const request=(m,s)=>falShotInput(m,s,'seedance',{}).prompt;

test('the saved staged v1 manifest reproduces its historical request bytes as new films adopt grounding',()=>{
  const p=fictionalOperatorProject(),base=buildFilmManifest(p).manifest;
  const old=planSeedanceShots(base,{cutGroundingVersion:0});
  const reloaded=planSeedanceShots(base,savedSeedancePlanningOptions(old));
  assert.deepEqual(reloaded,old);
  assert.equal(sha(old),'0f92d7a561bdc9d137eb8a91117e822a5a2df390a53e04b74cc3baee375ebf02');
  assert.equal(sha(old.shots.map(s=>falShotInput(old,s,'seedance',{}))),'800d15029c5e7806efae5b7780b1531039f89ea009a40daddef0d747551f81e8');
  const m=plan(p);assert.equal(m.productionPlan.cutGroundingVersion,2);
  assert.deepEqual(planSeedanceShots(base,savedSeedancePlanningOptions(m)),m);
  const forged=structuredClone(m);forged.shots[0].staging.grounding.objectOnly=true;
  assert.throws(()=>falPlan(forged,'seedance'));
  for (const version of [1,3,'2',null]) {const f=structuredClone(m);f.productionPlan.cutGroundingVersion=version;assert.throws(()=>falPlan(f,'seedance'));}
});

test('the exact renderer request carries a repeated prop through a change of setting; competing props, dyes, unrelated sources and decorative titles do not qualify',()=>{
  const promptFor=(initial,title,other,setup=()=>{})=>{
    const p=project([initial,'At the workbench, Ada secures the box.',other||'Alice unfolds the map.'],title);setup(p);
    const m=plan(p);const s=m.shots.find(s=>s.sceneIndex===1);return request(m,s);
  };
  assert.match(promptFor('Ada marks a blue steel box.','At the pier'),/Visible prop continuity for this action: blue steel box/);
  for(const prompt of [
    promptFor('A blue steel window overlooks the waiting box.','The Blue Steel Box'),
    promptFor('Ada marks a blue steel box.','At the pier','Ada measures a red box.'),
    promptFor('Ada marks a blue steel box.','At the pier','Alice repaints the box.'),
    promptFor('Ada marks a blue steel box.','At the pier','Alice opens her box. Ada opens his box.'),
    promptFor('Ada marks a blue steel box.','At the pier',undefined,p=>{p.sources.push({...p.sources[0],id:'other-source'});p.scenes[1].sourceIds=['other-source'];})
  ])assert.doesNotMatch(prompt,/blue steel box/i);
  const make=(fabric,line)=>{
    const p=project([fabric,'Ada folds the dress into a crate.','Alice opens the door.'],'The Black Taffeta Dress');p.scenes[0].dialogue=line;
    const m=plan(p);return request(m,m.shots.find(s=>s.sceneIndex===1));
  };
  assert.match(make('Ada measures a black taffeta skirt.','Fictional Alice: That is your dress.'),/black taffeta dress/i);
  assert.doesNotMatch(make('Ada measures a black taffeta curtain.','Fictional Alice: That is your dress.'),/black taffeta dress/i);
  assert.doesNotMatch(make('Ada measures a black taffeta skirt.','Fictional Alice: Open the door.'),/black taffeta dress/i);
  assert.doesNotMatch(make('Ada measures a black taffeta skirt. Alice hangs a coat.','Fictional Alice: That is your dress.'),/black taffeta dress/i);
});

test('depicted, negated, hypothetical or changed properties and ambiguous nouns never become renderer facts',()=>{
  for (const [first,second,forbidden,title] of [
    ['Ada holds a blue box.','The box is burgundy. Ada opens the box.','blue box'],
    ['A poster shows a blue steel box.','Ada opens the box.','blue steel box','The Blue Steel Box'],
    ['Ada opens a catalog advertising a blue silk dress.','Ada folds the dress.','blue silk dress','The Blue Silk Dress'],
    ['The tailor unfolds a page showing a blue silk dress.','Ada folds the dress.','blue silk dress'],
    ['Ada folds a blue silk dress.','Ada holds a page announcing the dress.','blue silk dress'],
    ['Ada imagines opening a blue steel box.','Ada opens the box.','blue steel box'],
    ['Ada never holds a blue steel box.','Ada opens the box.','blue steel box'],
    ['The bride wears a silver ring.','In the boxing gym the boy enters the ring.','silver ring'],
    ['Ada holds a blue box.','Alice touches the turquoise box. Ada opens the box.','blue box'],
  ]) {
    const m=plan(project([first,second,'Alice opens the door.'],title));
    for (const shot of m.shots.filter(s=>s.sceneIndex===1)) assert.ok(!shot.staging.grounding.props.includes(forbidden));
  }
});

test('an isolated object insert gets exactly its own action and no portrait; people, speech or ambiguous objects preserve the original cast and photo binding',()=>{
  const p=project(['Ada shows Alice the basket.','A rope draws the crate aboard the ferry. Green water slaps the hull. Cut to the meadow where Ada meets Alice.','Ada steadies the cart.']);
  const sourceId='22222222-3333-4444-8555-666666666666';
  p.sources.push({id:sourceId,name:'Portrait.jpg',type:'image/jpeg',text:''});p.characters[1].referencePhotoId=sourceId;p.characters[1].sourceIds.push(sourceId);
  const base=buildFilmManifest(p).manifest;
  base.screenplay.characters[1].referencePhoto={version:1,sourceId,ownerHash:'a'.repeat(64),sha256:'b'.repeat(64),
    normalizedSha256:'c'.repeat(64),contentType:'image/jpeg',sizeBytes:200,etag:'test',normalization:'jpeg-1600-q90-v1'};
  const m=planSeedanceShots(base),f=falPlan(m,'seedance');
  const object=f.shots.find(s=>s.visualBeat.startsWith('A rope')),actors=f.shots.find(s=>s.visualBeat.startsWith('Cut to the meadow'));
  assert.equal(object.staging.grounding.objectOnly,true);assert.deepEqual(object.characterIds,p.scenes[1].characterIds);
  assert.equal(object.endpoint,FAL_MODELS.seedanceText);const obj=falShotInput(m,object,'seedance',{});
  assert.equal(obj.image_urls,undefined);assert.doesNotMatch(obj.prompt,/Fictional Ada|Fictional Alice|meadow|basket|@Image|Preceding image/i);
  assert.match(obj.prompt,/A rope draws the crate aboard the ferry/);
  assert.deepEqual(visualReferenceContext({manifest:m},object),[]);const review=visualSceneContext({manifest:m},object);
  assert.deepEqual(review.castIds,[]);assert.equal(review.staging.previousAction,null);
  assert.ok(obj.prompt.includes(review.coverage));assert.doesNotMatch(JSON.stringify(review),/basket|meadow/i);
  assert.equal(actors.endpoint,FAL_MODELS.seedance);
  const refs={alice:'data:image/jpeg;base64,YWxpY2U='};
  assert.deepEqual(falShotInput(m,actors,'seedance',refs).image_urls,[refs.alice]);
  for (const direction of ['A rope pulls a sailor toward the deck.','The bell rings beside her hand.','The crate rolls past Ada.','A mysterious figure watches the door.']){
    const q=plan(project([direction,'Ada folds the paper.','Alice opens the door.']));
    assert.equal(q.shots[0].staging.grounding.objectOnly,false);assert.match(request(q,q.shots[0]),/Fictional Alice/);
  }
  const q=project(['The wheel turns.','Ada folds the paper.','Alice opens the door.']);q.scenes[0].dialogue='Fictional Ada: Stop.';
  const spoke=plan(q);assert.equal(spoke.shots[0].staging.grounding.objectOnly,false);assert.match(request(spoke,spoke.shots[0]),/Stop\./);
});

test('an established worn garment follows the named wearer only while wardrobe state stays explicit',()=>{
  const get=(action)=>{
    const p=project(['Ada sets down the map.',action+' Alice starts for the door. Alice points outdoors.','Ada opens a window.']);
    p.scenes[1].title='00:06–00:24 | Door';p.scenes[0].title='00:00–00:06 | Map';p.scenes[2].title='00:24–00:30 | Window';
    const m=plan(p);return m.shots.filter(s=>s.sceneIndex===1).at(-1).staging.grounding.wardrobe;
  };
  assert.deepEqual(get('Alice puts on her blue jacket.'),['Fictional Alice wears the blue jacket.']);
  for(const change of ['Alice takes her jacket off.','Alice puts on a second jacket.','Alice receives a coat.','Alice trades her jacket.']){
    assert.deepEqual(get('Alice puts on her blue jacket. '+change),[]);
  }
});
