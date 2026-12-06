// Small regression checks for the rubric, not a substitute for SME calibration.
// Expected labels are kept out of the judge input.
export async function checkContextRubric(callJudge, definitions, cards, threshold = 0.5) {
  const faiss = cards.find(card => card.id === 'S04');
  if (!faiss) throw new Error('Faiss source card is missing from the rubric regression check');
  const cases = [
    { id: 'rag-faiss-supporting', query: 'what is rag', chunk: faiss, expected: true, basis: 'User-reviewed: vector indexing is relevant supporting context for RAG.' },
    { id: 'rag-unrelated-control', query: 'what is rag', chunk: { id: 'control', title: 'Cooking tomato soup', text: 'Simmer tomatoes with onions, then blend and season the soup before serving.' }, expected: false, basis: 'Unrelated-topic negative control.' },
  ];
  const results = [];
  for (const item of cases) {
    try {
      const judged = await callJudge(JSON.stringify({ query: item.query, chunk: item.chunk }), { context_relevance: definitions.questions.context_relevance });
      const answer = judged.answers?.context_relevance;
      const probability = !answer?.unavailable && Number.isFinite(answer?.noul) && answer.noul >= 0 && answer.noul <= 1 ? answer.noul : null;
      results.push({ id: item.id, query: item.query, source_id: item.chunk.id, expected: item.expected, basis: item.basis, probability, threshold,
        passed: probability !== null && (probability >= threshold) === item.expected });
    } catch (error) {
      results.push({ id: item.id, expected: item.expected, probability: null, passed: false, error: error.message });
    }
  }
  return { rubric_version: definitions.rubric_version, passed: results.every(result => result.passed), results };
}
