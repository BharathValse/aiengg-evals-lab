// Native Node env loading: no provider secrets in source or browser bundles.
import fs from 'node:fs';
if(fs.existsSync('.env')){
  if(typeof process.loadEnvFile!=='function')throw new Error('Use Node 22+ for automatic .env loading');
  process.loadEnvFile('.env');
}
const savedPath=new URL('../config/student.connection.local.json',import.meta.url);
const saved=fs.existsSync(savedPath)?JSON.parse(fs.readFileSync(savedPath,'utf8')):{};
const defaults=JSON.parse(fs.readFileSync(new URL('../config/classroom.json',import.meta.url),'utf8'));
const studentToken=saved.token??process.env.STUDENT_API_KEY;
if(studentToken)process.env.COHORT_ACCESS_TOKEN??=studentToken;
// The AWS deployment identifies each student by email (asked once at connect); the header is ignored elsewhere.
if(saved.email)process.env.COHORT_STUDENT_EMAIL??=saved.email;
if(!process.env.BOT_ENDPOINT&&!process.env.OPENAI_API_KEY)process.env.COHORT_URL??=saved.url??defaults.url;
export function cohortUrl(route){
  const url=new URL(process.env.COHORT_URL);
  if(url.protocol!=='https:'&&!(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)))throw new Error('Cohort access requires HTTPS (except localhost)');
  if(url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new Error('COHORT_URL must be the server origin');
  return new URL(route,url).href;
}
export async function cohortCall(route,payload){
  if(!process.env.COHORT_ACCESS_TOKEN)throw new Error('Run node tools/lab.mjs connect and enter the shared student API key. No browser or OpenAI key is needed.');
  const response=await fetch(cohortUrl(route),{method:payload===undefined?'GET':'POST',headers:{Authorization:`Bearer ${process.env.COHORT_ACCESS_TOKEN}`,'Content-Type':'application/json',...(process.env.COHORT_STUDENT_EMAIL?{'X-Student-Email':process.env.COHORT_STUDENT_EMAIL}:{})},...(payload===undefined?{}:{body:JSON.stringify(payload)}),redirect:'error',signal:AbortSignal.timeout(Number(process.env.COHORT_TIMEOUT_MS??120000))});
  if(!response.ok){
    let data={};try{data=await response.json();}catch{}
    const code=typeof data.code==='string'?data.code:undefined;
    const retryable=data.retryable??(response.status===429||response.status>=500);
    const header=response.headers.get('Retry-After');
    const seconds=header===null?NaN:Number(header);
    const retryAfterMs=Number.isFinite(seconds)?Math.max(0,seconds*1000):Math.max(0,Date.parse(header)-Date.now())||0;
    throw Object.assign(new Error(`Cohort HTTP ${response.status}${code?'; '+code:''}${retryable===false?'; not retryable':''}`),{status:response.status,code,retryable,retryAfterMs});
  }
  let data=await response.json();
  // The AWS deployment answers 202 while an agent container is still working; keep asking until it is done.
  while(response.status===202&&data.poll){
    const next=await fetch(cohortUrl(data.poll),{headers:{Authorization:`Bearer ${process.env.COHORT_ACCESS_TOKEN}`,...(process.env.COHORT_STUDENT_EMAIL?{'X-Student-Email':process.env.COHORT_STUDENT_EMAIL}:{})},redirect:'error',signal:AbortSignal.timeout(60000)});
    const body=await next.json().catch(()=>({}));
    if(next.status===200)return body;
    if(next.status!==202)throw Object.assign(new Error(`Cohort HTTP ${next.status}${body.code?'; '+body.code:''}`),{status:next.status,code:body.code,retryable:body.retryable??next.status>=500,retryAfterMs:0});
    data=body;
  }
  return data;
}
