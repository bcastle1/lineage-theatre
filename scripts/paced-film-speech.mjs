import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { markFinishingFailure } from '../api/_lib/film-finishing-diagnostics.mjs';
import { standardFilmVoices, constructionFiles } from './automatic-film-soundtrack.mjs';
import { synthesizePacedSoundtrack } from './rebuild-film-soundtrack.mjs';
import { pacedSeedance, nativeAudioSource, expectedPacedCut, verifiedPacedSpeechReceipt, canonicalSpeech, pacedSpeechMethod,
  pacedNameTokens, speechWordHash, speechSequenceHash, verifiedTrailerOpening, verifiedTrailerEndCard } from '../api/_lib/paced-speech-receipt.mjs';
import { exactNamePhonemes } from './repair-name-proof.mjs';
import { verifyFilmMedia } from './assemble-film.mjs';
import { mediaFileHash as studioEditFileHash } from './media-file-hash.mjs';
import { stagedFilm, stagedDialogue } from '../api/_lib/dialogue-performance.mjs';
import { selectStagedRepairs, makeDialoguePerformance, measureRetainedDialogue } from './dialogue-performance.mjs';
import { usesTrailerScore } from '../api/_lib/trailer-score.mjs';
import { createTrailerScore } from './trailer-score.mjs';

const execute = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
const jsonHash = value => hash(JSON.stringify(value));
const isHash = value => /^[a-f0-9]{64}$/.test(value || '');
const failure = reason => markFinishingFailure(Object.assign(new Error('The final soundtrack needs studio review.'),
  { code: reason === 'SPEECH_RECOGNITION_FAILED' || reason === 'WORKER_CLAIM_EXPIRED'
    ? reason : 'FILM_SPEECH_REVIEW_REQUIRED' }), 'speech-review', reason);
function recognize(path, cuts, { model, indices, timedIndices }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON_PATH || '/opt/speech/bin/python',
      [fileURLToPath(new URL('./transcribe-paced-film.py', import.meta.url)), path], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
        env: { PATH: process.env.PATH || '', SYSTEMROOT: process.env.SYSTEMROOT || '', TMPDIR: process.env.TMPDIR || '/tmp',
          HOME: '/tmp', HF_HOME: process.env.HF_HOME || '/opt/whisper', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1',
          PYTHONDONTWRITEBYTECODE: '1', OMP_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '2', MKL_NUM_THREADS: '2' } });
    const chunks = []; let size = 0;
    const stop = () => { child.kill('SIGKILL'); reject(failure('SPEECH_RECOGNITION_FAILED')); };
    const reviewedMs = indices.reduce((total, i) => total + cuts[i].durationMs, 0);
    const timer = setTimeout(stop, Math.min(12 * 60_000, 60_000 + reviewedMs * (model === 'medium.en' ? 5 : 3)));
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
    child.stdin.end(JSON.stringify({ model, indices, timedIndices, durations: cuts.map(cut => cut.durationMs) }));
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

async function rebuild({ manifest, manifestHash, work, outputPath, ffmpeg, originalCuts, repairShots, stillOwned }) {
  const directory = join(work, 'paced-soundtrack');
  await mkdir(directory);
  const staged = stagedFilm(manifest);
  const voices = standardFilmVoices(manifest, manifestHash, { stable: true, stagedRepair: staged });
  const { plan, provenance } = await synthesizePacedSoundtrack({ manifest, manifestHash, voices, directory, ffmpeg, repairShots });
  constructionFiles(provenance, plan);
  const sequence = [];
  for (const [i, scene] of provenance.scenes.entries()) {
    const cut = originalCuts[i];
    let filename = scene.mix.file;
    // Preserve approved native ambience on wordless cuts when a continuous
    // score wasn't requested. Never keep stray dialogue from a failed cut.
    if (repairShots ? !repairShots.has(cut.shotId) : !plan.musicRequested && !cut.wordCount && cut.recognizedSha256 === cut.wordsSha256) {
      filename = 'native-ambient-' + i + '.wav';
      await ff(ffmpeg, ['-i', outputPath, '-map', '0:a:0', '-af', 'atrim=start_sample=' + cut.startMs * 48
        + ':end_sample=' + (cut.startMs + cut.durationMs) * 48 + ',asetpts=PTS-STARTPTS',
        '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', '-n', filename], directory);
    } else {
      const mix = join(directory, filename);
      if ((await stat(mix)).size !== scene.mix.sizeBytes || await studioEditFileHash(mix) !== scene.mix.sha256)
        throw failure('SPEECH_AUDIO_EDIT_FAILED');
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
    voiceAssignmentsSha256: jsonHash(voices), videoStreamSha256: videoHash,
    ...(staged ? {casting:'screenplay-role-stock-voices-v1',ageLikeness:'unassessed'} : {}) } };
}

