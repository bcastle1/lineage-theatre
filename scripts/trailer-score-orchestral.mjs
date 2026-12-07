import { createHash } from 'node:crypto';

const PPQ = 480;
const EIGHTH = PPQ / 2;
const BAR = 6 * EIGHTH;
// The drum has its own GM percussion channel. The other voices each have a distinct register and stage position.
const PARTS = [
  ['Low strings',0,48,92,53], ['Cello pulse',1,42,104,48],
  ['Upper strings',2,49,89,84], ['Horns',3,60,104,53],
  ['Bass brass',4,57,82,66], ['Air',5,89,70,82],
  ['Analog bass',6,38,75,58], ['Bell',7,10,72,80],
  ['Timpani',8,47,76,65], ['Concert drum',9,0,83,58], ['Violin',10,40,80,77],
];
// For each harmony, bass, fifth, inner voice, third, and upper color. The minor opening returns in D major.
const CHORDS = [
  [38,45,53,57,64],[34,41,50,53,60],[41,48,53,57,64],[36,43,52,55,62],
  [38,45,53,57,64],[34,41,50,57,60],[31,38,50,53,57],[33,40,52,55,61],
  [38,45,53,57,64],[41,48,53,57,65],[34,41,50,57,62],[36,43,52,55,62],
  [31,38,50,53,57],[34,41,50,53,60],[33,40,50,52,59],[33,40,49,52,61],
  [38,45,54,57,64],[35,42,50,54,61],[31,38,50,54,57],[33,40,52,57,59],
  [38,45,54,57,64],[31,38,50,54,59],[33,40,49,52,61],[38,45,54,57,62],
];
const SECTION = [[0,.32],[.15,.42],[.30,.53],[.36,.38],[.53,.72],[.62,.78],[.70,.53],[.84,.82],[.91,1],[1,.66]];

function shape(frac) {
  const i = SECTION.findIndex(([position]) => position >= frac);
  if (i < 1) return SECTION[i === 0 ? 0 : SECTION.length-1][1];
  const [x,y] = SECTION[i], [a,b] = SECTION[i-1];
  return b + (y-b)*(frac-a)/(x-a);
}

function variableLength(n) {
  const v = [n & 127];
  while ((n = Math.floor(n / 128)) > 0) v.unshift((n & 127) | 128);
  return v;
}

function block(id,data) {
  const size=Buffer.alloc(4);size.writeUInt32BE(data.length);
  return Buffer.concat([Buffer.from(id),size,Buffer.from(data)]);
}

function encodeTrack(events,end) {
  events.sort((a,b)=>a.at-b.at || a.order-b.order);
  let tick=0;
  const bytes=[];
  for (const {at,data} of events) {
    bytes.push(...variableLength(at-tick),...data);
    tick=at;
  }
  bytes.push(...variableLength(end-tick),255,47,0);
  return block('MTrk',bytes);
}

