// A private worker assembly. Never let caller-supplied strings become filters, URLs or playlist entries.
import { execFile } from 'node:child_process';
import { link, lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { mediaFileHash } from './media-file-hash.mjs';

const execute = promisify(execFile);
const FPS = 24;
const MAX_OUTPUT = 500 * 1024 * 1024;
const input = path => ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0', '-i', path];
const flags = ['-hide_banner', '-v', 'error', '-max_alloc', '67108864'];
const localPath = path => {
  if (typeof path !== 'string' || !path || /[\x00-\x1f]/.test(path) || /^[\\/]{2}/.test(path)
    || (process.platform === 'win32' ? path.replace(/^[a-z]:[\\/]/i, '') : path).includes(':'))
    throw new Error('The film worker requires local files.');
  return resolve(path);
};

function mediaTools(signal) {
  const deadline = Date.now() + 15 * 60_000;
  // In particular, provider credentials are not needed by either decoder.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(path|systemroot|windir|temp|tmp)$/i.test(k)));
  async function run(binary, args) {
    signal?.throwIfAborted();
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error('Film assembly timed out.');
    let result;
    try {
      result = await execute(binary, [...flags, ...args], {
        env, windowsHide: true, timeout, signal, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
      });
    } catch { throw new Error('The private film media operation failed. Check the worker and source clips.'); }
    if (result.stderr.trim()) throw new Error('The film decoder reported errors.');
    return result.stdout;
  }
  const encode = args => run(process.env.FFMPEG_PATH || 'ffmpeg', ['-nostdin', '-n', '-xerror', ...args]);
  async function inspect(path, duration, final = false) {
    const info = await lstat(path);
    if (!info.isFile() || !info.size || info.size > MAX_OUTPUT) throw new Error('Invalid film file or size.');
    // Count actual decoded frames in both streams, including at the end of the file.
    const { streams } = JSON.parse(await run(process.env.FFPROBE_PATH || 'ffprobe', [
      '-threads', '2', '-count_frames', '-show_data_hash', 'sha256', '-show_entries',
      'stream=codec_name,codec_type,pix_fmt,width,height,start_time,duration,nb_read_frames,field_order,sample_aspect_ratio,avg_frame_rate,r_frame_rate,has_b_frames,extradata_hash,sample_rate,channels,color_transfer:stream_side_data=rotation',
      '-of', 'json', ...input(path),
    ]));
    const video = streams.find(s => s.codec_type === 'video');
    const audio = streams.find(s => s.codec_type === 'audio');
    const [n, d] = (video?.avg_frame_rate || '').split('/').map(Number);
    const rate = n / d;
    const tolerance = final ? 0.025 : 0.15;
    const aligned = s => s && Math.abs(Number(s.duration) - duration) <= tolerance
      && Math.abs(Number(s.start_time)) <= 0.045 && Number(s.nb_read_frames) > 0;
    if (streams.length !== 2 || !aligned(video) || !aligned(audio)
      || video.width !== 1920 || video.height !== 1080 || ![1, 2].includes(audio.channels)
      || ![44100, 48000].includes(Number(audio.sample_rate))
      || ![undefined, 'N/A', '1:1'].includes(video.sample_aspect_ratio)
      || ![undefined, 'unknown', 'progressive'].includes(video.field_order)
      || video.side_data_list?.some(s => s.rotation)
      || ['smpte2084', 'arib-std-b67'].includes(video.color_transfer)
      || !(rate >= 23.9 && rate <= 60) || Math.abs(Number(video.nb_read_frames) / rate - duration) > tolerance
      || (audio.codec_name === 'aac' && Number(audio.nb_read_frames) * 1024 / Number(audio.sample_rate) < duration - 0.15))
      throw new Error('Expected a complete 1080p picture and synchronized native audio for each shot.');
    if (final && (video.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p' || video.r_frame_rate !== '24/1'
      || Number(video.nb_read_frames) !== duration * FPS || audio.codec_name !== 'aac'))
      throw new Error('The assembled film failed its playback check.');
    return { video, sizeBytes: info.size };
  }
  return { inspect, encode };
}

export async function assemblePacFilm({ clips, output, signal }) {
  signal?.throwIfAborted();
  if (!Array.isArray(clips) || !clips.length || clips.length > 30
    || clips.some(clip => !Number.isInteger(clip?.duration) || clip.duration < 4 || clip.duration > 15))
    throw new Error('Choose 1–30 shots of 4–15 seconds each.');
  const target = localPath(output);
  if (extname(target).toLowerCase() !== '.mp4') throw new Error('Choose an MP4 output.');
  if (await lstat(target).catch(e => { if (e.code !== 'ENOENT') throw e; }))
    throw new Error('Choose a new output file. Existing films are preserved.');
  const { inspect, encode } = mediaTools(signal);
  const shots = [];
  for (const clip of clips) {
    const source = localPath(clip.path);
    if (!(await lstat(source)).isFile()) throw new Error('Choose a regular local film clip.');
    const path = localPath(await realpath(source));
    const { video } = await inspect(path, clip.duration);
    shots.push({ path, duration: clip.duration, video });
  }

  // The reference Runway render supplies 241 frames for a ten-second cut.
  // Copy only complete, compatible segments. A B-frame cut may need a later reference frame.
  const copy = shots.every(({ video: v, duration }) => v.codec_name === 'h264' && v.pix_fmt === 'yuv420p'
    && v.avg_frame_rate === '24/1' && v.r_frame_rate === '24/1' && v.extradata_hash
    && v.extradata_hash === shots[0].video.extradata_hash && Number(v.nb_read_frames) >= duration * FPS
    && (!v.has_b_frames || Number(v.nb_read_frames) === duration * FPS));
  const durationSeconds = shots.reduce((sum, s) => sum + s.duration, 0);
  const directory = await mkdtemp(join(localPath(await realpath(dirname(target))), '.pac-assembly-'));
  const movie = join(directory, 'film.mp4');
  try {
    const playlist = ['ffconcat version 1.0'];
    const audio = [];
    let videoBytes = 0;
    for (const [i, shot] of shots.entries()) {
      const name = 'clip-' + i + '.mp4';
      // Short native segments can be a frame or two shy. Hold the final frame
      // to the planned edit point without stretching the voice performance.
      const video = copy ? ['-c:v', 'copy'] : [
        '-vf', 'setpts=PTS-STARTPTS,fps=24,tpad=stop_mode=clone:stop_duration=0.2,setsar=1,format=yuv420p',
        '-c:v', 'libx264', '-crf', '14', '-preset', 'fast', '-threads:v', '4',
      ];
      await encode(['-threads', '2', ...input(shot.path), '-map', '0:v:0', '-map_metadata', '-1', '-map_chapters', '-1',
        ...video, '-frames:v', String(FPS * shot.duration), '-video_track_timescale', '24000', '-fs', String(MAX_OUTPUT), join(directory, name)]);
      videoBytes += (await lstat(join(directory, name))).size;
      if (videoBytes > MAX_OUTPUT) throw new Error('The assembled picture exceeds the private film size limit.');
      playlist.push("file '" + name + "'", 'duration ' + shot.duration);
      audio.push('[' + (i + 1) + ':a:0]aresample=48000,aformat=channel_layouts=stereo,asetpts=N/SR/TB,apad,atrim=duration='
        + shot.duration + '[a' + i + ']');
    }
    const manifest = join(directory, 'input.ffconcat');
    await writeFile(manifest, playlist.join('\n') + '\n', { flag: 'wx' });
    audio.push(shots.map((_, i) => '[a' + i + ']').join('') + 'concat=n=' + shots.length + ':v=0:a=1[mix]');
    await encode(['-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1', '-i', manifest,
      ...shots.flatMap(s => input(s.path)), '-filter_complex_threads', '2', '-filter_complex', audio.join(';'),
      '-map', '0:v:0', '-map', '[mix]', '-map_metadata', '-1', '-map_chapters', '-1', '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', '-fs', String(MAX_OUTPUT), movie]);
    const { sizeBytes } = await inspect(movie, durationSeconds, true);
    const sha256 = await mediaFileHash(movie);
    // Publish only the fully decoded file, without replacing a concurrent winner.
    signal?.throwIfAborted();
    await link(movie, target);
    return { sha256, sizeBytes, durationSeconds, width: 1920, height: 1080, hasAudio: true };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}
