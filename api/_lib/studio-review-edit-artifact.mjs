import { digest, readRecord, writeRecord } from './auth.mjs';
import { GARMENT_GRADE, matchesStudioEditPolicy } from './studio-edit-policy.mjs';

const hash = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const need = condition => {
  if (!condition) throw Object.assign(new Error('The approved edit does not match the verified clip.'), { code: 'STUDIO_EDIT_ARTIFACT_INVALID' });
};
function binding({ email, id, job, studioEditArtifact }) {
  const grant = job?.studioReviewEdit, edit = studioEditArtifact;
  const stored = job?.shots?.find(shot => shot?.id === grant?.shotId);
  need(typeof email === 'string' && email.trim().toLowerCase() === email && uuid.test(id || '') && job?.id === id && job.ownerHash === digest(email)
    && matchesStudioEditPolicy(grant,job.manifest) && grant.preparedId === id && grant.ownerHash === job.ownerHash
    && grant.manifestHash === job.manifestHash && edit && Object.keys(edit).sort().join(',') === 'policy,sha256,shotId,sourceSha256'
    && edit.policy === grant.policy && edit.shotId === grant.shotId && hash.test(edit.sha256) && hash.test(edit.sourceSha256)
    && edit.sha256 !== edit.sourceSha256 && stored?.status === 'completed' && stored.output && hash.test(job.manifestHash)
    && grant.sourceOutputHash === digest(JSON.stringify(stored.output)) && (!stored.output.sha256 || stored.output.sha256 === edit.sourceSha256)
    && (grant.policy !== GARMENT_GRADE || grant.sourceSha256 === edit.sourceSha256));
  const path = `production/studio-review-edit-artifacts/${job.ownerHash}/${id}.json`;
  const value = { version: 1, manifestHash: job.manifestHash, grantHash: digest(JSON.stringify(grant)), sourceOutputHash: grant.sourceOutputHash,
    studioEditArtifact: { sha256: edit.sha256, sourceSha256: edit.sourceSha256, shotId: edit.shotId, policy: edit.policy } };
  return { path, value };
}
export async function verifyStudioEditArtifact(input, { read = readRecord } = {}) {
  const { path, value } = binding(input), stored = await read(path), saved = stored?.value;
  need(stored?.etag && saved?.version === 1 && Object.keys(saved).length === Object.keys(value).length
    && saved.manifestHash === value.manifestHash && saved.grantHash === value.grantHash
    && saved.sourceOutputHash === value.sourceOutputHash && saved.studioEditArtifact
    && Object.keys(saved.studioEditArtifact).length === Object.keys(value.studioEditArtifact).length
    && Object.keys(value.studioEditArtifact).every(key => value.studioEditArtifact[key] === saved.studioEditArtifact[key]));
  return value.studioEditArtifact;
}
export async function bindStudioEditArtifact(input, { read = readRecord, write = writeRecord } = {}) {
  const { path, value } = binding(input);
  if (!await read(path)) {
    try { await write(path, value); } catch { /* Reconcile a competing first encode or an unconfirmed write. */ }
  }
  return verifyStudioEditArtifact(input, { read });
}
