import { parser } from '@lezer/markdown';
import { InspectQueryError, type InspectOptions, type InspectResult } from './engine.js';

type Line = { start: number; end: number };
type Heading = { heading: string; level: number; startLine: number; endLine: number };
type HeadingEntry = Extract<InspectResult['entries'][number], { heading: string }>;
type TextEntry = Extract<InspectResult['entries'][number], { value: unknown }>;

function linesOf(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== '\n' && text[index] !== '\r') continue;
    const end = index > start && text[index - 1] === '\r' ? index - 1 : index;
    lines.push({ start, end });
    if (text[index] === '\r' && text[index + 1] === '\n') index++;
    start = index + 1;
  }
  if (start < text.length || lines.length === 0) lines.push({ start, end: text.length });
  return lines;
}

function headingText(line: string, level: number): string {
  const prefix = new RegExp('^ {0,3}#{1,' + level + '}(?:[ \\t]+|$)');
  return line
    .replace(prefix, '')
    .replace(/[ \t]+#+[ \t]*$/, '')
    .trim();
}

function lineIndexAtOffset(lines: Line[], offset: number): number {
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (lines[middle]!.start <= offset) low = middle + 1;
    else high = middle;
  }
  const index = low - 1;
  return index >= 0 && offset <= lines[index]!.end ? index : -1;
}

function headingsOf(source: string, lines: Line[]): Heading[] {
  const headings: Heading[] = [];
  const cursor = parser.parse(source).cursor();
  do {
    const match = /^(ATXHeading|SetextHeading)([1-6])$/.exec(cursor.name);
    if (!match || !cursor.matchContext(['Document'])) continue;
    const level = Number(match[2]);
    const startIndex = lineIndexAtOffset(lines, cursor.from);
    const endIndex = lineIndexAtOffset(lines, cursor.to);
    const startLine = startIndex + 1;
    const endLine = endIndex + 1;
    if (startIndex < 0 || endIndex < startIndex) continue;
    const rawTitle =
      match[1] === 'ATXHeading'
        ? headingText(source.slice(lines[startLine - 1]!.start, lines[startLine - 1]!.end), level)
        : lines
            .slice(startLine - 1, endLine - 1)
            .map(({ start, end }) => source.slice(start, end).trim())
            .join('\n')
            .trim();
    headings.push({ heading: rawTitle, level, startLine, endLine });
  } while (cursor.next());

  const result = Array.from(headings);
  const following: Heading[] = [];
  for (let index = result.length - 1; index >= 0; index--) {
    const heading = result[index]!;
    while (following.at(-1) && following.at(-1)!.level > heading.level) following.pop();
    const next = following.at(-1);
    result[index] = { ...heading, endLine: next ? next.startLine - 1 : lines.length };
    following.push(heading);
  }
  return result;
}

function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function createResult(options: InspectOptions, totalMatches: number): InspectResult {
  return {
    file: options.file,
    format: 'markdown',
    entries: [],
    queryComplete: true,
    outputOmitted: false,
    sampled: false,
    totalMatches,
    returnedMatches: 0,
  };
}

function rejectUnsupportedOptions(options: InspectOptions) {
  if (
    options.paths !== undefined ||
    options.fields !== undefined ||
    options.match !== undefined ||
    options.numericColumns !== undefined ||
    options.document !== undefined ||
    options.depth !== undefined
  )
    throw new InspectQueryError(
      'markdown-options',
      'Markdown supports heading exploration and line-range retrieval only.',
    );
}

