import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { markFinishingFailure } from '../api/_lib/film-finishing-diagnostics.mjs';
import { standardFilmVoices, constructionFiles } from './automatic-film-soundtrack.mjs';
import { synthesizePacedSoundtrack } from './rebuild-film-soundtrack.mjs';
import { pacedSeedance, expectedPacedCut, verifiedPacedSpeechReceipt, canonicalSpeech, pacedSpeechMethod } from '../api/_lib/paced-speech-receipt.mjs';
import { verifyFilmMedia } from './assemble-film.mjs';

const execute = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
const jsonHash = value => hash(JSON.stringify(value));
const isHash = value => /^[a-f0-9]{64}$/.test(value || '');
const failure = reason => markFinishingFailure(Object.assign(new Error('The final soundtrack needs studio review.'),
  { code: reason === 'SPEECH_RECOGNITION_FAILED' || reason === 'WORKER_CLAIM_EXPIRED'
    ? reason : 'FILM_SPEECH_REVIEW_REQUIRED' }), 'speech-review', reason);
function recognize(path, cuts) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON_PATH || '/opt/speech/bin/python',
      [fileURLToPath(new URL('./transcribe-paced-film.py', import.meta.url)), path], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
        env: { PATH: process.env.PATH || '', SYSTEMROOT: process.env.SYSTEMROOT || '', TMPDIR: process.env.TMPDIR || '/tmp',
          HOME: '/tmp', HF_HOME: process.env.HF_HOME || '/opt/whisper', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1',
          PYTHONDONTWRITEBYTECODE: '1', OMP_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '2', MKL_NUM_THREADS: '2' } });
    const chunks = []; let size = 0;
    const stop = () => { child.kill('SIGKILL'); reject(failure('SPEECH_RECOGNITION_FAILED')); };
    const timer = setTimeout(stop, 20 * 60_000);
    child.once('error', stop);
    child.stdin.on('error', stop);
    child.stdout.on('data', chunk => { size += chunk.length; if (size > 256000) stop(); else chunks.push(chunk); });
    child.once('close', code => {
      clearTimeout(timer);
      try {
        if (code !== 0) throw new Error();
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch { reject(failure('SPEECH_RECOGNITION_FAILED')); }
    });
    child.stdin.end(JSON.stringify(cuts.map(cut => cut.durationMs)));
  });
}

const ff = (ffmpeg, args, cwd) => execute(ffmpeg, ['-v', 'error', '-xerror', '-nostdin', ...args],
  { cwd, timeout: 12 * 60_000, maxBuffer: 1024 * 1024, windowsHide: true });
async function videoStreamHash(ffmpeg, path) {
  const { stdout } = await ff(ffmpeg, ['-i', path, '-map', '0:v:0', '-c', 'copy', '-f', 'streamhash', '-hash', 'sha256', '-']);
  const match = /^0,v,SHA256=([a-f0-9]{64})\s*$/i.exec(stdout.trim());
  if (!match) throw failure('SPEECH_AUDIO_EDIT_FAILED');
  return match[1].toLowerCase();
}