async function verifyNameReadings(candidates, compare) {
  const pairs = new Map(), rows = [];
  for (const { cut, small, medium, script } of candidates) {
    const { words, names } = script;
    if (small.length !== words.length || medium.length !== words.length) continue;
    const changes = [];
    for (let i = 0; i < words.length; i++) {
      if (words[i] !== small[i] || words[i] !== medium[i]) changes.push(i);
    }
    if (!changes.length || changes.length > 32 || !changes.every(i => names.has(words[i])
      && [words[i],small[i],medium[i]].every(word => /^[a-z]{2,48}$/.test(word)))) continue;
    for (const i of changes) for (const recognized of [small[i], medium[i]]) if (recognized !== words[i]) {
      pairs.set(words[i] + ':' + recognized, { expected: words[i], recognized });
    }
    rows.push({ cut, small, medium, words, changes });
    if (pairs.size > 64) return;
  }
  if (!pairs.size) return;
  const result = await compare([...pairs.values()]);
  if (!Array.isArray(result) || result.length !== pairs.size) throw failure('SPEECH_RECOGNITION_FAILED');
  const proofs = new Map([...pairs.keys()].map((key, i) => [key, result[i]]));
  for (const { cut, small, medium, words, changes } of rows) {
    const seen = (i, recognized) => ({ word: speechWordHash(recognized),
      proof: recognized === words[i] ? null : proofs.get(words[i] + ':' + recognized) });
    const spans = changes.map(i => ({ index: i, expected: speechWordHash(words[i]),
      small: seen(i, small[i]), medium: seen(i, medium[i]) }));
    if (spans.every(span => [span.small,span.medium].every(read => read.word === span.expected || read.proof))) {
      Object.assign(cut, { model: 'small.en+medium.en-name-proof', nameEvidence: spans,
        recognizedSha256: speechSequenceHash(small), secondReadSha256: speechSequenceHash(medium) });
    }
  }
}

