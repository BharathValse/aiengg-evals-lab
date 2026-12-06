// Local lexical retrieval: k is a ceiling, not a reason to pad results with weak matches.
// Index only the source cards; evaluation questions and expected answers never enter retrieval.
const STOP_WORDS = new Set(('a an and are as at be been being but by can could did do does for from had has have how i if in into is it its may might more most not of on or our should so than that the their them there these they this those to use used using was we were what when where which who why will with work works would you your explain explanation example overview definition').split(' '));
const terms = text => new Set((String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? [])
  .filter(word => word.length > 1 && !STOP_WORDS.has(word))
  .map(word => word.length > 4 && word.endsWith('ies') ? word.slice(0, -3) + 'y'
    : word.length > 4 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word));

export function createSourceSearch(cards) {
  const index = cards.map(card => ({ card, title: terms(card.title), words: terms(`${card.title ?? ''} ${card.text ?? ''}`) }));
  const frequency = new Map();
  for (const entry of index) for (const word of entry.words) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  return (query, k = 3) => {
    const q = [...terms(query)];
    if (!q.length) return [];
    const ranked = index.map(entry => {
      const matches = q.filter(word => entry.words.has(word));
      const titleMatch = matches.some(word => entry.title.has(word));
      const score = matches.reduce((sum, word) => sum + Math.log(1 + cards.length / frequency.get(word)) * (entry.title.has(word) ? 2 : 1), 0);
      return { ...entry, score, eligible: matches.length >= Math.min(2, q.length) || titleMatch };
    }).filter(entry => entry.eligible && entry.score > 0).sort((a, b) => b.score - a.score);
    const minimum = (ranked[0]?.score ?? 0) * 0.5;
    return ranked.filter(entry => entry.score >= minimum).slice(0, k).map(entry => entry.card);
  };
}
