# Checkpoint 0 best case (tutor v0, unchanged)

Chosen from the three checkpoint-0 runs as the strongest v0 answer. This is an observation, not an eval score: no judges or SME labels have been applied yet.

| Field | Value |
|---|---|
| Query | How does a query become a search vector? |
| Agent version | v0 |
| Model | gpt-6-luna |
| Run started | 2026-12-06T05:31:58.714Z |
| Total latency | 1978 ms |
| Tokens | 491 input / 235 output |
| Faithfulness status | claim_extraction_required (not yet evaluated) |
| Source trace | `artifacts/checkpoint-0/2026-12-06T05-32-00.761Z-1688a9fc-51a3-4e97-b211-ed7acf8a36a4.json` (local only; `artifacts/` is git-ignored) |

## Why it is the best of the three

- Both citations point to sources that support the answer (SBERT semantic search, BERT configuration), with readable link titles.
- It cites 2 of its 3 retrieved sources; the other two runs cite 1 of 3.
- Clear structure: five numbered steps, a concrete example, and a stated limitation (similarity is not proof of an answer).
- Fastest of the three runs.

Weakness still visible: retrieval also pulled in an unrelated source (Amazon S3), unused in the answer.

## Answer

A search query becomes a **search vector** by passing the query text through an encoder model:

1. **Tokenize the query** into tokens the model understands.
2. **Convert tokens to IDs** and feed them to the encoder.
3. **Get hidden-state vectors** from the model.
4. **Pool or otherwise combine** those token vectors into one vector representing the query.
5. **Compare that vector** with document vectors in the index, using a compatible similarity measure such as cosine similarity or dot product.

For example, “How do I reset my password?” is encoded into a numerical vector. A semantic-search system uses that vector to find nearby document vectors—even if a relevant document uses different wording, such as “Account recovery instructions.”

The query and documents need compatible encoders and vector representations. Similarity helps find relevant candidates, but it doesn’t guarantee that a result actually answers the query. [Semantic search](https://www.sbert.net/examples/sentence_transformer/applications/semantic-search/README.html) · [BERT model configuration](https://huggingface.co/docs/transformers/main/en/model_doc/bert)

## Retrieved sources

| ID | Source | Cited in answer |
|---|---|---|
| S03 | [Semantic search](https://www.sbert.net/examples/sentence_transformer/applications/semantic-search/README.html) | yes |
| S06 | [BERT model configuration](https://huggingface.co/docs/transformers/main/en/model_doc/bert) | yes |
| S17 | [Amazon S3 object storage](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html) | no |
