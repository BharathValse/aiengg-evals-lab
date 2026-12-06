import fs from 'node:fs/promises';
import {cohortCall} from './env.mjs';

const questions = [
  'What is RAG?',
  'How does a query become a search vector?',
  'Why does O(1) lookup not solve RAM capacity limits?',
];

const prompt = await fs.readFile(new URL('../prompts/tutor-improved-system.txt', import.meta.url), 'utf8');

const outDir = new URL('../artifacts/v1-runs/', import.meta.url);
await fs.mkdir(outDir, { recursive: true });

for (const query of questions) {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('Q:', query);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  const result = await cohortCall('/api/bot', { query, system_prompt: prompt });
  console.log('agent_version:', result.agent_version);
  console.log('prompt_hash:', result.prompt_hash?.slice(0, 16) + '...');
  console.log('citations:', JSON.stringify(result.citations));
  console.log('\n' + result.answer);
  const filename = new Date().toISOString().replaceAll(':', '-') + '.json';
  await fs.writeFile(new URL(filename, outDir), JSON.stringify(result, null, 2) + '\n');
  console.log('\nSaved:', 'artifacts/v1-runs/' + filename);
}
