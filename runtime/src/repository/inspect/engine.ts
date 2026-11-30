import type { InspectFormat, InspectNode, InspectSpan } from './adapters.js';
import {
  inspectIndexPath,
  inspectMemberPath,
  InspectSelectorError,
  MAX_INSPECT_SELECTOR_LENGTH,
  MAX_INSPECT_SELECTORS,
  parseInspectSelector,
  type InspectStep,
} from './selectors.js';

export const MAX_INSPECT_DEPTH = 6;
export const MAX_INSPECT_PAGE = 100;
const MAX_QUERY_OPERATIONS = 50_000;
const MAX_SUMMARY_NODES = 768;
const MAX_OBSERVED_ITEMS = 64;
const MAX_FIELDS = 12;
const MAX_VARIANTS = 4;
const AUTO_VALUE_BYTES = 384;
const STRING_PREVIEW_LENGTH = 120;
const UNRETURNABLE_PATH = '';
const EXACT_BUDGET = Symbol('exact-budget');

function boundedMember(parent: string, key: string): string {
  if (!parent || parent.length + key.length + 4 > MAX_INSPECT_SELECTOR_LENGTH)
    return UNRETURNABLE_PATH;
  const path = inspectMemberPath(parent, key);
  return path.length <= MAX_INSPECT_SELECTOR_LENGTH ? path : UNRETURNABLE_PATH;
}

function boundedIndex(parent: string, index: number): string {
  return parent ? inspectIndexPath(parent, index) : UNRETURNABLE_PATH;
}

export class InspectQueryError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface InspectOptions {
  file: string;
  format: InspectFormat;
  mode?: 'auto' | 'structure' | 'get';
  paths?: string[];
  document?: number;
  depth?: number;
  limit?: number;
  budgetBytes: number;
  offset?: number;
}

type ValueType = 'number' | 'date' | 'time' | 'datetime';
type ValueAnnotation = { path: string; type: ValueType };
type Evidence = { path: string; document?: number; selector?: string; span?: InspectSpan };
type Entry = Evidence & ({ value: unknown; types?: ValueAnnotation[] } | { structure: Structure });

interface Structure {
  kind: InspectNode['kind'];
  count?: number;
  length?: number;
  preview?: string;
  omitted?: boolean;
  observed?: number;
  fields?: Field[];
  variants?: { occurrences: number; example: string; structure: Structure }[];
}

interface Field {
  selector: string;
  kinds: InspectNode['kind'][];
  occurrences: number;
  observed: number;
  structure?: Structure;
}

interface Diagnostic {
  code: string;
  message: string;
  path?: string;
  selector?: string;
  document?: number;
}

export interface InspectResult {
  file: string;
  format: InspectFormat;
  entries: Entry[];
  queryComplete: boolean;
  outputOmitted: boolean;
  sampled: boolean;
  totalMatches?: number;
  returnedMatches?: number;
  nextOffset?: number;
  diagnostics?: Diagnostic[];
  documentCount?: number;
}

type Match = { node: InspectNode; path: string; selector: string; document?: number };
type Work = { remaining: number; complete: boolean };
type SummaryWork = { remaining: number; sampled: boolean; omitted: boolean };

function reusable(path: string): boolean {
  if (path.length > MAX_INSPECT_SELECTOR_LENGTH) return false;
  try {
    parseInspectSelector(path);
    return true;
  } catch (error) {
    if (error instanceof InspectSelectorError) return false;
    throw error;
  }
}

function take(work: Work): boolean {
  if (work.remaining > 0) {
    work.remaining--;
    return true;
  }
  work.complete = false;
  return false;
}

function walk(
  node: InspectNode,
  path: string,
  steps: readonly InspectStep[],
  position: number,
  work: Work,
  match: (node: InspectNode, path: string) => void,
): void {
  if (!take(work)) return;
  const step = steps[position];
  if (!step) {
    match(node, path);
    return;
  }
  const next = position + 1;
  if (node.kind === 'object' && (step.kind === 'member' || step.kind === 'wildcard')) {
    for (const { key, node: child } of node.entries) {
      if (!take(work)) break;
      if (step.kind === 'member' && key !== step.key) continue;
      walk(child, boundedMember(path, key), steps, next, work, match);
      if (step.kind === 'member' || !work.complete) break;
    }
  } else if (node.kind === 'array' && step.kind === 'index') {
    const index = step.index < 0 ? node.items.length + step.index : step.index;
    const child = node.items[index];
    if (child) walk(child, boundedIndex(path, index), steps, next, work, match);
  } else if (node.kind === 'array' && step.kind === 'wildcard') {
    for (const [index, child] of node.items.entries()) {
      walk(child, boundedIndex(path, index), steps, next, work, match);
      if (!work.complete) break;
    }
  }
}

