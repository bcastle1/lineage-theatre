import test from 'node:test';
import assert from 'node:assert/strict';
import { composeTrailerScore } from '../scripts/trailer-score-composition.mjs';

function readMidi(buffer) {
  assert.equal(buffer.toString('ascii',0,4),'MThd');
  const ppq=buffer.readUInt16BE(12), trackCount=buffer.readUInt16BE(10), parts=[];
  let tempo;
  for (let i=0, pos=14; i<trackCount; i++) {
    assert.equal(buffer.toString('ascii',pos,pos+4),'MTrk');
    const end=pos+8+buffer.readUInt32BE(pos+4);pos+=8;
    let tick=0,name;const notes=[],active=new Map();
    const varint=()=>{let n=0,b;do {b=buffer[pos++];n=n*128+(b&127);} while(b&128);return n;};
    while (pos<end) {
      tick+=varint();const status=buffer[pos++], type=status>>4;
      if (status===255) {
        const tag=buffer[pos++],len=varint();
        if(tag===81)tempo=buffer.readUIntBE(pos,len);
        if(tag===3)name=buffer.toString('ascii',pos,pos+len);
        pos+=len;
      } else if(type===12)pos++;
      else {
        const key=buffer[pos++],value=buffer[pos++];
        if(type===9) {
          assert.ok(!active.has(key),'duplicate sounding key in '+name+' at '+tick+' pitch '+key);
          active.set(key,tick);
        }
        if(type===8) {
          assert.ok(active.has(key),'unmatched note off in '+name);
          notes.push({pitch:key,from:active.get(key),to:tick});active.delete(key);
        }
        assert.ok(value<128);
      }
    }
    assert.equal(active.size,0);
    parts.push({name,notes,ticks:tick});
  }
  return {ppq,tempo,parts};
}

for(const seconds of [30,60,120]) test('the original chamber score holds its pulse and resolves at '+seconds+' seconds',()=>{
  const midi=composeTrailerScore({durationSeconds:seconds});
  assert.deepEqual(midi,composeTrailerScore({durationSeconds:seconds}));
  assert.notDeepEqual(midi,composeTrailerScore({durationSeconds:seconds,seed:'a second performance'}));
  const {ppq,tempo,parts}=readMidi(midi), end=parts[0].ticks;
  assert.ok(parts.every(t=>t.ticks===end));
  assert.equal(end*tempo/ppq/1e6,seconds);
  assert.deepEqual(parts.slice(1).map(p=>p.name),['Piano','Cello','Viola','Violin','Double bass','Harp','Horn']);
  const first=parts[2].notes.slice(0,4).map(n=>n.pitch);
  assert.deepEqual(first,[64,67,66,59]);
  assert.equal(parts[1].notes.at(-1).pitch,67);
  const notes=parts.flatMap(p=>p.notes);
  for(let at=ppq/4;at<end-ppq/2;at+=ppq/2) assert.ok(notes.some(n=>n.from<=at && at<=n.to),'silent section at tick '+at);
});

test('rejects malformed duration and unbounded seeds',()=>{
  for(const durationSeconds of [0,-1,NaN,60.5,601,'60']) assert.throws(()=>composeTrailerScore({durationSeconds}),RangeError);
  assert.throws(()=>composeTrailerScore({durationSeconds:60,seed:'x'.repeat(1025)}),RangeError);
});

test('every offered short runtime fits its cadence within one millisecond',()=>{
  for(let seconds=15;seconds<=120;seconds++) {
    const {ppq,tempo,parts}=readMidi(composeTrailerScore({durationSeconds:seconds, seed:'another family'}));
    const secondsWritten=parts[0].ticks*tempo/ppq/1e6;
    assert.ok(Math.abs(secondsWritten-seconds)<.001,'runtime '+seconds);
    assert.ok(parts.every(p=>p.ticks===parts[0].ticks));
  }
});