export async function verifyPacedFilmSoundtrack({ manifest, manifestHash, report, outputPath, work, ffmpeg, stillOwned, visualReview=report?.visualReview },
  { transcribe = recognize, build = rebuild, inspect = verifyFilmMedia, compare = exactNamePhonemes,
    measure = measureRetainedDialogue, prepareScore = createTrailerScore } = {}) {
  if (!pacedSeedance(manifest) || jsonHash(manifest) !== manifestHash || report.manifestHash !== manifestHash
    || !isHash(report.sha256)) throw failure('SPEECH_SHOT_INVALID');
  const nativeSource = nativeAudioSource(manifest, visualReview?.shots?.some(shot => shot.studioInsert?.role === 'current'));
  if (report.audioReview && report.audioReview.source !== nativeSource && report.audioReview.source !== 'local-authored')
    throw failure('SPEECH_SHOT_INVALID');
  if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
  const expected = manifest.shots.map(shot => expectedPacedCut(manifest, shot));
  if (!verifiedTrailerEndCard(report.trailerEndCard,manifest)) throw failure('SPEECH_SHOT_INVALID');
  const staged = stagedFilm(manifest), timed = new Map();
  const openingWords = manifest.trailer ? canonicalSpeech(manifest.trailer.opening.text) : [];
  const openingCuts = new Set();
  if (openingWords.length) {
    let count = 0;
    for (const [i,cut] of expected.entries()) {
      if (!cut.wordCount) continue;
      openingCuts.add(i); count += cut.wordCount;
      if (count > openingWords.length) break;
    }
  }
  let repairShots;
  function openingProof() {
    if (!openingWords.length) return undefined;
    const observations = [...openingCuts].flatMap(i => (timed.get(i) || []).map(w => ({
      text:w.word,start:expected[i].startMs+w.fromMs,end:expected[i].startMs+w.toMs,
    })));
    // Whisper may attach punctuation to words or split hyphenated names.
    // Canonicalize the whole prefix, including compound numbers, before
    // binding its actual first/last timestamps to the screenplay.
    for (let end=0; end<Math.min(observations.length,64); end++) {
      const heard = canonicalSpeech(observations.slice(0,end+1).map(w=>w.text).join(' '));
      if (speechSequenceHash(heard) !== speechSequenceHash(openingWords)) continue;
      const proof = {version:1,wordsSha256:speechSequenceHash(heard),wordCount:heard.length,firstWordMs:observations[0].start,
        lastWordMs:observations[end].end,nextWordMs:observations[end+1]?.start ?? null};
      if (verifiedTrailerOpening(proof,manifest,expected)) return proof;
    }
    throw failure('SPEECH_SCRIPT_MISMATCH');
  }
  async function review(path, locallyAuthored = false, scored) {
    if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
    async function readCuts(model, indices, sourcePath = path) {
      let observed;
      const timedIndices = indices.filter(i => openingCuts.has(i) || stagedDialogue(manifest,manifest.shots[i]));
      try { observed = await transcribe(sourcePath, expected, { model, indices, timedIndices }); }
      catch { throw failure('SPEECH_RECOGNITION_FAILED'); }
      if (!Array.isArray(observed) || observed.length !== indices.length) throw failure('SPEECH_RECOGNITION_FAILED');
      return observed.map((result,j) => {
        const index=indices[j], duration=expected[index].durationMs;
        if (timedIndices.includes(index)) {
          if (result === null) { timed.set(index,[]); return null; }
          if (typeof result?.text !== 'string' || result.text.length>12000 || !Array.isArray(result.words) || result.words.length>500
            || !result.words.every((w,i) => typeof w?.word==='string' && w.word.length<=160
              && Number.isSafeInteger(w.fromMs) && Number.isSafeInteger(w.toMs) && w.fromMs>=0 && w.toMs>=w.fromMs
              && w.toMs<=duration && (!i || w.fromMs >= result.words[i-1].fromMs))) throw failure('SPEECH_RECOGNITION_FAILED');
          timed.set(index,result.words); return result.text;
        }
        if (result !== null && (typeof result !== 'string' || result.length>12000)) throw failure('SPEECH_RECOGNITION_FAILED');
        return result;
      });
    }
    const observed = await readCuts('small.en', expected.map((_, i) => i));
    const checked = expected.map((cut, i) => ({ ...cut, recognizedSha256: jsonHash(canonicalSpeech(observed[i] ?? '')), model: 'small.en' }));
    // Reread only mismatched spoken cuts. A digital-zero track cannot contain
    // a missing line. A silent scripted cut with recognized words stays a mismatch.
    const disputed = checked.flatMap((cut, i) => cut.wordCount && observed[i] !== null
      && cut.recognizedSha256 !== cut.wordsSha256 ? [i] : []);
    if (disputed.length) {
      if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
      const second = await readCuts('medium.en', disputed);
      const candidates = [];
      for (const [j, i] of disputed.entries()) {
        const recognized = jsonHash(canonicalSpeech(second[j] ?? ''));
        if (recognized === expected[i].wordsSha256) {
          checked[i] = { ...checked[i], model: 'medium.en', firstReadSha256: checked[i].recognizedSha256, recognizedSha256: recognized };
        } else if (locallyAuthored && (!repairShots || repairShots.has(manifest.shots[i].id))) {
          candidates.push({ cut: checked[i], small: canonicalSpeech(observed[i] ?? ''), medium: canonicalSpeech(second[j] ?? ''),
            script: pacedNameTokens(manifest, manifest.shots[i]) });
        }
      }
      if (candidates.length) await verifyNameReadings(candidates, compare);
    }
    // An instrumental passage can sound like words to a single recognizer.
    // Recheck only that passage on the released mix and its exact unscored
    // source. Any corroborated speech stays a mismatch for ordinary repair.
    const wordless = scored?.proof ? checked.flatMap((cut,i) => !cut.wordCount && cut.recognizedSha256!==cut.wordsSha256 ? [i] : []) : [];
    if (wordless.length) {
      if (await studioEditFileHash(scored.dryPath)!==scored.proof.inputSha256 || await studioEditFileHash(path)!==scored.proof.outputSha256)
        throw failure('SPEECH_AUDIO_EDIT_FAILED');
      const quiet = text => canonicalSpeech(text || '').length === 0;
      const finalRead = await readCuts('medium.en',wordless);
      const candidates = wordless.filter((_,j) => quiet(finalRead[j]));
      const disputedMusic = wordless.filter((_,j) => !quiet(finalRead[j]));
      if (disputedMusic.length && scored.reconstructWordless) {
        if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
        const reconstructed = await scored.reconstructWordless(disputedMusic);
        for (const [i,proof] of reconstructed) {
          const cut=checked[i];
          checked[i]={...cut,model:'instrumental-pcm-reconstruction-v1',firstReadSha256:cut.recognizedSha256,
            secondReadSha256:jsonHash(canonicalSpeech(finalRead[wordless.indexOf(i)])),recognizedSha256:jsonHash([]),
            wordlessScore:{cueSha256:scored.proof.cueSha256,dryArtifactSha256:scored.proof.inputSha256,finalArtifactSha256:scored.proof.outputSha256,...proof}};
        }
      }
      if (candidates.length) {
        if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
        const small = await readCuts('small.en',candidates,scored.dryPath);
        if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
        const medium = await readCuts('medium.en',candidates,scored.dryPath);
        for (const [j,i] of candidates.entries()) {
          if (!quiet(small[j]) || !quiet(medium[j])) continue;
          const cut = checked[i], empty = jsonHash([]);
          checked[i]={...cut,model:'scored-wordless-cross-check-v1',firstReadSha256:cut.recognizedSha256,recognizedSha256:empty,
            wordlessScore:{cueSha256:scored.proof.cueSha256,dryArtifactSha256:scored.proof.inputSha256,
              drySmallSha256:empty,dryMediumSha256:empty,finalMediumSha256:empty}};
        }
      }
    }
    return checked;
  }
  const mixScore = usesTrailerScore(manifest) ? await prepareScore({manifest,manifestHash,work,ffmpeg}) : null;
  async function withScore(path, dry) {
    if (!mixScore) return {path, media:dry};
    if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
    const mixed = await mixScore(path);
    const media = await inspect({manifest,manifestHash,path:mixed.path,ffmpeg});
    if (media.sha256 !== mixed.proof.outputSha256 || mixed.proof.inputSha256 !== dry.sha256
      || media.width !== dry.width || media.height !== dry.height || Math.abs(media.frameRate - dry.frameRate) > .000001)
      throw failure('SPEECH_AUDIO_EDIT_FAILED');
    return {path:mixed.path,dryPath:path,media:{...dry,...media},proof:mixed.proof,reconstructWordless:mixed.reconstructWordless};
  }
  const first = await withScore(outputPath,report);
  let selected = first, cuts = await review(first.path,false,first), repair = null;
  if (staged) repairShots = selectStagedRepairs(manifest, manifestHash, cuts, visualReview);
  async function bindPerformances(replacementPath) {
    if (!staged) return;
    for (const [index,shot] of manifest.shots.entries()) {
      if (!stagedDialogue(manifest,shot)) continue;
      if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
      const source=!replacementPath ? 'native-pair' : repairShots.has(shot.id) ? 'offscreen-local' : 'retained-native';
      const measurement=source==='retained-native' ? await measure(first.path,replacementPath,shot,ffmpeg) : undefined;
      cuts[index].performance = makeDialoguePerformance({manifest,manifestHash,index,visualReview,source,timed:timed.get(index),measurement});
    }
  }
  if (cuts.some(cut => cut.recognizedSha256 !== cut.wordsSha256)) {
    if (await studioEditFileHash(outputPath) !== report.sha256) throw failure('SPEECH_AUDIO_EDIT_FAILED');
    if (!await stillOwned()) throw failure('WORKER_CLAIM_EXPIRED');
    let replacement;
    try { replacement = await build({ manifest, manifestHash, work, outputPath, ffmpeg, originalCuts: cuts, repairShots, stillOwned }); }
    catch (error) { if (error?.code === 'FILM_SPEECH_REVIEW_REQUIRED') throw error; throw failure('SPEECH_AUDIO_EDIT_FAILED'); }
    const final = await inspect({ manifest, manifestHash, path: replacement.path, ffmpeg });
    if (final.width !== report.width || final.height !== report.height || Math.abs(final.frameRate - report.frameRate) > .000001)
      throw failure('SPEECH_AUDIO_EDIT_FAILED');
    selected = await withScore(replacement.path,final);
    cuts = await review(selected.path, true,selected);
    if (cuts.some(cut => cut.recognizedSha256 !== cut.wordsSha256 && !cut.nameEvidence)) throw failure('SPEECH_SCRIPT_MISMATCH');
    await bindPerformances(selected.path);
    repair = replacement.repair;
  } else await bindPerformances();
  const verified = { ...report, sha256:selected.media.sha256, sizeBytes:selected.media.sizeBytes, durationSeconds:selected.media.durationSeconds };
  if (selected.path !== outputPath) {
    if (await studioEditFileHash(selected.path) !== verified.sha256 || !await stillOwned()) throw failure('SPEECH_AUDIO_EDIT_FAILED');
    await rename(selected.path,outputPath);
  }
  if ((await stat(outputPath)).size !== verified.sizeBytes || await studioEditFileHash(outputPath) !== verified.sha256)
    throw failure('SPEECH_AUDIO_EDIT_FAILED');
  const result = { ...verified, ...(staged ? {visualReview}:{}), audioReview: { version: 1, passed: true,
    source: repair ? 'local-authored' : nativeSource,
    verification: pacedSpeechMethod, transcriptVerified: true, recognizer: 'faster-whisper', manifestHash,
    artifactSha256: verified.sha256, originalArtifactSha256: first.media.sha256, providerGenerationCalls: 0, cuts, repair,
    ...(selected.proof ? {trailerScore:selected.proof} : {}),
    ...(openingWords.length ? {trailerOpening:openingProof(),trailerEndCard:report.trailerEndCard} : {}) } };
  if (!verifiedPacedSpeechReceipt(result, manifest)) throw failure('SPEECH_REVIEW_REQUIRED');
  return result;
}
