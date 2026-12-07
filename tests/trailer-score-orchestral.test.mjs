import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeOrchestralTrailerScore } from '../scripts/trailer-score-orchestral.mjs';

function scoreTracks(file) {
  const clocks = file.readUInt16BE(12), parts = [];
  let tempo, offset=14;
  while (offset<file.length) {
    assert.equal(file.toString('ascii',offset,offset+4),'MTrk');
    const end=offset+8+file.readUInt32BE(offset+4);offset+=8;
    let time=0,name='Conductor';const notes=[],active=new Map();
    const readVariable=()=>{let n=0,b;do{b=file[offset++];n=n*128+(b&127);}while(b&128);return n;};
    while(offset<end) {
      time+=readVariable();const byte=file[offset++];
      if (byte===255) {
        const type=file[offset++], length=readVariable();
        if(type===81)tempo=file.readUIntBE(offset,3);
        if(type===3)name=file.toString('ascii',offset,offset+length);
        offset+=length;continue;
      }
      const key=file[offset++],type=byte>>4;
      if (type===12)continue;
      const velocity=file[offset++];assert.ok(velocity<128);
      if(type===9){assert.ok(!active.has(key),name+' overlaps pitch '+key);active.set(key,time);}
      if(type===8){assert.ok(active.has(key));notes.push({key,start:active.get(key),end:time});active.delete(key);}
    }
    assert.equal(active.size,0);parts.push({name,time,notes});
  }
  return {parts,seconds:parts[0].time*tempo/clocks/1e6};
}

test('every orchestral runtime preserves a complete six-eight pulse and an untruncated release',()=>{
  for(let s=15;s<=120;s++){
    const {parts,seconds}=scoreTracks(composeOrchestralTrailerScore({durationSeconds:s,seed:'river'}));
    assert.ok(Math.abs(seconds-s)<.001);
    assert.ok(parts.every(p=>p.time===parts[0].time));
    for(const part of parts.slice(1))assert.ok(part.notes.length,part.name+' is empty');
    const beds=parts.find(p=>p.name==='Air').notes;
    for(let k=240;k<parts[0].time-480;k+=240)assert.ok(beds.some(n=>n.start<=k&&k<=n.end),'missing underscoring');
  }
});

test('the score establishes a recurring horn motif and lands its final resolution in high strings',()=>{
  const midi=composeOrchestralTrailerScore({durationSeconds:60}),{parts}=scoreTracks(midi);
  assert.deepEqual(midi,composeOrchestralTrailerScore({durationSeconds:60}));
  assert.notDeepEqual(midi,composeOrchestralTrailerScore({durationSeconds:60,seed:'another story'}));
  const horn=parts.find(p=>p.name==='Horns'), violins=parts.find(p=>p.name==='Violin');
  assert.deepEqual(horn.notes.slice(0,5).map(n=>n.key),[50,57,58,64,62]);
  assert.equal(violins.notes.at(-1).key,74);
  assert.ok(parts.find(p=>p.name==='Concert drum').notes.length<25);
  assert.ok(parts.find(p=>p.name==='Cello pulse').notes.length>80);
});
test('orchestral composition rejects unsupported duration and seed types',()=>{
  for(const s of [14,121,15.2,'60'])assert.throws(()=>composeOrchestralTrailerScore({durationSeconds:s}),RangeError);
  assert.throws(()=>composeOrchestralTrailerScore({durationSeconds:60,seed:null}),RangeError);
});
