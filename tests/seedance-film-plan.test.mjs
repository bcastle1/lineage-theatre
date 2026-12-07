import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFilmManifest, fictionalOperatorProject } from '../api/_lib/film-production.mjs';
import { planKlingShots, planSeedanceShots } from '../api/_lib/kling-film-plan.mjs';
import { falPlan, falShotInput } from '../api/_lib/fal-production.mjs';
import { FAL_MODELS } from '../api/_lib/fal-client.mjs';

test('Seedance US cuts preserve the complete screenplay and timed edit through ten minutes', () => {
  for (const duration of [15, 60, 120, 600]) {
    const project = fictionalOperatorProject();
    project.duration = duration;
    project.scenes = [project.scenes[0]];
    project.scenes[0].dialogue = 'Ada: Come plant these seeds.\nAlice: I have a spade.';
    const { manifest } = buildFilmManifest(project);
    const planned = planSeedanceShots(manifest), plan = falPlan(planned, 'seedance');
    assert.deepEqual(planned.screenplay, manifest.screenplay);
    assert.deepEqual(planned.productionPlan, { provider: 'seedance', version: 1, visualContinuityVersion: 1, pacingVersion: 1, stagingVersion: 1, cutGroundingVersion: 2 });
    assert.equal(planned.sound.narration, 'provider-native-audio');
    assert.equal(planned.visualContinuity.characters[0].reference.kind, 'screenplay-description');
    assert.equal(planSeedanceShots(planned), planned);
    assert.throws(() => planKlingShots(planned));
    assert.throws(() => falPlan(planned, 'kling'));
    assert.equal(plan.referenceCount, 0);
    assert.equal(plan.generatedSeconds, duration);
    assert.equal(plan.shots.length, Math.round(duration / 7.5));
    let position = 0;
    for (const shot of plan.shots) {
      assert.equal(shot.startMs, position);
      position += shot.targetDurationMs;
      assert.ok(shot.seconds >= 4 && shot.seconds <= 30);
      assert.equal(shot.endpoint, FAL_MODELS.seedanceText);
    }
    assert.equal(position, duration * 1000);
    assert.equal(plan.shots.map(s => s.narration).filter(Boolean).join(' '), project.scenes[0].narration);
    const spokenWords = lines => lines.replace(/(?:^|\n)(?:Ada|Alice):\s*/g, ' ').trim().replace(/\s+/g, ' ');
    assert.equal(spokenWords(plan.shots.map(s => s.dialogue).join('\n')), spokenWords(project.scenes[0].dialogue));
  }
});

test('Seedance bills its four-second minimum and retains a shorter cut in the edit', () => {
  const { manifest } = buildFilmManifest(fictionalOperatorProject());
  const shot = { ...manifest.shots[0], targetDurationMs: 2500, dialogue: '', narration: '' };
  const next = { ...manifest.shots[1], startMs: 2500, targetDurationMs: 12500 };
  const planned = planSeedanceShots({ ...manifest, shots: [shot, next] }), plan = falPlan(planned, 'seedance');
  assert.equal(plan.generatedSeconds, 17);
  const input = falShotInput(planned, plan.shots[0], 'seedance', {});
  assert.equal(input.duration, '4');
  assert.match(input.prompt, /Native ambience only/);
  assert.doesNotMatch(input.prompt, /Hold the ending/);
});

test('four approved scenes become eight action cuts without extra provider seconds or repeated spoken lines', () => {
  const p=fictionalOperatorProject();
  p.duration=60;
  p.scenes=Array.from({length:4},(_,i)=>({...p.scenes[0],title:'Scene '+i,narration:'Wind moves the paper.',
    dialogue:`Ada: I found page ${i+1}.\nAlice: Let me see it.`,
    visual:'Ada opens the notebook on the table. Alice turns the page and points to a drawing.'}));
  const {manifest}=buildFilmManifest(p);
  const legacy=planSeedanceShots(manifest,{pacingVersion:0}),fresh=planSeedanceShots(manifest);
  assert.equal(legacy.shots.length,4);assert.equal(fresh.shots.length,8);
  const priced=falPlan(fresh,'seedance');
  assert.equal(priced.generatedSeconds,falPlan(legacy,'seedance').generatedSeconds);
  assert.equal(planSeedanceShots(legacy),legacy);
  assert.ok(!falShotInput(legacy,legacy.shots[0],'seedance',{}).prompt.includes('Labels before colons'));
  for(const [i,scene] of p.scenes.entries()) {
    const shots=priced.shots.filter(s=>s.sceneIndex===i);
    assert.deepEqual(shots.map(s=>s.visualBeat),['Ada opens the notebook on the table.','Alice turns the page and points to a drawing.']);
    assert.notEqual(shots[0].coverage,shots[1].coverage);
    assert.deepEqual(shots.map(s=>s.dialogue).filter(Boolean).join('\n'),scene.dialogue);
    assert.equal(shots.map(s=>s.narration).filter(Boolean).join(' '),scene.narration);
    for(const s of shots) {
      const payload=falShotInput(fresh,s,'seedance',{});
      assert.equal(payload.generate_audio,true);assert.equal(s.seconds,s.targetDurationMs/1000);
      assert.ok(payload.prompt.includes('Action for this cut: '+s.visualBeat));
      assert.match(payload.prompt,/Labels before colons are silent/);assert.doesNotMatch(payload.prompt,/Hold the ending/);
      for(const line of scene.dialogue.split('\n'))assert.equal(payload.prompt.includes(line),s.dialogue.includes(line));
    }
  }
  const altered=structuredClone(fresh);altered.shots[0].visualBeat='Other story.';
  assert.throws(()=>falPlan(altered,'seedance'));
  const unknown=structuredClone(fresh);unknown.productionPlan.pacingVersion=2;
  assert.throws(()=>falPlan(unknown,'seedance'));assert.throws(()=>planSeedanceShots(unknown));
});

