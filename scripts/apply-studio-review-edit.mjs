import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mediaFileHash as studioEditFileHash } from './media-file-hash.mjs';
export { mediaFileHash as studioEditFileHash } from './media-file-hash.mjs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { get } from '@vercel/blob';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { extractVisualFrame } from './review-film-visuals.mjs';
import { visualSampleTimes } from '../api/_lib/film-visual-review.mjs';
import { GARMENT_GRADE, MOTION_EDIT, studioEditPolicy } from '../api/_lib/studio-edit-policy.mjs';

const exec = promisify(execFile);
const error = () => Object.assign(new Error('The studio continuity edit could not be verified.'), { code: 'STUDIO_EDIT_MEDIA_INVALID' });
const need = condition => { if (!condition) throw error(); };
const jsonHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function run(binary, args) {
  try {
    const { stdout, stderr } = await exec(binary, args, { windowsHide: true, timeout: 240_000, maxBuffer: 3_000_000 });
    need(!stderr.trim()); return stdout;
  } catch { throw error(); }
}
async function clipProfile(probe, path) {
  const inspect = async args => JSON.parse(await run(probe, ['-v', 'error', '-protocol_whitelist', 'file,pipe', ...args, '-of', 'json', path]));
  const [streams, frameTimes, audioPackets] = await Promise.all([
    inspect(['-show_entries', 'stream=codec_type,codec_name,width,height,avg_frame_rate,time_base,start_pts,duration_ts,sample_rate,channels:format=duration']),
    inspect(['-select_streams', 'v:0', '-show_frames', '-show_entries', 'frame=best_effort_timestamp']),
    inspect(['-select_streams', 'a:0', '-show_packets', '-show_data_hash', 'sha256', '-show_entries',
      'packet=pts,dts,duration,data_hash,flags:packet_side_data=side_data_type,skip_samples,discard_padding,skip_reason,discard_reason']),
  ]);
  const video = streams.streams.find(s => s.codec_type === 'video'), audio = streams.streams.find(s => s.codec_type === 'audio');
  need(streams.streams.length === 2 && video?.codec_name === 'h264' && video.width === 1920 && video.height === 1080
    && audio?.codec_name === 'aac' && video.start_pts === 0 && audio.start_pts === 0 && Number(audio.duration_ts) > 0);
  const fps = /^(\d+)\/(\d+)$/.exec(video.avg_frame_rate), clock = /^1\/(\d+)$/.exec(video.time_base);
  need(fps && clock && Number(fps[2]) > 0 && Number(clock[1]) > 0);
  const rate = Number(fps[1]) / Number(fps[2]), ticksPerFrame = Number(clock[1]) / rate;
  const frames = frameTimes.frames.map(f => Number(f.best_effort_timestamp));
  need(rate >= 1 && rate <= 60 && frames.length >= 2 && frames.length <= 1800
    && frames.every((t, i) => Number.isSafeInteger(t) && Math.abs(t - i * ticksPerFrame) <= 1)
    && Math.abs(video.duration_ts - frames.length * ticksPerFrame) <= 1);
  const packets = audioPackets.packets;
  need(packets.length > 1 && packets.every(p => /^SHA256:[a-f0-9]{64}$/i.test(p.data_hash) && Number.isSafeInteger(p.pts)));
  const seconds = Number(streams.format.duration);
  need(seconds > 0 && seconds <= 31);
  return { video, audio, frameCount: frames.length, frameClockHash: jsonHash(frames), audioPacketHash: jsonHash(packets), seconds };
}

