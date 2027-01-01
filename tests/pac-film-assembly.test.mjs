import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { assemblePacFilm } from '../scripts/pac-film-assembly.mjs';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const execute = promisify(execFile);
const run = async (bin, args) => (await execute(bin, ['-v', 'error', ...args], { windowsHide: true, timeout: 60_000 })).stdout;
const unavailable = !process.env.FFMPEG_PATH && !process.env.FFPROBE_PATH && [ffmpeg, ffprobe].some(bin =>
  spawnSync(bin, ['-version'], { windowsHide: true, timeout: 10_000 }).status !== 0);
const skip = unavailable ? 'Install FFmpeg and FFprobe to run the offline media tests.' : false;

test('private film assembly accepts bounded local shots and requires a new MP4 output', async () => {
  const clip = { path: 'shot.mp4', duration: 10 };
  const assemble = (clips, output = 'target.mp4') => assemblePacFilm({ clips, output });
  for (const duration of [0, 3, 10.25, 16, '10']) await assert.rejects(assemble([{ ...clip, duration }]), /seconds/);
  for (const clips of [[], [null], Array(31).fill(clip)]) await assert.rejects(assemble(clips), /shots/);
  for (const path of ['https://example.invalid/movie.mp4', 'file:video.mp4', 'pipe:0', '//server/share/x.mp4', 'a\nb']) {
    await assert.rejects(assemble([{ ...clip, path }]), /local files/);
    await assert.rejects(assemble([clip], path), /local files/);
  }
  await assert.rejects(assemble([clip], 'movie.m3u8'), /MP4/);
  await assert.rejects(assemblePacFilm({ clips: [clip], output: 'target.mp4', signal: AbortSignal.abort() }),
    { name: 'AbortError' });
});

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'lineage-pac-film-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function shot(dir, name, { frames = 96, rate = 24, size = '1920x1080', audio = 4, sampleRate = 44100, color = 'red' } = {}) {
  const path = join(dir, name + '.mp4');
  await run(ffmpeg, ['-nostdin', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=' + size + ':r=' + rate,
    ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=' + sampleRate + ':duration=' + audio, '-c:a', 'aac'] : []),
    '-vf', 'trim=end_frame=' + frames, '-c:v', 'libx264', '-threads:v', '2', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path]);
  return { path, duration: 4 };
}

const frame = async (path, n) => (await run(ffmpeg, ['-nostdin', '-i', path, '-map', '0:v:0', '-vf',
  'select=eq(n\\,' + n + ')', '-frames:v', '1', '-f', 'hash', '-hash', 'sha256', '-'])).trim();
const packets = async path => JSON.parse(await run(ffprobe, ['-select_streams', 'v:0', '-show_packets',
  '-show_data_hash', 'sha256', '-show_entries', 'packet=data_hash', '-of', 'json', path])).packets;

test('Kling-style extra frames are cut at the scene boundary and each source keeps its picture', { skip }, async t => {
  const dir = await workspace(t);
  const red = await shot(dir, "red 'scene", { frames: 97 });
  const blue = await shot(dir, 'blue', { frames: 97, color: 'blue', sampleRate: 48000 });
  const output = join(dir, 'screening.mp4');
  const report = await assemblePacFilm({ clips: [red, blue], output });
  const data = await readFile(output);
  assert.deepEqual(report, { sha256: createHash('sha256').update(data).digest('hex'), sizeBytes: data.length,
    durationSeconds: 8, width: 1920, height: 1080, hasAudio: true });
  assert.equal(await frame(red.path, 95), await frame(output, 95));
  assert.equal(await frame(blue.path, 0), await frame(output, 96));
  assert.notEqual(await frame(output, 95), await frame(output, 96));
  // A muxer can repeat SPS/PPS before a keyframe, but the compressed interframes must survive unchanged.
  const encoded = await packets(output);
  assert.ok(encoded[1].data_hash);
  assert.deepEqual(encoded.slice(1, 96), (await packets(red.path)).slice(1, 96));
  assert.deepEqual(encoded.slice(97), (await packets(blue.path)).slice(1, 96));
  const info = JSON.parse(await run(ffprobe, ['-show_entries', 'stream=codec_name,nb_frames,duration,r_frame_rate,sample_rate', '-of', 'json', output]));
  assert.equal(info.streams[0].codec_name, 'h264');
  assert.equal(info.streams[0].nb_frames, '192');
  assert.equal(info.streams[0].r_frame_rate, '24/1');
  assert.equal(info.streams[1].codec_name, 'aac');
  assert.equal(info.streams[1].sample_rate, '48000');
  assert.equal(Number(info.streams[1].duration), 8);
  await assert.rejects(assemblePacFilm({ clips: [red], output }), /Existing films/);
  assert.deepEqual(await readFile(output), data);
  assert.deepEqual((await readdir(dir)).sort(), ['blue.mp4', "red 'scene.mp4", 'screening.mp4']);
});

test('a two-frame short shot and a 30fps shot keep the requested native-audio timeline', { skip }, async t => {
  const dir = await workspace(t);
  const clips = [await shot(dir, 'short', { frames: 94, audio: 3.95 }), await shot(dir, 'thirty', { rate: 30, frames: 120 })];
  const output = join(dir, 'review.mp4');
  const report = await assemblePacFilm({ clips, output });
  assert.equal(report.durationSeconds, 8);
  const data = await run(ffprobe, ['-select_streams', 'v', '-show_entries', 'stream=nb_frames,width,height,r_frame_rate', '-of', 'json', output]);
  assert.deepEqual(JSON.parse(data).streams[0], { width: 1920, height: 1080, r_frame_rate: '24/1', nb_frames: '192' });
});

test('missing or short audio, missing video frames, small media and disguised playlists fail closed', { skip }, async t => {
  const dir = await workspace(t);
  const output = join(dir, 'failed.mp4');
  for (const [name, settings] of [['silent', { audio: 0 }], ['audio', { audio: 2 }], ['frames', { frames: 80 }], ['small', { size: '1280x720' }]]) {
    const clip = await shot(dir, name, settings);
    await assert.rejects(assemblePacFilm({ clips: [clip], output }), /native audio/);
  }
  const path = join(dir, 'untrusted.mp4');
  await writeFile(path, 'ffconcat version 1.0\nfile small.mp4\n');
  await assert.rejects(assemblePacFilm({ clips: [{ path, duration: 4 }], output }), /media operation/);
  assert.equal((await readdir(dir)).some(name => name === 'failed.mp4' || name.startsWith('.pac-assembly-')), false);
});
