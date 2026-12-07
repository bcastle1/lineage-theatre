import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdtemp, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { mediaFileHash } from './media-file-hash.mjs';
import { trailerScoreRecipe,usesTrailerScore } from '../api/_lib/trailer-score.mjs';

const execute = promisify(execFile);
const soundfont = () => process.env.LINEAGE_SOUNDFONT || '/usr/share/sounds/sf2/FluidR3_GM.sf2';
const synth = () => process.env.FLUIDSYNTH_PATH || 'fluidsynth';
const hash = value => createHash('sha256').update(value).digest('hex');
const run = (exe,args) => execute(exe,args,{timeout:180000,maxBuffer:2*1024*1024,windowsHide:true});

export async function hasTrailerScoreRuntime() {
  try {
    await Promise.all([access(soundfont(),constants.R_OK),run(synth(),['--version'])]);
    return true;
  } catch { return false; }
}

function speechRanges(shots) {
  const ranges = [];
  for (const shot of shots) {
    if (!shot.narration?.trim() && !shot.dialogue?.trim()) continue;
    const start = shot.startMs / 1000, end = (shot.startMs + shot.targetDurationMs) / 1000;
    if (ranges.length && ranges.at(-1)[1] === start) ranges.at(-1)[1] = end;
    else ranges.push([start,end]);
  }
  return ranges;
}

export function trailerScoreFilters(shots, zeroIntervals = []) {
  // Ride the music into spoken cuts, then duck it dynamically against actual
  // production sound. Only the score goes through the sidechain compressor.
  const ranges = speechRanges(shots);
  const ramps = ranges.map(([a,b]) => `clip(min((t-${a}+0.16)/0.16,(${b}-t+0.30)/0.30),0,1)`);
  const envelope = ramps.length ? `1-0.78*min(1,${ramps.join('+')})` : '1';
  // This path is only used to reconstruct a reference for an interval
  // independently shown to contain exact PCM zeroes. Keep all filter history
  // outside that interval so dynamics and AAC priming match the released edit.
  const frames = (shots.at(-1).startMs+shots.at(-1).targetDurationMs)*48;
  const trim = `apad=whole_len=${frames},atrim=end_sample=${frames}`;
  const masked = zeroIntervals.map(s=>`between(n,${s.startMs*48},${(s.startMs+s.targetDurationMs)*48-1})`);
  const zero = ",aeval=exprs='if("+['eq(val(ch),0)',...masked].join('+')+",0,val(ch))':channel_layout=same,aformat=sample_fmts=fltp:channel_layouts=stereo";
  // The frame-evaluated gain and sidechain must receive equal, deterministic
  // blocks across decoder and demuxer versions. Leave the last block unpadded.
  const blocks = 'asetnsamples=n=1024:p=0';
  return `[0:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,${trim}${zero},${blocks},asplit[production][key];`
    + `[key]highpass=f=140,lowpass=f=4500[keyspeech];[1:a:0]${blocks},volume='${envelope}':eval=frame[bed];`
    + '[bed][keyspeech]sidechaincompress=threshold=0.032:ratio=3:attack=12:release=350:knee=3:link=average[ducked];'
    + `[production][ducked]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.94:level=0:latency=1,${trim}[final]`;
}

async function pictureHash(ffmpeg,path) {
  const {stdout} = await run(ffmpeg,['-v','error','-i',path,'-map','0:v:0','-c','copy','-f','streamhash','-hash','sha256','-']);
  const sha = /^0,v,SHA256=([a-f0-9]{64})$/mi.exec(stdout.trim())?.[1];
  if (!sha) throw new Error('Trailer picture could not be verified.');
  return sha.toLowerCase();
}

