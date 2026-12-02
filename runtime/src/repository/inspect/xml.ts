import { SaxesParser } from 'saxes';
import { InspectParseError, type InspectSpan } from './adapters.js';
import { InspectQueryError, type InspectOptions, type InspectResult } from './engine.js';
import { inspectResponseBudget } from './response-budget.js';
import { MAX_INSPECT_SELECTOR_LENGTH, MAX_INSPECT_SELECTORS } from './selectors.js';

type Scalar = { kind: 'attribute' | 'text'; name: string; path: string; value: string };
type Element = {
  kind: 'element';
  name: string;
  path: string;
  span: InspectSpan;
  attributes: Scalar[];
  content: XmlNode[];
};
type XmlNode = Element | Scalar;
type Entry = InspectResult['entries'][number];
type Structure = Extract<Entry, { structure: unknown }>['structure'];

const MAX_NODES = 50_000;
const MAX_DEPTH = 64;
const MAX_WORK = 50_000;
const MAX_FIELDS = 12;
const MAX_SUMMARY_NODES = 256;

function xmlName(uri: string, local: string): string {
  if (/[{}]/.test(uri))
    throw new InspectParseError(
      'xml-namespace',
      'An XML namespace cannot be represented in an Inspect selector.',
    );
  return uri ? 'Q{' + uri + '}' + local : local;
}

function childPath(parent: string, segment: string): string {
  if (!parent || parent.length + segment.length + 1 > MAX_INSPECT_SELECTOR_LENGTH) return '';
  return parent === '/' ? '/' + segment : parent + '/' + segment;
}

