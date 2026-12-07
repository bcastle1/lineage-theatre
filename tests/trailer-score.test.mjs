import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFilmManifest,createFilmProductionService,fictionalOperatorProject } from '../api/_lib/film-production.mjs';
import { planSeedanceShots,savedSeedancePlanningOptions } from '../api/_lib/kling-film-plan.mjs';
import { falShotInput } from '../api/_lib/fal-production.mjs';
import { trailerScoreEligible,trailerScoreRecipe,verifiedTrailerScore } from '../api/_lib/trailer-score.mjs';
import { composeTrailerScore } from '../scripts/trailer-score-composition.mjs';
import { createTrailerScore,hasTrailerScoreRuntime,trailerScoreFilters } from '../scripts/trailer-score.mjs';
import { verifyFilmMedia } from '../scripts/assemble-film.mjs';
import { verifyPacedFilmSoundtrack } from '../scripts/paced-film-speech.mjs';
import { verifiedPacedSpeechReceipt } from '../api/_lib/paced-speech-receipt.mjs';

const execute=promisify(execFile);
const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg';
const hash=value=>createHash('sha256').update(value).digest('hex');
const source=duration=>buildFilmManifest({...fictionalOperatorProject(),duration,music:true}).manifest;

test('fresh customer preparation independently freezes trailer structure and music across the two-minute cutoff',async()=>{
  const records=new Map();
  const service=createFilmProductionService({adapter:{id:'fal',model:'seedance',modelVersion:'fixture'},
    readRecordImpl:async path=>records.get(path)??null,writeRecordImpl:async(path,value)=>records.set(path,{value,etag:'initial'})});
  const email='customer@example.invalid';
  for(const [duration,music] of [[30,false],[45,true],[60,true],[90,false],[119,true],[120,true],[121,true]]) {
    const project={...fictionalOperatorProject(),ancestor:'Mira Stone',title:'The lamp',duration,music};
    project.scenes[0].narration='Mira Stone lights the family lamp.';
    const request={email,project,preparationConsent:true,idempotencyKey:'fictional-trailer-'+duration+'-'+music};
    const saved=await service.prepare(request),job=await service.getPrepared({email,id:saved.id});
    assert.equal(job.manifest.productionPlan.trailerScoreVersion,music && duration<=120?2:undefined);
    assert.equal(job.manifest.productionPlan.trailerVersion,duration<120?1:undefined);
    assert.equal(job.manifest.targetDurationSeconds,duration);
    assert.equal((await service.prepare(request)).manifestHash,saved.manifestHash);
  }
});

test('new short score separates provider performances from music and historical preparations reproduce their original native score request',()=>{
  for (const duration of [15,30,45,60,90,119,120]) {
    const base=source(duration), old=planSeedanceShots(base);
    assert.equal(trailerScoreEligible(base),true);
    const request=plan=>falShotInput(plan,plan.shots[0],'seedance').prompt;
    assert.match(request(old),/Low instrumental score/);
    assert.deepEqual(planSeedanceShots(base,savedSeedancePlanningOptions(old)),old);
    for (const version of [1,2]) {
      const scored=planSeedanceShots(base,{trailerScoreVersion:version});
      assert.match(request(scored),/No music, singing/);
      assert.deepEqual(planSeedanceShots(base,savedSeedancePlanningOptions(scored)),scored);
    }
  }
  for (const base of [source(121),{...source(60),style:'Documentary'},{...source(60),sound:{musicRequested:false}}])
    assert.throws(()=>planSeedanceShots(base,{trailerScoreVersion:1}),/Unsupported trailer score/);
});