function exactEntry(match: Match, budget: number): Entry | undefined {
  let remaining = budget;
  const types: ValueAnnotation[] = [];
  const charge = (bytes: number) => {
    remaining -= bytes;
    if (remaining < 0) throw EXACT_BUDGET;
  };
  function project(node: InspectNode, path: string): unknown {
    charge(1);
    switch (node.kind) {
      case 'object':
        return Object.fromEntries(
          node.entries.map(({ key, node: child }) => {
            charge(Buffer.byteLength(key) + 3);
            return [key, project(child, boundedMember(path, key))];
          }),
        );
      case 'array':
        return node.items.map((child, index) => project(child, boundedIndex(path, index)));
      case 'null':
        return null;
      case 'number':
        if (typeof node.value === 'number') return node.value;
        if (!reusable(path)) throw EXACT_BUDGET;
        charge(Buffer.byteLength(node.value) + Buffer.byteLength(path));
        types.push({ path, type: 'number' });
        return node.value;
      case 'date':
      case 'time':
      case 'datetime':
        if (!reusable(path)) throw EXACT_BUDGET;
        charge(Buffer.byteLength(node.value) + Buffer.byteLength(path));
        types.push({ path, type: node.kind });
        return node.value;
      case 'string':
        charge(Buffer.byteLength(node.value));
        return node.value;
      case 'boolean':
        return node.value;
    }
  }
  try {
    const value = project(match.node, match.path);
    return { ...evidence(match), value, ...(types.length ? { types } : {}) };
  } catch (error) {
    if (error === EXACT_BUDGET) return;
    throw error;
  }
}

function fieldShapes(
  records: readonly Extract<InspectNode, { kind: 'object' }>[],
  path: string,
  depth: number,
  work: SummaryWork,
): { fields: Field[]; omitted: boolean } {
  const byKey = new Map<
    string,
    { kinds: Set<InspectNode['kind']>; count: number; first: InspectNode }
  >();
  let omitted = false;
  let observed = 0;
  for (const record of records) {
    if (record.entries.length > work.remaining && observed > 0) {
      work.sampled = true;
      omitted = true;
      break;
    }
    observed++;
    for (const { key, node } of record.entries) {
      if (work.remaining <= 0) {
        omitted = true;
        break;
      }
      work.remaining--;
      const existing = byKey.get(key);
      if (existing) {
        existing.count++;
        existing.kinds.add(node.kind);
      } else if (byKey.size < MAX_FIELDS) {
        byKey.set(key, { kinds: new Set([node.kind]), count: 1, first: node });
      } else omitted = true;
    }
  }
  const fields: Field[] = [];
  for (const [key, { kinds, count, first }] of byKey) {
    const selector = boundedMember(path, key);
    if (!reusable(selector)) {
      omitted = true;
      continue;
    }
    const nested = first.kind === 'array' || first.kind === 'object';
    fields.push({
      selector,
      kinds: [...kinds],
      occurrences: count,
      observed,
      ...(nested && records.length === 1 && depth > 1
        ? { structure: shape(first, selector, depth - 1, work) }
        : {}),
    });
  }
  return { fields, omitted };
}

function signature(node: InspectNode): string {
  if (node.kind !== 'object') return node.kind;
  return JSON.stringify(
    node.entries
      .map(({ key, node: child }) => [key, child.kind] as const)
      .sort(([left], [right]) => (left < right ? -1 : Number(left > right))),
  );
}

