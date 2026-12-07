import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {STUDIO_INSERT_ASSET as asset} from '../api/_lib/studio-insert-asset.mjs';
import {studioInsertOutput} from '../api/_lib/studio-insert.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const changed = () => Object.assign(new Error('The studio insert source changed.'), {code:'VISUAL_REVIEW_INVALID'});

export async function readPackagedStudioInsert() {
  const bytes = await readFile(new URL('../' + asset.filename, import.meta.url));
  if (bytes.length !== asset.sizeBytes || hash(bytes) !== asset.sha256) throw changed();
  return bytes;
}

export function verifyStudioInsertRow(job, row, marker) {
  if (!marker || job.studioInsert?.shotId !== row.id || marker.shotId !== row.id
    || marker.visual !== asset.visual || hash(JSON.stringify(marker)) !== row.studioInsert
    || hash(JSON.stringify(job.studioInsert)) !== row.studioInsert || row.status !== 'completed'
    || JSON.stringify(row.output) !== JSON.stringify(studioInsertOutput(marker))) throw changed();
}
