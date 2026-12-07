import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {digest} from '../api/_lib/auth.mjs';
import {inspectGarmentGradeMedia,storeGarmentGradeMatte} from '../scripts/register-garment-grade.mjs';
const exec=promisify(execFile);

test('a real 24fps mask with millisecond Matroska clocks must exactly match provider bytes and all source frame times',async t=>{
  const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg', ffprobe=process.env.FFPROBE_PATH||'ffprobe';
  try {await Promise.all([exec(ffmpeg,['-version']),exec(ffprobe,['-version'])]);} catch(e) {if(e.code==='ENOENT'){t.skip('FFmpeg and FFprobe unavailable');return;}throw e;}
  const dir=await mkdtemp(join(tmpdir(),'lineage-grade-media-check-'));
  try {
    const sourcePath=join(dir,'native.mp4'), mattePath=join(dir,'tracked.mkv'), wrong=join(dir,'different.mkv');
    const basic=['-v','error','-nostdin','-n','-filter_threads','1','-threads','1'];
    await exec(ffmpeg,[...basic,'-f','lavfi','-i','color=size=512x288:rate=24:duration=1','-f','lavfi','-i','anullsrc=r=48000:cl=stereo',
      '-t','1','-threads:v','1','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',sourcePath]);
    const mask=(rate,path)=>exec(ffmpeg,[...basic,'-f','lavfi','-i','color=black:size=512x288:rate='+rate+':duration=1',
      '-vf','drawbox=x=120:y=90:w=90:h=30:color=white:t=fill,format=gray','-threads:v','1','-c:v','ffv1',path]);
    await Promise.all([mask(24,mattePath),mask(25,wrong)]);
    const raw=await readFile(sourcePath), alpha=await readFile(mattePath), sourceSha256=digest(raw), matteSha256=digest(alpha);
    const input={sourcePath,mattePath,sourceSha256,matteSha256}, output={url:'https://v3.fal.media/files/generated.mp4',sizeBytes:raw.length};
    let n=0;
    const deps={ffprobe,fetchOriginal:async(url,options)=>{n++;assert.equal(options.redirect,'error');assert.equal(url,output.url);return new Response(raw);}};
    const observed=await inspectGarmentGradeMedia(input,output,deps);
    assert.equal(n,1);assert.equal(observed.frameCount,24);assert.equal(observed.frameRate,'24/1');assert.equal(observed.frameTimelineMs,1000);
    assert.notEqual(observed.sourcePtsHash,observed.mattePtsHash);
    await assert.rejects(inspectGarmentGradeMedia(input,output,{...deps,fetchOriginal:async()=>new Response(Buffer.alloc(raw.length))}));
    await assert.rejects(inspectGarmentGradeMedia({...input,mattePath:wrong,matteSha256:digest(await readFile(wrong))},output,deps));
    const path='private/fixture.mkv';let saved, calls=0;
    const store={getBlob:async key=>saved&&{blob:{pathname:key,size:saved.length},stream:new Response(saved).body},
      putBlob:async(key,bytes,options)=>{assert.equal(key,path);assert.equal(options.access,'private');assert.equal(options.allowOverwrite,false);saved=bytes;calls++;}};
    await storeGarmentGradeMatte(path,observed,mattePath,store);
    await storeGarmentGradeMatte(path,observed,mattePath,store);
    assert.equal(calls,1);saved=Buffer.alloc(saved.length);
    await assert.rejects(storeGarmentGradeMatte(path,observed,mattePath,store));
  } finally {await rm(dir,{recursive:true,force:true});}
});
