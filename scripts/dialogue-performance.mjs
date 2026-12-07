import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { markFinishingFailure } from '../api/_lib/film-finishing-diagnostics.mjs';
import { canonicalSpeech } from '../api/_lib/paced-speech-receipt.mjs';
import { dialoguePicture, stagedDialogue, usefulAudioOverlap, verifiedNativeAudioMeasurement } from '../api/_lib/dialogue-performance.mjs';

const run = promisify(execFile), sha = bytes => createHash('sha256').update(bytes).digest('hex');
const failed = () => markFinishingFailure(Object.assign(new Error('The dialogue performance needs studio review.'),
  { code:'FILM_SPEECH_REVIEW_REQUIRED' }), 'speech-review', 'SPEECH_PICTURE_ALIGNMENT_UNVERIFIED');
const need = value => { if (!value) throw failed(); };

// Keep already-verified native turns with their original picture. When one
// actor needs an offscreen stock performance, use one casting for that actor
// across all their cuts, or hold if that would require dubbing a visible mouth.
export function selectStagedRepairs(manifest, manifestHash, cuts, visualReview) {
  const selected = new Set(), voices = new Set();
  const rows = manifest.shots.map((shot,i) => {
    const roles = [...(shot.staging?.speakerIds || []), ...(shot.narration.trim() ? ['#narrator'] : [])];
    const picture = stagedDialogue(manifest,shot) ? dialoguePicture(visualReview,manifestHash,shot,i) : null;
    if (shot.dialogue.trim()) need(picture);
    if (cuts[i].recognizedSha256 !== cuts[i].wordsSha256) {
      selected.add(shot.id); for (const role of roles) voices.add(role);
    }
    return {shot, roles, picture};
  });
  let changed = true;
  while (changed) {
    changed = false;
    for (const {shot,roles} of rows) {
      if (!selected.has(shot.id) && roles.some(id => voices.has(id))) {
        selected.add(shot.id); for (const role of roles) voices.add(role); changed = true;
      }
    }
  }
  for (const {shot,picture} of rows) if (selected.has(shot.id) && shot.dialogue.trim()) {
    need(picture.picture === 'offscreen' && shot.staging.speakerIds.length && shot.staging.speechMode !== 'unassigned');
  }
  return selected;
}

function spokenWindows(manifest, shot, timed) {
  const cast = manifest.screenplay.characters, present = new Set(shot.staging.speakerIds);
  const labelKey = s => s.trim().replace(/\s+/gu,' ').toLowerCase(), labels = new Map();
  for (const c of cast) {
    for (const label of [c.id,c.name,labelKey(c.name).split(' ')[0]]) {
      const key = labelKey(label), ids = labels.get(key) || new Set();
      ids.add(c.id); labels.set(key,ids);
    }
  }
  const turns = [];
  if (shot.narration?.trim()) turns.push({ id:null,text:shot.narration });
  let last;
  for (const line of shot.dialogue.split(/\r?\n/u).filter(s => s.trim())) {
    const match = /^\s*([^:\r\n]{1,120}):\s*(.+)$/u.exec(line);
    if (match) {
      const ids=labels.get(labelKey(match[1]));
      if (ids?.size !== 1 || !present.has([...ids][0])) return [];
      last = {id:[...ids][0],text:match[2]}; turns.push(last);
    } else if (last) last.text += ' '+line;
    else return [];
  }
  const windows = [];
  let offset = 0;
  for (const turn of turns) {
    const expected = canonicalSpeech(turn.text).join(' '); let phrase = '', matched = false;
    const start=offset;
    while (offset < timed.length) {
      phrase += ' '+timed[offset++].word;
      if (canonicalSpeech(phrase).join(' ') === expected) { matched = true; break; }
    }
    if (!matched) return [];
    // Split at meaningful pauses. Mouth movement during a long pause between
    // two words cannot support a speaker attribution for this line.
    if (turn.id) {
      let span;
      for(const w of timed.slice(start,offset)) {
        if (w.toMs<=w.fromMs) continue;
        if (!span || w.fromMs-span.toMs>320) {
          span={id:turn.id,fromMs:w.fromMs,toMs:w.toMs}; windows.push(span);
        } else span.toMs=Math.max(span.toMs,w.toMs);
      }
    }
  }
  return offset === timed.length ? windows : [];
}

export function makeDialoguePerformance({ manifest, manifestHash, index, visualReview, source, timed, measurement }) {
  const shot = manifest.shots[index], proof = dialoguePicture(visualReview,manifestHash,shot,index);
  need(proof);
  const visible = proof.picture === 'visible-speaker';
  const spans = visible ? spokenWindows(manifest,shot,timed || []) : [];
  if (source === 'offscreen-local') need(proof.picture === 'offscreen');
  if (source === 'retained-native') need(verifiedNativeAudioMeasurement(measurement));
  if (visible) need(proof.speakers.every(seen => spans.some(span => span.id === seen.id && usefulAudioOverlap(span,seen))));
  return {version:1, bindingHash:proof.bindingHash,picture:proof.picture,source,speakerWindows:spans,
    timing:visible ? 'sampled-articulation-overlaps-speech' : proof.picture==='offscreen' ? 'offscreen' : 'native-timing-unassessed',
    ...(measurement ? {measurement}: {})};
}

export async function measureRetainedDialogue(original, final, shot, ffmpeg) {
  const rate = 8000, duration = shot.targetDurationMs / 1000;
  const pcm = async path => (await run(ffmpeg,['-v','error','-nostdin','-xerror','-ss', (shot.startMs/1000).toFixed(3),
    '-protocol_whitelist','file,pipe','-i',path,'-map','0:a:0','-t',duration.toFixed(3),'-ac','2','-ar',String(rate),
    '-c:a','pcm_s16le','-f','s16le','pipe:1'],{encoding:'buffer',windowsHide:true,timeout:60_000,maxBuffer:2_000_000})).stdout;
  // A cut is at most 30 seconds. Compare 100 ms stereo windows at zero lag,
  // so moving just one utterance will fail even if the whole track sounds alike.
  const a=await pcm(original), b=await pcm(final);
  const count = Math.round(duration * rate) * 2;
  need(Math.abs(a.length/2-count)<=16 && Math.abs(b.length/2-count)<=16);
  let totalX=0,totalY=0,totalXY=0,minimum=1,active=0;
  for(let low=0;low<Math.min(a.length,b.length)/2;low+=1600) {
    const high=Math.min(low+1600,count,a.length/2,b.length/2);
    if (high-low < 320) continue;
    let xx=0,yy=0,xy=0;
    for(let i=low;i<high;i++) {
      const x=a.readInt16LE(i*2),y=b.readInt16LE(i*2);
      xx+=x*x; yy+=y*y; xy+=x*y;
    }
    // Skip only windows for which BOTH files are quieter than -46 dBFS.
    if(Math.max(xx,yy)/(high-low)<27000) continue;
    const corr=xx&&yy?xy/Math.sqrt(xx*yy):0;
    minimum=Math.min(minimum,corr);active++;totalX+=xx;totalY+=yy;totalXY+=xy;
  }
  const value={method:'zero-lag-pcm-v1',activeWindows:active,sourcePcmSha256:sha(a),finalPcmSha256:sha(b),
    minCorrelationMilli:Math.floor(Math.min(1,minimum)*1000),
    correlationMilli:totalX&&totalY?Math.floor(Math.min(1,totalXY/Math.sqrt(totalX*totalY))*1000):0};
  need(verifiedNativeAudioMeasurement(value));
  return value;
}