test('a natural long line stays in one cut when it fits and silence receives no speech direction',()=>{
  const p=fictionalOperatorProject();p.duration=60;
  const line='Fictional Alice: '+Array.from({length:45},(_,i)=>'word'+i).join(' ')+'.';
  p.scenes=[{...p.scenes[0],narration:'',dialogue:line}];
  const planned=planSeedanceShots(buildFilmManifest(p).manifest),shots=falPlan(planned,'seedance').shots;
  assert.equal(shots.filter(s=>s.dialogue===line).length,1);
  assert.ok(shots.find(s=>s.dialogue).targetDurationMs>=14_063);
  for(const s of shots.filter(s=>!s.dialogue))assert.match(falShotInput(planned,s,'seedance',{}).prompt,/Native ambience only/);
  assert.equal(shots.reduce((n,s)=>n+s.targetDurationMs,0),60_000);
});

test('only the selected photographs enter Seedance and their numbers follow each shot’s cast order', () => {
  const project = fictionalOperatorProject();
  const sourceId = '22222222-3333-4444-8555-666666666666';
  project.sources.push({ id: sourceId, name: 'Alice.jpg', type: 'image/jpeg', text: '' });
  project.characters[1].referencePhotoId = sourceId;
  project.characters[1].sourceIds.push(sourceId);
  project.scenes[1].characterIds = ['ada'];
  const { manifest } = buildFilmManifest(project);
  manifest.screenplay.characters[1].referencePhoto = { version: 1, sourceId, ownerHash: 'a'.repeat(64), sha256: 'b'.repeat(64),
    normalizedSha256: 'c'.repeat(64), contentType: 'image/jpeg', sizeBytes: 200, etag: 'synthetic-etag', normalization: 'jpeg-1600-q90-v1' };
  const planned = planSeedanceShots(manifest), plan = falPlan(planned, 'seedance');
  assert.equal(plan.referenceCount, 0);
  assert.deepEqual(plan.shots.map(s => s.endpoint), [FAL_MODELS.seedance, FAL_MODELS.seedanceText, FAL_MODELS.seedance]);
  const alice = 'data:image/jpeg;base64,YWxpY2U=', photos = { alice, ada: 'must never enter the payload' };
  assert.throws(() => falShotInput(planned, plan.shots[0], 'seedance', {}), { code: 'PRODUCTION_PHOTO_UNAVAILABLE' });
  const withPhoto = falShotInput(planned, plan.shots[0], 'seedance', photos);
  assert.deepEqual(withPhoto.image_urls, [alice]);
  assert.equal(withPhoto.task, 'reference');
  assert.match(withPhoto.prompt, /@Image1: Fictional Alice:/);
  assert.doesNotMatch(withPhoto.prompt, /@Image2|@Image1: Fictional Ada/);
  assert.ok(withPhoto.prompt.includes(project.characters[0].description));
  assert.ok(withPhoto.prompt.includes(project.scenes[0].narration));
  const textOnly = falShotInput(planned, plan.shots[1], 'seedance', photos);
  assert.doesNotMatch(textOnly.prompt, /@Image/);
  assert.equal(textOnly.task, undefined);
  assert.equal(textOnly.image_urls, undefined);
  assert.equal(textOnly.seed, undefined);
  for (const input of [withPhoto, textOnly]) {
    assert.equal(input.resolution, '1080p');
    assert.equal(input.aspect_ratio, '16:9');
    assert.equal(input.generate_audio, true);
    assert.equal(input.codec, 'H264');
    assert.equal(input.output_format, 'mp4');
    assert.equal(input.bitrate_mode, 'high');
  }
});