function arrayShape(
  node: Extract<InspectNode, { kind: 'array' }>,
  path: string,
  depth: number,
  work: SummaryWork,
): Structure {
  const count = node.items.length;
  if (count === 0 || depth === 0)
    return { kind: 'array', count, ...(count ? { omitted: true } : {}) };
  const observed = Math.min(count, MAX_OBSERVED_ITEMS);
  if (observed < count) work.sampled = true;
  const sample = node.items.slice(0, observed);
  const records = sample.filter((item) => item.kind === 'object');
  const shared = { kind: 'array' as const, count, observed };
  const selector = path + '[*]';
  const fields =
    records.length === sample.length ? fieldShapes(records, selector, depth, work) : undefined;
  const shapes = new Map<string, { first: InspectNode; index: number; occurrences: number }>();
  let omitted = fields?.omitted ?? false;
  for (const [index, item] of sample.entries()) {
    const key = signature(item);
    const existing = shapes.get(key);
    if (existing) existing.occurrences++;
    else if (shapes.size < MAX_VARIANTS) shapes.set(key, { first: item, index, occurrences: 1 });
    else omitted = true;
  }
  return {
    ...shared,
    ...(fields ? { fields: fields.fields } : {}),
    variants: [...shapes.values()].flatMap(({ first, index, occurrences }) => {
      const example = inspectIndexPath(path, index);
      if (!reusable(example)) {
        omitted = true;
        return [];
      }
      return [
        {
          occurrences,
          example,
          structure:
            fields && shapes.size === 1 && !omitted
              ? { kind: first.kind }
              : shape(first, example, depth - 1, work),
        },
      ];
    }),
    ...(omitted ? { omitted: true } : {}),
  };
}

function shape(node: InspectNode, path: string, depth: number, work: SummaryWork): Structure {
  if (--work.remaining < 0) {
    work.omitted = true;
    return { kind: node.kind, omitted: true };
  }
  if (node.kind === 'object') {
    const count = node.entries.length;
    const fields = depth > 0 ? fieldShapes([node], path, depth, work) : undefined;
    return {
      kind: 'object',
      count,
      ...(fields ? { fields: fields.fields } : {}),
      ...((fields?.omitted ?? count > 0) ? { omitted: true } : {}),
    };
  }
  if (node.kind === 'array') return arrayShape(node, path, depth, work);
  if (node.kind === 'string') {
    return {
      kind: 'string',
      length: node.value.length,
      ...(node.value.length > STRING_PREVIEW_LENGTH
        ? {
            omitted: true,
            ...(depth > 0
              ? {
                  preview: node.value
                    .slice(0, STRING_PREVIEW_LENGTH)
                    .replace(/[\uD800-\uDBFF]$/, ''),
                }
              : {}),
          }
        : {}),
    };
  }
  return { kind: node.kind };
}

function evidence(match: Match): Evidence {
  const { node, path, selector, document } = match;
  return {
    path,
    ...(selector !== path ? { selector } : {}),
    ...(document !== undefined ? { document } : {}),
    ...(node.span ? { span: node.span } : {}),
  };
}

const byteSize = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

function summaryOmitted(structure: Structure): boolean {
  return (
    structure.omitted === true ||
    structure.fields?.some((field) => field.structure && summaryOmitted(field.structure)) ===
      true ||
    structure.variants?.some((variant) => summaryOmitted(variant.structure)) === true
  );
}

function collectMatches(
  documents: InspectNode[],
  options: InspectOptions,
  diagnostics: Diagnostic[],
) {
  const paths = options.paths ?? ['$'];
  if (paths.length === 0 || paths.length > MAX_INSPECT_SELECTORS)
    throw new InspectQueryError('selector-count', 'Supply between one and sixteen selectors.');
  const queries = paths.map((selector) => ({ selector, steps: parseInspectSelector(selector) }));
  if (options.format !== 'yaml' && options.document !== undefined)
    throw new InspectQueryError(
      'document-format',
      'Document selection is only available for YAML.',
    );
  if (
    options.format === 'yaml' &&
    documents.length > 1 &&
    options.document === undefined &&
    (options.paths !== undefined || options.mode === 'get')
  ) {
    throw new InspectQueryError(
      'document-required',
      'Select a document when querying multi-document YAML.',
    );
  }
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 20;
  const page: Match[] = [];
  const work = { remaining: MAX_QUERY_OPERATIONS, complete: true };
  let count = 0;
  const queryDocuments =
    options.document === undefined
      ? documents.entries()
      : ([[options.document, documents[options.document]]] as const);
  for (const [index, root] of queryDocuments) {
    if (!root) {
      diagnostics.push({
        code: 'document-missing',
        message: 'The requested document does not exist.',
      });
      break;
    }
    const document = options.format === 'yaml' ? index : undefined;
    for (const { selector, steps } of queries) {
      const before = count;
      walk(root, '$', steps, 0, work, (node, path) => {
        if (count >= offset && page.length < limit) page.push({ node, path, selector, document });
        count++;
      });
      if (!work.complete) break;
      if (count === before && !steps.some(({ kind }) => kind === 'wildcard')) {
        diagnostics.push({
          code: 'path-missing',
          message: 'The selected node does not exist.',
          selector,
          ...(document !== undefined ? { document } : {}),
        });
      }
    }
    if (!work.complete) break;
  }
  if (!work.complete)
    diagnostics.push({ code: 'query-limit', message: 'The query work limit was reached.' });
  return { page, count, offset, complete: work.complete };
}

