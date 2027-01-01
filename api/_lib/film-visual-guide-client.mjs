import { digest, readRecord } from './auth.mjs';
import { validateVisualGuide } from './film-visual-guide.mjs';
import { guideSources } from './film-visual-references.mjs';

const need = value => { if (!value) throw new Error('Visual guide unavailable.'); };

// Only the authenticated web application holds the reviewer key. Pin each
// observation to the saved receipt for the exact frame before using it.
export async function visualGuides({email,productionId:id,manifestHash,manifest,shotId,frames}, {
  read=readRecord, fetchImpl=fetch, env=process.env,
  receipt=async (input,options)=>(await import('./film-visual-guide-review.mjs')).readVisualGuideReceipt(input,options),
}={}) {
  try {
    const sources=guideSources(manifest.shots.find(s=>s.id===shotId));
    need(frames.length===sources.length && sources.length<=2);
    return await Promise.all(sources.map(async ({shotId:sourceShotId},index)=>{
      const image=frames[index], input={email,id,manifestHash,shotId,sourceShotId,image};
      let proof=await receipt(input,{read});
      if (!proof) {
        need(/^[a-f0-9]{64}$/.test(env.LINEAGE_WORKER_SECRET || ''));
        const response=await fetchImpl('https://lineagetheater.com/api/production-worker',{
          method:'POST', redirect:'error', credentials:'omit', cache:'no-store', signal:AbortSignal.timeout(45_000),
          headers:{Authorization:'Bearer '+env.LINEAGE_WORKER_SECRET,'Content-Type':'application/json'},
          body:JSON.stringify({action:'review-visual-guide',workerProtocol:2,email,preparedId:id,manifestHash,shotId,sourceShotId,image}),
        });
        await response.body?.cancel();
        need(response.status===200);
        proof=await receipt(input,{read});
      }
      need(proof?.sourceShotId===sourceShotId && proof.imageHash===digest(image));
      return validateVisualGuide(proof.guide,manifest,sourceShotId);
    }));
  } catch {
    throw Object.assign(new Error('The visual guide could not be verified.'),{code:'VISUAL_REFERENCE_UNAVAILABLE'});
  }
}
