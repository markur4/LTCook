import { visit as visitJson } from 'jsonc-parser';
import { parseTOML, ParseError as TomlError, type AST } from 'toml-eslint-parser';
import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseAllDocuments,
  visit,
  type Node as YamlNode,
} from 'yaml';

export type InspectFormat = 'json' | 'toml' | 'yaml' | 'xml' | 'csv' | 'markdown';
export type InspectSpan = { startLine: number; endLine: number };
export type InspectNode = (
  | { kind: 'object'; entries: { key: string; node: InspectNode }[] }
  | { kind: 'array'; items: InspectNode[] }
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number | string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'null' }
  | { kind: 'date' | 'time' | 'datetime'; value: string }
) & { span?: InspectSpan };

type ObjectNode = Extract<InspectNode, { kind: 'object' }>;
type Collection = Extract<InspectNode, { kind: 'array' | 'object' }>;

const MAX_DEPTH = 64;
const MAX_EXPANDED_NODES = 50_000;
const MAX_JSON_NODES = 700_000;
const MAX_YAML_ALIASES = 128;
const TOML_DUPLICATE_MESSAGE = new TomlError('dupe-keys', 0, 1, 0).message;

export class InspectParseError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function invalid() {
  return new InspectParseError('invalid-document', 'The file is not valid in the detected format.');
}

function duplicate() {
  return new InspectParseError('duplicate-key', 'An object or table contains a duplicate key.');
}

function unsupported() {
  return new InspectParseError(
    'unsupported-construct',
    'The file contains a construct that Inspect cannot represent faithfully.',
  );
}

class NodeBudget {
  constructor(private remaining = MAX_EXPANDED_NODES) {}

  take(depth: number) {
    if (depth > MAX_DEPTH || --this.remaining < 0)
      throw new InspectParseError('structure-limit', 'The document exceeds the structure limits.');
  }
}

/** Map half-open parser offsets to inclusive lines without copying source fragments. */
function sourceLines(text: string) {
  const starts = [0];
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\n' || (text[index] === '\r' && text[index + 1] !== '\n'))
      starts.push(index + 1);
  }
  function line(offset: number) {
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
      const middle = (low + high) >>> 1;
      if (starts[middle]! <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  }
  return (start: number, end: number): InspectSpan => ({
    startLine: line(start),
    endLine: line(Math.max(start, end - 1)),
  });
}

/** Preserve the source number when its JS serialization cannot reproduce it. */
function exactNumber(value: number | bigint, source: string): number | string {
  if (typeof value === 'bigint')
    return value.toString() === source && Number.isSafeInteger(Number(value))
      ? Number(value)
      : source;
  return Number.isFinite(value) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value)) &&
    !Object.is(value, -0) &&
    String(value) === source
    ? value
    : source;
}

function validateKey(key: string) {
  if (/[\uD800-\uDFFF]/u.test(key)) throw unsupported();
}

function parseJson(text: string): InspectNode {
  type Frame =
    | { node: ObjectNode; seen: Set<string>; key?: string }
    | { node: Extract<InspectNode, { kind: 'array' }> };
  const frames: Frame[] = [];
  const budget = new NodeBudget(MAX_JSON_NODES);
  let root: InspectNode | undefined;

  function append(node: InspectNode, line: number) {
    budget.take(frames.length);
    node.span = { startLine: line + 1, endLine: line + 1 };
    const parent = frames.at(-1);
    if (!parent) root = node;
    else if ('seen' in parent && parent.key !== undefined) {
      parent.node.entries.push({ key: parent.key, node });
      parent.key = undefined;
    } else if (parent.node.kind === 'array') parent.node.items.push(node);
    else throw invalid();
  }

  function end(_offset: number, _length: number, line: number) {
    const frame = frames.pop();
    if (!frame?.node.span) throw invalid();
    frame.node.span.endLine = line + 1;
  }

  // > Build the query tree directly from parser events. A separate syntax tree
  // would retain duplicate objects for every property and value.
  visitJson(
    text,
    {
      onObjectBegin(_offset, _length, line) {
        const node: ObjectNode = { kind: 'object', entries: [] };
        append(node, line);
        frames.push({ node, seen: new Set<string>() });
      },
      onObjectProperty(key) {
        const frame = frames.at(-1);
        if (!frame || !('seen' in frame)) throw invalid();
        validateKey(key);
        if (frame.seen.has(key)) throw duplicate();
        frame.seen.add(key);
        frame.key = key;
      },
      onObjectEnd: end,
      onArrayBegin(_offset, _length, line) {
        const node: Extract<InspectNode, { kind: 'array' }> = { kind: 'array', items: [] };
        append(node, line);
        frames.push({ node });
      },
      onArrayEnd: end,
      onLiteralValue(value: unknown, offset, length, line) {
        if (value === null) append({ kind: 'null' }, line);
        else if (typeof value === 'string') append({ kind: 'string', value }, line);
        else if (typeof value === 'boolean') append({ kind: 'boolean', value }, line);
        else if (typeof value === 'number')
          append(
            { kind: 'number', value: exactNumber(value, text.slice(offset, offset + length)) },
            line,
          );
        else throw invalid();
      },
      onError() {
        throw invalid();
      },
    },
    { disallowComments: true },
  );
  if (!root || frames.length) throw invalid();
  return root;
}

