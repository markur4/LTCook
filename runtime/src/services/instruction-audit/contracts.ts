export const instructionResourceWarningWords = 3_000;

export function instructionWordCount(text: string): number {
  return text.split(/\s+/).length;
}

/** Find equal fingerprints across distinct source identities. */
export function duplicateInstructionResources<T extends { path: string; sha256?: string }>(
  resources: readonly T[],
): [T, T][] {
  const seen = new Map<string, T>();
  const duplicates: [T, T][] = [];
  for (const resource of resources) {
    if (!resource.sha256) continue;
    const previous = seen.get(resource.sha256);
    if (previous && previous.path !== resource.path) duplicates.push([previous, resource]);
    seen.set(resource.sha256, resource);
  }
  return duplicates;
}
