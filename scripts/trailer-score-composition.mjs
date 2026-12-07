import { createHash } from 'node:crypto';

const PPQ = 480;
const PARTS = [
  ['Piano', 0, 86, 55], ['Cello', 42, 92, 58], ['Viola', 41, 75, 83],
  ['Violin', 40, 72, 40], ['Double bass', 43, 73, 65], ['Harp', 46, 72, 85], ['Horn', 60, 62, 75],
];
// Bass plus close inner-voice voicings. The closing cadence changes from E minor to G major.
const HARMONY = [
  [40,55,59,64,66], [36,55,59,64,67], [38,55,59,62,67], [38,54,57,62,64],
  [40,55,59,64,67], [36,55,59,64,67], [33,52,55,60,64], [35,54,57,63,66],
  [40,55,59,64,67], [42,54,57,62,69], [36,52,55,62,67], [33,52,55,60,64],
  [35,50,55,59,67], [36,52,55,60,67], [40,55,59,62,67], [38,54,57,62,66],
  [43,55,59,62,67], [36,55,60,64,67], [38,54,57,62,69], [43,55,59,62,67],
];
const SHAPE = [[0,.23],[.15,.35],[.26,.54],[.35,.36],[.48,.57],[.58,.76],[.66,.54],[.76,.64],[.86,.86],[.95,.96],[1,.45]];

function variableLength(value) {
  const bytes = [value & 127];
  for (value >>>= 7; value; value >>>= 7) bytes.unshift((value & 127) | 128);
  return bytes;
}

function chunk(id, bytes) {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  return Buffer.concat([Buffer.from(id), size, Buffer.from(bytes)]);
}

function track(events, endTick) {
  const out = [];
  let previous = 0;
  events.sort((a, b) => a.tick - b.tick || a.priority - b.priority);
  for (const { tick, data } of events) {
    out.push(...variableLength(tick - previous), ...data);
    previous = tick;
  }
  out.push(...variableLength(endTick - previous), 0xff, 0x2f, 0);
  return chunk('MTrk', out);
}

function intensity(position) {
  for (let i = 1; i < SHAPE.length; i++) {
    const [x, y] = SHAPE[i], [prevX, prevY] = SHAPE[i-1];
    if (position <= x) return prevY + (y - prevY) * (position - prevX) / (x - prevX);
  }
  return SHAPE.at(-1)[1];
}