async function rebuild({ manifest, manifestHash, work, outputPath, ffmpeg, originalCuts, stillOwned }) {
  const directory = join(work, 'paced-soundtrack');
  await mkdir(directory);
  const voices = standardFilmVoices(manifest, manifestHash, { stable: true });
  const { plan, provenance } = await synthesizePacedSoundtrack({ manifest, manifestHash, voices, directory, ffmpeg });
  constructionFiles(provenance, plan);
  const sequence = [];
  for (const [i, scene] of provenance.scenes.entries()) {
    const cut = originalCuts[i];
    let filename = scene.mix.file;
    // Preserve approved native ambience on wordless cuts when a continuous
    // score wasn't requested. Never keep stray dialogue from a failed cut.
    if (!plan.musicRequested && !cut.wordCount && cut.recognizedSha256 === cut.wordsSha256) {
      filename = 'native-ambient-' + i + '.wav';
      await ff(ffmpeg, ['-i', outputPath, '-map', '0:a:0', '-af', 'atrim=start_sample=' + cut.startMs * 48
        + ':end_sample=' + (cut.startMs + cut.durationMs) * 48 + ',asetpts=PTS-STARTPTS',
        '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', '-n', filename], directory);
    } else {
      const bytes = await readFile(join(directory, filename));
      if (bytes.length !== scene.mix.sizeBytes || hash(bytes) !== scene.mix.sha256) throw failure('SPEECH_AUDIO_EDIT_FAILED');
    }
    if (!/^[a-z0-9-]+\.wav$/.test(filename)) throw failure('SPEECH_AUDIO_EDIT_FAILED');
    sequence.push("file '" + filename + "'");
  }
  if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
  await writeFile(join(directory, 'audio.txt'), sequence.join('\n') + '\n', { flag: 'wx' });
  const replacement = join(directory, 'verified-mix.mp4');
  await ff(ffmpeg, ['-i', outputPath, '-f', 'concat', '-safe', '1', '-i', 'audio.txt', '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '320k', '-movflags', '+faststart', '-n', replacement], directory);
  const videoHash = await videoStreamHash(ffmpeg, outputPath);
  if (await videoStreamHash(ffmpeg, replacement) !== videoHash) throw failure('SPEECH_AUDIO_EDIT_FAILED');
  return { path: replacement, repair: { attempts: 1, provenanceSha256: jsonHash(provenance),
    voiceAssignmentsSha256: jsonHash(voices), videoStreamSha256: videoHash } };
}

export async function verifyPacedFilmSoundtrack({ manifest, manifestHash, report, outputPath, work, ffmpeg, stillOwned },
  { transcribe = recognize, build = rebuild, inspect = verifyFilmMedia } = {}) {
  if (!pacedSeedance(manifest) || jsonHash(manifest) !== manifestHash || report.manifestHash !== manifestHash
    || !isHash(report.sha256)) throw failure('SPEECH_SHOT_INVALID');
  if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
  const expected = manifest.shots.map(shot => expectedPacedCut(manifest, shot));
  async function review(path) {
    if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
    let observed;
    try { observed = await transcribe(path, expected); }
    catch { throw failure('SPEECH_RECOGNITION_FAILED'); }
    if (!Array.isArray(observed) || observed.length !== expected.length
      || observed.some(row => typeof row !== 'string' || row.length > 12000)) throw failure('SPEECH_RECOGNITION_FAILED');
    return expected.map((cut, i) => ({ ...cut, recognizedSha256: jsonHash(canonicalSpeech(observed[i])) }));
  }
  let cuts = await review(outputPath), repair = null, verified = report;
  if (cuts.some(cut => cut.recognizedSha256 !== cut.wordsSha256)) {
    if (hash(await readFile(outputPath)) !== report.sha256) throw failure('SPEECH_AUDIO_EDIT_FAILED');
    if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
    let replacement;
    try { replacement = await build({ manifest, manifestHash, work, outputPath, ffmpeg, originalCuts: cuts, stillOwned }); }
    catch (error) { if (error?.code === 'FILM_SPEECH_REVIEW_REQUIRED') throw error; throw failure('SPEECH_AUDIO_EDIT_FAILED'); }
    const final = await inspect({ manifest, manifestHash, path: replacement.path, ffmpeg });
    if (final.width !== report.width || final.height !== report.height || Math.abs(final.frameRate - report.frameRate) > .000001)
      throw failure('SPEECH_AUDIO_EDIT_FAILED');
    cuts = await review(replacement.path);
    if (cuts.some(cut => cut.recognizedSha256 !== cut.wordsSha256)) throw failure('SPEECH_SCRIPT_MISMATCH');
    if (hash(await readFile(replacement.path)) !== final.sha256 || !await stillOwned()) throw failure('SPEECH_AUDIO_EDIT_FAILED');
    await rename(replacement.path, outputPath);
    repair = replacement.repair;
    verified = { ...report, sha256: final.sha256, sizeBytes: final.sizeBytes, durationSeconds: final.durationSeconds };
  }
  if ((await stat(outputPath)).size !== verified.sizeBytes || hash(await readFile(outputPath)) !== verified.sha256)
    throw failure('SPEECH_AUDIO_EDIT_FAILED');
  const result = { ...verified, audioReview: { version: 1, passed: true, source: repair ? 'local-authored' : 'seedance-native',
    verification: pacedSpeechMethod, transcriptVerified: true, recognizer: 'faster-whisper-small.en', manifestHash,
    artifactSha256: verified.sha256, originalArtifactSha256: report.sha256, providerGenerationCalls: 0, cuts, repair } };
  if (!verifiedPacedSpeechReceipt(result, manifest)) throw failure('SPEECH_REVIEW_REQUIRED');
  return result;
}
