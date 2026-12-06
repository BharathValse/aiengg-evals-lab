// First-party MCP server for course material. Two tools:
//   search_sources  read   lexical search over the checked source cards (and lesson transcripts if mounted)
//   save_note       write  stores a study note for the student named by the gateway, never by the model
import fs from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export const COURSE_TOOLS = {
  search_sources: {
    description: 'Search the course\'s checked learning resources (papers and official references) for passages about a topic. Returns up to k passages, each with an id, title, direct URL and text. Use this first for any question about AI engineering, system design or programming concepts.',
    inputSchema: { query: z.string().min(2).max(300).describe('Topic keywords, for example "retrieval augmented generation"'), k: z.number().int().min(1).max(5).optional().describe('How many passages to return (default 3)') },
  },
  save_note: {
    description: 'Save a short study note to the learner\'s own notebook. Use only when the learner asks to save something.',
    inputSchema: { student_id: z.string().describe('Filled in by the gateway from the caller\'s token'), title: z.string().min(1).max(120), body: z.string().min(1).max(4000) },
  },
};

const words = text => new Set(String(text).toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);

export function createCourseServer({ cards, saveNote, tools = COURSE_TOOLS }) {
  const index = cards.map(card => ({ card, words: words(`${card.title} ${card.text}`) }));
  const build = () => {
    const mcp = new McpServer({ name: 'course', version: '1.0.0' });
    mcp.registerTool('search_sources', tools.search_sources, async ({ query, k = 3 }) => {
      const q = words(query);
      const hits = index.map(e => ({ e, n: [...q].filter(w => e.words.has(w)).length })).filter(x => x.n > 0).sort((a, b) => b.n - a.n).slice(0, k)
        .map(({ e }) => ({ id: e.card.id, title: e.card.title, url: e.card.url, text: e.card.text, source_type: e.card.source_type, citation_allowed: e.card.citation_allowed === true }));
      return { content: [{ type: 'text', text: JSON.stringify({ results: hits }) }] };
    });
    mcp.registerTool('save_note', tools.save_note, async ({ student_id, title, body }) => {
      const id = await saveNote({ studentId: student_id, title, body });
      return { content: [{ type: 'text', text: JSON.stringify({ saved: true, note_id: id }) }] };
    });
    return mcp;
  };
  return mcpHttp(build);
}

// Stateless MCP over HTTP: a fresh server and transport per request, so any replica can answer.
export function mcpHttp(build, serverKey = process.env.MCP_SERVER_KEY) {
  return http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"status":"ready"}'); }
      // Only the MCP gateway may call this server.
      if (serverKey && req.headers['x-mcp-server-key'] !== serverKey) { res.writeHead(401); return res.end(); }
      if (req.method !== 'POST' || req.url !== '/mcp') { res.writeHead(405); return res.end(); }
      const chunks = []; let bytes = 0;
      for await (const c of req) { bytes += c.length; if (bytes > 200000) { res.writeHead(413); return res.end(); } chunks.push(c); }
      const mcp = build();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { transport.close(); mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch (e) {
      console.error(JSON.stringify({ service: 'mcp-server', level: 'error', message: e.message }));
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { connect } = await import('../shared/db.mjs');
  const pool = connect();
  const cards = JSON.parse(fs.readFileSync(new URL('../../samples/sanitized-source-cards.json', import.meta.url), 'utf8'));
  const saveNote = async ({ studentId, title, body }) => (await pool.query('INSERT INTO notes (student_id, title, body) VALUES ($1,$2,$3) RETURNING id', [studentId, title, body])).rows[0].id;
  createCourseServer({ cards, saveNote }).listen(Number(process.env.PORT ?? 8091), '0.0.0.0', () => console.log(JSON.stringify({ service: 'course-mcp', event: 'ready', cards: cards.length })));
}