test('reopening frozen pre-score and chamber-score preparations keeps original manifests, render requests, and chamber music',async()=>{
  const email='customer@example.invalid', project={...fictionalOperatorProject(),ancestor:'Mira Stone',title:'The lamp',duration:60,music:true};
  project.scenes[0].narration='Mira Stone lights the family lamp.';
  const goldens=[
    [0,'4d708d868996ecce3f771cf0f5664ba927a6b778c0894f0bcf0c3157ca13deb4','e3f1824d2d9f494253288cbfec791967a6b7ce43a65cb20453e2d04ea085e7b7'],
    [1,'956503c17b81b7e509507a7756ed0049610c70cad9b28ea94666d191f103634e','2d42d58b58a4ce53c38393c90b4321dd45b8306c9834b5669cd92195fb489af3'],
  ];
  for (const [version,manifestHash,promptHash] of goldens) {
    const request={email,project,preparationConsent:true,idempotencyKey:'legacy-customer-score-'+version};
    const manifest=planSeedanceShots(buildFilmManifest(project).manifest,{trailerVersion:version,trailerScoreVersion:version,screenplayText:project.script});
    assert.equal(hash(JSON.stringify(manifest)),manifestHash);
    assert.equal(hash(JSON.stringify(falShotInput(manifest,manifest.shots[0],'seedance'))),promptHash);
    const seed=hash(email+':'+request.idempotencyKey);
    const id=[seed.slice(0,8),seed.slice(8,12),seed.slice(12,16),seed.slice(16,20),seed.slice(20,32)].join('-');
    const frozen={id,manifest,manifestHash,mode:'customer',ownerHash:hash(email),filmId:manifest.filmId,status:'prepared',
      shots:manifest.shots.map(s=>({id:s.id,status:'prepared',requestKey:hash([id,manifestHash,s.id].join(':'))}))};
    const service=createFilmProductionService({adapter:{id:'fal',model:'seedance',modelVersion:'fixture'},
      readRecordImpl:async path=>path==='production/jobs/'+hash(email)+'/'+id+'.json'?{value:frozen,etag:'original'}:null,
      writeRecordImpl:()=>assert.fail('Opening an approved historical score must not rewrite its preparation.')});
    assert.equal((await service.prepare(request)).manifestHash,manifestHash);
    assert.deepEqual((await service.getPrepared({id,email})).shots,frozen.shots);
  }
  const chamber=composeTrailerScore({durationSeconds:60,seed:'frozen fictional garden'});
  assert.equal(hash(chamber),'1e87cb0b663d1618af8e1b31c1706136edcabf7cdbc84c2b09d02ced44797b3a');
});

test('actual mix ducks the instrumental under dialogue and keeps the production voice at its original level',async t=>{
  const work=await mkdtemp(join(tmpdir(),'trailer-duck-'));t.after(()=>rm(work,{recursive:true,force:true}));
  const shots=[{startMs:0,targetDurationMs:2000},{startMs:2000,targetDurationMs:3000,dialogue:'Mira: Come home.'},{startMs:5000,targetDurationMs:3000}];
  const filter=trailerScoreFilters(shots);
  const path=join(work,'mix.wav');
  await execute(ffmpeg,['-v','error','-f','lavfi','-i',"aevalsrc='if(between(t,2,5),0.3*sin(2*PI*1200*t),0)':s=48000:d=8",
    '-f','lavfi','-i','aevalsrc=0.12*sin(2*PI*400*t):s=48000:d=8','-filter_complex',filter,'-map','[final]','-c:a','pcm_f32le',path]);
  const {stdout}=await execute(ffmpeg,['-v','error','-i',path,'-ac','1','-ar','48000','-f','f32le','-'],{encoding:'buffer',maxBuffer:3e6});
  function toneAt(seconds,hz) {
    let x=0,y=0;const count=12000,start=Math.round(seconds*48000);
    for(let i=0;i<count;i++){const v=stdout.readFloatLE((start+i)*4),p=2*Math.PI*hz*i/48000;x+=v*Math.cos(p);y+=v*Math.sin(p);}
    return Math.hypot(x,y)*2/count;
  }
  const open=toneAt(1,400),spoken=toneAt(3.5,400),release=toneAt(7,400);
  assert.ok(open>0.09 && spoken<open*.6 && spoken>0.006 && release>open*.9,'audible, ducked and recovered bed');
  assert.ok(Math.abs(toneAt(3.5,1200)-.3)<.025,'preserved native voice');
});

