import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const linesForTitle = title => {
  const lines = [];
  let line = '';
  for (const word of title.split(/\s+/u)) {
    if (line && [...line, ' ', ...word].length > 34) { lines.push(line); line = ''; }
    for (const letter of new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(word)) {
      if ([...line].length >= 34) { lines.push(line); line = ''; }
      if (letter.index === 0 && line) line += ' ';
      line += letter.segment;
    }
  }
  if (line) lines.push(line);
  return lines;
};
function layout(card) {
  const lines = linesForTitle(card.title);
  const font = lines.length > 3 ? 43 : 53;
  return {lines,font,step:font+8,top:815-(lines.length-1)*(font+8)-font-18};
}
export function trailerEndEvents(card, assTime, assText) {
  const {lines,font,step,top} = layout(card), a=assTime(card.startMs), b=assTime(card.endMs);
  const plate = `Dialogue: 4,${a},${b},DisclosureBand,,0,0,0,,{\\an7\\pos(80,${top})\\bord0\\shad0\\p1}m 0 0 l 1760 0 l 1760 ${920-top} l 0 ${920-top}{\\p0}`;
  const text = (line, y, size) => `Dialogue: 5,${a},${b},EndCard,,0,0,0,,{\\an2\\pos(960,${y})\\q2\\fs${size}\\bord0\\shad0}${assText(line)}`;
  return [plate, ...lines.map((line,index) => text(line,815-(lines.length-index-1)*step,font)),text(card.subtitle,893,47)];
}

// The same measured typography is rendered separately on black, then compared
// to the compressed customer movie. Both labels must contain visible strokes
// at both ends of the displayed interval, independent of the underlying clip.
export async function verifyTrailerEndCard({ffmpeg='ffmpeg',outputPath,card,ass,width,height}) {
  const dir = await mkdtemp(join(tmpdir(),'lineage-trailer-card-'));
  const {top}=layout(card);
  const even = number => Math.floor(number/2)*2;
  const x=even(90*width/1920), y=even((top+2)*height/1080);
  const w=even(1740*width/1920), h=even((912-top-2)*height/1080);
  const pixelWidth=Math.min(w,760), pixelHeight=Math.max(1,Math.round(h*pixelWidth/w));
  const split=Math.round((826*height/1080-y)/h*pixelHeight)*pixelWidth;
  const filters=`crop=${w}:${h}:${x}:${y},scale=${pixelWidth}:${pixelHeight},format=gray`;
  const sample = async (input,filter) => {
    const {stdout} = await execute(ffmpeg,['-hide_banner','-loglevel','error','-nostdin','-threads','1',...input,'-filter_threads','1','-vf',filter,'-frames:v','1','-threads','1','-f','rawvideo','pipe:1'],{cwd:dir,encoding:'buffer',timeout:60000,maxBuffer:3*1024*1024,windowsHide:true});
    if (stdout.length !== pixelWidth*pixelHeight) throw new Error('Unable to inspect the trailer end card.');
    return stdout;
  };
  try {
    await writeFile(join(dir,'reference.ass'),ass,{flag:'wx'});
    for (const ms of [card.startMs+400,card.endMs-300]) {
      const [expected, actual] = await Promise.all([
        sample(['-f','lavfi','-i',`color=black:s=${width}x${height}:r=24`],`settb=1/1000,setpts=PTS+${ms},subtitles=filename=reference.ass:original_size=${width}x${height},${filters}`),
        sample(['-ss',String(ms/1000),'-i',resolve(outputPath)],filters)
      ]);
      for (const [from,to] of [[0,split],[split,expected.length]]) {
        let overlap=0, any=0, count=0;
        for (let i=from;i<to;i++) {
          const e=expected[i]>115, a=actual[i]>115;
          if (e) count++;
          if (a||e) any++;
          if (a&&e) overlap++;
        }
        if (count<3 || overlap/any<0.85) throw new Error('The encoded trailer does not show its verified film title and Full Film Coming Soon lettering.');
      }
    }
    return {version:1,verified:true,startMs:card.startMs,endMs:card.endMs,samples:2};
  } finally { await rm(dir,{recursive:true,force:true}); }
}