export function composeOrchestralTrailerScore({durationSeconds,seed=''}={}) {
  if (!Number.isInteger(durationSeconds) || durationSeconds<15 || durationSeconds>120
      || typeof seed!=='string' || seed.length>1024) throw new RangeError('Unsupported orchestral score duration or seed');
  const entropy=createHash('sha256').update(seed).digest();
  const shift=seed ? [0,2,-2,3,-1][entropy[0]%5] : 0;
  const bars=Math.max(6,Math.round(durationSeconds/2.5)), end=bars*BAR;
  const tempo=Math.round(durationSeconds*1_000_000/(bars*3));
  const tracks=PARTS.map(([name,ch,program,level,pan])=>[
    {at:0,order:-3,data:[255,3,name.length,...Buffer.from(name)]},
    {at:0,order:-2,data:[192+ch,program]},
    {at:0,order:-1,data:[176+ch,7,level]},{at:0,order:-1,data:[176+ch,10,pan]},
  ]);
  function note(part,key,at,length,velocity) {
    const channel=PARTS[part][1], pitch=key+(channel===9?0:shift);
    const start=Math.round(at*EIGHTH), stop=Math.min(end-2,Math.round((at+length)*EIGHTH));
    if (stop<=start) return;
    tracks[part].push({at:start,order:2,data:[144+channel,pitch,Math.round(velocity)]},
      {at:stop,order:0,data:[128+channel,pitch,0]});
  }
  for (let bar=0;bar<bars;bar++) {
    const at=bar*6,frac=bar/bars, strength=shape(frac);
    const closing=bar===bars-1, dominant=bar===bars-2;
    const chord=CHORDS[bar>=bars-2?24-(bars-bar):Math.floor(frac*24)];
    const [bass,fifth,inner,third,color]=chord;
    const broad=closing?5.1:5.84;
    // Open, bowed roots make the pulse feel grounded before the six-note engine enters.
    note(0,bass,at+.02,broad,56+strength*26);
    note(0,fifth+12,at+.10,broad-.14,40+strength*22);
    if (frac>.22 && !closing && inner!==fifth+12) note(0,inner,at+.17,5.34,35+strength*19);
    const pulses=frac<.18?[0,3.55]:frac<.35?[0,2.02,3.55,5.02]:frac>.80?[0,.99,2.02,3,4.02,5.02]:[0,1.99,3,4.55,5.05];
    if (!closing) {
      pulses.forEach((e,i)=>{
        const p=i===0?bass:i===pulses.length-1&&bar%2?fifth+12:i%3===1?fifth:bass+12;
        note(1,p,at+e,.39+(i===0?.22:0),46+strength*29-(i%3)*6);
      });
      if (frac>.31) {
        note(6,bass-12,at+.015,1.79,40+strength*19);
        note(6,bass-12,at+3.025,1.49,36+strength*16);
      }
    } else {
      note(1,bass+12,at+.02,4.9,71);
      note(6,bass-12,at+.03,4.3,50);
    }
    // A slow fifth, semitone and rising fourth form the signal. The answer changes mode after the crossing.
    const major=frac>=.65, theme=major?[62,69,71,76,74]:[50,57,58,64,62];
    const phrase=bar%4,lead=major?10:3;
    if (closing) {
      note(3,62,at+.035,4.92,77);note(3,57,at+.105,4.82,60);
      note(10,74,at+.08,4.77,76);note(7,86,at+.20,3.44,44);
    } else if (dominant) {
      note(3,57,at+.04,2.3,72);note(3,61,at+2.65,3.05,79);
      note(10,76,at+.11,2.8,69);note(10,73,at+3.23,2.44,64);
    } else if (phrase===0) {
      note(lead,theme[0],at+.12,2.45,66+strength*12);
      note(lead,theme[1],at+3.18,2.52,65+strength*16);
    } else if (phrase===1) {
      note(lead,theme[2],at+.07,1.35,61+strength*15);
      note(lead,theme[3],at+1.75,3.75,67+strength*18);
    } else if (phrase===2) {
      note(lead,theme[4],at+.11,4.90,60+strength*14);
    } else if (frac>.35) {
      note(lead,third+(major?12:0),at+.19,2.41,53+strength*18);
      note(lead,color+(major?12:0),at+3.32,2.16,51+strength*18);
    }
    if (major && !closing && !dominant) {
      note(3,inner,at+.095,4.77,57+strength*14);
      if (frac>.78 && inner!==fifth+12) note(3,fifth+12,at+.18,4.51,48+strength*17);
    }
    if (frac>.30 || closing) {
      note(2,third+12,at+.095,closing?4.92:5.67,43+strength*23);
      if(frac>.47) note(2,color+12,at+.20,closing?4.45:5.32,37+strength*19);
    }
    if (frac>.39 || closing) note(4,bass,at+.13,closing?4.55:2.30+strength*2.1,40+strength*23);
    note(5,third+12,at+.055,closing?4.35:5.96,34+strength*10);
    note(5,color+12,at+.14,closing?4.03:5.61,30+strength*10);
    if (!closing && (bar%4===0 || (bar%4===2 && frac>.38))) note(7,color+12,at+.24,2.25,32+strength*17);
    if (bar>0 && (bar%4===0 || closing || dominant)) {
      note(8,bass,at+.035,1.75,49+strength*24);
      note(9,36,at+.014,.72,42+strength*25);
    }
    if (frac>.37 && frac<.89 && bar%2===1) note(9,41,at+3.04,.64,39+strength*16);
    if (bar>1 && bar%4===3 && !dominant && !closing) note(9,49,at+5.19,.68,25+strength*10);
    for (const part of [0,2,3,4,5,10]) {
      for (let e=0;e<6;e++) {
        const val=55+shape((bar+e/6)/bars)*45+Math.sin(e*Math.PI/6)*7-(closing?Math.max(0,e-2)*7:0);
        tracks[part].push({at:(at+e)*EIGHTH,order:1,data:[176+PARTS[part][1],11,Math.round(val)]});
      }
    }
  }
  const meta=[{at:0,order:0,data:[255,81,3,tempo>>16,(tempo>>8)&255,tempo&255]},
    {at:0,order:0,data:[255,88,4,6,3,36,8]}];
  const header=block('MThd',[0,1,0,tracks.length+1,PPQ>>8,PPQ&255]);
  return Buffer.concat([header,encodeTrack(meta,end),...tracks.map(events=>encodeTrack(events,end))]);
}
