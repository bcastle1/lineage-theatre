import { digest } from '../../api/_lib/auth.mjs';
import { falRequestPath, FAL_MODELS } from '../../api/_lib/fal-client.mjs';
import { falPlan, falShotInput } from '../../api/_lib/fal-production.mjs';
import { policyMemoryPath, seedancePolicyBinding } from '../../api/_lib/fal-policy-cutaway.mjs';
import { fictionalOperatorProject } from '../../api/_lib/film-production.mjs';
import { cutawayFixture } from './prerender-cutaway.mjs';

export async function studioInsertFixture(adjust = () => {}) {
  const project=fictionalOperatorProject();
  ['00:00–00:05 | The dress','00:05–00:10 | At chapel','00:10–00:15 | The harvest'].forEach((title,i)=>{project.scenes[i].title=title;});
  project.characters[0].name='Ada Reed';
  project.scenes[0].visual='Ada folds a black taffeta skirt and puts it in the basket.';
  project.scenes[1].visual='In a pew, Ada smooths the black skirt over her knees.';
  project.scenes[1].narration='';
  adjust(project);
  const h=await cutawayFixture(project);
  await h.authorize();
  const {job,input}=h, first=job.shots[0], marker=job.prerenderCutaway;
  const recovery=Object.fromEntries(['alternativeId','originalIdentity','sourceIdentity','sourceRequestId','fingerprint','operationIdentity','inputHash'].map(k=>[k,input[k]]));
  Object.assign(marker,recovery,{state:'completed'});
  const url='https://v3b.fal.media/files/fixture-video.mp4';
  Object.assign(first,{status:'completed',output:{url,contentType:'video/mp4',sizeBytes:1024,durationSeconds:h.source.seconds},
    recovery:{...recovery,originalShot:structuredClone(marker.originalShot)}});
  h.seed(falRequestPath(input.operationIdentity),{identity:input.operationIdentity,state:'completed',endpoint:FAL_MODELS.seedanceText,
    inputHash:input.inputHash,requestId:'replacement-request',result:{video:{url,file_size:1024}}});
  const shot=job.manifest.shots.find(s=>s.visualBeat.includes('In a pew'));
  const row=job.shots.find(s=>s.id===shot.id);
  const key=digest([job.id,job.manifestHash,shot.id].join(':')), identity=digest([job.provider.recipe,'seedance',key].join(':'));
  const providerShot=falPlan(job.manifest,'seedance').shots.find(s=>s.id===shot.id);
  const body=falShotInput(job.manifest,providerShot,'seedance',{}), inputHash=digest(JSON.stringify(body));
  const binding=seedancePolicyBinding(input.email,providerShot.endpoint,body);
  Object.assign(row,{status:'failed',failureCode:'FAL_CONTENT_POLICY_VIOLATION',requestKey:key,providerJobId:'fal-'+identity});
  const receipt={identity,state:'failed',endpoint:providerShot.endpoint,requestId:'refused-request-2',failureCode:'FAL_RENDER_FAILED',
    failureType:'content_policy_violation',inputHash,policy:binding};
  const memory={version:1,...binding,endpoint:receipt.endpoint,sourceRequestId:receipt.requestId,sourceInputHash:inputHash,sourceIdentity:identity};
  const receiptPath=falRequestPath(identity), memoryPath=policyMemoryPath(job.ownerHash,binding.fingerprint);
  h.seed(receiptPath,receipt);h.seed(memoryPath,memory);h.seed(h.jobPath,job);
  return {...h,shot,row,receipt,receiptPath,memory,memoryPath,params:{email:input.email,id:job.id,job,shotId:shot.id,leaseToken:input.leaseToken}};
}