function inspectHeadings(headings: Heading[], options: InspectOptions): InspectResult {
  if (options.lines !== undefined)
    throw new InspectQueryError(
      'markdown-lines-mode',
      'Line ranges are only available in get mode.',
    );

  const offset = options.offset ?? 0;
  const limit = options.limit ?? 20;
  const result = createResult(options, headings.length);
  const budget = Math.max(0, options.budgetBytes - 160);
  let consumed = 0;

  for (const heading of headings.slice(offset, offset + limit)) {
    const entry: HeadingEntry = {
      heading: heading.heading,
      level: heading.level,
      span: { startLine: heading.startLine, endLine: heading.endLine },
    };
    result.entries.push(entry);
    if (byteSize(result) <= budget) {
      consumed++;
      continue;
    }
    result.entries.pop();
    result.outputOmitted = true;
    result.diagnostics = [
      { code: 'result-budget', message: 'A Markdown heading exceeds the response limit.' },
    ];
    consumed++;
    break;
  }

  result.returnedMatches = result.entries.length;
  const hasMore = offset + consumed < headings.length;
  result.queryComplete = !hasMore && result.diagnostics === undefined;
  if (hasMore) {
    result.nextOffset = offset + consumed;
    result.outputOmitted = true;
  }
  if (headings.length === 0) result.queryComplete = true;
  return result;
}

function inspectLines(text: string, lines: Line[], options: InspectOptions): InspectResult {
  const selection = options.lines;
  if (!selection)
    throw new InspectQueryError(
      'markdown-lines-required',
      'Provide start and end line numbers in get mode.',
    );
  if (
    !Number.isSafeInteger(selection.start) ||
    !Number.isSafeInteger(selection.end) ||
    selection.start < 1 ||
    selection.end < selection.start
  )
    throw new InspectQueryError('markdown-lines-invalid', 'The requested line range is invalid.');
  if (selection.end > lines.length)
    throw new InspectQueryError(
      'markdown-lines-out-of-range',
      'The requested line range extends beyond the end of the file.',
    );

  const count = selection.end - selection.start + 1;
  const offset = options.offset ?? 0;
  const result = createResult(options, count);
  const budget = Math.max(0, options.budgetBytes - 160);
  let consumed = 0;
  let lastLine = selection.start - 1;

  for (let index = selection.start - 1 + offset; index < selection.end; index++) {
    const line = lines[index]!;
    const end = line.end;
    const value = text.slice(lines[selection.start - 1 + offset]!.start, end);
    const span = { startLine: selection.start + offset, endLine: index + 1 };
    const entry: TextEntry = {
      path: '#L' + span.startLine + '-L' + span.endLine,
      span,
      value,
    };
    result.entries = [entry];
    if (byteSize(result) <= budget) {
      consumed++;
      lastLine = index + 1;
      continue;
    }
    result.entries = [];
    result.outputOmitted = true;
    result.queryComplete = false;
    if (consumed === 0)
      result.diagnostics = [
        { code: 'result-budget', message: 'A selected Markdown line exceeds the response limit.' },
      ];
    break;
  }

  if (consumed > 0) {
    const line = lines[selection.start - 1 + offset]!;
    const end = lines[lastLine - 1]!.end;
    result.entries = [
      {
        path: '#L' + (selection.start + offset) + '-L' + lastLine,
        span: { startLine: selection.start + offset, endLine: lastLine },
        value: text.slice(line.start, end),
      },
    ];
  }
  result.returnedMatches = consumed;
  const hasMore = offset + consumed < count;
  result.queryComplete = !hasMore && consumed > 0;
  if (hasMore && consumed > 0) {
    result.nextOffset = offset + consumed;
    result.outputOmitted = true;
  }
  return result;
}

/** Return a bounded Markdown heading outline or the requested source lines. */
export function inspectMarkdown(text: string, options: InspectOptions): InspectResult {
  rejectUnsupportedOptions(options);
  const mode = options.mode ?? 'auto';
  if (mode !== 'auto' && mode !== 'structure' && mode !== 'get')
    throw new InspectQueryError(
      'markdown-mode',
      'Markdown supports auto, structure, and get modes.',
    );
  const lines = linesOf(text);
  if (mode === 'get') return inspectLines(text, lines, options);
  return inspectHeadings(headingsOf(text, lines), options);
}
