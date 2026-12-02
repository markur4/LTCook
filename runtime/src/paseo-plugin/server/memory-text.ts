import { countCharacters, estimateCharacters, estimateTokens } from '../shared/token-estimation.js';

export type { MemoryMessage } from './memory-source.js';

export function estimateMemoryTokens(text: string): number {
  return estimateTokens(countCharacters(text));
}

const commonQueryWords = new Set([
  'and',
  'the',
  'for',
  'with',
  'from',
  'that',
  'this',
  'into',
  'your',
  'only',
  'then',
  'when',
]);

function queryTerms(query: string): string[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const terms = normalized.match(/[\p{L}\p{N}_./-]{3,}/gu) ?? [normalized];
  const specific = terms.filter((term) => !commonQueryWords.has(term));
  return [...new Set(specific.length ? specific : terms)];
}

function* memoryIdentifierTokens(text: string) {
  for (const { 0: word, index } of text.matchAll(/[\p{L}\p{N}_./-]{3,}/gu)) {
    yield { term: word.replace(/\.+$/, ''), index };
  }
}

function memoryFilename(term: string): string | undefined {
  const slash = term.lastIndexOf('/');
  if (slash < 0) return undefined;
  const filename = term.slice(slash + 1);
  return filename.includes('.') ? filename : undefined;
}

export function memoryIdentifierMatches(text: string, identifiers: readonly string[]): Set<string> {
  const remaining = new Set(identifiers);
  const matches = new Set<string>();
  if (!remaining.size) return matches;
  for (const { term } of memoryIdentifierTokens(text)) {
    if (remaining.delete(term)) matches.add(term);
    const filename = memoryFilename(term);
    if (filename && remaining.delete(filename)) matches.add(filename);
    if (!remaining.size) break;
  }
  return matches;
}

export function memoryPreview(
  text: string,
  budget: number,
  query = '',
  identifiers: readonly string[] = [],
): string {
  if (estimateMemoryTokens(text) <= budget) return text;
  if (budget < 1) return '';
  let start: number;
  let lookBehind: number;
  let exact: { term: string; index: number } | undefined;
  if (identifiers.length) {
    for (const token of memoryIdentifierTokens(text)) {
      const filename = memoryFilename(token.term);
      if (!identifiers.includes(token.term) && (!filename || !identifiers.includes(filename)))
        continue;
      exact = token;
      break;
    }
  }
  if (exact) {
    lookBehind = Math.max(0, budget - estimateMemoryTokens(exact.term));
    start = exact.index;
  } else {
    const content = text.toLowerCase();
    const match = queryTerms(query)
      .sort((a, b) => b.length - a.length)
      .map((term) => content.indexOf(term))
      .find((offset) => offset >= 0);
    lookBehind = budget;
    start = match ?? 0;
  }
  if (start > 0 && text.codePointAt(start - 1)! > 0xffff) start--;
  for (let count = 0; count < lookBehind && start > 0; count++) {
    start -= start > 1 && text.codePointAt(start - 2)! > 0xffff ? 2 : 1;
  }
  let end = start;
  const limit = estimateCharacters(budget);
  for (let count = 0; count < limit && end < text.length; count++) {
    end += text.codePointAt(end)! > 0xffff ? 2 : 1;
  }
  return text.slice(start, end);
}

export function budgetMemoryText<T extends { text: string }>(
  ranked: readonly T[],
  total: number,
  query: string,
  cost: (item: T) => number,
  identifiers: readonly string[] = [],
) {
  const selected: T[] = [];
  let remaining = total;
  let incomplete = false;
  for (const item of ranked) {
    let capacity = Math.min(350, remaining - cost({ ...item, text: '' }));
    if (capacity <= 0) {
      incomplete = true;
      break;
    }
    const atCapacity = () => {
      const text = memoryPreview(item.text, capacity, query, identifiers);
      return text === item.text ? item : { ...item, text, truncated: true as const };
    };
    let preview = atCapacity();
    let tokens = cost(preview);
    while (tokens > remaining && capacity > 0) {
      capacity -= tokens - remaining;
      preview = atCapacity();
      tokens = cost(preview);
    }
    if (!preview.text) {
      incomplete = true;
      break;
    }
    selected.push(preview);
    remaining -= tokens;
    incomplete ||= preview.text !== item.text;
  }
  return { selected, incomplete };
}

export function memoryRelevance(text: string, query: string): number {
  const content = text.toLowerCase();
  return queryTerms(query).filter((term) => content.includes(term)).length;
}

export function memoryIdentifiers(query: string): string[] {
  return [...new Set(Array.from(memoryIdentifierTokens(query), ({ term }) => term))].filter(
    (term) => /[_./]|[a-z][A-Z]|[A-Z][0-9]/.test(term),
  );
}
