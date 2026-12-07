import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { digest } from '../api/_lib/auth.mjs';
import { visualSampleTimes } from '../api/_lib/film-visual-review.mjs';
import { extractVisualFrame } from '../scripts/review-film-visuals.mjs';
import { applyStudioReviewEdit, studioEditFileHash } from '../scripts/apply-studio-review-edit.mjs';

const exec = promisify(execFile), ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const available = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;
const sampleColor = async (path, at) => {
  const { stdout } = await exec(ffmpeg, ['-v','error','-ss',String(at),'-i',path,'-frames:v','1','-vf','scale=1:1',
    '-f','rawvideo','-pix_fmt','rgb24','pipe:1'], { encoding: 'buffer', windowsHide: true });
  return Array.from(stdout);
};

test('native 1080p studio edit uses the approved scene, preserves every AAC packet and timestamp, and reproduces the same bytes', { skip: !available }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lineage-studio-media-'));
  try {
    const source = join(root, 'source.mp4');
    await exec(ffmpeg, ['-v','error','-nostdin','-f','lavfi','-i','color=red:s=1920x1080:r=12:d=2','-f','lavfi','-i',
      'sine=frequency=400:sample_rate=32000:duration=2','-vf',"drawbox=color=blue:t=fill:enable='gte(t,1)'",
      '-map','0:v','-map','1:a','-c:v','libx264','-preset','ultrafast','-threads','2','-pix_fmt','yuv420p','-c:a','aac',source], { windowsHide: true });
    const shots = [{ id: 'opening', targetDurationMs: 2000 }, { id: 'next', targetDurationMs: 2000 }];
    const clips = shots.map(({ id }) => ({ shotId: id, path: source }));
    const sourceSha256 = await studioEditFileHash(source);
    const output = { contentType: 'video/mp4', sha256: sourceSha256 };
    const frameHashes = [];
    for (const atMs of visualSampleTimes(shots[0])) {
      const frame = await extractVisualFrame({ path: source, atMs, ffmpeg });
      frameHashes.push(digest(Buffer.from(frame.split(',')[1], 'base64')));
    }
    const marker = { policy: 'studio-continuity-still-v1', shotId: shots[0].id,
      sourceOutputHash: digest(JSON.stringify(output)), sourceFrameHashes: frameHashes };
    const job = { manifest: { shots }, shots: shots.map(({ id }) => ({ id, output })) };
    let prior;
    for (const [index, sampleIndex] of [0, 0, 2].entries()) {
      const work = join(root, String(index)); await mkdir(work);
      job.studioReviewEdit = { ...marker, sampleIndex, sampleAtMs: visualSampleTimes(shots[0])[sampleIndex], sourceFrameHash: frameHashes[sampleIndex] };
      const edited = await applyStudioReviewEdit({ job, clips, work, ffmpeg });
      assert.equal(edited.clips[1], clips[1]); assert.equal(edited.studioEditArtifact.sourceSha256, sourceSha256);
      assert.equal(edited.studioEditArtifact.sha256, await studioEditFileHash(edited.clips[0].path));
      assert.deepEqual(await sampleColor(edited.clips[0].path, 0.2), await sampleColor(edited.clips[0].path, 1.8));
      const [r,,b] = await sampleColor(edited.clips[0].path, 1.8);
      assert.ok(sampleIndex === 0 ? r > b + 100 : b > r + 100);
      if (index === 1) assert.equal(prior, edited.studioEditArtifact.sha256);
      if (index === 2) assert.notEqual(prior, edited.studioEditArtifact.sha256);
      prior = edited.studioEditArtifact.sha256;
    }
    const valid = job.studioReviewEdit;
    const paced = { ...job, manifest: { ...job.manifest, productionPlan: { provider: 'seedance', pacingVersion: 1 } } };
    await assert.rejects(applyStudioReviewEdit({ job: paced, clips, work: root, ffmpeg }), { code: 'STUDIO_EDIT_MEDIA_INVALID' });
    paced.studioReviewEdit = { ...valid, policy: 'studio-continuity-motion-v1' };
    const motion = await applyStudioReviewEdit({ job: paced, clips, work: root, ffmpeg });
    const start = await sampleColor(motion.clips[0].path,0.1), end = await sampleColor(motion.clips[0].path,1.8);
    assert.ok(start[0] > start[2]+100 && end[2] > end[0]+100);
    assert.equal(motion.studioEditArtifact.policy,'studio-continuity-motion-v1');
    for (const changes of [{ sampleAtMs: 100 }, { sourceOutputHash: digest('wrong') }, { sourceFrameHash: frameHashes[0] },
      { sourceFrameHash: frameHashes[0], sourceFrameHashes: [frameHashes[0],frameHashes[0],frameHashes[0]] }]) {
      await assert.rejects(applyStudioReviewEdit({ job: { ...job, studioReviewEdit: { ...valid, ...changes } }, clips, work: root, ffmpeg }),
        { code: 'STUDIO_EDIT_MEDIA_INVALID' });
    }
    assert.equal(await studioEditFileHash(source), sourceSha256);
  } finally { await rm(root, { recursive: true, force: true }); }
});
