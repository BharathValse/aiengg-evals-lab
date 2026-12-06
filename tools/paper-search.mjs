// Live research-paper search for the v1 candidate (whole-agent retrieval change).
// Primary: OpenAlex works search (open scholarly index, abstracts included). Fallback: arXiv API.
// Only a short keyword string leaves this machine; no learner text beyond that, and no personal data.
const UA = 'aiengg-evals-lab-classroom-eval';
const BAD_TYPES = new Set(['paratext', 'editorial', 'erratum', 'peer-review', 'dataset', 'retraction', 'reference-entry', 'letter', 'supplementary-materials']);

function abstractFrom(inv) {
  if (!inv) return '';
  const words = [];
  for (const [w, pos] of Object.entries(inv)) for (const p of pos) words[p] = w;
  return words.filter(Boolean).join(' ');
}

export async function searchOpenAlex(keywords, n = 10, minCitations = 0) {
  const url = 'https://api.openalex.org/works?' + new URLSearchParams({
    search: keywords, 'per-page': String(n), ...(minCitations ? { filter: `cited_by_count:>${minCitations - 1}` } : {}),
    select: 'id,title,publication_year,type,cited_by_count,doi,best_oa_location,primary_location,abstract_inverted_index',
  });
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
  if (r.status === 429 || r.status === 402) { const e = new Error('openalex_budget_or_rate_limit HTTP ' + r.status); e.limited = true; throw e; }
  if (!r.ok) throw new Error('openalex HTTP ' + r.status);
  const d = await r.json();
  return (d.results ?? []).filter(w => w.title && !BAD_TYPES.has(w.type)).map(w => {
    const abstract = abstractFrom(w.abstract_inverted_index);
    const link = w.best_oa_location?.landing_page_url || w.best_oa_location?.pdf_url || w.primary_location?.landing_page_url || w.doi;
    return { provider: 'openalex', openalex_id: w.id, title: w.title, year: w.publication_year, type: w.type, cited_by: w.cited_by_count, url: link, open_access: Boolean(w.best_oa_location), abstract };
  }).filter(p => p.url && p.abstract.split(/\s+/).length >= 40);
}

export async function searchArxiv(keywords, n = 10) {
  const q = keywords.split(/\s+/).filter(Boolean).map(w => 'all:' + encodeURIComponent(w)).join('+AND+');
  const r = await fetch(`https://export.arxiv.org/api/query?search_query=${q}&start=0&max_results=${n}&sortBy=relevance`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error('arxiv HTTP ' + r.status);
  const xml = await r.text();
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(m => {
    const e = m[1], g = t => (e.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)) ?? [])[1]?.replace(/\s+/g, ' ').trim() ?? '';
    return { provider: 'arxiv', openalex_id: null, title: g('title'), year: Number(g('published').slice(0, 4)) || null, type: 'preprint', cited_by: null, url: g('id').replace('http://', 'https://'), open_access: true, abstract: g('summary') };
  }).filter(p => p.title && p.abstract.split(/\s+/).length >= 40);
}

// minCitations > 0: only highly cited papers (enforced in the search itself). arXiv has no citation counts, so there is no fallback then.
export async function searchPapers(keywords, n = 10, { minCitations = 0 } = {}) {
  if (minCitations) return { provider: 'openalex', min_citations: minCitations, papers: await searchOpenAlex(keywords, n, minCitations) };
  try { return { provider: 'openalex', papers: await searchOpenAlex(keywords, n) }; }
  catch (e) { const papers = await searchArxiv(keywords, n); return { provider: 'arxiv', fallback_reason: e.message, papers }; }
}