function parseXml(text: string): Element {
  const parser = new SaxesParser({ xmlns: true });
  const stack: { node: Element; counts: Map<string, number>; texts: number }[] = [];
  let root: Element | undefined;
  let nodes = 0;
  let tagStart = 0;
  const lineStarts = [0];
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\n' || (text[index] === '\r' && text[index + 1] !== '\n'))
      lineStarts.push(index + 1);
  }
  function lineAt(offset: number) {
    let low = 0;
    let high = lineStarts.length;
    while (low + 1 < high) {
      const middle = Math.floor((high + low) / 2);
      if (lineStarts[middle]! <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  }
  function reserve(count: number) {
    nodes += count;
    if (nodes > MAX_NODES || stack.length >= MAX_DEPTH)
      throw new InspectParseError('structure-limit', 'The XML exceeds the structure limits.');
  }
  parser.on('error', () => {
    throw new InspectParseError('invalid-document', 'The file is not valid XML.');
  });
  parser.on('doctype', () => {
    throw new InspectParseError(
      'xml-doctype',
      'Inspect does not accept XML document type declarations.',
    );
  });
  parser.on('opentagstart', () => {
    tagStart = Math.max(0, text.lastIndexOf('<', parser.position - 1));
  });
  parser.on('opentag', (tag) => {
    const attributes = Object.values(tag.attributes).filter(
      ({ uri }) => uri !== 'http://www.w3.org/2000/xmlns/',
    );
    reserve(1 + attributes.length);
    const parent = stack.at(-1);
    const name = xmlName(tag.uri, tag.local);
    const index = (parent?.counts.get(name) ?? 0) + 1;
    parent?.counts.set(name, index);
    const path = childPath(parent ? parent.node.path : '/', name + '[' + index + ']');
    const startLine = lineAt(tagStart);
    const node: Element = {
      kind: 'element',
      name,
      path,
      span: { startLine, endLine: startLine },
      attributes: attributes.map(({ uri, local, value }) => {
        const attribute = xmlName(uri, local);
        return {
          kind: 'attribute',
          name: attribute,
          path: childPath(path, '@' + attribute),
          value,
        };
      }),
      content: [],
    };
    if (parent) parent.node.content.push(node);
    else root = node;
    stack.push({ node, counts: new Map(), texts: 0 });
  });
  parser.on('closetag', () => {
    const frame = stack.pop();
    if (frame) frame.node.span.endLine = lineAt(parser.position - 1);
  });
  function appendText(value: string) {
    const frame = stack.at(-1);
    if (!frame || !value) return;
    const previous = frame.node.content.at(-1);
    if (previous?.kind === 'text') {
      previous.value += value;
      return;
    }
    reserve(1);
    frame.texts++;
    frame.node.content.push({
      kind: 'text',
      name: 'text()',
      path: childPath(frame.node.path, 'text()[' + frame.texts + ']'),
      value,
    });
  }
  parser.on('text', appendText);
  parser.on('cdata', appendText);
  parser.write(text).close();
  if (!root) throw new InspectParseError('invalid-document', 'The file is not valid XML.');
  return root;
}

type Step = {
  kind: XmlNode['kind'];
  name: string;
  occurrence?: number;
  attribute?: { name: string; value: string };
};
const NAME = String.raw`(?:Q\{[^{}]*\})?[^\s/@*\[\](){}:'"=]+`;
const stepPattern = new RegExp(
  String.raw`^(@)?(${NAME}|\*|text\(\))(?:\[(?:([1-9]\d*)|@(${NAME})\s*=\s*(?:"([^"]*)"|'([^']*)'))\])?$`,
  'u',
);

function invalidSelector() {
  return new InspectQueryError(
    'invalid-selector',
    'Use an XML child, attribute, or text selector with a supported predicate.',
  );
}

function canonicalName(name: string): string {
  return name.startsWith('Q{}') ? name.slice(3) : name;
}

function parsePath(input: string, absolute: boolean): Step[] {
  if (input.length > MAX_INSPECT_SELECTOR_LENGTH || input.startsWith('/') !== absolute)
    throw invalidSelector();
  if (input === '/') return [];
  const steps: string[] = [];
  let start = absolute ? 1 : 0;
  let uri = false;
  let predicate = false;
  let quote = '';
  for (let index = start; index < input.length; index++) {
    const character = input[index]!;
    if (quote) {
      if (character === quote) quote = '';
    } else if (uri) {
      if (character === '}') uri = false;
    } else if (character === '[') predicate = true;
    else if (character === ']') predicate = false;
    else if (character === '{' && input[index - 1] === 'Q') uri = true;
    else if (predicate && (character === '"' || character === "'")) quote = character;
    else if (character === '/' && !predicate) {
      steps.push(input.slice(start, index));
      start = index + 1;
    }
  }
  steps.push(input.slice(start));
  if (steps.length > MAX_DEPTH + 1) throw invalidSelector();
  return steps.map((segment) => {
    const match = stepPattern.exec(segment);
    if (!match) throw invalidSelector();
    const [, axis, name, index, attribute, doubleQuoted, singleQuoted] = match;
    const kind = axis ? 'attribute' : name === 'text()' ? 'text' : 'element';
    const occurrence = index === undefined ? undefined : Number(index);
    if (
      (occurrence !== undefined && !Number.isSafeInteger(occurrence)) ||
      (attribute !== undefined && kind !== 'element') ||
      (axis && (name === 'text()' || occurrence !== undefined))
    )
      throw invalidSelector();
    return {
      kind,
      name: canonicalName(name!),
      ...(occurrence !== undefined ? { occurrence } : {}),
      ...(attribute !== undefined
        ? {
            attribute: {
              name: canonicalName(attribute),
              value: doubleQuoted ?? singleQuoted ?? '',
            },
          }
        : {}),
    };
  });
}

class QueryWork {
  private remaining = MAX_WORK;
  complete = true;

  visit(): boolean {
    if (this.remaining > 0) {
      this.remaining--;
      return true;
    }
    this.complete = false;
    return false;
  }
}

function selectChildren(nodes: Iterable<XmlNode>, step: Step, work: QueryWork): XmlNode[] {
  const matches: XmlNode[] = [];
  let occurrence = 0;
  for (const node of nodes) {
    if (!work.visit()) break;
    if (node.kind !== step.kind || (step.name !== '*' && node.name !== step.name)) continue;
    occurrence++;
    if (step.occurrence !== undefined && occurrence !== step.occurrence) continue;
    const predicate = step.attribute;
    if (predicate && node.kind === 'element') {
      let matchesAttribute = false;
      for (const attribute of node.attributes) {
        if (!work.visit()) break;
        if (attribute.name === predicate.name && attribute.value === predicate.value) {
          matchesAttribute = true;
          break;
        }
      }
      if (!matchesAttribute) continue;
    }
    matches.push(node);
    if (step.occurrence !== undefined) break;
  }
  return matches;
}

function advance(current: XmlNode[], steps: Step[], work: QueryWork): XmlNode[] {
  for (const step of steps) {
    const next: XmlNode[] = [];
    for (const node of current) {
      if (!work.visit()) break;
      if (node.kind === 'element') {
        const children = step.kind === 'attribute' ? node.attributes : node.content;
        for (const match of selectChildren(children, step, work)) next.push(match);
      }
    }
    current = next;
  }
  return current;
}

function select(root: Element, steps: Step[], work: QueryWork): XmlNode[] {
  const [first, ...remaining] = steps;
  return first ? advance(selectChildren([root], first, work), remaining, work) : [root];
}

function isRecord(node: XmlNode): node is Element {
  return node.kind === 'element';
}

class ValueBudget {
  constructor(private remaining: number) {}

  take(bytes: number): void {
    this.remaining -= bytes;
    if (this.remaining < 0) throw EXACT_LIMIT;
  }
}
const EXACT_LIMIT = Symbol('xml-value-limit');

function xmlValue(node: XmlNode, budget: ValueBudget): unknown {
  if (node.kind !== 'element') {
    budget.take(node.value.length);
    return node.value;
  }
  budget.take(20 + node.name.length);
  const attributes = Object.fromEntries(
    node.attributes.map((attribute) => [attribute.name, xmlValue(attribute, budget)]),
  );
  return {
    name: node.name,
    ...(node.attributes.length ? { attributes } : {}),
    content: node.content.map((item) => xmlValue(item, budget)),
  };
}

function outline(
  node: XmlNode,
  depth: number,
  work: QueryWork,
  summary: { nodes: number; omitted: boolean; sampled: boolean },
): Structure {
  if (node.kind !== 'element') return { kind: 'string', length: node.value.length };
  const output: Structure = { kind: 'object', count: node.content.length + node.attributes.length };
  if (!output.count) return output;
  if (depth === 0 || --summary.nodes < 0) {
    output.omitted = summary.omitted = true;
    return output;
  }
  const groups = new Map<string, { node: XmlNode; count: number }>();
  for (const child of [...node.attributes, ...node.content]) {
    if (!work.visit()) {
      output.omitted = summary.omitted = true;
      break;
    }
    const segment = child.kind === 'attribute' ? '@' + child.name : child.name;
    const entry = groups.get(segment);
    if (entry) entry.count++;
    else if (groups.size < MAX_FIELDS) groups.set(segment, { node: child, count: 1 });
    else output.omitted = summary.omitted = true;
  }
  output.fields = [];
  for (const [segment, group] of groups) {
    const selector = childPath(node.path, segment);
    if (!selector) {
      output.omitted = summary.omitted = true;
      continue;
    }
    if (group.count > 1) summary.sampled = true;
    output.fields.push({
      selector,
      kinds: [group.node.kind === 'element' ? 'object' : 'string'],
      occurrences: group.count,
      observed: group.count,
      ...(group.count === 1 ? { structure: outline(group.node, depth - 1, work, summary) } : {}),
      ...(group.count > 1 && group.node.path
        ? {
            structure: {
              kind: 'array',
              count: group.count,
              variants: [
                {
                  occurrences: 1,
                  example: group.node.path,
                  structure: outline(group.node, depth - 1, work, summary),
                },
              ],
            },
          }
        : {}),
    });
  }
  return output;
}

function findWithin(
  root: XmlNode,
  needle: string,
  work: QueryWork,
  output: XmlNode[],
  seen: Set<XmlNode>,
): void {
  if (seen.has(root) || !work.visit()) return;
  seen.add(root);
  if (
    root.name.toLowerCase().includes(needle) ||
    root.path.toLowerCase().includes(needle) ||
    (root.kind !== 'element' && root.value.toLowerCase().includes(needle))
  )
    output.push(root);
  if (root.kind === 'element') {
    for (const child of [...root.attributes, ...root.content]) {
      if (!work.complete) break;
      findWithin(child, needle, work, output, seen);
    }
  }
}

export function inspectXml(text: string, options: InspectOptions): InspectResult {
  if (options.document !== undefined)
    throw new InspectQueryError(
      'document-format',
      'Document selection is only available for YAML.',
    );
  const paths = options.paths ?? ['/'];
  if (paths.length === 0 || paths.length > MAX_INSPECT_SELECTORS) throw invalidSelector();
  const queries = paths.map((selector) => ({ selector, steps: parsePath(selector, true) }));
  const mode = options.mode ?? 'auto';
  const depth = options.depth ?? 3;
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 20;
  const matchesText = options.match;
  const fields = options.fields?.map((selector) => ({
    selector,
    steps: parsePath(selector, false),
  }));
  if (fields && mode !== 'select')
    throw new InspectQueryError('xml-fields', 'XML fields are available only in select mode.');
  if ((mode === 'find') !== Boolean(matchesText))
    throw new InspectQueryError('xml-match', 'Supply literal match text only for XML find mode.');
  const root = parseXml(text.replace(/^\uFEFF/, ''));
  const work = new QueryWork();
  const seen = new Set<XmlNode>();
  const matches: XmlNode[] = [];
  for (const { steps } of queries) {
    for (const node of select(root, steps, work)) {
      if (mode === 'find') findWithin(node, matchesText!.toLowerCase(), work, matches, seen);
      else if (!seen.has(node)) {
        seen.add(node);
        matches.push(node);
      }
    }
  }
  const result: InspectResult = {
    file: options.file,
    format: options.format,
    entries: [],
    queryComplete: work.complete,
    outputOmitted: false,
    sampled: false,
    returnedMatches: 0,
    ...(work.complete ? { totalMatches: matches.length } : {}),
  };
  const diagnostics: NonNullable<InspectResult['diagnostics']> = [];
  const summary = { nodes: MAX_SUMMARY_NODES, omitted: false, sampled: false };
  let consumed = 0;
  const responseBudget = inspectResponseBudget(options);
  const budget = inspectResponseBudget(options, 160);
  const emptySize = budget.measure(result);
  const diagnostic = (code: string, message: string, path?: string) =>
    diagnostics.push({ code, message, ...(path ? { path } : {}) });
  for (const node of matches.slice(offset, offset + limit)) {
    if (!node.path) {
      consumed++;
      result.outputOmitted = true;
      diagnostic('path-limit', 'A selected XML path exceeds the selector limit.');
      continue;
    }
    const evidence = { path: node.path, ...(isRecord(node) ? { span: node.span } : {}) };
    let entrySummary = { ...summary };
    let entry: Entry;
    try {
      const valueBudget = new ValueBudget(budget.bytes);
      if (mode === 'structure' || mode === 'profile' || mode === 'auto') {
        let level = depth;
        entry = { ...evidence, structure: outline(node, level, work, entrySummary) };
        while (level > 0 && !budget.accepts(entry, emptySize)) {
          level--;
          entrySummary = { ...summary, omitted: true };
          entry = { ...evidence, structure: outline(node, level, work, entrySummary) };
        }
      } else if (mode === 'select' && fields?.length) {
        const pairs: [string, unknown][] = [];
        for (const field of fields) {
          const projected = advance([node], field.steps, work);
          if (!work.complete) break;
          if (projected.length === 1)
            pairs.push([field.selector, xmlValue(projected[0]!, valueBudget)]);
          else if (projected.length > 1)
            pairs.push([field.selector, projected.map((child) => xmlValue(child, valueBudget))]);
        }
        if (!work.complete) {
          result.outputOmitted = true;
          if (consumed === 0) consumed++;
          break;
        }
        entry = { ...evidence, value: Object.fromEntries(pairs) };
      } else if (mode === 'find' && node.kind === 'element') {
        entry = { ...evidence, structure: outline(node, 0, work, entrySummary) };
      } else entry = { ...evidence, value: xmlValue(node, valueBudget) };
      if (!budget.accepts(entry, emptySize)) throw EXACT_LIMIT;
      result.entries.push(entry);
      if (!budget.accepts(result)) {
        result.entries.pop();
        break;
      }
      Object.assign(summary, entrySummary);
    } catch (error) {
      if (error !== EXACT_LIMIT) throw error;
      result.outputOmitted = true;
      diagnostic('result-budget', 'A selected XML result exceeds the response limit.', node.path);
    }
    consumed++;
  }
  result.queryComplete = work.complete;
  result.sampled = summary.sampled;
  if (!work.complete) {
    delete result.totalMatches;
    diagnostic('query-limit', 'The XML inspection reached its work limit.');
  }
  result.returnedMatches = result.entries.length;
  if (offset + consumed < matches.length) result.nextOffset = offset + consumed;
  result.outputOmitted ||= summary.omitted || result.nextOffset !== undefined;
  if (diagnostics.length) {
    result.diagnostics = [];
    for (const item of diagnostics) {
      result.diagnostics.push(item);
      if (responseBudget.accepts(result)) continue;
      result.diagnostics.pop();
      result.outputOmitted = true;
      const { code, message } = item;
      result.diagnostics.push({ code, message });
      if (!responseBudget.accepts(result)) result.diagnostics.pop();
      break;
    }
  }
  return result;
}