test('the final scored and music-off trailers must actually speak the opening first and retain verified end lettering',async t=>{
  const work=await mkdtemp(join(tmpdir(),'trailer-final-'));t.after(()=>rm(work,{recursive:true,force:true}));
  for (const version of [0,1,2]) {
    const music=Boolean(version);
    const project={...fictionalOperatorProject(),ancestor:'Mira Stone',title:'The family lamp',duration:60,music};
    project.scenes[0].narration='Mira Stone carries the family lamp.';
    project.scenes.at(-1).narration='';
    for(const scene of project.scenes)scene.dialogue='';
    const manifest=planSeedanceShots(buildFilmManifest(project).manifest,{trailerVersion:1,trailerScoreVersion:version});
    const manifestHash=hash(JSON.stringify(manifest)),card=manifest.trailer.endCard,opening=manifest.trailer.opening;
    const outputPath=join(work,'film-'+version+'.mp4'),dry=Buffer.from('synthetic original production video');
    const media=bytes=>({manifestHash,sha256:hash(bytes),sizeBytes:bytes.length,width:320,height:180,frameRate:24,durationSeconds:60});
    const report={...media(dry),trailerEndCard:{version:1,verified:true,samples:2,startMs:card.startMs,endMs:card.endMs}};
    const args={manifest,manifestHash,report,outputPath,work,ffmpeg,stillOwned:async()=>true};
    let delay=0;
    const observed=[];
    const deps={
      prepareScore:async()=>{assert.equal(music,true);return async input=>{
        const source=await readFile(input),mixed=Buffer.concat([source,Buffer.from(' with original score')]),path=join(work,'mixed.mp4');
        await writeFile(path,mixed);
        return {path,proof:{version,recipe:trailerScoreRecipe(version),manifestHash,durationMs:60000,midiSha256:hash('midi'),
          cueSha256:hash('cue'),soundfontSha256:hash('font'),videoStreamSha256:hash('picture'),inputSha256:hash(source),outputSha256:hash(mixed),providerGenerationCalls:0}};
      };},
      inspect:async({path})=>media(await readFile(path)),
      transcribe:async(path,_cuts,{indices,timedIndices})=>{
        observed.push(await readFile(path,'utf8'));
        return indices.map(i=>{const s=manifest.shots[i],text=s.narration,words=text.split(/\s+/).filter(Boolean);
          if(!timedIndices.includes(i))return text;
          return {text,words:words.map((word,j)=>({word,fromMs:delay+100+j*270,toMs:delay+250+j*270}))};
        });
      },
      build:()=>assert.fail('Should preserve the native spoken performance.'),
    };
    await writeFile(outputPath,dry);
    const verified=await verifyPacedFilmSoundtrack(args,deps);
    assert.equal(verifiedPacedSpeechReceipt(verified,manifest),true);assert.ok(opening.durationMs>=2500);
    assert.equal(Boolean(verified.audioReview.trailerScore),music);
    assert.ok(observed.every(bytes=>bytes.endsWith(' with original score')===music));
    const stale=structuredClone(verified);delete stale.audioReview.trailerEndCard;
    assert.equal(verifiedPacedSpeechReceipt(stale,manifest),false);
    if (music) {
      const differentVersion = structuredClone(verified);
      differentVersion.audioReview.trailerScore.version = version === 1 ? 2 : 1;
      assert.equal(verifiedPacedSpeechReceipt(differentVersion,manifest),false);
      const differentRecipe = structuredClone(verified);
      differentRecipe.audioReview.trailerScore.recipe = trailerScoreRecipe(version === 1 ? 2 : 1);
      assert.equal(verifiedPacedSpeechReceipt(differentRecipe,manifest),false);
      const silentIndex=manifest.shots.length-1;
      for (const issue of ['none','final-medium','dry-small','dry-medium']) {
        await writeFile(outputPath,dry);
        const checks=[];
        const contested={...deps,
          transcribe:async(path,cuts,options)=>{
            const result=await deps.transcribe(path,cuts,options);
            const j=options.indices.indexOf(silentIndex);
            if (j!==-1) {
              const label=(path===outputPath?'dry-':'final-')+(options.model==='small.en'?'small':'medium');
              checks.push(label);
              result[j]=label==='final-small' || label===issue ? 'Unexpected words.' : '';
            }
            return result;
          },
          build:async()=>{throw new Error('No verified alternate performance in this fixture.');},
        };
        if (issue!=='none') {
          await assert.rejects(verifyPacedFilmSoundtrack(args,contested),{code:'FILM_SPEECH_REVIEW_REQUIRED'});
          continue;
        }
        const reconciled=await verifyPacedFilmSoundtrack(args,contested);
        assert.deepEqual(checks,['final-small','final-medium','dry-small','dry-medium']);
        assert.equal(reconciled.audioReview.cuts[silentIndex].model,'scored-wordless-cross-check-v1');
        assert.equal(verifiedPacedSpeechReceipt(reconciled,manifest),true);
        const altered=structuredClone(reconciled);altered.audioReview.cuts[silentIndex].wordlessScore.dryArtifactSha256=hash('other source');
        assert.equal(verifiedPacedSpeechReceipt(altered,manifest),false);
      }
    }
    await writeFile(outputPath,dry);delay=1700;
    await assert.rejects(verifyPacedFilmSoundtrack(args,deps),{code:'FILM_SPEECH_REVIEW_REQUIRED'});
  }
});