function parseToml(text: string, budget: NodeBudget): InspectNode {
  const lines = sourceLines(text);
  let top: AST.TOMLTopLevelTable;
  try {
    [top] = parseTOML(text, { tomlVersion: '1.0' }).body;
  } catch (error) {
    if (error instanceof TomlError && error.message === TOML_DUPLICATE_MESSAGE) throw duplicate();
    throw error;
  }

  const members = new WeakMap<ObjectNode, Map<string, InspectNode>>();
  function get(node: Collection, key: string | number): InspectNode | undefined {
    if (node.kind === 'array' && typeof key === 'number') return node.items[key];
    if (node.kind === 'object' && typeof key === 'string') return members.get(node)?.get(key);
    throw invalid();
  }
  function add(node: Collection, key: string | number, item: InspectNode) {
    if (node.kind === 'array' && key === node.items.length) {
      node.items.push(item);
      return;
    }
    if (node.kind === 'object' && typeof key === 'string') {
      let entries = members.get(node);
      if (!entries) members.set(node, (entries = new Map()));
      entries.set(key, item);
      node.entries.push({ key, node: item });
      return;
    }
    throw invalid();
  }

  // > resolvedKey includes the array indices that the TOML parser resolved from table declarations.
  function tableAt(root: ObjectNode, path: readonly (string | number)[], depth: number) {
    let current: Collection = root;
    for (const [index, key] of path.entries()) {
      let child = get(current, key);
      if (!child) {
        budget.take(depth + index + 1);
        child =
          typeof path[index + 1] === 'number'
            ? { kind: 'array', items: [] }
            : { kind: 'object', entries: [] };
        add(current, key, child);
      }
      if (child.kind !== 'object' && child.kind !== 'array') throw duplicate();
      current = child;
    }
    if (current.kind !== 'object') throw invalid();
    return current;
  }

  function addPair(parent: ObjectNode, pair: AST.TOMLKeyValue, depth: number) {
    const keys = pair.key.keys.map((key) => (key.type === 'TOMLBare' ? key.name : key.value));
    const key = keys.pop();
    if (key === undefined) throw invalid();
    validateKey(key);
    for (const segment of keys) validateKey(segment);
    const table = tableAt(parent, keys, depth);
    if (get(table, key)) throw duplicate();
    add(table, key, convert(pair.value, depth + keys.length + 1));
  }

  function convert(node: AST.TOMLContentNode, depth: number): InspectNode {
    budget.take(depth);
    const span = lines(...node.range);
    if (node.type === 'TOMLArray')
      return { kind: 'array', items: node.elements.map((item) => convert(item, depth + 1)), span };
    if (node.type === 'TOMLInlineTable') {
      const object: ObjectNode = { kind: 'object', entries: [], span };
      for (const pair of node.body) addPair(object, pair, depth);
      return object;
    }
    switch (node.kind) {
      case 'string':
        return { kind: 'string', value: node.value, span };
      case 'boolean':
        return { kind: 'boolean', value: node.value, span };
      case 'integer':
        return { kind: 'number', value: exactNumber(node.bigint, text.slice(...node.range)), span };
      case 'float':
        return { kind: 'number', value: exactNumber(node.value, text.slice(...node.range)), span };
      case 'local-date':
        return { kind: 'date', value: node.datetime, span };
      case 'local-time':
        return { kind: 'time', value: node.datetime, span };
      default:
        return { kind: 'datetime', value: node.datetime, span };
    }
  }

  budget.take(0);
  const root: ObjectNode = { kind: 'object', entries: [], span: lines(...top.range) };
  for (const node of top.body) {
    if (node.type === 'TOMLKeyValue') {
      addPair(root, node, 0);
    } else {
      for (const key of node.resolvedKey) if (typeof key === 'string') validateKey(key);
      const table = tableAt(root, node.resolvedKey, 0);
      // > A declared table may be populated by an earlier child declaration, so cite its header.
      table.span = lines(...node.key.range);
      for (const pair of node.body) addPair(table, pair, node.resolvedKey.length);
    }
  }
  return root;
}

