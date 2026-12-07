// Speaker labels are metadata only when they identify one saved cast member
// in this scene (or the narrator). Preserve arbitrary colon-bearing prose.
export function intendedSpeechText(shot,{manifest,speakerAliases={}}={}){
  const label=value=>String(value).normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase();
  const cast=Array.isArray(manifest?.screenplay?.characters)?manifest.screenplay.characters:[];
  const labels=new Map([['narrator',new Set([null])]]);
  const add=(name,id)=>{if(typeof name!=='string'||!name.trim())return;const key=label(name);if(!labels.has(key))labels.set(key,new Set());labels.get(key).add(id);};
  for(const character of cast){add(character.id,character.id);add(character.name,character.id);}
  for(const character of cast){
    const first=label(character.name).split(' ')[0];
    if(/^[a-z][a-z'-]{1,63}$/.test(first)&&!labels.has(first)
      &&cast.filter(other=>label(other.name).split(' ')[0]===first).length===1)add(first,character.id);
  }
  for(const [name,id] of Object.entries(speakerAliases||{}))if(cast.some(character=>character.id===id))add(name,id);
  const present=new Set(Array.isArray(shot.characterIds)?shot.characterIds:[]);
  const dialogue=String(shot.dialogue||'').split(/\r?\n/).map(line=>{
    const match=/^\s*([^:\r\n]{1,120}):\s*(.*)$/.exec(line);
    const speakers=match?labels.get(label(match[1])):null;
    if(speakers?.size!==1)return line;
    const speaker=[...speakers][0];
    return speaker===null||present.has(speaker)?match[2]:line;
  }).join('\n');
  return `${shot.narration||''} ${dialogue}`;
}

const smallCardinals='zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const tensCardinals=new Map('twenty thirty forty fifty sixty seventy eighty ninety'.split(' ').map((word,index)=>[word,(index+2)*10]));
const ordinalTerms=new Set('first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth thirtieth fortieth fiftieth sixtieth seventieth eightieth ninetieth hundredth thousandth millionth billionth trillionth'.split(' '));
const numberTerm=word=>/^[0-9]+(?:st|nd|rd|th)?$/.test(word||'')||smallCardinals.includes(word)||tensCardinals.has(word)
  ||ordinalTerms.has(word)||ordinalTerms.has(word?.replace(/s$/,''))
  ||['hundred','thousand','million','billion','trillion','point','decimal','minus','plus','negative','positive','over','slash','dot','half','halves','quarter','quarters'].includes(word);
// Used only by the explicit repair proof. No general ASR normalization changes.
// Reject fragments of larger numbers, leading zeroes, decimals and ordinals.
export function repairCardinalSpan(tokens,start){
  const word=tokens[start];let value,end=start+1,form;
  if(/^(?:0|[1-9][0-9]?)$/.test(word||'')){value=Number(word);form='digits';}
  else if(smallCardinals.includes(word)){value=smallCardinals.indexOf(word);form='words';}
  else if(tensCardinals.has(word)){
    value=tensCardinals.get(word);form='words';
    const unit=smallCardinals.indexOf(tokens[end]);if(unit>=1&&unit<=9){value+=unit;end++;}
  }else return null;
  if(numberTerm(tokens[start-1])||numberTerm(tokens[end])
    ||tokens[start-1]==='and'&&numberTerm(tokens[start-2])||tokens[end]==='and'&&numberTerm(tokens[end+1]))return null;
  return {start,end,value,form};
}
