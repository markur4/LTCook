export function formatPresentedPlan({
  markdown,
  scope,
}: {
  markdown: string;
  scope?: { tree: string };
}): string {
  if (!scope || markdown.includes(scope.tree)) return markdown;
  const heading = /^#{2,6} +Outcome & Change Scope[\t ]*\r?\n/im.exec(markdown);
  const offset = heading ? heading.index + heading[0].length : markdown.length;
  const before = markdown.slice(0, offset);
  const after = markdown.slice(offset);
  const leadingGap = before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const trailingGap = !after || after.startsWith('\n') ? '\n' : '\n\n';
  return `${before}${leadingGap}${scope.tree}${trailingGap}${after}`;
}
