import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildFilmManifest, fictionalOperatorProject } from '../api/_lib/film-production.mjs';
import { planSeedanceShots } from '../api/_lib/kling-film-plan.mjs';
import { trailerFormatEligible, validateTrailerFormat } from '../api/_lib/trailer-format.mjs';
import { filmOverlayAss } from '../scripts/assemble-film.mjs';
import { verifyTrailerEndCard } from '../scripts/trailer-end-card.mjs';

function project(narration='',dialogue='',title='The Copper River Family') {
  const p=fictionalOperatorProject();
  p.title=title; p.ancestor='Ada Frances Example'; p.duration=15;
  p.scenes=[{...p.scenes[0],title:'At the river',narration,dialogue,visual:'Ada steps from the dock and opens her ledger.'}];
  return p;
}
const plan = p => planSeedanceShots(buildFilmManifest(p).manifest,{trailerVersion:1,trailerScoreVersion:p.music?1:0});
const narration = m => m.shots.map(s=>s.narration).filter(Boolean).join(' ');

test('short cinematic films with or without music preserve a complete source introduction and every spoken line',()=>{
  for (const music of [true,false]) {
    const p=project('Ada Example moved from Brighton to the Copper River.','Fictional Ada: Come with me.');p.music=music;
    const original=structuredClone(p), m=plan(p);
    assert.deepEqual(p,original);
    assert.equal(m.trailer.opening.text,p.scenes[0].narration);
    assert.equal(m.trailer.opening.source,'scene-narration');
    assert.ok(m.trailer.opening.durationMs>=3000);
    assert.equal(narration(m),p.scenes[0].narration);
    assert.match(m.shots.map(s=>s.dialogue).join(' '),/Come with me\./);
    assert.equal(m.shots.reduce((total,s)=>total+s.targetDurationMs,0),15000);
    assert.deepEqual(validateTrailerFormat(m),m.trailer);
  }
});

test('the automatic introduction precedes unrelated authored narration, can introduce a place, and keeps labeled narration exactly once',()=>{
  const p=project('Rain swept the deck.','Fictional Ada: Tie the rope.');
  const m=plan(p);
  assert.equal(narration(m),'The story of Ada Frances Example. Rain swept the deck.');
  assert.deepEqual(m.screenplay.scenes[0].narration,p.scenes[0].narration);
  const place={...buildFilmManifest(p).manifest,ancestor:'',title:'Copper River'};
  assert.equal(planSeedanceShots(place,{trailerVersion:1}).trailer.opening.text,'The story of Copper River.');
  const voiced=plan(project('','Narrator: The story of Ada Example, from Brighton to Copper River.\nFictional Ada: I see it.'));
  assert.equal(narration(voiced),'The story of Ada Example, from Brighton to Copper River.');
  assert.equal(voiced.trailer.opening.source,'narrator-dialogue');
  assert.equal(voiced.shots.map(s=>s.dialogue).join(' ').match(/I see it\./g)?.length,1);
  const changed=structuredClone(m);changed.trailer.opening.text='Other words.';
  assert.throws(()=>validateTrailerFormat(changed),{code:'INVALID_TRAILER_FORMAT'});
  changed.trailer=m.trailer;changed.shots[0].narration='';
  assert.throws(()=>validateTrailerFormat(changed),{code:'INVALID_TRAILER_FORMAT'});
});

test('only newly selected cinematic shorts have a trailer end card; title styling and disclosure stay independent',()=>{
  const p=project('','','A very long — family title with {literal} lettering and an unusually long multigenerational river journey');
  const base=buildFilmManifest(p).manifest;
  for (const [seconds,eligible] of [[14,false],[15,true],[119,true],[120,false],[121,false],[600,false]]) {
    assert.equal(trailerFormatEligible({...base,targetDurationSeconds:seconds}),eligible);
  }
  const legacy=planSeedanceShots(base);
  assert.equal(validateTrailerFormat(legacy),null);
  assert.doesNotMatch(filmOverlayAss(legacy),/Full Film Coming Soon/);
  const m=plan(p), ass=filmOverlayAss(m);
  assert.match(ass,/Full Film Coming Soon/);
  assert.match(ass,/｛literal｝/);
  assert.match(ass,/Some scenes, dialogue and supporting characters are dramatized/);
  assert.ok(ass.split('\n').filter(s=>s.startsWith('Dialogue: 5,')).length>2);
});

test('encoded trailer end card contains both readable labels at two actual timestamps and detects a missing label',{skip:process.env.LINEAGE_TEST_TRAILER_MEDIA!=='1'},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'lineage-end-card-test-')),run=promisify(execFile),ffmpeg=process.env.FFMPEG_PATH||'ffmpeg';
  const m=plan(project()),ass=filmOverlayAss(m);
  const verify=path=>verifyTrailerEndCard({ffmpeg,outputPath:path,ass,card:m.trailer.endCard,width:640,height:360});
  try {
    for (const [name,script] of [['complete',ass],['title-absent',ass.replace('The Copper River Family',' ')],['subtitle-absent',ass.replace('Full Film Coming Soon',' ')]]) {
      await writeFile(join(dir,name+'.ass'),script,{flag:'wx'});
      const path=join(dir,name+'.mp4');
      await run(ffmpeg,['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:s=640x360:r=8:d=15','-vf',`subtitles=filename=${name}.ass:original_size=640x360`,'-c:v','libx264','-threads','2','-crf','18','-y',path],{cwd:dir,windowsHide:true});
      if (name==='complete') assert.equal((await verify(path)).samples,2);
      else await assert.rejects(verify(path),/encoded trailer/);
    }
  } finally { await rm(dir,{recursive:true,force:true}); }
});