// The sample time is relative to the scripted edit window, as in ordinary
// visual review. The output keeps the actual provider clip's complete timeline.
async function renderStudioEdit({ sourcePath, outputPath, sampleAtMs, work, motion,
  ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg', ffprobe = process.env.FFPROBE_PATH }) {
  need(Number.isSafeInteger(sampleAtMs) && sampleAtMs >= 0 && resolve(sourcePath) !== resolve(outputPath));
  ffprobe ||= basename(ffmpeg).toLowerCase() === 'ffmpeg.exe' ? join(dirname(ffmpeg), 'ffprobe.exe') : join(dirname(ffmpeg), 'ffprobe');
  const source = await realpath(sourcePath);
  const [sourceSha256, before] = await Promise.all([studioEditFileHash(source), clipProfile(ffprobe, source)]);
  need(sampleAtMs < before.seconds * 1000);
  const dir = await mkdtemp(join(await realpath(work), 'studio-video-'));
  const videoPath = join(dir, 'silent.mp4');
  const safe = ['-v', 'error', '-nostdin', '-n', '-xerror', '-protocol_whitelist', 'file,pipe'];
  const timeScale = before.video.time_base.split('/')[1];
  try {
    // Discard every input frame except the first frame at the exact review
    // timestamp. A centered four-percent push-in keeps one composition.
    const stillFilter = `select=eq(n\\,0),scale=3840:2160:flags=bicubic+accurate_rnd+bitexact,`
      + `zoompan=z='1+0.04*on/${before.frameCount - 1}':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2'`
      + `:d=${before.frameCount}:s=1920x1080:fps=${before.video.avg_frame_rate},setsar=1`;
    const retained = Math.max(2, Math.ceil(before.frameCount * 0.75));
    const sampleFrame = Math.round(sampleAtMs * before.frameCount / (before.seconds * 1000));
    const start = Math.max(0, Math.min(before.frameCount - retained, sampleFrame - Math.floor(retained / 2)));
    const filter = motion
      ? `trim=start_frame=${start}:end_frame=${start + retained},setpts=(PTS-STARTPTS)*${before.frameCount}/${retained},`
        + `fps=${before.video.avg_frame_rate},tpad=stop_mode=clone:stop_duration=1,setsar=1`
      : stillFilter;
    const seek = motion ? [] : ['-ss', (sampleAtMs / 1000).toFixed(3)];
    await run(ffmpeg, [...safe, ...seek, '-i', source, '-map', '0:v:0', '-an', '-vf', filter,
      '-filter_threads', '1', '-frames:v', String(before.frameCount), '-c:v', 'libx264', '-threads:v', '2', '-preset', 'veryfast',
      '-crf', '17', '-x264-params', 'threads=2:lookahead-threads=1', '-pix_fmt', 'yuv420p', '-video_track_timescale', timeScale,
      '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact', videoPath]);
    // Mux separately: stopping video encoding at its exact frame count must
    // never shorten the independent AAC packet stream or remove its edit list.
    await run(ffmpeg, [...safe, '-i', videoPath, '-i', source, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy',
      '-video_track_timescale', timeScale, '-map_metadata', '-1', '-fflags', '+bitexact', '-movflags', '+faststart', outputPath]);
    const [after, sha256, checkedSource] = await Promise.all([clipProfile(ffprobe, outputPath), studioEditFileHash(outputPath), studioEditFileHash(source)]);
    need(checkedSource === sourceSha256 && sha256 !== sourceSha256 && jsonHash(before) === jsonHash(after));
    return { sha256, sourceSha256, audioPacketHash: after.audioPacketHash, frameClockHash: after.frameClockHash, seconds: after.seconds,
      frames: after.frameCount, sampleAtMs };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function renderGarmentGrade({ edit, sourcePath, mattePath, outputPath, work,
  ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg', ffprobe,
  python = process.env.LINEAGE_TTS_PYTHON || '/opt/soundtrack/bin/python' }) {
  ffprobe ||= basename(ffmpeg).toLowerCase() === 'ffmpeg.exe' ? join(dirname(ffmpeg),'ffprobe.exe') : join(dirname(ffmpeg),'ffprobe');
  need(edit.policy === GARMENT_GRADE && edit.recipe === 'black-taffeta-v1'
    && await studioEditFileHash(sourcePath) === edit.sourceSha256 && await studioEditFileHash(mattePath) === edit.matteSha256);
  const before = await clipProfile(ffprobe,sourcePath);
  const matte = JSON.parse(await run(ffprobe,['-v','error','-protocol_whitelist','file,pipe','-show_streams','-show_format',
    '-show_frames','-show_entries','stream=codec_name,codec_type,pix_fmt,width,height:format=format_name:frame=best_effort_timestamp_time',
    '-of','json',mattePath]));
  const [track] = matte.streams;
  const [numerator,denominator] = before.video.avg_frame_rate.split('/').map(Number);
  need(edit.width === before.video.width && edit.height === before.video.height && edit.frameCount === before.frameCount
    && edit.frameRate === before.video.avg_frame_rate && Math.abs(edit.sourceDurationMs - before.seconds * 1000) <= 1
    && matte.format.format_name.split(',').includes('matroska') && matte.streams.length === 1 && track.codec_name === 'ffv1'
    && track.pix_fmt === 'gray' && track.width === edit.width && track.height === edit.height && matte.frames.length === before.frameCount
    && matte.frames.every((frame,i) => Math.abs(Number(frame.best_effort_timestamp_time) - i * denominator/numerator) <= .001));
  const timescale = before.video.time_base.split('/')[1];
  const dir = await mkdtemp(join(await realpath(work),'studio-color-'));
  try {
    const silent = join(dir,'silent.mp4');
    await run(python,[fileURLToPath(new URL('./grade-film-material.py',import.meta.url)),ffmpeg,sourcePath,mattePath,silent,
      String(edit.width),String(edit.height),String(edit.frameCount),before.video.avg_frame_rate,timescale]);
    await run(ffmpeg,['-v','error','-nostdin','-n','-xerror','-protocol_whitelist','file,pipe','-i',silent,'-i',sourcePath,
      '-map','0:v:0','-map','1:a:0','-c','copy','-video_track_timescale',timescale,'-map_metadata','-1',
      '-fflags','+bitexact','-movflags','+faststart',outputPath]);
    const after = await clipProfile(ffprobe,outputPath);
    need(jsonHash(before) === jsonHash(after) && await studioEditFileHash(sourcePath) === edit.sourceSha256
      && await studioEditFileHash(mattePath) === edit.matteSha256);
    const sha256 = await studioEditFileHash(outputPath);
    need(sha256 !== edit.sourceSha256);
    return {sha256,sourceSha256:edit.sourceSha256,shotId:edit.shotId,policy:edit.policy};
  } finally { await rm(dir,{recursive:true,force:true}); }
}

async function applyGarmentGrade({job, clips, work, ffmpeg, ffprobe, edit, index, source, getMatte}) {
  need(index >= 0 && source?.shotId === edit.shotId && job.shots[index].status === 'completed'
    && edit.sourceOutputHash === jsonHash(job.shots[index].output) && !source.audioPath && !source.textCorrection
    && /^[a-f0-9]{64}$/.test(edit.matteSha256) && Number.isSafeInteger(edit.matteSizeBytes)
    && edit.matteSizeBytes > 0 && edit.matteSizeBytes <= 32 * 1024 * 1024);
  const blob = await getMatte(edit.mattePath,{access:'private',useCache:false});
  need(blob?.stream && blob.blob?.pathname === edit.mattePath && blob.blob.size === edit.matteSizeBytes);
  const reader = blob.stream.getReader(), parts = [];
  let count = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      count += value.byteLength;
      need(count <= edit.matteSizeBytes);
      parts.push(value);
    }
  } finally { await reader.cancel().catch(()=>{}); }
  need(count === edit.matteSizeBytes);
  const mattePath = join(work,'studio-material-matte.mkv'), outputPath = join(work,'studio-material-grade.mp4');
  await writeFile(mattePath,Buffer.concat(parts),{flag:'wx'});
  const studioEditArtifact = await renderGarmentGrade({edit,sourcePath:source.path,mattePath,outputPath,work,ffmpeg,ffprobe});
  return {clips:clips.map((row,i)=>i===index ? {...row,path:outputPath} : row),studioEditArtifact};
}

export async function applyStudioReviewEdit({ job, clips, work, ffmpeg, ffprobe, getMatte = get }) {
  const edit = job.studioReviewEdit, index = job.manifest.shots.findIndex(s => s.id === edit?.shotId);
  const shot = job.manifest.shots[index], source = clips[index], stored = job.shots[index];
  if (edit?.policy === GARMENT_GRADE)
    return applyGarmentGrade({job,clips,work,ffmpeg,ffprobe,edit,index,source,getMatte});
  need(index >= 0 && edit.policy === studioEditPolicy(job.manifest) && source?.shotId === shot.id && stored?.id === shot.id
    && !source.audioPath && !source.textCorrection && stored.output?.contentType === 'video/mp4' && !stored.output.audio
    && edit.sourceOutputHash === jsonHash(stored.output) && [0, 1, 2].includes(edit.sampleIndex)
    && edit.sampleAtMs === visualSampleTimes(shot)[edit.sampleIndex]
    && Array.isArray(edit.sourceFrameHashes) && [3, 4].includes(edit.sourceFrameHashes.length)
    && edit.sourceFrameHashes.every(hash => /^[a-f0-9]{64}$/.test(hash)) && edit.sourceFrameHash === edit.sourceFrameHashes[edit.sampleIndex]);
  const reviewedFrame = await extractVisualFrame({ path: source.path, atMs: edit.sampleAtMs, ffmpeg });
  need(createHash('sha256').update(Buffer.from(reviewedFrame.split(',')[1], 'base64')).digest('hex') === edit.sourceFrameHash);
  const motion = edit.policy === MOTION_EDIT;
  const outputPath = join(work, motion ? 'studio-continuity-motion.mp4' : 'studio-continuity-still.mp4');
  const rendered = await renderStudioEdit({ sourcePath: source.path, outputPath, sampleAtMs: edit.sampleAtMs, work, ffmpeg, ffprobe, motion });
  need(!stored.output.sha256 || rendered.sourceSha256 === stored.output.sha256);
  const studioEditArtifact = { sha256: rendered.sha256, sourceSha256: rendered.sourceSha256, shotId: shot.id, policy: edit.policy };
  return { clips: clips.map((row, i) => i === index ? { ...row, path: outputPath } : row), studioEditArtifact };
}
