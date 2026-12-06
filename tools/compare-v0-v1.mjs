// Runs the same queries through packaged v0 and the saved v1 prompt, using the student connection. Read-only vs the lab.
import fs from 'node:fs';
import {cohortCall} from './env.mjs';
const v1=fs.readFileSync(new URL('../prompts/tutor-improved-system.txt',import.meta.url),'utf8');
const queries=process.argv.slice(2);
const dir=new URL('../artifacts/v1-compare/',import.meta.url);fs.mkdirSync(dir,{recursive:true});
const sentences=t=>(t.replace(/\[[^\]]*\]\([^)]*\)/g,'LINK').match(/[^.!?\n]+[.!?]+(\s|$)/g)||[]).length;
const rows=[];
for(const query of queries){
  const out={query};
  for(const [name,payload] of [['v0',{query}],['v1',{query,system_prompt:v1}]]){
    const r=await cohortCall('/api/bot',payload);
    const urls=new Set((r.retrieved_context||[]).map(c=>c.url).filter(Boolean));
    const links=[...r.answer.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)].map(m=>m[1]);
    out[name]={answer:r.answer,agent_version:r.agent_version,prompt_hash:r.prompt_hash,latency_ms:Math.round(r.total_latency_ms),
      sentences:sentences(r.answer),links:links.length,links_all_from_evidence:links.every(l=>urls.has(l)),has_citation:links.length>0};
  }
  rows.push(out);
}
const file=new URL(new Date().toISOString().replaceAll(':','-')+'.json',dir);
fs.writeFileSync(file,JSON.stringify(rows,null,2)+'\n');
for(const r of rows){console.log('\n=== '+r.query);for(const n of ['v0','v1']){const x=r[n];console.log(`${n}: sentences=${x.sentences} cited=${x.has_citation} links_ok=${x.links_all_from_evidence} latency=${x.latency_ms}ms`);}console.log('--- v1 answer ---\n'+r.v1.answer);}
console.log('\nSaved '+file.pathname);
