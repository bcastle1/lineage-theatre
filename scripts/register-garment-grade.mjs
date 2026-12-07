import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile,stat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {get,put} from '@vercel/blob';
import {digest} from '../api/_lib/auth.mjs';
import {falMediaUrl} from '../api/_lib/fal-client.mjs';
import {registerGarmentGrade} from '../api/_lib/studio-garment-grade.mjs';
import {mediaFileHash} from './media-file-hash.mjs';

const exec=promisify(execFile);
const hash=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const need=ok=>{if(!ok)throw Object.assign(new Error('The source, matte or editorial approval could not be verified.'),{code:'GRADE_MEDIA_INVALID'});};
async function binaryDigest(stream,expectedSize) {
  const state=createHash('sha256');let size=0;
  for await(const part of stream){
    size+=part.byteLength;need(size<=expectedSize);state.update(part);
  }
  need(size===expectedSize);return state.digest('hex');
}
async function probe(binary,path) {
  const {stdout,stderr}=await exec(binary,['-v','error','-protocol_whitelist','file,pipe','-threads','1','-show_format','-show_streams',
    '-select_streams','v','-show_frames','-show_entries','stream=codec_name,pix_fmt,width,height,avg_frame_rate:frame=best_effort_timestamp_time:format=format_name,duration,nb_streams',
    '-of','json',path],{encoding:'utf8',timeout:120_000,maxBuffer:1024*1024,windowsHide:true});
  need(!stderr.trim());
  const data=JSON.parse(stdout);
  need(data.streams?.length===1 && data.frames?.length>=8 && data.frames.length<=1200);
  const timestamps=data.frames.map(f=>Math.round(Number(f.best_effort_timestamp_time)*1_000_000));
  need(timestamps[0]===0 && timestamps.every((t,i)=>Number.isSafeInteger(t)&&(!i || t>timestamps[i-1])));
  return {track:data.streams[0],format:data.format,timestamps};
}

export async function inspectGarmentGradeMedia({sourcePath,mattePath,sourceSha256,matteSha256},
  output,{ffprobe=process.env.FFPROBE_PATH||'ffprobe',fetchOriginal=fetch}={}) {
  need(hash(sourceSha256) && hash(matteSha256) && sourceSha256!==matteSha256);
  const [source,matte]=await Promise.all([stat(sourcePath),stat(mattePath)]);
  need(source.isFile() && source.size===output.sizeBytes && source.size>0 && source.size<=150*1024*1024
    && matte.isFile() && matte.size>0 && matte.size<=32*1024*1024);
  const [sourceHash,matteHash]=await Promise.all([mediaFileHash(sourcePath),mediaFileHash(mattePath)]);
  need(sourceHash===sourceSha256 && matteHash===matteSha256);
  if(output.sha256)need(output.sha256===sourceSha256);
  else {
    const answer=await fetchOriginal(falMediaUrl(output.url),{redirect:'error',signal:AbortSignal.timeout(90_000)});
    need(answer.status===200 && answer.body && (!answer.headers.has('content-length') || Number(answer.headers.get('content-length'))===source.size));
    need(await binaryDigest(answer.body,source.size)===sourceSha256);
  }
  const [before,alpha]=await Promise.all([probe(ffprobe,sourcePath),probe(ffprobe,mattePath)]);
  const {width,height,avg_frame_rate:frameRate}=before.track;
  const [n,q]=frameRate.split('/').map(Number), frameCount=before.timestamps.length;
  need(before.format.format_name.split(',').includes('mp4') && before.track.codec_name==='h264' && before.track.pix_fmt==='yuv420p'
    && Number(before.format.nb_streams)===2 && alpha.format.format_name.split(',').includes('matroska') && alpha.track.codec_name==='ffv1' && alpha.track.pix_fmt==='gray'
    && Number(alpha.format.nb_streams)===1 && alpha.track.width===width && alpha.track.height===height && frameCount===alpha.timestamps.length
    && Number.isSafeInteger(n) && n>0 && Number.isSafeInteger(q) && q>0 && n/q>=12 && n/q<=60
    && before.timestamps.every((t,i)=>Math.abs(t-i*q/n*1_000_000)<=1000 && Math.abs(t-alpha.timestamps[i])<=1000));
  const [mn,mq]=alpha.track.avg_frame_rate.split('/').map(Number);
  need(Number.isSafeInteger(mn) && Number.isSafeInteger(mq) && mn>0 && mq>0 && mn*q===n*mq);
  return {sourceSha256,sourceSizeBytes:source.size,matteSha256,matteSizeBytes:matte.size,width,height,frameCount,frameRate,
    sourceDurationMs:Math.round(Number(before.format.duration)*1000),frameTimelineMs:Math.round(frameCount*q/n*1000),
    sourcePtsHash:digest(JSON.stringify(before.timestamps)),mattePtsHash:digest(JSON.stringify(alpha.timestamps))};
}

export async function storeGarmentGradeMatte(path,media,local,{getBlob=get,putBlob=put}={}) {
  const verified=async blob=>{
    need(blob?.stream && blob.blob?.pathname===path && blob.blob.size===media.matteSizeBytes);
    need(await binaryDigest(blob.stream,media.matteSizeBytes)===media.matteSha256);
  };
  const options={access:'private',useCache:false};
  const old=await getBlob(path,options);
  if(old) {await verified(old);return;}
  const bytes=await readFile(local);
  need(bytes.length===media.matteSizeBytes && digest(bytes)===media.matteSha256);
  try {await putBlob(path,bytes,{access:'private',addRandomSuffix:false,allowOverwrite:false,contentType:'video/x-matroska',cacheControlMaxAge:60});}
  catch { /* Check the private First Write Wins object after an uncertain upload. */ }
  await verified(await getBlob(path,options));
}

async function main(args) {
  const [email,id,manifestHash,shotId,sourcePath,sourceSha256,mattePath,matteSha256,flag]=args;
  if(!(args.length===8 || args.length===9 && flag==='--apply') || !hash(manifestHash) || !hash(sourceSha256) || !hash(matteSha256)
    || !/^shot-\d{3}$/.test(shotId||'')) throw Error('Usage: owner prepared-id manifest-sha shot-id source.mp4 approved-source-sha private-matte.mkv approved-matte-sha [--apply]');
  const result=await registerGarmentGrade({email,id,manifestHash,shotId,apply:flag==='--apply'},{
    confirmMedia:output=>inspectGarmentGradeMedia({sourcePath:resolve(sourcePath),mattePath:resolve(mattePath),sourceSha256,matteSha256},output),
    storeMatte:(path,media)=>storeGarmentGradeMatte(path,media,resolve(mattePath))});
  console.log(JSON.stringify({eligible:true,registered:result.registered,shotId:result.marker.shotId,registrationHash:result.marker.registrationHash,
    frameCount:result.marker.frameCount,addedProviderCostCents:result.marker.addedProviderCostCents}));
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error=>{console.error(error?.message?.startsWith('Usage:')?error.message:'Private grade registration failed verification.');process.exitCode=1;});
}
