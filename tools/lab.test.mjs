import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
test('fresh student checkout connects, persists only lab access, and saves a real endpoint trace without a browser',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'aiengg-cli-'));
 const key='test_student_key_not_a_provider_key';let calls=0;
 const server=http.createServer((req,res)=>{calls++;res.setHeader('Content-Type','application/json');if(req.headers.authorization!=='Bearer '+key){res.writeHead(401);res.end('{}');return;}res.end(JSON.stringify(req.url==='/api/info'?{access_mode:'shared_student_key'}:{answer:'Fixture endpoint response',agent_version:'v0',prompt_hash:'fixture'}));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep+'aiengg-cli-'));await fs.rm(root,{recursive:true});});
 await fs.mkdir(path.join(root,'tools'));await fs.mkdir(path.join(root,'config'));
 for(const file of ['lab.mjs','env.mjs','cohort-http.mjs','role.mjs'])await fs.copyFile(new URL(file,import.meta.url),path.join(root,'tools',file));
 await fs.writeFile(path.join(root,'config/classroom.json'),JSON.stringify({url:'http://127.0.0.1:'+server.address().port}));
 await fs.writeFile(path.join(root,'key.private.txt'),key);
 const env={...process.env};for(const name of ['COHORT_URL','COHORT_ACCESS_TOKEN','STUDENT_API_KEY','OPENAI_API_KEY','BOT_ENDPOINT'])delete env[name];
 const run=(args,extra={})=>new Promise(resolve=>{let output='';const child=spawn(process.execPath,['tools/lab.mjs',...args],{cwd:root,env:{...env,...extra},windowsHide:true});child.stdout.on('data',x=>output+=x);child.stderr.on('data',x=>output+=x);child.on('close',code=>resolve({code,output}));});
 const connect=await run(['connect','--key-file','key.private.txt','--email','student@example.com']);assert.equal(connect.code,0,connect.output);assert.ok(!connect.output.includes(key));
 const saved=JSON.parse(await fs.readFile(path.join(root,'config/student.connection.local.json')));assert.equal(saved.token,key);
 const ask=await run(['ask','A classroom question']);assert.equal(ask.code,0,ask.output);assert.ok(ask.output.includes('Fixture endpoint response'));assert.ok(!ask.output.includes(key));
 const files=await fs.readdir(path.join(root,'artifacts/checkpoint-0'));assert.equal(files.length,1);
 assert.equal(JSON.parse(await fs.readFile(path.join(root,'artifacts/checkpoint-0',files[0]))).agent_version,'v0');
 const before=calls;const unsafe=await run(['ask','Test'],{COHORT_URL:'http://example.com'});assert.equal(unsafe.code,1);assert.equal(calls,before);
 await fs.writeFile(path.join(root,'wrong.private.txt'),'wrong_student_key_test');
 const invalid=await run(['connect','--key-file','wrong.private.txt','--email','student@example.com']);assert.equal(invalid.code,1);assert.equal(JSON.parse(await fs.readFile(path.join(root,'config/student.connection.local.json'))).token,key);
});

test('checkpoint 0 checks access, saves three traces, and preserves completed work on failure', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aiengg-checkpoint-'));
  const requests = [];
  let failQuestion = false;
  let refuseAccess = false;
  const server = http.createServer(async (req, res) => {
    requests.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') {
      res.end(JSON.stringify({status: 'ready'}));
      return;
    }
    if (req.url === '/api/info') {
      res.statusCode = refuseAccess ? 401 : 200;
      res.end(JSON.stringify({access_mode: 'shared_student_key'}));
      return;
    }
    assert.equal(req.url, '/api/bot');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const {query} = JSON.parse(Buffer.concat(chunks).toString());
    if (failQuestion && query === 'How does a query become a search vector?') {
      res.writeHead(503);
      res.end(JSON.stringify({error: 'Fixture failure'}));
      return;
    }
    res.end(JSON.stringify({
      query,
      answer: 'Fixture answer for ' + query,
      retrieved_context: [{id: 'S1', title: 'Fixture source', url: 'https://example.com/source'}],
      total_latency_ms: 1250,
      usage: {input_tokens: 10, output_tokens: 20},
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, {recursive: true});
  });
  await fs.mkdir(path.join(root, 'tools'));
  await fs.mkdir(path.join(root, 'config'));
  for (const file of ['lab.mjs', 'env.mjs', 'cohort-http.mjs', 'role.mjs']) {
    await fs.copyFile(new URL(file, import.meta.url), path.join(root, 'tools', file));
  }
  const url = 'http://127.0.0.1:' + server.address().port;
  await fs.writeFile(path.join(root, 'config/classroom.json'), JSON.stringify({url}));
  const env = {...process.env, LAB_ROLE: 'student', COHORT_URL: url, COHORT_ACCESS_TOKEN: 'fixture_student_key'};
  const run = (command = 'checkpoint-0') => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['tools/lab.mjs', command], {cwd: root, env});
    let output = '';
    child.stdout.on('data', chunk => output += chunk);
    child.stderr.on('data', chunk => output += chunk);
    child.on('error', reject);
    child.on('close', code => resolve({code, output}));
  });
  const directory = path.join(root, 'artifacts/checkpoint-0');
  const success = await run();
  assert.equal(success.code, 0, success.output);
  assert.deepEqual(requests, ['/health', '/api/info', '/api/bot', '/api/bot', '/api/bot']);
  assert.match(success.output, /Checkpoint 0 complete/);
  assert.match(success.output, /Fixture source/);
  assert.match(success.output, /Reported response time: 1.25 s/);
  const files = await fs.readdir(directory);
  assert.equal(files.length, 3);
  const traces = await Promise.all(files.map(file => fs.readFile(path.join(directory, file), 'utf8')));
  assert.deepEqual(traces.map(text => JSON.parse(text).query).sort(), [
    'What is RAG?',
    'How does a query become a search vector?',
    'Why does O(1) lookup not solve RAM capacity limits?',
  ].sort());

  const doctor = await run('doctor');
  assert.equal(doctor.code, 0, doctor.output);
  assert.equal(JSON.parse(doctor.output).role, 'student');

  requests.length = 0;
  failQuestion = true;
  const failed = await run();
  assert.equal(failed.code, 1);
  assert.doesNotMatch(failed.output, /Checkpoint 0 complete/);
  assert.deepEqual(requests, ['/health', '/api/info', '/api/bot', '/api/bot']);
  assert.equal((await fs.readdir(directory)).length, 4);
  for (const [index, file] of files.entries()) {
    assert.equal(await fs.readFile(path.join(directory, file), 'utf8'), traces[index]);
  }

  requests.length = 0;
  refuseAccess = true;
  const refused = await run();
  assert.equal(refused.code, 1);
  assert.deepEqual(requests, ['/health', '/api/info']);
  assert.equal((await fs.readdir(directory)).length, 4);
});