test('a speech repair starts from dry production audio and receives the same cue exactly once before its final transcription', async t=>{
  const work=await mkdtemp(join(tmpdir(),'trailer-repair-'));t.after(()=>rm(work,{recursive:true,force:true}));
  const manifest=planSeedanceShots(source(120),{trailerScoreVersion:1}), manifestHash=hash(JSON.stringify(manifest));
  const outputPath=join(work,'native.mp4'), repaired=join(work,'repaired.mp4'), dry='fictional dry performance';
  await writeFile(outputPath,dry);
  const media=bytes=>({manifestHash,sha256:hash(bytes),sizeBytes:Buffer.byteLength(bytes),width:320,height:180,frameRate:24,durationSeconds:120});
  let composed=0,repairs=0;const inputs=[],heard=[];
  const args={manifest,manifestHash,outputPath,report:media(dry),work,stillOwned:async()=>true};
  const result=await verifyPacedFilmSoundtrack(args,{
    prepareScore:async()=>{composed++;return async input=>{
      const bytes=await readFile(input,'utf8'),mixed=bytes+' with cue',path=join(work,'scored-'+inputs.length+'.mp4');
      inputs.push(bytes);await writeFile(path,mixed);
      return {path,proof:{version:1,recipe:'original-chamber-score-v1',manifestHash,durationMs:120000,midiSha256:hash('midi'),
        cueSha256:hash('cue'),soundfontSha256:hash('font'),videoStreamSha256:hash('picture'),inputSha256:hash(bytes),outputSha256:hash(mixed),providerGenerationCalls:0}};
    };},
    inspect:async({path})=>media(await readFile(path)),
    transcribe:async(path,cuts,{indices})=>{const bytes=await readFile(path,'utf8');heard.push(bytes);
      return indices.map(i=>bytes.startsWith(dry) && i===0?null:manifest.shots[i].narration);},
    build:async({outputPath:input})=>{repairs++;assert.equal(await readFile(input,'utf8'),dry);
      await writeFile(repaired,'fictional repaired performance');
      return {path:repaired,repair:{attempts:1,provenanceSha256:hash('construction'),voiceAssignmentsSha256:hash('casting'),videoStreamSha256:hash('picture')}};
    },
  });
  assert.equal(composed,1);assert.equal(repairs,1);assert.deepEqual(inputs,[dry,'fictional repaired performance']);
  assert.equal(result.audioReview.source,'local-authored');assert.equal(result.audioReview.trailerScore.inputSha256,hash(inputs[1]));
  assert.ok(heard.every(b=>b.endsWith(' with cue')));assert.equal(await readFile(outputPath,'utf8'),inputs[1]+' with cue');
  assert.equal(verifiedPacedSpeechReceipt(result,manifest),true);
});