// A format-1 SMF. Every part has its own track, channel, expression and stereo placement.
// The supplied duration sets the final bar line. Stop the synth's release tail at that time.
export function composeTrailerScore({ durationSeconds, seed = '' }) {
  if (!Number.isInteger(durationSeconds) || durationSeconds < 15 || durationSeconds > 600
    || typeof seed !== 'string' || seed.length > 1024) throw new RangeError('Unsupported score duration or seed');
  const variation = createHash('sha256').update(seed).digest();
  const key = seed ? [0, -2, 2, 3, -3][variation[0] % 5] : 0;
  const bars = Math.round(durationSeconds / 3), endTick = bars * 4 * PPQ;
  const tempo = Math.round(durationSeconds * 1_000_000 / (bars * 4));
  const tracks = PARTS.map(([name, program, level, pan], ch) => [
    { tick: 0, priority: -2, data: [0xff, 3, name.length, ...Buffer.from(name)] },
    { tick: 0, priority: -1, data: [0xc0 | ch, program] },
    { tick: 0, priority: -1, data: [0xb0 | ch, 7, level] },
    { tick: 0, priority: -1, data: [0xb0 | ch, 10, pan] },
  ]);
  const note = (ch, pitch, beat, length, velocity) => {
    const t = Math.round(beat * PPQ), off = Math.min(endTick - 1, Math.round((beat + length) * PPQ));
    if (off <= t) return;
    const n = pitch + key;
    tracks[ch].push({ tick: t, priority: 2, data: [0x90 | ch, n, Math.round(velocity)] },
      { tick: off, priority: 0, data: [0x80 | ch, n, 0] });
  };
  const pulse = variation[1] % 2;
  for (let b = 0; b < bars; b++) {
    const beat = b*4, pos = b/bars, strength = intensity(pos), final = b === bars-1;
    const chord = HARMONY[b >= bars-2 ? 20-(bars-b) : Math.floor(pos*20)];
    const [bass, low, middle, third, high] = chord;
    // The opening's leap up a third and sigh back recur in a major answer late in the cue.
    const theme = pos < .64 ? [64,67,66,59] : [67,71,69,74];
    const call = b % 4 === 0;
    if (final) {
      note(0,71,beat+.02,1.55,67); note(0,67,beat+1.55,2.25,54);
      note(1,55,beat+.04,3.48,67); note(3,67,beat+.09,3.14,54);
    } else if (b === bars-2) {
      note(1,62,beat+.03,1.68,70); note(1,66,beat+1.83,2.08,77);
      note(0,74,beat+.08,1.31,66); note(0,69,beat+1.7,.88,55); note(0,66,beat+2.77,1.08,54);
    } else if (call) {
      const voice = pos < .38 ? 1 : pos < .64 ? 0 : 3;
      note(voice,theme[0],beat+.035,1.54,61+strength*16);
      note(voice,theme[1],beat+1.77,.67,68+strength*13);
      note(voice,theme[2],beat+2.54,1.35,59+strength*15);
    } else if (b % 4 === 1) {
      const voice = (b-1)/bars < .38 ? 1 : (b-1)/bars < .64 ? 0 : 3;
      note(voice,theme[3],beat+.025,2.3,60+strength*14);
      note(voice,third,beat+2.68,1.19,49+strength*16);
    } else {
      note(1,third-12,beat+.025,2.33,49+strength*17);
      note(1,(b%4===2?middle:low)-12,beat+2.56,1.31,51+strength*16);
    }
    // Gentle undulation continues under speech; only the orchestration changes at scene boundaries.
    note(4,bass-12,beat+.015,final?3.4:3.78,43+strength*19);
    note(2,low,beat+.05,final?3.45:3.82,43+strength*19);
    if (pos>.18 && !final) note(2,middle,beat+.095,3.73,39+strength*19);
    if (pos>.27 && pos<.63) note(3,high,beat+.12,3.55,39+strength*13);
    if (pos>.68 && !call && b%4!==1 && !final) note(3,high+7,beat+.16,2.60,43+strength*15);
    if (pos>.39 && pos<.61 || pos>.78 && !final) note(6,middle-12,beat+.18,3.17,35+strength*18);
    // Broken intervals leave space between piano attacks. Harp adds a different subdivision at the crossing.
    if (!final) {
      const phraseStart = (b - b % 4) / bars;
      const themeOnPiano = b % 4 < 2 && phraseStart >= .38 && phraseStart < .64;
      for (const [t, n, v] of [[.08,low,54],[1.46,middle,44],[2.33,high,46],[3.53,third,40]]) {
        if (b === bars - 2 && [74,69,66].includes(n)) continue;
        if (themeOnPiano && (theme.includes(n) || n === third)) continue;
        note(0,n,beat+t+(b%2)*.018,Math.min(.63,3.94-t),v+strength*11);
      }
      if (pos>.27) {
        const pattern = pulse && b%2 ? [low,third,middle,high] : [low,middle,third,high];
        const offsets = pos>.45 && pos<.63 ? [.52,1.02,2.54,3.03] : [.51,1.98,2.73];
        offsets.forEach((t,j)=>note(5,pattern[j]+12,beat+t,.53,36+strength*17-j*2));
      }
    } else {
      [low,middle,third].forEach((n,j)=>note(5,n+12,beat+.18+j*.17,2.12-j*.17,45-j*3));
    }
    for (const channel of [1,2,3,4,6]) {
      for (let sub=0;sub<8;sub++) {
        const t = beat + sub/2, x=t/(bars*4), bow = Math.sin(Math.PI*sub/8);
        const release = final ? Math.max(0, (sub-2)/5)*35 : 0;
        tracks[channel].push({ tick: Math.round(t*PPQ), priority: 1,
          data: [0xb0 | channel,11,Math.round(64+intensity(x)*38+bow*9-release)] });
      }
    }
  }
  const conductor = [{tick:0,priority:0,data:[0xff,0x51,3,tempo>>16,(tempo>>8)&255,tempo&255]},
    {tick:0,priority:1,data:[0xff,0x58,4,4,2,24,8]}];
  const header=Buffer.from([0,1,0,tracks.length+1,PPQ>>8,PPQ&255]);
  return Buffer.concat([chunk('MThd',header),track(conductor,endTick),...tracks.map(part=>track(part,endTick))]);
}
