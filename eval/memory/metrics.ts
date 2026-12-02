export function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function round3(n: number): number {
  return Math.round(n * 1_000) / 1_000;
}

export function recallAtK(
  retrievedIds: readonly string[],
  expectedIds: readonly string[],
  k = 5
): number {
  if (expectedIds.length === 0) return retrievedIds.length === 0 ? 1 : 0;
  const topK = new Set(retrievedIds.slice(0, k));
  let hits = 0;
  for (const id of expectedIds) {
    if (topK.has(id)) hits += 1;
  }
  return hits / expectedIds.length;
}

export function mrrAtK(
  retrievedIds: readonly string[],
  expectedIds: readonly string[],
  k = 5
): number {
  if (expectedIds.length === 0) return retrievedIds.length === 0 ? 1 : 0;
  const expectedSet = new Set(expectedIds);
  const topK = retrievedIds.slice(0, k);
  for (let i = 0; i < topK.length; i++) {
    if (expectedSet.has(topK[i])) {
      return 1 / (i + 1);
    }
  }
  return 0;
}

export function ndcgAtK(
  retrievedIds: readonly string[],
  expectedIds: readonly string[],
  relevanceGrades?: Record<string, number>,
  k = 5
): number {
  if (expectedIds.length === 0) return retrievedIds.length === 0 ? 1 : 0;
  const gradeOf = (id: string): number => {
    if (relevanceGrades && typeof relevanceGrades[id] === 'number') {
      return Math.max(0, relevanceGrades[id]);
    }
    return expectedIds.includes(id) ? 1 : 0;
  };

  const dcg = (grades: readonly number[]): number => {
    let sum = 0;
    for (let i = 0; i < Math.min(k, grades.length); i++) {
      const rel = grades[i];
      if (rel > 0) {
        sum += (2 ** rel - 1) / Math.log2(i + 2);
      }
    }
    return sum;
  };

  const actualGrades = retrievedIds.slice(0, k).map(gradeOf);
  const idealGrades = [...new Set([...expectedIds, ...Object.keys(relevanceGrades ?? {})])]
    .map(gradeOf)
    .filter((g) => g > 0)
    .sort((a, b) => b - a);

  const idcg = dcg(idealGrades);
  if (idcg <= 0) return 0;
  return dcg(actualGrades) / idcg;
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}
