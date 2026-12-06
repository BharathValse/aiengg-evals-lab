import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {role} from './role.mjs';
import {cohortCall,cohortUrl} from './env.mjs';
const [command,...args]=process.argv.slice(2);
const config=new URL('../config/student.connection.local.json',import.meta.url);
process.env.COHORT_URL??=JSON.parse(await fs.readFile(new URL('../config/classroom.json',import.meta.url),'utf8')).url;
async function secret(){
  if(!process.stdin.isTTY)throw new Error('Use an interactive terminal for hidden key entry, or connect --key-file PATH to a private file.');
  process.stdout.write('Shared student API key (hidden): ');
  return new Promise((resolve,reject)=>{
    let value='';process.stdin.setRawMode(true);process.stdin.resume();process.stdin.setEncoding('utf8');
    const done=()=>{process.stdin.setRawMode(false);process.stdin.pause();process.stdin.off('data',read);process.stdout.write('\n');};
    const read=chunk=>{for(const ch of chunk){if(ch==='\u0003'){done();reject(new Error('Cancelled'));return;}if(ch==='\r'||ch==='\n'){done();resolve(value.trim());return;}if(ch==='\u007f'||ch==='\b')value=value.slice(0,-1);else if(ch>=' ')value+=ch;}};
    process.stdin.on('data',read);
  });
}
async function ask(question){
  if(!process.stdin.isTTY)throw new Error('Use an interactive terminal, or pass --email YOU@EXAMPLE.COM');
  const {createInterface}=await import('node:readline/promises');
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try{return (await rl.question(question)).trim();}finally{rl.close();}
}
const flag=name=>args.includes(name)?args[args.indexOf(name)+1]:undefined;
function showEvidence(result){
  const line=value=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f-\u009f]/g,' ').replace(/\s+/g,' ').trim():'';
  const sources=Array.isArray(result.retrieved_context)?result.retrieved_context:[];
  const citations=Array.isArray(result.citations)?result.citations:[];
  console.log('\nRetrieved sources (not independently verified):');
  if(!sources.length)console.log('  No retrieved sources were returned.');
  for(const [index,source]of sources.entries()){
    const url=line(source?.url);
    let link;try{const parsed=new URL(url);if(['https:','http:'].includes(parsed.protocol)&&!parsed.username&&!parsed.password)link=url;}catch{}
    const cited=citations.some(c=>c&&((source?.id&&c.source_id===source.id)||(url&&c.url===source?.url)));
    console.log(`  ${index+1}. ${line(source?.title)||line(source?.id)||'Untitled source'}${cited?' (listed in answer citations)':''}`);
    console.log('     '+(link||'Resource link unavailable'));
    const excerpt=line(source?.text);
    if(excerpt)console.log('     '+(excerpt.length>280?excerpt.slice(0,280)+'...':excerpt));
  }
  const duration=result.total_latency_ms;
  console.log('\nReported response time: '+(Number.isFinite(duration)&&duration>=0?(duration/1000).toFixed(2)+' s':'unavailable'));
  const count=value=>Number.isSafeInteger(value)&&value>=0?String(value):'unavailable';
  console.log(`Tokens: ${count(result.usage?.input_tokens)} input / ${count(result.usage?.output_tokens)} output`);
}
async function checkConnection() {
  const response = await fetch(cohortUrl('/health'), {
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error('Lab health HTTP ' + response.status);
  return {
    role: role(),
    url: cohortUrl('/'),
    health: await response.json(),
    access: await cohortCall('/api/info'),
  };
}
async function runQuestion(question) {
  const result = await cohortCall('/api/bot', {query: question});
  const dir = new URL('../artifacts/checkpoint-0/', import.meta.url);
  await fs.mkdir(dir, {recursive: true});
  const timestamp = new Date().toISOString().replaceAll(':', '-');
  const filename = `${timestamp}-${randomUUID()}.json`;
  await fs.writeFile(new URL(filename, dir), JSON.stringify(result, null, 2) + '\n', {flag: 'wx'});
  console.log(result.answer);
  showEvidence(result);
  console.log('\nSaved actual trace: artifacts/checkpoint-0/' + filename);
}
try{
  if(command==='connect'){
    // Email first: the deployed lab uses it as your student ID (two agent containers per student).
    let saved={};try{saved=JSON.parse(await fs.readFile(config,'utf8'));}catch{}
    const email=(flag('--email')??saved.email??await ask('Your email (your student ID for this lab): ')).toLowerCase();
    if(!/^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(email))throw new Error('Enter a valid email address');
    process.env.COHORT_STUDENT_EMAIL=email;
    if(flag('--url'))process.env.COHORT_URL=flag('--url');else if(saved.url)process.env.COHORT_URL=saved.url;
    const index=args.indexOf('--key-file');
    const token=index>=0?await fs.readFile(args[index+1],'utf8'):saved.token&&!args.includes('--new-key')?saved.token:await secret();
    if(!/^[A-Za-z0-9_-]{16,256}$/.test(token.trim()))throw new Error('Invalid student key format');
    process.env.COHORT_ACCESS_TOKEN=token.trim();
    const info=await cohortCall('/api/info');
    await fs.writeFile(config,JSON.stringify({url:cohortUrl('/').replace(/\/$/,''),token:token.trim(),email},null,2)+'\n',{mode:0o600});
    console.log('Connected. Key saved only in ignored config/student.connection.local.json.');
    console.log(JSON.stringify(info,null,2));
  }else if(command==='doctor'){
    console.log(JSON.stringify(await checkConnection(),null,2));
  }else if(command==='checkpoint-0'){
    if(args.length)throw new Error('Usage: node tools/lab.mjs checkpoint-0');
    console.log('Checking your lab connection…');
    await checkConnection();
    const questions = [
      'What is RAG?',
      'How does a query become a search vector?',
      'Why does O(1) lookup not solve RAM capacity limits?',
    ];
    for (const [index, question] of questions.entries()) {
      console.log(`\nQuestion ${index + 1}/${questions.length} — ${question}`);
      await runQuestion(question);
    }
    console.log('\nCheckpoint 0 complete. Three answers and traces saved. Review them before starting checkpoint 1.');
  }else if(command==='ask'){
    if(!args.length)throw new Error('Usage: node tools/lab.mjs ask "Your question"');
    const promptFile=process.env.COHORT_PROMPT_FILE;
    const customPrompt=promptFile?await fs.readFile(new URL('../'+promptFile,import.meta.url),'utf8'):null;
    const payload={query:args.join(' ')};
    if(customPrompt!==null)payload.system_prompt=customPrompt;
    const result=await cohortCall('/api/bot',payload);
    const dir=new URL('../artifacts/checkpoint-0/',import.meta.url);await fs.mkdir(dir,{recursive:true});
    const filename=new Date().toISOString().replaceAll(':','-')+'.json';
    await fs.writeFile(new URL(filename,dir),JSON.stringify(result,null,2)+'\n');
    console.log(result.answer);
    showEvidence(result);
    console.log('\nSaved actual trace: artifacts/checkpoint-0/'+filename);
  }else console.log('Commands: connect [--email YOU@EXAMPLE.COM] [--url LAB_URL] [--key-file PATH] [--new-key], doctor, checkpoint-0, ask "Question". Run from the repo root. No browser or provider API key needed.');
}catch(error){console.error(error.message);process.exitCode=1;}
