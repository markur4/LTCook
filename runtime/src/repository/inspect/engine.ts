import type { InspectFormat, InspectNode, InspectSpan } from './adapters.js';
import {
  compileInspectFilter,
  InspectAggregate,
  profileInspectNode,
  resolveInspectField,
  type InspectProfile,
} from './advanced.js';
import { inspectResponseBudget } from './response-budget.js';
import {
  inspectIndexPath,
  inspectMemberPath,
  InspectSelectorError,
  MAX_INSPECT_SELECTOR_LENGTH,
  MAX_INSPECT_SELECTORS,
  parseInspectField,
  parseInspectSelector,
  type InspectFilter,
  type InspectStep,
  type SingularStep,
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
  mode?: 'auto' | 'structure' | 'get' | 'select' | 'find' | 'profile' | 'aggregate';
  fields?: string[];
  match?: string;
  numericColumns?: string[];
  paths?: string[];
  document?: number;
  lines?: { start: number; end: number };
  depth?: number;
  limit?: number;
  budgetBytes: number;
  budgetCharacters?: number;
  offset?: number;
}

type ValueType = 'number' | 'date' | 'time' | 'datetime';
type ValueAnnotation = { path: string; type: ValueType };
type Evidence = { path: string; document?: number; selector?: string; span?: InspectSpan };
type ExactEntry = Evidence & { value: unknown; types?: ValueAnnotation[] };
type Entry =
  | ExactEntry
  | { heading: string; level: number; span: InspectSpan }
  | (Evidence &
      (
        | { structure: Structure }
        | { row: unknown[]; missing?: number[]; types?: ValueAnnotation[] }
        | { profile: InspectProfile }
        | { aggregate: ReturnType<InspectAggregate['result']> }
      ));
type Projection = { selector: string; steps: SingularStep[] };
type FilterTest = ReturnType<typeof compileInspectFilter>;

