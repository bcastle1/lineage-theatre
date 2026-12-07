import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { STUDIO_INSERT_ASSET } from '../api/_lib/studio-insert-asset.mjs';

const run = promisify(execFile);
const path = fileURLToPath(new URL('../' + STUDIO_INSERT_ASSET.filename, import.meta.url));

test('the studio chapel insert decodes as five seconds of moving picture and room tone', async () => {
  const bytes = await readFile(path);
  assert.equal(bytes.length, STUDIO_INSERT_ASSET.sizeBytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), STUDIO_INSERT_ASSET.sha256);
  const { stderr } = await run(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-hide_banner', '-nostdin', '-xerror', '-i', path,
    '-vf', 'freezedetect=n=-45dB:d=0.5', '-af', 'volumedetect', '-f', 'null', '-',
  ], { windowsHide: true, timeout: 30_000 });
  assert.match(stderr, /Duration: 00:00:05\.00/);
  assert.match(stderr, /Video: h264[^\r\n]*1920x1080[^\r\n]*24 fps/);
  assert.match(stderr, /Audio: aac[^\r\n]*48000 Hz, stereo/);
  assert.doesNotMatch(stderr, /freeze_start:/);
  const peak = /max_volume: (-?[\d.]+) dB/.exec(stderr);
  assert.ok(peak && Number(peak[1]) > -55 && Number(peak[1]) < -25, 'quiet audible room tone');
});
