// Isolated local soundtrack construction. No payment, Blob, provider, or job API.
import { spawn } from 'node:child_process';
import { usesTrailerScore } from '../api/_lib/trailer-score.mjs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const hash = value => createHash('sha256').update(value).digest('hex');
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const VOICE = /^(?:af|am|bf|bm)_[a-z]{2,24}$/;
// Up to 600 turn receipts include both original and selected PCM provenance.
export const SOUNDTRACK_MAX_OUTPUT_BYTES = 2_000_000;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const label = value => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const error = (reason, diagnostic) => {
  const safe = soundtrackFailureDiagnostic(diagnostic);
  return Object.assign(new Error('The local soundtrack needs review.'), {
    code: 'SOUNDTRACK_REBUILD_REQUIRED', reason, ...(safe ? { diagnostic: safe } : {}),
  });
};
const requireValue = (condition, reason) => { if (!condition) throw error(reason); };
const text = value => typeof value === 'string' && value.length <= 12_000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value);
const reasonCodes = new Set(['INPUT_INVALID', 'MANIFEST_CHANGED', 'CAST_INVALID', 'VOICE_MAPPING_REQUIRED', 'DIALOGUE_LABEL_REQUIRED',
  'DIALOGUE_LABEL_AMBIGUOUS', 'SPEAKER_NOT_IN_SCENE', 'TOO_MANY_TURNS', 'OUTPUT_INVALID', 'OUTPUT_EXISTS', 'RUNTIME_FAILED',
  'TIME_LIMIT', 'MODEL_UNAVAILABLE', 'PRONUNCIATION_UNSUPPORTED', 'SPEECH_INVALID', 'SCENE_DURATION_EXCEEDED', 'SCORE_FAILED']);
const diagnosticStages = new Set(['input', 'import-numpy', 'import-onnxruntime', 'import-soundfile', 'import-spacy', 'import-kokoro',
  'import-misaki', 'validate-input', 'verify-assets', 'load-onnx', 'load-kokoro', 'prepare-scene', 'prepare-turn', 'load-espeak',
  'load-pronunciation', 'pronounce-turn', 'synthesize-turn', 'validate-speech', 'fit-turn', 'write-turn', 'write-speech',
  'release-model', 'prepare-score', 'render-score', 'normalize-score', 'resample-speech', 'mix-scene', 'write-provenance']);
const diagnosticCategories = new Set(['validation', 'dependency_missing', 'import_error', 'permission_denied', 'file_missing',
  'memory_limit', 'attribute_missing', 'invalid_type', 'invalid_value', 'os_error', 'runtime_error', 'other']);
const diagnosticModules = new Set(['numpy', 'onnxruntime', 'soundfile', 'spacy', 'kokoro_onnx', 'misaki', 'phonemizer',
  'espeakng_loader', 'num2words', 'regex', 'addict', 'en_core_web_sm', 'dlinfo', 'click']);

// Only fixed labels and bounded numbers may reach operator output.
export function soundtrackFailureDiagnostic(value) {
  if (!plain(value) || !diagnosticStages.has(value.stage) || !diagnosticCategories.has(value.category)) return null;
  const result = { stage: value.stage, category: value.category };
  if (value.category === 'dependency_missing' && diagnosticModules.has(value.module)) result.module = value.module;
  for (const [key, minimum, maximum] of [['sceneIndex', 1, 200], ['turnIndex', 1, 20],
    ['generatedMs', 0, 120_000], ['availableMs', 0, 30_000], ['overrunMs', 0, 120_000]]) {
    if (Number.isSafeInteger(value[key]) && value[key] >= minimum && value[key] <= maximum) result[key] = value[key];
  }
  return result;
}