const yamlTags = new Set(
  ['str', 'null', 'bool', 'int', 'float', 'map', 'seq'].map((tag) => 'tag:yaml.org,2002:' + tag),
);

function parseYaml(text: string, budget: NodeBudget): InspectNode[] {
  const lines = sourceLines(text);
  const documents = parseAllDocuments(text, {
    schema: 'core',
    version: '1.2',
    merge: false,
    intAsBigInt: true,
    prettyErrors: false,
  });
  let aliasCount = 0;
  return documents.map((document) => {
    if (document.errors.some(({ code }) => code === 'DUPLICATE_KEY')) throw duplicate();
    if (document.errors.length) throw invalid();
    if (document.warnings.length || document.directives.yaml.version !== '1.2') throw unsupported();

    const anchors = new Map<string, YamlNode>();
    const aliases = new WeakMap<YamlNode, YamlNode>();
    visit(document, {
      Node(_key, node, parents) {
        if (parents.length > MAX_DEPTH * 2 + 1)
          throw new InspectParseError(
            'structure-limit',
            'The document exceeds the structure limits.',
          );
        if (isAlias(node)) {
          const target = anchors.get(node.source);
          if (!target) throw unsupported();
          aliases.set(node, target);
        } else if (node.anchor) {
          anchors.set(node.anchor, node);
        }
      },
    });

    const active = new Set<YamlNode>();
    function convert(value: unknown, depth: number): InspectNode {
      budget.take(depth);
      if (value === null) return { kind: 'null' };
      if (!isNode(value) || (value.tag && !yamlTags.has(value.tag))) throw unsupported();
      const span = value.range ? lines(value.range[0], value.range[1]) : undefined;
      if (isAlias(value)) {
        if (++aliasCount > MAX_YAML_ALIASES)
          throw new InspectParseError('alias-limit', 'The document exceeds the YAML alias limit.');
        const target = aliases.get(value);
        if (!target || active.has(target))
          throw new InspectParseError('cyclic-alias', 'A YAML alias refers to an enclosing node.');
        active.add(target);
        const result = convert(target, depth);
        active.delete(target);
        return span ? { ...result, span } : result;
      }
      if (isMap(value)) {
        const seen = new Set<string>();
        const entries = value.items.map(({ key, value: member }) => {
          if (
            !isScalar(key) ||
            typeof key.value !== 'string' ||
            (key.tag && !yamlTags.has(key.tag))
          )
            throw unsupported();
          validateKey(key.value);
          if (seen.has(key.value)) throw duplicate();
          seen.add(key.value);
          return { key: key.value, node: convert(member, depth + 1) };
        });
        return { kind: 'object', entries, ...(span && { span }) };
      }
      if (isSeq(value)) {
        const items = value.items.map((item) => convert(item, depth + 1));
        return { kind: 'array', items, ...(span && { span }) };
      }
      if (!isScalar(value)) throw unsupported();
      const result = value.value;
      const evidence = span ? { span } : {};
      if (result === null) return { kind: 'null', ...evidence };
      if (typeof result === 'string') return { kind: 'string', value: result, ...evidence };
      if (typeof result === 'boolean') return { kind: 'boolean', value: result, ...evidence };
      if ((typeof result === 'number' || typeof result === 'bigint') && value.source !== undefined)
        return { kind: 'number', value: exactNumber(result, value.source), ...evidence };
      throw unsupported();
    }
    return convert(document.contents, 0);
  });
}

export function parseInspectDocuments(
  text: string,
  format: Exclude<InspectFormat, 'xml' | 'csv' | 'markdown'>,
): InspectNode[] {
  const budget = new NodeBudget();
  try {
    switch (format) {
      case 'json':
        return [parseJson(text)];
      case 'toml':
        return [parseToml(text, budget)];
      case 'yaml':
        return parseYaml(text, budget);
    }
  } catch (error) {
    if (error instanceof InspectParseError) throw error;
    if (error instanceof RangeError)
      throw new InspectParseError('structure-limit', 'The document exceeds the structure limits.');
    throw invalid();
  }
}
