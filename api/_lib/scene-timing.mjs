// Preserve the timeline used to build saved film manifests, including speaker
// labels in its original scene weights. The paced planner separately measures
// actual spoken words without labels.
export function sceneTimings(scenes, durationSeconds) {
  const weights = scenes.map(scene => Math.max(1, `${scene.narration} ${scene.dialogue}`.trim().split(/\s+/).filter(Boolean).length));
  const totalWeight = weights.reduce((a,b)=>a+b,0);
  const totalMs = durationSeconds*1000;
  const minimumMs = Math.floor(totalMs / (weights.length*2));
  const weightedMs = totalMs - minimumMs*weights.length;
  let startMs = 0, consumed = 0;
  return weights.map((weight,index)=>{
    consumed += weight;
    const end = index === weights.length-1 ? totalMs : (index+1)*minimumMs + Math.round(consumed/totalWeight*weightedMs);
    const timing = {startMs,targetDurationMs:end-startMs};
    startMs = end;
    return timing;
  });
}
