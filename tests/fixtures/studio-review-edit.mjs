import { digest, userPath } from '../../api/_lib/auth.mjs';
import { buildFilmManifest, fictionalOperatorProject } from '../../api/_lib/film-production.mjs';
import { SEEDANCE_RECIPE_VERSION } from '../../api/_lib/fal-qualification.mjs';
import { planSeedanceShots } from '../../api/_lib/kling-film-plan.mjs';
import { preRenderPath, PRERENDER_FLOW } from '../../api/_lib/film-prerender.mjs';
import { VISUAL_REVIEW_MODEL, visualReceiptPath } from '../../api/_lib/film-visual-review.mjs';

const sha = value => digest(JSON.stringify(value));
export function studioReviewFixture(options = {}) {
  const email = 'film-review@example.invalid', id = '55555555-1111-4222-8333-000000000001', ownerHash = digest(email);
  const project = fictionalOperatorProject();
  const stock = `A respectful, photorealistic reenactment inspired by the supplied family material. Natural light, subtle camera movement. Period: ${project.era}.`;
  project.characters = options.namedCast ? project.characters : [];
  project.scenes = project.scenes.map((s,i) => ({...s, characterIds: i === 0 && options.namedCast ? [project.characters[0].id] : [],
    narration: 'Fictional families planted gardens.', dialogue: i === 0 && options.dialogue || '', visual:i === 0 && options.visual || stock }));
  const manifest = planSeedanceShots(buildFilmManifest(project).manifest,{pacingVersion: options.pacingVersion ?? 0}), manifestHash = sha(manifest), shotId = manifest.shots[0].id;
  const now = () => Date.parse('2026-12-07T00:00:00Z'), timestamp = new Date(now()).toISOString(), records = new Map();
  const seed = (path,value) => records.set(path,{value:structuredClone(value),etag:String(++seq)});
  const read = async path => structuredClone(records.get(path) || null);
  let seq=0;
  const write = async (path,value,etag) => {
    if (records.get(path)?.etag !== etag) throw Object.assign(Error('conditional conflict'),{status:412});
    seed(path,value);return read(path);
  };
  const listBlobs = async ({prefix,limit=100,cursor}) => {
    const names=[...records.keys()].filter(path=>path.startsWith(prefix)).sort(),start=Number(cursor || 0);
    const next=start+limit;
    return {blobs:names.slice(start,next).map(pathname=>({pathname})),hasMore:next<names.length,...(next<names.length?{cursor:String(next)}:{})};
  };
  const grantId=digest(`prerender:${email}:${manifestHash}`);
  const grant={version:1,kind:PRERENDER_FLOW,id:grantId,ownerHash,preparedId:id,manifestHash,filmId:project.id,
    model:'seedance',recipe:SEEDANCE_RECIPE_VERSION,orderId:digest(`${email}:production:${manifestHash}`),
    fundingId:digest(`prerender-funding:${grantId}`),quoteId:digest(`prerender-price:${grantId}`),
    maximumCostCents:2400,providerCostCents:2400,amountCents:3600,markupCents:1200,pricingRevision:1,quoteReference:'original-quote',createdAt:timestamp};
  const job={version:1,id,ownerHash,filmId:project.id,mode:'customer',status:'awaiting-assembly',manifest,manifestHash,
    provider:{id:'fal',model:'seedance',recipe:SEEDANCE_RECIPE_VERSION},createdAt:timestamp,updatedAt:timestamp,
    authorization:{environment:'production',manifestHash,budgetCents:grant.maximumCostCents,quoteReference:grant.quoteReference},
    shots:manifest.shots.map(s=>({id:s.id,status:'completed',output:{url:`https://v3b.fal.media/files/${s.id}.mp4`,
      sizeBytes:1600,contentType:'video/mp4',durationSeconds:Math.max(4,Math.ceil(s.targetDurationMs/1000))}})),
    finishingFailure:{version:1,stage:'visual-review',reason:'VISUAL_CONTINUITY_MISMATCH',state:'attention',manifestHash,recordedAt:timestamp}};
  const binding={version:1,manifestHash,shotId,outputHash:sha(job.shots[0].output),precedingOutputHash:null,
    frameHashes:[0,1,2].map(i=>digest('original sample '+i))},bindingHash=sha(binding);
  const prior={version:1,binding,bindingHash,model:VISUAL_REVIEW_MODEL,state:'reviewed',attempts:1,createdAt:timestamp,reviewedAt:timestamp,
    decision:{appearance:'unverifiable',cast:'unverifiable',wardrobe:'mismatch',sceneAction:'consistent',imageIntegrity:'consistent',
      findings:['wardrobe-change','insufficient-visible-evidence'],...options.decision},
    ...(options.continuityEdit!==undefined?{continuityEdit:options.continuityEdit,continuityEditVersion:options.pacingVersion===1?2:1}:{})};
  const receiptPath=visualReceiptPath(ownerHash,id,bindingHash), jobPath=`production/jobs/${ownerHash}/${id}.json`,queuePath=`production/queue/${ownerHash}/${id}.json`;
  const proof={version:1,passed:false,manifestHash,shotId,bindingHash,receiptPath,failureReason:'VISUAL_CONTINUITY_MISMATCH'};
  seed(jobPath,job);seed(receiptPath,prior);seed(preRenderPath(email,id),grant);
  seed(userPath(email),{email,status:'active',role:'customer',approvedBy:'owner@example.invalid',approvedAt:timestamp});
  seed(`production/prerenders/${ownerHash}/active.json`,{ownerHash,preparedId:id,manifestHash});
  seed(queuePath,{version:1,email,id,manifestHash,orderId:grant.orderId,preRenderGrantId:grantId,authorizationKind:PRERENDER_FLOW,
    state:'attention',lastResult:'REVIEW_REQUIRED',lastFailure:job.finishingFailure,attempts:1,nextAttemptAt:now(),createdAt:timestamp});
  return {email,id,job,proof,prior,grant,jobPath,receiptPath,queuePath,records,read,write,seed,listBlobs,now};
}