interface Structure {
  kind: InspectNode['kind'];
  count?: number;
  length?: number;
  preview?: string;
  omitted?: boolean;
  observed?: number;
  fields?: Field[];
  variants?: { occurrences: number; example: string; structure: Structure }[];
  collection?: {
    selector: string;
    count: number;
    observed: number;
    selectors: string[];
  };
  largeStrings?: { selector: string; length: number }[];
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
  columns?: string[];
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

function take(work: Work, amount = 1): boolean {
  if (work.complete && work.remaining >= amount) {
    work.remaining -= amount;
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
  filters: ReadonlyMap<InspectFilter, FilterTest>,
  match: (node: InspectNode, path: string, key?: string) => void,
  key?: string,
): void {
  if (!take(work)) return;
  const step = steps[position];
  if (!step) {
    match(node, path, key);
    return;
  }
  const next = position + 1;
  if (step.kind === 'filter') {
    const test = filters.get(step)!;
    const visit = (child: InspectNode, childPath: string, key?: string) => {
      if (take(work) && test(child, (amount) => take(work, amount)) && work.complete)
        walk(child, childPath, steps, next, work, filters, match, key);
    };
    if (node.kind === 'array') {
      for (const [index, child] of node.items.entries()) {
        visit(child, boundedIndex(path, index));
        if (!work.complete) break;
      }
    } else if (node.kind === 'object') {
      for (const { key, node: child } of node.entries) {
        visit(child, boundedMember(path, key), key);
        if (!work.complete) break;
      }
    }
    return;
  }
  if (node.kind === 'object' && (step.kind === 'member' || step.kind === 'wildcard')) {
    for (const { key, node: child } of node.entries) {
      if (!take(work)) break;
      if (step.kind === 'member' && key !== step.key) continue;
      walk(child, boundedMember(path, key), steps, next, work, filters, match, key);
      if (step.kind === 'member' || !work.complete) break;
    }
  } else if (node.kind === 'array' && step.kind === 'index') {
    const index = step.index < 0 ? node.items.length + step.index : step.index;
    const child = node.items[index];
    if (child) walk(child, boundedIndex(path, index), steps, next, work, filters, match);
  } else if (node.kind === 'array' && step.kind === 'wildcard') {
    for (const [index, child] of node.items.entries()) {
      walk(child, boundedIndex(path, index), steps, next, work, filters, match);
      if (!work.complete) break;
    }
  }
}

function exactEntry(match: Match, budget: number): ExactEntry | undefined {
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

// > Keep the main collection navigable even when the response cannot fit
// the enclosing shape at enough depth to expose its nested fields.
function jsonNavigation(node: InspectNode, path: string) {
  if (node.kind !== 'object') return;
  let main: { key: string; node: Extract<InspectNode, { kind: 'array' }> } | undefined;
  for (const { key, node: child } of node.entries) {
    if (
      child.kind === 'array' &&
      child.items.length > (main?.node.items.length ?? MAX_OBSERVED_ITEMS) &&
      child.items.slice(0, 4).some((item) => item.kind === 'object')
    )
      main = { key, node: child };
  }
  if (!main) return;

  const selector = boundedMember(path, main.key) + '[*]';
  if (!reusable(selector)) return;
  const observed = Math.min(main.node.items.length, 4);
  const selectors = new Set<string>();
  const largeStrings: NonNullable<Structure['largeStrings']> = [];
  let work = 256;

  function collectSelectors(
    array: Extract<InspectNode, { kind: 'array' }>,
    parent: string,
    depth: number,
  ) {
    for (const row of array.items.slice(0, 4)) {
      if (row.kind !== 'object') continue;
      for (const { key, node: child } of row.entries) {
        if (--work < 0 || selectors.size >= 16) return;
        const field = boundedMember(parent, key);
        if (!reusable(field)) continue;
        if (child.kind === 'array' && depth > 0) {
          const members = field + '[*]';
          if (!reusable(members)) continue;
          selectors.add(members);
          collectSelectors(child, members, depth - 1);
        } else if (child.kind !== 'object') selectors.add(field);
      }
    }
  }

  function collectStrings(value: InspectNode, selector: string, depth: number) {
    if (--work < 0 || !selector) return;
    if (value.kind === 'string' && value.value.length > STRING_PREVIEW_LENGTH) {
      if (!reusable(selector)) return;
      largeStrings.push({ selector, length: value.value.length });
      largeStrings.sort((left, right) => right.length - left.length);
      if (largeStrings.length > 3) largeStrings.pop();
    } else if (value.kind === 'object' && depth > 0) {
      for (const { key, node: child } of value.entries) {
        collectStrings(child, boundedMember(selector, key), depth - 1);
        if (work < 0) break;
      }
    } else if (value.kind === 'array' && depth > 0 && value.items[0]) {
      collectStrings(value.items[0], boundedIndex(selector, 0), depth - 1);
    }
  }

  collectSelectors(main.node, selector, 2);
  work = 256;
  collectStrings(node, path, 4);
  return {
    collection: { selector, count: main.node.items.length, observed, selectors: [...selectors] },
    ...(largeStrings.length ? { largeStrings } : {}),
  };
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

function findWithin(
  node: InspectNode,
  path: string,
  key: string | undefined,
  match: string,
  work: Work,
  report: (node: InspectNode, path: string) => void,
): void {
  if (!take(work)) return;
  const value = 'value' in node ? String(node.value) : node.kind === 'null' ? 'null' : '';
  if (!take(work, Math.ceil((value.length + path.length + (key?.length ?? 0)) / 32))) return;
  if (
    key?.toLowerCase().includes(match) ||
    path.toLowerCase().includes(match) ||
    value.toLowerCase().includes(match)
  )
    report(node, path);
  if (node.kind === 'object') {
    for (const { key: childKey, node: child } of node.entries) {
      findWithin(child, boundedMember(path, childKey), childKey, match, work, report);
      if (!work.complete) break;
    }
  } else if (node.kind === 'array') {
    for (const [index, child] of node.items.entries()) {
      findWithin(child, boundedIndex(path, index), undefined, match, work, report);
      if (!work.complete) break;
    }
  }
}

function projectedEntry(
  match: Match,
  fields: readonly Projection[],
  budget: number,
  work: Work,
): Entry | undefined {
  const row: unknown[] = [];
  const missing: number[] = [];
  const types: ValueAnnotation[] = [];
  let remaining = budget;
  for (const { steps } of fields) {
    const node = resolveInspectField(match.node, steps, (amount) => take(work, amount));
    if (!work.complete) return;
    if (!node) {
      missing.push(row.length);
      row.push(null);
      continue;
    }
    const path = steps.reduce((parent, step) => {
      if (step.kind === 'member') return boundedMember(parent, step.key);
      // > The projection may use negative indices. Its source evidence is the enclosing row.
      return parent + '[' + step.index + ']';
    }, '$');
    const entry = exactEntry({ ...match, node, path, selector: path }, remaining);
    if (!entry) return;
    row.push(entry.value);
    if (entry.types) types.push(...entry.types);
    remaining -= byteSize(entry);
    if (remaining < 0) return;
  }
  return {
    ...evidence(match),
    row,
    ...(missing.length ? { missing } : {}),
    ...(types.length ? { types } : {}),
  };
}

function childMember(node: InspectNode, key: string): InspectNode | undefined {
  return node.kind === 'object' ? node.entries.find((entry) => entry.key === key)?.node : undefined;
}

function csvProfileFields(root: InspectNode): Projection[] {
  const columns = childMember(root, 'columns');
  if (columns?.kind !== 'array') return [];
  return columns.items.flatMap((column) => {
    if (column.kind !== 'string') return [];
    const selector = boundedMember('$', column.value);
    return reusable(selector)
      ? [{ selector, steps: [{ kind: 'member' as const, key: column.value }] }]
      : [];
  });
}

function collectMatches(
  documents: InspectNode[],
  options: InspectOptions,
  diagnostics: Diagnostic[],
) {
  const mode = options.mode ?? 'auto';
  const defaultPath =
    mode === 'select'
      ? options.format === 'csv'
        ? '$.rows[*]'
        : '$[*]'
      : mode === 'profile' && options.format === 'csv'
        ? '$.rows'
        : '$';
  if (mode === 'aggregate' && options.paths === undefined)
    throw new InspectQueryError(
      'paths-required',
      'Provide a selector for the values to aggregate.',
    );
  const paths = options.paths ?? [defaultPath];
  const needle = options.match?.toLowerCase();
  if (paths.length === 0 || paths.length > MAX_INSPECT_SELECTORS)
    throw new InspectQueryError('selector-count', 'Supply between one and sixteen selectors.');
  const queries = paths.map((selector) => ({
    selector,
    steps: parseInspectSelector(selector, mode === 'select' || mode === 'aggregate'),
    aggregate: mode === 'aggregate' ? new InspectAggregate() : undefined,
  }));
  const numericColumns = new Set(options.numericColumns);
  const filters = new Map<InspectFilter, FilterTest>();
  for (const { steps } of queries) {
    for (const step of steps) {
      if (step.kind === 'filter') filters.set(step, compileInspectFilter(step, numericColumns));
    }
  }
  if (options.format !== 'yaml' && options.document !== undefined)
    throw new InspectQueryError(
      'document-format',
      'Document selection is only available for YAML.',
    );
  if (
    options.format === 'yaml' &&
    documents.length > 1 &&
    options.document === undefined &&
    (options.paths !== undefined || ['get', 'select', 'find', 'profile'].includes(mode))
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
    for (const { selector, steps, aggregate } of queries) {
      let matchedScope = false;
      const report = (node: InspectNode, path: string) => {
        if (aggregate) aggregate.add(node);
        else if (count >= offset && page.length < limit)
          page.push({ node, path, selector, document });
        count++;
      };
      walk(root, '$', steps, 0, work, filters, (node, path, key) => {
        matchedScope = true;
        if (needle !== undefined) findWithin(node, path, key, needle, work, report);
        else report(node, path);
      });
      if (!work.complete) break;
      if (!matchedScope && !steps.some(({ kind }) => kind === 'wildcard' || kind === 'filter')) {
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
  const aggregates =
    mode === 'aggregate' && work.complete
      ? queries.map(({ selector, aggregate }) => ({
          path: selector,
          ...(options.format === 'yaml' ? { document: options.document ?? 0 } : {}),
          aggregate: aggregate!.result(),
        }))
      : [];
  return { page, count, offset, complete: work.complete, aggregates };
}

/** Project a bounded, plain JSON response from the parsed snapshot. */
export function inspectDocuments(documents: InspectNode[], options: InspectOptions): InspectResult {
  const mode = options.mode ?? 'auto';
  if (mode === 'find' && !options.match)
    throw new InspectQueryError('match-required', 'Provide a nonempty literal match for find.');
  if (options.match !== undefined && mode !== 'find')
    throw new InspectQueryError('match-mode', 'Match is only available in find mode.');
  if (options.fields !== undefined && mode !== 'profile' && mode !== 'select')
    throw new InspectQueryError(
      'fields-mode',
      'Fields are only available in select or profile mode.',
    );
  if (options.numericColumns !== undefined && (mode !== 'select' || options.format !== 'csv'))
    throw new InspectQueryError(
      'numeric-columns-mode',
      'Numeric columns are only available for CSV select.',
    );
  if ((options.fields?.length ?? 0) > MAX_INSPECT_SELECTORS || (options.match?.length ?? 0) > 1_024)
    throw new InspectQueryError('advanced-query-limit', 'The field or match limit was exceeded.');
  const fields = (options.fields ?? []).map((selector) => ({
    selector,
    steps: parseInspectField(selector),
  }));
  const csv = options.format === 'csv' ? documents[0] : undefined;
  const csvColumns = csv ? csvProfileFields(csv) : [];
  if (
    options.numericColumns?.some(
      (column) =>
        !csvColumns.some(({ steps: [step] }) => step?.kind === 'member' && step.key === column),
    )
  )
    throw new InspectQueryError(
      'numeric-column-missing',
      'A requested CSV numeric column does not exist.',
    );
  const diagnostics: Diagnostic[] = [];
  const { page, count, offset, complete, aggregates } = collectMatches(
    documents,
    options,
    diagnostics,
  );
  const entries: Entry[] = [];
  const result: InspectResult = {
    file: options.file,
    format: options.format,
    entries,
    queryComplete: complete,
    outputOmitted: mode === 'aggregate' && !complete,
    sampled: false,
    returnedMatches: 0,
    ...(complete ? { totalMatches: count } : {}),
    ...(mode === 'select' && fields.length
      ? { columns: fields.map(({ selector }) => selector) }
      : {}),
    ...(options.format === 'yaml' ? { documentCount: documents.length } : {}),
  };
  // > Reserve room for a compact diagnostic and page position.
  const responseBudget = inspectResponseBudget(options);
  const entryBudget = inspectResponseBudget(options, 160);
  const emptySize = entryBudget.measure(result);
  const documentOverview =
    options.format === 'yaml' && options.document === undefined && documents.length > 1;
  const depth = options.depth ?? 3;
  let consumed = 0;
  const responseDiagnostics: Diagnostic[] = [];
  const projectionWork = { remaining: MAX_QUERY_OPERATIONS, complete: true };
  const profileWork = { remaining: MAX_QUERY_OPERATIONS, complete: true };
  const add = (entry: Entry) => {
    entries.push(entry);
    if (entryBudget.accepts(result)) return true;
    entries.pop();
    return false;
  };
  for (const aggregate of aggregates) {
    if (!add(aggregate)) {
      result.outputOmitted = true;
      break;
    }
  }
  for (const match of page) {
    const { node, path } = match;
    const location = evidence(match);
    const before = entries.length;
    const pathFits = reusable(path);
    let fitsEmptyPage = false;
    const csvOverview = options.format === 'csv' && mode === 'auto' && options.paths === undefined;
    if (pathFits && (mode === 'profile' || csvOverview)) {
      const rows = csvOverview ? (childMember(node, 'rows') ?? node) : node;
      const defaultCsvProfile = csv !== undefined && options.paths === undefined && !fields.length;
      const candidates = csvOverview || defaultCsvProfile ? csvColumns : fields;
      const profile = profileInspectNode(
        rows,
        candidates.slice(0, MAX_FIELDS),
        options.format === 'csv',
        (amount) => take(profileWork, amount),
      );
      const profilePath = csvOverview ? boundedMember(path, 'rows') : path;
      const fieldBase = rows.kind === 'array' ? profilePath + '[*]' : profilePath;
      const profiledFields = profile.fields.map((field) => {
        const fieldPath = fieldBase + field.selector.slice(1);
        return { ...field, ...(reusable(fieldPath) ? { path: fieldPath } : {}) };
      });
      for (let size = profiledFields.length; size >= 0; size--) {
        const subset = { ...profile, fields: profiledFields.slice(0, size) };
        const entry = { ...location, path: profilePath, profile: subset };
        if (add(entry)) {
          result.sampled ||= profile.sampled;
          result.outputOmitted ||= size < profile.fields.length || candidates.length > MAX_FIELDS;
          break;
        }
        fitsEmptyPage ||= entryBudget.accepts(entry, emptySize);
      }
    } else if (pathFits && mode === 'select' && fields.length) {
      const entry = projectedEntry(match, fields, entryBudget.bytes, projectionWork);
      if (!projectionWork.complete) {
        if (consumed === 0) consumed++;
        break;
      }
      if (entry && !add(entry)) fitsEmptyPage = entryBudget.accepts(entry, emptySize);
    } else if (
      pathFits &&
      mode !== 'structure' &&
      !documentOverview &&
      (mode === 'get' ||
        mode === 'select' ||
        ((node.kind !== 'array' || node.items.length <= 12) &&
          (node.kind !== 'object' || node.entries.length <= 12)))
    ) {
      const entry = exactEntry(
        match,
        mode === 'get' || mode === 'select' ? entryBudget.bytes : AUTO_VALUE_BYTES,
      );
      if (entry) {
        const bytes = byteSize(entry);
        const small =
          bytes <= AUTO_VALUE_BYTES &&
          (node.kind !== 'string' || node.value.length <= STRING_PREVIEW_LENGTH);
        if (mode === 'get' || mode === 'select' || small) {
          if (add(entry)) {
            consumed++;
            continue;
          }
          fitsEmptyPage = entryBudget.accepts(entry, emptySize);
        }
      }
    }
    if (entries.length > before) {
      consumed++;
      continue;
    }
    if (pathFits && !csvOverview && (mode === 'auto' || mode === 'structure' || mode === 'find')) {
      const navigation =
        mode === 'auto' && options.format === 'json' && options.paths === undefined
          ? jsonNavigation(node, path)
          : undefined;
      for (let level = depth; level >= 0; level--) {
        const work = { remaining: MAX_SUMMARY_NODES, sampled: false, omitted: false };
        const shapeResult = shape(node, path, level, work);
        const structure = navigation ? { ...shapeResult, ...navigation } : shapeResult;
        const entry = { ...location, structure };
        if (!add(entry)) {
          fitsEmptyPage ||= entryBudget.accepts(entry, emptySize);
          if (level !== 0 || !navigation || !add({ ...location, structure: shapeResult })) continue;
          result.outputOmitted = true;
        }
        result.sampled ||= work.sampled || navigation !== undefined;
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
  if (!projectionWork.complete) {
    result.queryComplete = false;
    result.outputOmitted = true;
    responseDiagnostics.push({
      code: 'query-limit',
      message: 'The projection work limit was reached.',
    });
  }
  result.returnedMatches = entries.length;
  if (mode !== 'aggregate' && count > offset + consumed) {
    result.nextOffset = offset + consumed;
    result.outputOmitted = true;
  }
  if (responseDiagnostics.length || diagnostics.length) {
    result.diagnostics = [];
    for (const diagnostic of [...responseDiagnostics, ...diagnostics]) {
      result.diagnostics.push(diagnostic);
      if (responseBudget.accepts(result)) continue;
      result.diagnostics.pop();
      result.outputOmitted = true;
      if (diagnostic.path || diagnostic.selector) {
        result.diagnostics.push({ code: diagnostic.code, message: diagnostic.message });
        if (responseBudget.accepts(result)) continue;
        result.diagnostics.pop();
      }
      break;
    }
  }
  return result;
}
