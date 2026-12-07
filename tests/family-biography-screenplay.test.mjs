import test from 'node:test';
import assert from 'node:assert/strict';
import {getDocument} from 'pdfjs-dist/legacy/build/pdf.mjs';
import {readPdfText} from '../src/studio/source-policy.mjs';
import {createStudioHandler} from '../api/studio.mjs';
import {generateStory, STORY_MODEL} from '../api/_lib/story.mjs';
import {buildFilmManifest} from '../api/_lib/film-production.mjs';
import {planSeedanceShots} from '../api/_lib/kling-film-plan.mjs';
import {falPlan, falShotInput} from '../api/_lib/fal-production.mjs';
import {seedanceSpokenWords} from '../api/_lib/seedance-pacing.mjs';
import {filmCaptions, filmOverlayAss} from '../scripts/assemble-film.mjs';
import {FILM_DISCLOSURE} from '../api/_lib/film-overlays.mjs';

// A born-digital text layer on three pages and a drawing without text on page 2.
// Everything here, including the family, district and quotations, is fictional.
const prose=[
  "Nora Bell and her brother Eli tended the swing bridge at Alder Reach.",
  "",
  "When the signal cable snapped, Eli raised a flour sack in place of the flag.",
  "Nora wrote: Hold the lantern low. At dawn the last ferry landed by its light.",
];
function biographyPdf() {
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Count 4 /Kids [4 0 R 6 0 R 8 0 R 10 0 R] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for(const [index,text] of prose.entries()){
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 640 160] /Resources << /Font << /F 3 0 R >> >> /Contents ${5+2*index} 0 R >>`);
    const marks='0 0 1 RG 4 w 90 50 m 110 70 l 90 70 m 110 50 l 180 50 m 200 70 l 180 70 m 200 50 l S';
    const stream=text?`BT /F 13 Tf 12 80 Td (${text}) Tj ET`:marks;
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let pdf='%PDF-1.4\n';const offsets=[];
  for(const [index,object] of objects.entries()){offsets.push(pdf.length);pdf+=`${index+1} 0 obj\n${object}\nendobj\n`;}
  const xref=pdf.length;
  pdf+='xref\n0 12\n0000000000 65535 f \n'+offsets.map(offset=>String(offset).padStart(10,'0')+' 00000 n \n').join('');
  return new Uint8Array(Buffer.from(pdf+`trailer\n<< /Size 12 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
}
const sourceId='biography',contextId='memory';
const written=(passage,screenDetail,id=sourceId)=>({sourceId:id,medium:'written',page:0,passage,screenDetail});
const turn=(characterId,words)=>({characterId,words,basis:'dramatized',sourceId:'',attribution:''});
function writerFixture(){
  const theme={title:'The low light',plot:'Two bridge keepers lose their signal.',climax:'A low lantern guides the ferry home.',reason:'The ferry landing closes Nora’s entry.'};
  const scene=(title,visual,narration,evidence,turns=[])=>({title,visual,narration,evidence,turns,characterIds:['nora','eli'],dramatization:'The gestures and unquoted exchange are dramatized.'});
  return {logline:theme.plot,selectedThemes:[theme],speechConstraint:'',
    characters:[['nora','Nora Bell','Bridge keeper','Plain dark coat and apron'],['eli','Eli Bell','Brother and bridge keeper','Blue work shirt and canvas waistcoat']].map(([id,name,role,description])=>({id,name,role,description,basis:'documented',sourceIds:[sourceId]})),
    assumptions:[{id:'exchange',description:'The siblings’ conversation at the bridge is reconstructed except for the attributed journal line.',reason:'The family record preserves the failed signal and successful landing.'}],
    scenes:[
      scene('The signal','Nora tests the swing bridge signal. Eli watches the drifting ferry.','The swing bridge at Alder Reach needed two keepers on foggy mornings.',[written('tended the swing bridge at Alder Reach','swing bridge')]),
      scene('Two crossings','Eli sets down the paper bearing two blue crosses. Nora traces the nearer crossing.','Their map marked both sides of the channel.',[{sourceId,medium:'image',page:2,passage:'Two blue crosses on the same sheet.',screenDetail:'two blue crosses'}]),
      scene('The broken cable','Eli catches the loose cable. Nora finds a flour sack beside the signal post.','When the signal cable snapped, the ferry was still on the river.',[written('Eli raised a flour sack in place of the flag','flour sack')],[turn('nora','Can they see us?'),turn('eli','Give me the sack.')]),
      scene('Home','Eli lifts the flour sack. Nora lowers the lantern toward the landing.','At dawn the last ferry came in by lantern light.',[written('Hold the lantern low.','Hold the lantern low.'),written('The family kept the lantern.','the lantern',contextId)],
        [{characterId:'nora',words:'Hold the lantern low.',basis:'quoted',sourceId,attribution:'Nora wrote:'}])]};
}
async function publicPlan(project, imageReferences, fixture){
  let status,output,calls=0;
  const handler=createStudioHandler({getSession:async()=>({user:{email:'fictional@example.invalid',role:'customer',status:'active',approvedAt:'2026-01-01'}}),
    limitAction:async()=>true,generateStory:async body=>generateStory(body,{key:'offline',
      fetchImpl:async(_url,options)=>{
        calls++;const request=JSON.parse(options.body);
        assert.equal(request.store,false);
        assert.equal(request.input[0].content.filter(part=>part.type==='input_image').length,imageReferences.length);
        return new Response(JSON.stringify({status:'completed',model:STORY_MODEL,output:[{content:[{type:'output_text',text:JSON.stringify(fixture)}]}]}));
      }})});
  await handler({method:'POST',url:'/api/studio',headers:{host:'lineage.local',origin:'https://lineage.local'},
    body:{action:'plan',project,storyConsent:true,imageReferences}},
    {set statusCode(code){status=code;},setHeader(){},end(raw){output=JSON.parse(raw);}});
  return {status,output,calls};
}
const trace = plan=>plan.shots.map(s=>({id:s.id,scene:s.sceneIndex+1,ms:s.targetDurationMs,words:seedanceSpokenWords(s),action:s.visualBeat,lines:s.dialogue}));
test('consented mixed-page biography becomes a private, attributed screenplay and a timed one-minute cut plan',async t=>{
  const task=getDocument({data:biographyPdf(),useSystemFonts:true}),doc=await task.promise;
  try {
    const source=await readPdfText(doc);
    assert.match(source.extraction,/3 of 4 pages/);assert.match(source.text,/last ferry landed/);
    const page=await doc.getPage(2),viewport=page.getViewport({scale:1}),drawing=doc.canvasFactory.create(viewport.width,viewport.height);
    await page.render({canvas:drawing.canvas,viewport}).promise;
    const imageReferences=[{sourceId,page:2,dataUrl:'data:image/png;base64,'+drawing.canvas.toBuffer('image/png').toString('base64')}];
    const project={id:'0e41df36-b68b-41f4-8e68-46b5fdca4568',title:'The low light',ancestor:'Nora Bell',era:'Alder Reach, 1911',duration:60,style:'Cinematic',factuality:'based-on-a-true-story',
      sources:[{id:sourceId,name:'Bell family biography.pdf',type:'application/pdf',...source},{id:contextId,name:'Family note.txt',type:'text/plain',text:'The family kept the lantern.'}]};
    const {output,status,calls}=await publicPlan(project,imageReferences,writerFixture());
    assert.equal(status,200,output.message);assert.equal(calls,1);
    assert.equal(output.sourceCoverage.readSources,2);assert.match(output.sourceCoverage.warnings.join(' '),/page\(s\) 2/);
    assert.equal(output.generatedBy,'Lineage Theatre');assert.doesNotMatch(JSON.stringify(output),/GPT-6|data:image|screenDetail|sourceId":"biography","medium"/);
    assert.match(output.scenes[3].dramatization,/Documented dialogue: Nora Bell — Bell family biography.pdf/);
    assert.deepEqual(output.scenes[3].sourceIds,[sourceId,contextId]);
    const plan=planSeedanceShots(buildFilmManifest({...project,...output}).manifest), priced=falPlan(plan,'seedance');
    const shots=trace(plan);
    assert.equal(shots.reduce((sum,s)=>sum+s.ms,0),60_000);assert.ok(shots.length>4);
    for(const [index,scene] of output.scenes.entries()){
      const cuts=priced.shots.filter(s=>s.sceneIndex===index);
      assert.equal(cuts.map(s=>s.narration).filter(Boolean).join(' '),scene.narration);
      assert.equal(cuts.map(s=>s.dialogue).filter(Boolean).join('\n'),scene.dialogue);
      for(const cut of cuts){
        const payload=falShotInput(plan,cut,'seedance',{});
        assert.ok(payload.prompt.includes(cut.visualBeat));
        if (cut.dialogue) assert.ok(payload.prompt.includes('Labels before colons are silent'));
        assert.ok(cut.characterIds.includes('nora')&&cut.characterIds.includes('eli'));
        assert.ok(seedanceSpokenWords(cut)/(cut.targetDurationMs/1000)<=3.2);
      }
    }
    const ass=filmOverlayAss(plan);
    assert.equal(ass.split(FILM_DISCLOSURE).length,2);assert.doesNotMatch(filmCaptions(plan),/Documented dialogue|biography.pdf|some scenes, dialogue/i);
    t.diagnostic(JSON.stringify({cuts:shots,billableSeconds:priced.generatedSeconds}));
    const dense=writerFixture();dense.scenes[2].turns[0].words='Hold the light beside the river until the rope is safe. '.repeat(15).trim();
    const long=await publicPlan(project,imageReferences,dense);assert.equal(long.status,200);
    assert.throws(()=>planSeedanceShots(buildFilmManifest({...project,...long.output}).manifest),{code:'FILM_SPEECH_TOO_LONG'});
    const empty=await publicPlan({...project,script:'Nora Bell',sources:[{id:sourceId,type:'application/pdf',name:'Missing biography.pdf',note:'Nora Bell'}]},[],writerFixture());
    assert.equal(empty.calls,0);assert.match(empty.output.message,/reattach the original photos or PDF/);
    assert.doesNotMatch(empty.output.message,/GPT-6|Astra/);
  } finally {await task.destroy();}
});
