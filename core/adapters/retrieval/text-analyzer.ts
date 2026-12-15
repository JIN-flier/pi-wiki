const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const stopWords = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "do", "does", "for", "from", "how", "in",
  "is", "it", "of", "on", "or", "that", "the", "this", "to", "was", "what", "when", "where",
  "which", "who", "why", "with", "如何", "怎么", "怎样", "什么", "为什么", "哪些", "是否",
]);

// QMD joins words with AND. Bound the number of individual lookups per question.
const MAX_TERMS = 24;

export function queryTerms(query: string): string[] {
  const runs = query.toLowerCase().replace(/(\p{Script=Han}+)/gu, " $1 ")
    .match(/[\p{L}\p{N}]+(?:[_-][\p{L}\p{N}]+)*/gu) ?? [];
  const terms = new Set<string>();
  for (const run of runs) {
    if (terms.size >= MAX_TERMS) break;
    if (!/^\p{Script=Han}/u.test(run)) {
      if (run.length > 1 && !stopWords.has(run)) terms.add(run);
      continue;
    }
    let previous = "";
    for (const { segment } of segmenter.segment(run)) {
      if (terms.size >= MAX_TERMS) break;
      // ICU may split 文档 into 文 and 档. Keep adjacent pairs as phrases
      // instead of matching every single character in a long question.
      if (/^\p{Script=Han}$/u.test(segment)) {
        if (previous) terms.add(previous + segment);
        else if (runs.length === 1 && run === segment) terms.add(segment);
        previous = segment;
      } else {
        if (!stopWords.has(segment)) terms.add(segment);
        previous = "";
      }
    }
  }
  return [...terms];
}
