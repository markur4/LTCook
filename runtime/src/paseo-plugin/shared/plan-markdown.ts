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
  return `${markdown.slice(0, offset)}\n\n${scope.tree}\n\n${markdown.slice(offset)}`;
}
