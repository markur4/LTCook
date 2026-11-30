export type InspectStep =
  { kind: 'member'; key: string } | { kind: 'index'; index: number } | { kind: 'wildcard' };

export const MAX_INSPECT_SELECTORS = 16;
export const MAX_INSPECT_SELECTOR_LENGTH = 1_024;
const MAX_SEGMENTS = 64;

function invalidSelector(): never {
  throw new InspectSelectorError();
}

export class InspectSelectorError extends Error {
  readonly code = 'invalid-selector';

  constructor() {
    super('Use a root, member, array index, or child wildcard selector.');
  }
}

function unquote(source: string, position: number): { key: string; end: number } {
  const quote = source[position];
  let key = '';
  for (let index = position + 1; index < source.length; index++) {
    const character = source[index]!;
    if (character === quote) {
      if (/[\uD800-\uDFFF]/u.test(key)) invalidSelector();
      return { key, end: index + 1 };
    }
    if (character.charCodeAt(0) < 32) invalidSelector();
    if (character !== '\\') {
      key += character;
      continue;
    }
    const escaped = source[++index];
    if (escaped === quote || escaped === '\\' || escaped === '/') {
      key += escaped;
      continue;
    }
    const controls = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
    if (escaped !== undefined && Object.hasOwn(controls, escaped)) {
      key += controls[escaped as keyof typeof controls];
      continue;
    }
    if (escaped !== 'u') invalidSelector();
    const hex = source.slice(index + 1, index + 5);
    if (!/^[0-9a-f]{4}$/i.test(hex)) invalidSelector();
    key += String.fromCharCode(Number.parseInt(hex, 16));
    index += 4;
  }
  return invalidSelector();
}

/** Parse the RFC 9535 child-selector subset supported by Inspect. */
export function parseInspectSelector(source: string): InspectStep[] {
  if (!source.startsWith('$') || source.length > MAX_INSPECT_SELECTOR_LENGTH) invalidSelector();
  const steps: InspectStep[] = [];
  let position = 1;
  const whitespace = /[ \t\r\n]*/y;
  const member = /[A-Za-z_\u0080-\u{10ffff}][A-Za-z_0-9\u0080-\u{10ffff}]*/uy;
  const index = /(?:0|-?[1-9][0-9]*)/y;
  const skipWhitespace = () => {
    whitespace.lastIndex = position;
    whitespace.exec(source);
    position = whitespace.lastIndex;
  };
  while (position < source.length) {
    if (steps.length === MAX_SEGMENTS) invalidSelector();
    skipWhitespace();
    const token = source[position++];
    if (token === '.') {
      if (source[position] === '*') {
        position++;
        steps.push({ kind: 'wildcard' });
      } else {
        member.lastIndex = position;
        const name = member.exec(source)?.[0];
        if (!name || /[\uD800-\uDFFF]/u.test(name)) invalidSelector();
        position = member.lastIndex;
        steps.push({ kind: 'member', key: name });
      }
      continue;
    }
    if (token !== '[') invalidSelector();
    skipWhitespace();
    const first = source[position];
    if (first === '*') {
      position++;
      steps.push({ kind: 'wildcard' });
    } else if (first === "'" || first === '"') {
      const { key, end } = unquote(source, position);
      position = end;
      steps.push({ kind: 'member', key });
    } else {
      index.lastIndex = position;
      const value = index.exec(source)?.[0];
      if (value === undefined || !Number.isSafeInteger(Number(value))) invalidSelector();
      position = index.lastIndex;
      steps.push({ kind: 'index', index: Number(value) });
    }
    skipWhitespace();
    if (source[position++] !== ']') invalidSelector();
  }
  return steps;
}

export function inspectMemberPath(parent: string, key: string): string {
  const escaped = JSON.stringify(key).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'");
  return parent + "['" + escaped + "']";
}

export function inspectIndexPath(parent: string, index: number): string {
  return parent + '[' + index + ']';
}