// A single rendered cue can be mixed with either the original dry edit or a
// separately authorized dry dialogue repair without changing its orchestration.
export async function createTrailerScore({manifest,manifestHash,work,ffmpeg}) {
  if (!usesTrailerScore(manifest) || hash(JSON.stringify(manifest)) !== manifestHash) throw new Error('Invalid trailer score plan.');
  const version = manifest.productionPlan.trailerScoreVersion;
  const compose = version === 1 ? (await import('./trailer-score-composition.mjs')).composeTrailerScore
    : (await import('./trailer-score-orchestral.mjs')).composeOrchestralTrailerScore;
  const duration = manifest.targetDurationSeconds;
  const directory = await mkdtemp(join(work,'trailer-score-'));
  const prefix = name => join(directory,name);
  const midi = compose({durationSeconds:duration,seed:manifestHash});
  if (!Buffer.isBuffer(midi) || midi.length<32 || midi.length>1024*1024) throw new Error('Invalid trailer composition.');
  await writeFile(prefix('composition.mid'),midi,{flag:'wx'});
  await run(synth(),['-ni','-C','0','-R','1','-g','0.4','-r','48000','-T','wav','-O','s16','-F',prefix('performance.wav'),soundfont(),prefix('composition.mid')]);
  const render = await stat(prefix('performance.wav'));
  if (render.size < duration*48000*4 || render.size > (duration+12)*48000*4) throw new Error('Incomplete trailer score performance.');
  const ff = args => run(ffmpeg,['-nostdin','-hide_banner','-xerror',...args]);
  const {stderr} = await ff(['-i',prefix('performance.wav'),'-t',String(duration),'-af','ebur128=peak=true:framelog=verbose','-f','null','-']);
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const lufs = Number(/\bI:\s*(-?[\d.]+) LUFS/.exec(summary)?.[1]);
  const peak = Number(/\bPeak:\s*(-?[\d.]+) dBFS/.exec(summary)?.[1]);
  if (!Number.isFinite(lufs) || !Number.isFinite(peak) || lufs < -55) throw new Error('Trailer score loudness could not be verified.');
  const gain = Math.min(-20-lufs,-3-peak);
  const cue = prefix('score.wav');
  await ff(['-v','error','-i',prefix('performance.wav'),'-af',`atrim=end_sample=${duration*48000},volume=${gain.toFixed(3)}dB,afade=t=out:st=${duration-.18}:d=0.18`,'-c:a','pcm_s16le','-n',cue]);
  const silence = await ff(['-i',cue,'-af','silencedetect=noise=-52dB:d=1.2','-f','null','-']);
  if (/silence_start:/.test(silence.stderr)) throw new Error('Trailer score has a sustained gap.');
  const [cueSha256,soundfontSha256] = await Promise.all([mediaFileHash(cue),mediaFileHash(soundfont())]);
  const stem = {version,recipe:trailerScoreRecipe(version),manifestHash,durationMs:duration*1000,
    midiSha256:hash(midi),cueSha256,soundfontSha256,providerGenerationCalls:0};
  let renderNumber = 0;
  return async input => {
    const number = ++renderNumber, path = prefix(`mix-${number}.mp4`);
    // Keep the dynamics and limiter on the same sample schedule in both passes.
    // With multiple filter threads, identical inputs can produce different PCM.
    await ff(['-v','error','-i',input,'-i',cue,'-filter_complex_threads','1','-filter_complex',trailerScoreFilters(manifest.shots),
      '-map','0:v:0','-map','[final]','-c:v','copy','-c:a','aac','-threads:a','1','-flags:a','+bitexact','-b:a','320k','-movflags','+faststart','-n',path]);
    const [before,after,inputSha256,outputSha256] = await Promise.all([pictureHash(ffmpeg,input),pictureHash(ffmpeg,path),mediaFileHash(input),mediaFileHash(path)]);
    if (before!==after || inputSha256===outputSha256) throw new Error('Trailer score changed the reviewed picture or could not be mixed.');
    let reconstructionCount = 0;
    async function reconstructWordless(indices) {
      if (await mediaFileHash(cue)!==cueSha256 || await mediaFileHash(input)!==inputSha256 || await mediaFileHash(path)!==outputSha256)
        throw new Error('The trailer score reconstruction inputs changed.');
      const zero = [], evidence = new Map();
      async function pcm(media,shot,productionInput=false) {
        const start = shot.startMs*48, end=start+shot.targetDurationMs*48;
        const padding=productionInput?`apad=whole_len=${duration*48000},`:'';
        const args=['-v','error','-nostdin','-i',media,'-map','0:a:0','-af',`aresample=48000,aformat=channel_layouts=stereo,${padding}atrim=start_sample=${start}:end_sample=${end}`,
          '-c:a','pcm_f32le','-f','f32le','pipe:1'];
        const {stdout}=await execute(ffmpeg,args,{encoding:'buffer',maxBuffer:16*1024*1024,timeout:90000,windowsHide:true});
        if (stdout.length!==(end-start)*8) throw new Error('Incomplete trailer score reconstruction.');
        return stdout;
      }
      for (const i of indices) {
        const shot=manifest.shots[i];
        if (!shot || shot.dialogue?.trim() || shot.narration?.trim()) continue;
        const source = await pcm(input,shot,true);
        // AAC silence may decode to either IEEE-754 sign of zero. Every
        // channel sample must be numerically exactly zero, at full precision.
        let digitalZero=true;
        for (let n=0;n<source.length;n+=4) if (source.readFloatLE(n)!==0) { digitalZero=false;break; }
        if (digitalZero) zero.push({i,shot,dryPcmSha256:hash(source.fill(0))});
      }
      if (!zero.length) return evidence;
      const reference=prefix(`reference-${number}-${++reconstructionCount}.mp4`);
      await ff(['-v','error','-i',input,'-i',cue,'-filter_complex_threads','1','-filter_complex',trailerScoreFilters(manifest.shots,zero.map(item=>item.shot)),
        '-map','0:v:0','-map','[final]','-c:v','copy','-c:a','aac','-threads:a','1','-flags:a','+bitexact','-b:a','320k','-movflags','+faststart','-n',reference]);
      for (const {i,shot,dryPcmSha256} of zero) {
        const actual=await pcm(path,shot), expected=await pcm(reference,shot);
        if (!actual.equals(expected)) continue;
        let hasSignal=false, finite=true;
        for (let n=0;n<expected.length;n+=4) {
          const sample=expected.readFloatLE(n);
          if (!Number.isFinite(sample)) {finite=false;break;}
          if (sample!==0) hasSignal=true;
        }
        if (!finite || !hasSignal) continue;
        evidence.set(i,{startMs:shot.startMs,durationMs:shot.targetDurationMs,zeroStereoFrames:shot.targetDurationMs*48,dryPcmSha256,
          expectedPcmSha256:hash(expected),finalPcmSha256:hash(actual)});
      }
      return evidence;
    }
    return {path,proof:{...stem,inputSha256,outputSha256,videoStreamSha256:before},reconstructWordless};
  };
}
