import shards from './data/ecdict.json' with {type:'json'};
import forms from './data/ecdict-forms.json' with {type:'json'};

const loaded=new Map();
async function loadShard(initial,source=shards){
  if(!Object.hasOwn(source,initial))return {};
  const key=(source===shards?'words:':'forms:')+initial;
  if(!loaded.has(key)){
    const compressed=Uint8Array.from(atob(source[initial]),char=>char.charCodeAt(0));
    const stream=new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
    loaded.set(key,new Response(stream).json().catch(error=>{loaded.delete(key);throw error;}));
  }
  return loaded.get(key);
}

const correctedPronunciations={johnson:'ˈdʒɒnsən',mammal:'ˈmæməl'};
const normalize=word=>word.trim().replace(/[’‘]/g,"'").toLowerCase();
function phonetic(value){
  const ipa=value.replace(/^\[|\]$/g,'').replace(/'/g,'ˈ').replace(/,/g,'ˌ').replace(/:/g,'ː')
    .replace(/ә/g,'ə').replace(/ei/g,'eɪ').replace(/ai/g,'aɪ').replace(/au/g,'aʊ').replace(/ɔi/g,'ɔɪ')
    .replace(/əu|ou/g,'əʊ');
  return '/'+ipa+'/';
}
const formLabels={s:'复数',3:'第三人称单数',p:'过去式',d:'过去分词',i:'现在分词',r:'比较级',t:'最高级',possessive:'所有格'};
function inflectedPhonetic(ipa,base,word,form){
  const root=phonetic(ipa).slice(1,-1);
  if(['s','3','possessive'].includes(form)&&
    (word===base+'s'||word===base+'es'||word===base.replace(/y$/,'ies')||form==='possessive')){
    return '/'+root+(/[sʃʒz]$|[td]ʒ$|tʃ$/.test(root)?'ɪz':/[ptkfθ]$/.test(root)?'s':'z')+'/';
  }
  if(['p','d'].includes(form)&&(word===base+'ed'||word===base+'d'||word===base.replace(/y$/,'ied'))){
    return '/'+root+(/[td]$/.test(root)?'ɪd':/[pkfsʃtʃθ]$/.test(root)?'t':'d')+'/';
  }
  return '';
}
export async function dictionaryEntry(word){
  const normalized=normalize(word);
  const entries=await loadShard(normalized[0]);
  let entry=Object.hasOwn(entries,normalized)?entries[normalized]:null,lemma=normalized,form='',explicitIPA='';
  if(!entry){
    const aliases=await loadShard(normalized[0],forms);
    let alias=Object.hasOwn(aliases,normalized)?aliases[normalized]:null;
    if(!alias&&/^[a-z]+(?:'s|s')$/.test(normalized))alias=[normalized.replace(/'s$|(?<=s)'$/,''),'possessive'];
    if(!alias)return null;
    [lemma,form,explicitIPA]=alias;
    const roots=await loadShard(lemma[0]);entry=Object.hasOwn(roots,lemma)?roots[lemma]:null;
  }
  if(!entry)return null;
  const [storedIPA,translation]=entry,ipa=correctedPronunciations[lemma]||storedIPA;
  const meaning=translation.split('\n').map(line=>line.trim()).filter(Boolean).join('；');
  if(!ipa||!meaning)return null;
  const pronounced=explicitIPA?phonetic(explicitIPA):form?inflectedPhonetic(ipa,lemma,normalized,form):phonetic(ipa);
  return {word,phonetic:pronounced||phonetic(ipa),gloss:'',meaning:meaning+(form?'（'+lemma+' 的'+formLabels[form]+'）':''),
    ...(form?{lemma,form:formLabels[form],...(!pronounced?{phoneticFor:lemma}:{})}:{}),source:'dictionary',dictionary:'ECDICT'};
}
