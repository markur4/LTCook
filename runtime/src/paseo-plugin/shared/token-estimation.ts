export const CHARS_PER_TOKEN = 3;

/** Count Unicode code points in the representation being estimated. */
export function countCharacters(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

export function estimateTokens(characters: number): number {
  return Math.ceil(characters / CHARS_PER_TOKEN);
}

export function estimateCharacters(tokens: number): number {
  return tokens * CHARS_PER_TOKEN;
}