for (const version of [1,2]) test('the packaged instruments render score v'+version+' and preserve the reviewed picture bitstream',async t=>{
  if (!await hasTrailerScoreRuntime()) return t.skip('Worker FluidSynth and licensed FluidR3 soundfont are required.');
  const work=await mkdtemp(join(tmpdir(),'trailer-score-'));t.after(()=>rm(work,{recursive:true,force:true}));
  const p={...fictionalOperatorProject(),duration:15,music:true};p.scenes[1].narration='';p.scenes.at(-1).narration='';
  const manifest=planSeedanceShots(buildFilmManifest(p).manifest,{trailerScoreVersion:version}),manifestHash=hash(JSON.stringify(manifest));
  const mix=await createTrailerScore({manifest,manifestHash,work,ffmpeg});
  const dry=join(work,'dry.mp4');
  await execute(ffmpeg,['-v','error','-f','lavfi','-i','color=black:s=320x180:r=24','-f','lavfi','-i','anullsrc=r=48000:cl=stereo',
    '-t','15','-c:v','libx264','-c:a','aac',dry]);
  const {path,proof,reconstructWordless}=await mix(dry),report=await verifyFilmMedia({manifest,manifestHash,path,ffmpeg});
  assert.equal(proof.version,version);
  assert.equal(proof.recipe,trailerScoreRecipe(version));
  assert.equal(verifiedTrailerScore({...report,audioReview:{trailerScore:proof}},manifest),true);
  assert.equal(verifiedTrailerScore({...report,audioReview:{}},manifest),false);
  assert.equal(verifiedTrailerScore({...report,audioReview:{trailerScore:{...proof,outputSha256:proof.inputSha256}}},manifest),false);
  assert.ok(Math.abs(report.durationSeconds-15)<.1);
  const {stderr}=await execute(ffmpeg,['-hide_banner','-i',path,'-af','silencedetect=noise=-55dB:d=1','-f','null','-']);
  assert.doesNotMatch(stderr,/silence_start:/);
  const i=manifest.shots.length-1, confirmations=await reconstructWordless([0,i]);
  assert.equal(confirmations.has(0),false,'a scripted spoken cut can never use this evidence');
  const check=confirmations.get(i);
  assert.ok(check,'the independently reconstructed AAC must match the scored ending exactly');
  assert.equal(check.expectedPcmSha256,check.finalPcmSha256);
  assert.equal(check.dryPcmSha256,hash(Buffer.alloc(check.zeroStereoFrames*8)));
  const j=manifest.shots.findIndex(s=>s.sceneIndex===1),middle=manifest.shots[j], neighboringAudio=join(work,'active-neighbors.mkv');
  const begin=middle.startMs*48,end=(middle.startMs+middle.targetDurationMs)*48;
  await execute(ffmpeg,['-v','error','-i',dry,'-f','lavfi','-i',`aevalsrc='if(between(n,${begin},${end-1}),0,0.25*sin(2*PI*420*t))':s=48000`,
    '-map','0:v','-map','1:a','-t','15','-c:v','copy','-c:a','pcm_f32le',neighboringAudio]);
  const middleMix=await mix(neighboringAudio), recovered=(await middleMix.reconstructWordless([j])).get(j);
  assert.ok(recovered,'the independently reconstructed middle cut must match the scored AAC exactly');
  assert.equal(recovered.expectedPcmSha256,recovered.finalPcmSha256,'a middle cut with sound on either side reconstructs sample for sample');
  const active=join(work,'other-dry.mp4');
  await execute(ffmpeg,['-v','error','-i',dry,'-f','lavfi','-i','sine=frequency=420:sample_rate=48000','-map','0:v','-map','1:a',
    '-t','15','-c:v','copy','-c:a','aac',active]);
  const other=await mix(active);
  assert.equal((await other.reconstructWordless([i])).size,0,'any audible source prevents the digital-zero exception');
  await writeFile(path,'changed scored output');
  await assert.rejects(reconstructWordless([i]),/inputs changed/);
});