export function soundtrackPlan({ manifest, manifestHash, narratorVoice = 'am_michael', characterVoices = {}, speakerAliases = {}, music }) {
  requireValue(plain(manifest) && HASH.test(manifestHash || '') && hash(JSON.stringify(manifest)) === manifestHash, 'MANIFEST_CHANGED');
  requireValue(manifest.version === 1 && Array.isArray(manifest.shots) && manifest.shots.length >= 1 && manifest.shots.length <= 200
    && Number.isSafeInteger(manifest.targetDurationSeconds) && manifest.targetDurationSeconds >= 15 && manifest.targetDurationSeconds <= 600
    && Array.isArray(manifest.screenplay?.characters) && manifest.screenplay.characters.length <= 16
    && plain(characterVoices) && plain(speakerAliases) && VOICE.test(narratorVoice)
    && (music === undefined || typeof music === 'boolean'), 'INPUT_INVALID');
  const cast = new Map(), labels = new Map([['narrator', null]]);
  const addLabel = (name, id) => {
    const key = label(name);
    requireValue(key && key.length <= 120 && !/[\r\n:]/.test(key), 'CAST_INVALID');
    requireValue(!labels.has(key) || labels.get(key) === id, 'DIALOGUE_LABEL_AMBIGUOUS');
    labels.set(key, id);
  };
  for (const character of manifest.screenplay.characters) {
    requireValue(plain(character) && ID.test(character.id || '') && text(character.name) && character.name.trim()
      && !cast.has(character.id), 'CAST_INVALID');
    cast.set(character.id, character);
    addLabel(character.id, character.id);
    addLabel(character.name, character.id);
  }
  for (const [name, id] of Object.entries(speakerAliases)) {
    requireValue(cast.has(id), 'CAST_INVALID');
    addLabel(name, id);
  }
  const voices = new Map([[null, narratorVoice]]), usedVoices = new Set([narratorVoice]);
  for (const [id, voice] of Object.entries(characterVoices)) {
    requireValue(cast.has(id) && VOICE.test(voice) && !usedVoices.has(voice), 'VOICE_MAPPING_REQUIRED');
    voices.set(id, voice); usedVoices.add(voice);
  }
  let position = 0, turnCount = 0, characterCount = 0;
  const seenShots = new Set();
  const scenes = manifest.shots.map((shot, sceneIndex) => {
    requireValue(plain(shot) && ID.test(shot.id || '') && !seenShots.has(shot.id) && text(shot.narration) && text(shot.dialogue)
      && Array.isArray(shot.characterIds) && shot.characterIds.every(id => cast.has(id))
      && Number.isSafeInteger(shot.targetDurationMs) && shot.targetDurationMs >= 1000 && shot.targetDurationMs <= 30_000
      && shot.startMs === position, 'INPUT_INVALID');
    seenShots.add(shot.id); position += shot.targetDurationMs;
    characterCount += shot.narration.length + shot.dialogue.length;
    const turns = [];
    const addTurn = (speaker, spoken, source) => {
      const exactText = spoken.trim();
      requireValue(exactText.length > 0 && exactText.length <= 1200, 'INPUT_INVALID');
      requireValue(speaker === null || shot.characterIds.includes(speaker), 'SPEAKER_NOT_IN_SCENE');
      requireValue(voices.has(speaker), 'VOICE_MAPPING_REQUIRED');
      turns.push({ turnIndex: turns.length + 1, speakerId: speaker, source, voice: voices.get(speaker), text: exactText, textSha256: hash(exactText) });
    };
    if (shot.narration.trim()) addTurn(null, shot.narration, 'narration');
    let current = null;
    for (const line of shot.dialogue.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const match = /^\s*([^:\r\n]{1,120}):\s*(.*)$/.exec(line);
      if (match) {
        if (current) addTurn(current.speaker, current.text, 'dialogue');
        const key = label(match[1]);
        requireValue(labels.has(key), 'DIALOGUE_LABEL_REQUIRED');
        current = { speaker: labels.get(key), text: match[2] };
      } else {
        requireValue(current !== null, 'DIALOGUE_LABEL_REQUIRED');
        current.text += `\n${line}`;
      }
    }
    if (current) addTurn(current.speaker, current.text, 'dialogue');
    // An inline second label is ambiguous. Require explicit lines, never speak it.
    for (const turn of turns.filter(turn => turn.source === 'dialogue')) {
      requireValue(!/(?:^|\s)[A-Z][A-Z _'-]{1,100}:/.test(turn.text), 'DIALOGUE_LABEL_AMBIGUOUS');
    }
    turnCount += turns.length;
    requireValue(turns.length <= 20 && turnCount <= 600, 'TOO_MANY_TURNS');
    return { shotId: shot.id, sceneIndex: sceneIndex + 1, startMs: shot.startMs, durationMs: shot.targetDurationMs,
      narrationSha256: hash(shot.narration), dialogueSha256: hash(shot.dialogue), turns };
  });
  requireValue(position === manifest.targetDurationSeconds * 1000 && characterCount <= 36_000, 'INPUT_INVALID');
  return { version: 1, recipe: 'local-authored-soundtrack-v1', manifestHash, durationMs: position,
    musicRequested: music ?? (manifest.sound?.musicRequested === true), originalMusicRequested: manifest.sound?.musicRequested === true,
    narratorVoice, characterVoices: { ...characterVoices }, speed: 1, scenes };
}

function buildLocal(plan, directory, { python, ffmpeg, fluidsynth, modelDirectory, soundfont, inspectFit = false, pacedRepair = false }) {
  return new Promise((resolveBuild, reject) => {
    const child = spawn(python, [fileURLToPath(new URL('./rebuild-film-soundtrack.py', import.meta.url))], {
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH || '', SYSTEMROOT: process.env.SYSTEMROOT || '', TMPDIR: process.env.TMPDIR || '/tmp',
        HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONDONTWRITEBYTECODE: '1',
        OMP_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '2', MKL_NUM_THREADS: '2', NUMEXPR_NUM_THREADS: '2' },
    });
    let size = 0, settled = false; const chunks = [];
    const stop = (reason, diagnostic) => {
      if (settled) return; settled = true; clearTimeout(timer); child.kill('SIGKILL'); reject(error(reason, diagnostic));
    };
    const timer = setTimeout(() => stop('TIME_LIMIT'), 20 * 60_000);
    child.stdout.on('data', chunk => { size += chunk.length; if (size > SOUNDTRACK_MAX_OUTPUT_BYTES) stop('OUTPUT_INVALID'); else chunks.push(chunk); });
    child.once('error', () => stop('RUNTIME_FAILED'));
    child.stdin.on('error', () => stop('RUNTIME_FAILED'));
    child.once('close', code => {
      if (settled) return;
      try {
        const output = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (code !== 0) { stop(reasonCodes.has(output?.reason) ? output.reason : 'RUNTIME_FAILED', output?.diagnostic); return; }
        requireValue(output?.status === (inspectFit ? 'inspected' : 'constructed') && output.manifestHash === plan.manifestHash, 'OUTPUT_INVALID');
        settled = true; clearTimeout(timer); resolveBuild(output);
      } catch { stop('OUTPUT_INVALID'); }
    });
    child.stdin.end(JSON.stringify({ plan, directory, ffmpeg, fluidsynth, modelDirectory, soundfont, inspectFit, pacedRepair }));
  });
}

export async function synthesizePacedSoundtrack({ manifest, manifestHash, voices, directory, ffmpeg, repairShots }) {
  requireValue(manifest?.productionPlan?.provider === 'seedance' && manifest.productionPlan.pacingVersion === 1, 'INPUT_INVALID');
  // The full-film score is mixed once after any authorized dialogue repair.
  const plan = soundtrackPlan({ manifest, manifestHash, ...voices,
    ...(usesTrailerScore(manifest) ? { music: false } : {}) });
  if (repairShots) {
    requireValue(manifest.productionPlan.stagingVersion === 1 && repairShots instanceof Set && repairShots.size > 0
      && [...repairShots].every(id => plan.scenes.some(scene => scene.shotId === id)), 'INPUT_INVALID');
    for (const scene of plan.scenes) if (!repairShots.has(scene.shotId)) scene.turns = [];
  }
  const output = await buildLocal(plan, directory, { pacedRepair: true, ffmpeg,
    python: process.env.LINEAGE_TTS_PYTHON || '/opt/soundtrack/bin/python',
    modelDirectory: process.env.LINEAGE_TTS_MODEL_DIR || '/opt/soundtrack/models/kokoro',
    fluidsynth: process.env.FLUIDSYNTH_PATH || 'fluidsynth', soundfont: process.env.LINEAGE_SOUNDFONT || '/usr/share/sounds/sf2/FluidR3_GM.sf2' });
  requireValue(output.voiceAssignments?.narrator === voices.narratorVoice
    && JSON.stringify(output.voiceAssignments.characters) === JSON.stringify(voices.characterVoices), 'OUTPUT_INVALID');
  return { plan, provenance: { ...output, narratorVoice: output.voiceAssignments.narrator,
    characterVoices: output.voiceAssignments.characters, status: 'constructed-needs-review', providerGenerationCalls: 0 } };
}

// Measure the exact offline synthesis without writing audio or consuming a
// durable construction attempt. Only bounded timing metrics leave this API.
export async function inspectFilmSoundtrackFit({ manifest, manifestHash, narratorVoice = 'am_michael', characterVoices = {}, speakerAliases = {}, music,
  python = process.env.LINEAGE_TTS_PYTHON || '/opt/soundtrack/bin/python',
  modelDirectory = process.env.LINEAGE_TTS_MODEL_DIR || '/opt/soundtrack/models/kokoro' } = {}) {
  const plan = soundtrackPlan({ manifest, manifestHash, narratorVoice, characterVoices, speakerAliases, music });
  const result = await buildLocal(plan, undefined, { python, modelDirectory, inspectFit: true });
  requireValue(result.version === 1 && result.kind === 'soundtrack-fit-inspection-v1' && result.durationMs === plan.durationMs
    && result.speed === 1 && result.providerGenerationCalls === 0 && typeof result.fits === 'boolean'
    && Array.isArray(result.scenes) && result.scenes.length === plan.scenes.length, 'OUTPUT_INVALID');
  const fields = ['generatedMs', 'retainedMs', 'trimStartMs', 'trimEndMs', 'availableMs', 'overrunMs'];
  const scenes = result.scenes.map((scene, index) => {
    requireValue(scene.sceneIndex === index + 1 && scene.durationMs === plan.scenes[index].durationMs
      && Array.isArray(scene.turns) && scene.turns.length === plan.scenes[index].turns.length, 'OUTPUT_INVALID');
    const turns = scene.turns.map((turn, turnIndex) => {
      requireValue(turn.turnIndex === turnIndex + 1 && typeof turn.fits === 'boolean'
        && fields.every(key => Number.isSafeInteger(turn[key]) && turn[key] >= 0 && turn[key] <= 120_000), 'OUTPUT_INVALID');
      return { turnIndex: turn.turnIndex, ...Object.fromEntries(fields.map(key => [key, turn[key]])), fits: turn.fits };
    });
    requireValue(scene.fits === turns.every(turn => turn.fits), 'OUTPUT_INVALID');
    return { sceneIndex: scene.sceneIndex, durationMs: scene.durationMs, fits: scene.fits, turns };
  });
  requireValue(result.fits === scenes.every(scene => scene.fits), 'OUTPUT_INVALID');
  return { version: 1, kind: 'soundtrack-fit-inspection-v1', manifestHash, durationMs: plan.durationMs,
    speed: 1, providerGenerationCalls: 0, fits: result.fits, scenes };
}

export function validateBoundarySilence(turn) {
  if (turn.boundarySilence === undefined && turn.originalAudio === undefined) return false;
  const b = turn.boundarySilence;
  requireValue(plain(b) && b.version === 1 && b.method === 'pcm16-edge-silence-v1' && b.threshold === 1 / 32768
    && b.guardMs === 50 && b.sampleRate === 24000 && plain(turn.originalAudio)
    && ['sourceSamples', 'retainedSamples', 'trimStartSamples', 'trimEndSamples'].every(key => Number.isSafeInteger(b[key]) && b[key] >= 0 && b[key] <= 2_880_000)
    && b.retainedSamples > 0 && b.sourceSamples === b.retainedSamples + b.trimStartSamples + b.trimEndSamples
    && HASH.test(b.sourcePcmSha256 || '') && HASH.test(b.selectedPcmSha256 || '')
    && Math.abs(turn.durationSeconds - b.retainedSamples / 24000) < .000001
    && Math.abs(turn.endSeconds - turn.startSeconds - turn.durationSeconds) < .000001, 'OUTPUT_INVALID');
  return true;
}

// WAV headers may contain extra chunks; compare the exact mono PCM16 samples,
// not file offsets. A retained turn must be an unchanged contiguous source span.
export function verifyBoundarySilencePcm(turn, original, selected) {
  requireValue(validateBoundarySilence(turn), 'OUTPUT_INVALID');
  const pcm = bytes => {
    requireValue(Buffer.isBuffer(bytes) && bytes.length >= 44 && bytes.toString('ascii', 0, 4) === 'RIFF'
      && bytes.toString('ascii', 8, 12) === 'WAVE', 'OUTPUT_INVALID');
    let validFormat = false, data;
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const kind = bytes.toString('ascii', offset, offset + 4), length = bytes.readUInt32LE(offset + 4), start = offset + 8;
      requireValue(start + length <= bytes.length, 'OUTPUT_INVALID');
      if (kind === 'fmt ') { requireValue(length >= 16 && !validFormat && bytes.readUInt16LE(start) === 1
        && bytes.readUInt16LE(start + 2) === 1 && bytes.readUInt32LE(start + 4) === 24000
        && bytes.readUInt16LE(start + 14) === 16, 'OUTPUT_INVALID'); validFormat = true; }
      if (kind === 'data') { requireValue(!data && length % 2 === 0, 'OUTPUT_INVALID'); data = bytes.subarray(start, start + length); }
      offset = start + length + length % 2;
    }
    requireValue(validFormat && data, 'OUTPUT_INVALID'); return data;
  };
  const source = pcm(original), retained = pcm(selected), b = turn.boundarySilence;
  requireValue(source.length === b.sourceSamples * 2 && retained.length === b.retainedSamples * 2
    && hash(source) === b.sourcePcmSha256 && hash(retained) === b.selectedPcmSha256
    && source.subarray(b.trimStartSamples * 2, source.length - b.trimEndSamples * 2).equals(retained), 'OUTPUT_INVALID');
  let first = 0, last = b.sourceSamples;
  while (first < last && Math.abs(source.readInt16LE(first * 2)) <= 1) first++;
  while (last > first && Math.abs(source.readInt16LE((last - 1) * 2)) <= 1) last--;
  requireValue(first < last && b.trimStartSamples === Math.max(0, first - 1200)
    && b.trimEndSamples === b.sourceSamples - Math.min(b.sourceSamples, last + 1200), 'OUTPUT_INVALID');
  return true;
}

// Paid films now retain their Seedance native soundtrack. Legacy timing and
// waveform diagnostics above remain available for previously created media.
export async function rebuildFilmSoundtrack() {
  throw error('SOUNDTRACK_MODEL_RETIRED');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${JSON.stringify({ status: 'failed', reason: 'SOUNDTRACK_MODEL_RETIRED' })}\n`);
  process.exitCode = 1;
}