/** Project a bounded, plain JSON response from the parsed snapshot. */
export function inspectDocuments(documents: InspectNode[], options: InspectOptions): InspectResult {
  const diagnostics: Diagnostic[] = [];
  const { page, count, offset, complete } = collectMatches(documents, options, diagnostics);
  const entries: Entry[] = [];
  const result: InspectResult = {
    file: options.file,
    format: options.format,
    entries,
    queryComplete: complete,
    outputOmitted: false,
    sampled: false,
    returnedMatches: 0,
    ...(complete ? { totalMatches: count } : {}),
    ...(options.format === 'yaml' ? { documentCount: documents.length } : {}),
  };
  // > Reserve room for a compact diagnostic and page position.
  const entryBudget = Math.max(0, options.budgetBytes - 160);
  const emptySize = byteSize(result);
  const mode = options.mode ?? 'auto';
  const documentOverview =
    options.format === 'yaml' && options.document === undefined && documents.length > 1;
  const depth = options.depth ?? 3;
  let consumed = 0;
  const responseDiagnostics: Diagnostic[] = [];
  const add = (entry: Entry) => {
    entries.push(entry);
    if (byteSize(result) <= entryBudget) return true;
    entries.pop();
    return false;
  };
  for (const match of page) {
    const { node, path } = match;
    const location = evidence(match);
    const before = entries.length;
    const pathFits = reusable(path);
    let fitsEmptyPage = false;
    if (
      pathFits &&
      mode !== 'structure' &&
      !documentOverview &&
      (mode === 'get' ||
        ((node.kind !== 'array' || node.items.length <= 12) &&
          (node.kind !== 'object' || node.entries.length <= 12)))
    ) {
      const entry = exactEntry(match, mode === 'get' ? entryBudget : AUTO_VALUE_BYTES);
      if (entry) {
        const bytes = byteSize(entry);
        const small =
          bytes <= AUTO_VALUE_BYTES &&
          (node.kind !== 'string' || node.value.length <= STRING_PREVIEW_LENGTH);
        if (mode === 'get' || small) {
          if (add(entry)) {
            consumed++;
            continue;
          }
          fitsEmptyPage = emptySize + bytes <= entryBudget;
        }
      }
    }
    if (pathFits && mode !== 'get') {
      for (let level = depth; level >= 0; level--) {
        const work = { remaining: MAX_SUMMARY_NODES, sampled: false, omitted: false };
        const structure = shape(node, path, level, work);
        const entry = { ...location, structure };
        if (!add(entry)) {
          fitsEmptyPage ||= emptySize + byteSize(entry) <= entryBudget;
          continue;
        }
        result.sampled ||= work.sampled;
        result.outputOmitted ||= level < depth || work.omitted || summaryOmitted(structure);
        break;
      }
      if (entries.length > before) {
        consumed++;
        continue;
      }
    }
    if (entries.length > 0 && fitsEmptyPage) break;
    result.outputOmitted = true;
    responseDiagnostics.push({
      code: pathFits ? 'result-budget' : 'path-limit',
      message: pathFits
        ? 'A selected node exceeds the response limit.'
        : 'A selected path exceeds the selector limits.',
      ...(pathFits ? { path } : {}),
      ...(match.document !== undefined ? { document: match.document } : {}),
    });
    consumed++;
  }
  result.returnedMatches = entries.length;
  if (count > offset + consumed) {
    result.nextOffset = offset + consumed;
    result.outputOmitted = true;
  }
  if (responseDiagnostics.length || diagnostics.length) {
    result.diagnostics = [];
    for (const diagnostic of [...responseDiagnostics, ...diagnostics]) {
      result.diagnostics.push(diagnostic);
      if (byteSize(result) <= options.budgetBytes) continue;
      result.diagnostics.pop();
      result.outputOmitted = true;
      if (diagnostic.path || diagnostic.selector) {
        result.diagnostics.push({ code: diagnostic.code, message: diagnostic.message });
        if (byteSize(result) <= options.budgetBytes) continue;
        result.diagnostics.pop();
      }
      break;
    }
  }
  return result;
}
