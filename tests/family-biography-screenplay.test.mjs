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
async function publicPlan(project, imageReferences, fixture,{edit,tokenUse=700,limit=2}={}){
  let status,output,calls=0;
  const slots=[],requests=[],signals=[];
  const handler=createStudioHandler({getSession:async()=>({user:{email:'fictional@example.invalid',role:'customer',status:'active',approvedAt:'2026-01-01'}}),
    limitAction:async key=>{slots.push(key);return slots.length<=limit;},generateStory:async (body,budget)=>generateStory(body,{...budget,key:'offline',
      fetchImpl:async(_url,options)=>{
        calls++;const request=JSON.parse(options.body);requests.push(request);signals.push(options.signal);
        assert.equal(request.store,false);
        assert.equal(request.input[0].content.filter(part=>part.type==='input_image').length,calls===1?imageReferences.length:0);
        assert.ok(calls<=2);
        return new Response(JSON.stringify({status:'completed',model:STORY_MODEL,usage:{output_tokens:tokenUse},output:[{content:[{type:'output_text',text:JSON.stringify(calls===1?fixture:edit)}]}]}));
      }})});
  await handler({method:'POST',url:'/api/studio',headers:{host:'lineage.local',origin:'https://lineage.local'},
    body:{action:'plan',project,storyConsent:true,imageReferences}},
    {set statusCode(code){status=code;},setHeader(){},end(raw){output=JSON.parse(raw);}});
  return {status,output,calls,slots,requests,signals};
}
test('one sparse documentary note supports silent scenes and a reconstruction disclosure without inventing historical speech',async()=>{
  const project={id:'0e41df36-b68b-41f4-8e68-46b5fdca4568',title:'A lantern at Alder Reach',ancestor:'Nora Bell',duration:60,factuality:'documentary',
    sources:[{id:contextId,type:'text/plain',name:'Family note.txt',text:'Nora Bell set a red lantern beside the Alder Reach ferry landing.'}]};
  const draft=writerFixture();
  draft.characters=draft.characters.slice(0,1);draft.characters[0].sourceIds=[contextId];
  draft.selectedThemes=[{title:project.title,plot:'A lantern is brought to the ferry.',climax:'Nora sets it beside the landing.',reason:'The family note records one moment.'}];
  draft.logline=draft.selectedThemes[0].plot;draft.assumptions=[];draft.speechConstraint='The single sentence records an action and contains no dialogue.';
  draft.scenes=['Nora carries the red lantern.','She nears the Alder Reach ferry landing.','She sets the red lantern beside the landing.'].map((visual,i)=>({
    title:['The lantern','The landing','Setting it down'][i],visual,narration:i===1?'The family note locates the landing at Alder Reach.':'',turns:[],characterIds:['nora'],
    evidence:[written('a red lantern beside the Alder Reach ferry landing',i===1?'Alder Reach':'red lantern',contextId)],dramatization:'The camera position and movement are reconstructed.'}));
  const {output,status,calls}=await publicPlan(project,[],draft);assert.equal(status,200,output.message);assert.equal(calls,1);
  assert.ok(output.scenes.every(s=>s.dialogue===''));assert.equal(output.characters.length,1);
  assert.match(output.scenes.at(-1).dramatization,/uses no character dialogue/);
  const planned=planSeedanceShots(buildFilmManifest({...project,...output}).manifest);
  assert.match(filmOverlayAss(planned),/Visual reconstruction based on family materials/);assert.doesNotMatch(filmOverlayAss(planned),/Some scenes, dialogue and supporting/);
  assert.ok(falPlan(planned,'seedance').shots.every(s=>s.dialogue===''));
});

test('consented mixed-page biography becomes a private, attributed screenplay and a timed one-minute cut plan',async()=>{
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
    assert.equal(plan.shots.reduce((sum,s)=>sum+s.targetDurationMs,0),60_000);assert.ok(plan.shots.length>4);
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
    const dense=writerFixture();dense.scenes[2].turns[0].words='Hold the light beside the river until the rope is safe. '.repeat(15).trim();
    const edit={edits:[{id:1,words:'Hold the light until the rope is safe.'}]};
    const fixed=await publicPlan(project,imageReferences,dense,{edit});
    assert.equal(fixed.status,200,JSON.stringify(fixed.output));assert.equal(fixed.calls,2);assert.equal(fixed.output.speechRevised,true);
    assert.deepEqual(fixed.slots,['story:fictional@example.invalid','story:fictional@example.invalid']);
    assert.equal(fixed.signals[0],fixed.signals[1]);assert.ok(fixed.requests[1].max_output_tokens<=1800);
    assert.doesNotMatch(fixed.requests[1].input[0].content[0].text,/data:image|Hold the lantern low|Bell family biography|\[Page/);
    assert.deepEqual(fixed.output.scenes[3],output.scenes[3]);
    assert.ok(falPlan(planSeedanceShots(buildFilmManifest({...project,...fixed.output}).manifest),'seedance').shots.length>4);
    for(const [options,status,calls] of [
      [{limit:1,edit},429,1],[{tokenUse:21_990,edit},422,1],
      [{edit:{edits:[{id:1,words:'She invented the signal.'}]}},422,2],
      [{edit:{edits:[{id:1,words:dense.scenes[2].turns[0].words.trim().split(/\s+/).slice(0,-1).join(' ')}]}},422,2],
    ]){
      const stopped=await publicPlan(project,imageReferences,dense,options);
      assert.equal(stopped.status,status);assert.equal(stopped.calls,calls);assert.equal(stopped.output.scenes,undefined);
    }
    const quoted=writerFixture(),quote='Keep the lantern here until the ferry has reached the landing. '.repeat(16).trim();
    quoted.speechConstraint='Only Nora speaks in this version.';
    const quoteProject=structuredClone(project);quoteProject.sources[1].text+=' Nora Bell wrote: '+quote;
    quoted.scenes[2]={...quoted.scenes[2],narration:'',turns:[{characterId:'nora',words:quote,basis:'quoted',sourceId:contextId,attribution:'Nora Bell wrote:'}],
      evidence:[written(quote,'Keep the lantern here',contextId)]};
    const uncut=await publicPlan(quoteProject,imageReferences,quoted,{edit});
    assert.equal(uncut.status,422);assert.equal(uncut.calls,1);assert.equal(uncut.slots.length,1);
    const empty=await publicPlan({...project,script:'Nora Bell',sources:[{id:sourceId,type:'application/pdf',name:'Missing biography.pdf',note:'Nora Bell'}]},[],writerFixture());
    assert.equal(empty.calls,0);assert.match(empty.output.message,/reattach the original photos or PDF/);
    assert.doesNotMatch(empty.output.message,/GPT-6|Astra/);
  } finally {await task.destroy();}
});
