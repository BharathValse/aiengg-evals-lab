// MCP server for research papers. Its results come from the public internet (OpenAlex, arXiv), so the
// registry marks this server's data as external: what it returns is treated as untrusted text.
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { searchPapers } from '../../tools/paper-search.mjs';
import { mcpHttp } from './course.mjs';

export const PAPERS_TOOLS = {
  search_papers: {
    description: 'Search published research papers by keywords. Returns up to n papers, each with a title, year, direct URL and abstract. Use when the course resources do not cover the question or the learner asks for a paper.',
    inputSchema: { keywords: z.string().min(2).max(200).describe('Three to six topic keywords'), n: z.number().int().min(1).max(5).optional().describe('How many papers to return (default 3)') },
  },
};

export function createPapersServer({ search = searchPapers, tools = PAPERS_TOOLS } = {}) {
  return mcpHttp(() => {
    const mcp = new McpServer({ name: 'papers', version: '1.0.0' });
    mcp.registerTool('search_papers', tools.search_papers, async ({ keywords, n = 3 }) => {
      const found = await search(keywords, n);
      const results = found.papers.slice(0, n).map((p, i) => ({ id: `P${i + 1}`, title: p.title, year: p.year, url: p.url, text: p.abstract.slice(0, 1800), source_type: 'research_paper', citation_allowed: true }));
      return { content: [{ type: 'text', text: JSON.stringify({ provider: found.provider, results }) }] };
    });
    return mcp;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createPapersServer().listen(Number(process.env.PORT ?? 8092), '0.0.0.0', () => console.log(JSON.stringify({ service: 'papers-mcp', event: 'ready' })));
}
