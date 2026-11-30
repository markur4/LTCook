import type { InspectNode } from './adapters.js';
import { MAX_INSPECT_NUMERIC_LENGTH, type InspectFilter, type SingularStep } from './selectors.js';

const DECIMAL = /^([+-]?)([0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;
const RADIX_INTEGER = /^([+-]?)(0[xob][0-9a-f]+)$/i;
const MAX_PROFILE_SAMPLE = 512;
const MAX_FREQUENCY_VALUE = 80;
const MAX_FREQUENCIES = 4;

type Decimal = { sign: number; digits: string; magnitude: bigint };
type Charge = (amount?: number) => boolean;

function decimal(raw: string, formatNumber: boolean): Decimal | undefined {
  if (raw.length > MAX_INSPECT_NUMERIC_LENGTH) return;
  let text = formatNumber ? raw.replaceAll('_', '') : raw;
  const radix = formatNumber ? RADIX_INTEGER.exec(text) : null;
  if (radix) {
    try {
      text = (radix[1] === '-' ? -BigInt(radix[2]!) : BigInt(radix[2]!)).toString();
    } catch {
      return;
    }
  }
  const match = DECIMAL.exec(text);
  if (!match) return;
  const whole = match[2]!;
  const fraction = match[3] ?? '';
  if (!whole && !fraction) return;
  const significant = (whole + fraction).replace(/^0+/, '');
  if (!significant) return { sign: 0, digits: '', magnitude: 0n };
  return {
    sign: match[1] === '-' ? -1 : 1,
    digits: significant.replace(/0+$/, ''),
    magnitude: BigInt(match[4] ?? 0) - BigInt(fraction.length) + BigInt(significant.length),
  };
}

function compareDecimal(left: Decimal, right: Decimal): number {
  if (left.sign !== right.sign) return left.sign - right.sign;
  if (left.magnitude !== right.magnitude)
    return (left.magnitude > right.magnitude ? 1 : -1) * left.sign;
  // > Trailing zeroes are stripped. A shorter equal prefix is always smaller.
  const comparison = left.digits < right.digits ? -1 : Number(left.digits > right.digits);
  return comparison * left.sign;
}

function binary64(value: Decimal): number {
  if (value.sign === 0) return 0;
  const sign = value.sign < 0 ? '-' : '';
  return Number(sign + value.digits + 'e' + (value.magnitude - BigInt(value.digits.length)));
}

function representableNumber(value: Decimal | undefined): number | undefined {
  if (!value) return;
  const number = binary64(value);
  if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number)))
    return;
  const roundTrip = decimal(String(number), false);
  if (roundTrip && compareDecimal(value, roundTrip) === 0) return number;
}

export class InspectAggregate {
  private count = 0;
  private numericCount = 0;
  private min = Infinity;
  private max = -Infinity;
  private sum = 0;
  private skippedNumbers = false;

  add(node: InspectNode) {
    this.count++;
    if (node.kind !== 'number') return;
    const value =
      typeof node.value === 'number' ? node.value : representableNumber(decimal(node.value, true));
    if (value === undefined) {
      this.skippedNumbers = true;
      return;
    }
    this.numericCount++;
    this.min = Math.min(this.min, value);
    this.max = Math.max(this.max, value);
    this.sum += value;
  }

  result() {
    const finiteSum = Number.isFinite(this.sum);
    return {
      count: this.count,
      numericCount: this.numericCount,
      arithmetic: 'binary64' as const,
      ...(this.numericCount ? { min: this.min, max: this.max } : {}),
      ...(this.numericCount && finiteSum
        ? { sum: this.sum, mean: this.sum / this.numericCount }
        : {}),
      ...(this.skippedNumbers || !finiteSum ? { numericIncomplete: true } : {}),
    };
  }
}

function lookupMember(node: InspectNode | undefined, step: SingularStep, charge: Charge) {
  if (!node || !charge()) return;
  if (step.kind === 'index' && node.kind === 'array')
    return node.items[step.index < 0 ? node.items.length + step.index : step.index];
  if (step.kind === 'member' && node.kind === 'object') {
    for (const entry of node.entries) {
      if (!charge()) return;
      if (entry.key === step.key) return entry.node;
    }
  }
}

export function resolveInspectField(
  node: InspectNode,
  steps: readonly SingularStep[],
  charge: Charge,
) {
  let value: InspectNode | undefined = node;
  for (const step of steps) {
    value = lookupMember(value, step, charge);
    if (!value) break;
  }
  return value;
}

export function compileInspectFilter(filter: InspectFilter, numericColumns: ReadonlySet<string>) {
  const { comparison, literal, steps } = filter;
  const right = literal.kind === 'number' ? decimal(literal.value, false) : undefined;
  const expectedCharacters = literal.kind === 'string' ? Array.from(literal.value) : [];
  const header = steps.length === 1 && steps[0]?.kind === 'member' ? steps[0].key : undefined;
  function order(node: InspectNode | undefined): number | undefined {
    if (!node) return;
    if (literal.kind === 'number') {
      const converted =
        node.kind === 'number'
          ? decimal(String(node.value), true)
          : node.kind === 'string' && header !== undefined && numericColumns.has(header)
            ? decimal(node.value, false)
            : undefined;
      if (converted && right) return compareDecimal(converted, right);
      return;
    }
    if (literal.kind === 'string' && node.kind === 'string') {
      // > Compare Unicode scalar values as required by JSONPath.
      let index = 0;
      for (const character of node.value) {
        const expected = expectedCharacters[index++];
        if (expected === undefined) return 1;
        const difference = character.codePointAt(0)! - expected.codePointAt(0)!;
        if (difference) return difference;
      }
      return index - expectedCharacters.length;
    }
    if (literal.kind === 'null' && node.kind === 'null') return 0;
    if (literal.kind === 'boolean' && node.kind === 'boolean' && node.value === literal.value)
      return 0;
  }
  return (row: InspectNode, charge: Charge): boolean => {
    const node = resolveInspectField(row, steps, charge);
    if (node?.kind === 'string' && !charge(Math.max(1, Math.ceil(node.value.length / 32))))
      return false;
    const relation = order(node);
    if (comparison === '==') return relation === 0;
    if (comparison === '!=') return relation !== 0;
    if (relation === undefined) return false;
    if (comparison === '<') return relation < 0;
    if (comparison === '<=') return relation <= 0;
    if (comparison === '>') return relation > 0;
    return relation >= 0;
  };
}

type Frequency = { type: InspectNode['kind']; value?: string | number | boolean; count: number };

class FieldStatistics {
  missing = 0;
  nulls = 0;
  empty = 0;
  private observedTypes = new Map<string, number>();
  private frequencies = new Map<string, Frequency>();
  private numeric: number[] = [];
  private skippedValues = false;
  private skippedNumbers = false;
  private variants = new Map<string, { kind: 'array' | 'object'; size: number; count: number }>();
  private variantsOmitted = false;

  constructor(private readonly infer: boolean) {}

  add(node: InspectNode | undefined) {
    if (node === undefined) {
      this.missing++;
      return;
    }
    if (node.kind === 'null') this.nulls++;
    if (node.kind === 'string' && node.value === '') this.empty++;
    if (node.kind === 'object' && node.entries.length === 0) this.empty++;
    if (node.kind === 'array' && node.items.length === 0) this.empty++;
    const numeric =
      node.kind === 'number' || (this.infer && node.kind === 'string')
        ? decimal(String(node.value), node.kind === 'number')
        : undefined;
    const asNumber = representableNumber(numeric);
    if (asNumber !== undefined) this.numeric.push(asNumber);
    else if (numeric || node.kind === 'number') this.skippedNumbers = true;
    const type =
      this.infer && node.kind === 'string' && node.value
        ? numeric
          ? numeric.magnitude >= BigInt(numeric.digits.length)
            ? 'integer'
            : 'decimal'
          : /^(?:true|false)$/i.test(node.value)
            ? 'boolean'
            : 'string'
        : node.kind;
    this.observedTypes.set(type, (this.observedTypes.get(type) ?? 0) + 1);
    if ('value' in node || node.kind === 'null') {
      const value = 'value' in node ? node.value : undefined;
      if (typeof value === 'string' && value.length > MAX_FREQUENCY_VALUE) {
        this.skippedValues = true;
        return;
      }
      const key = JSON.stringify(
        node.kind === 'number' && numeric
          ? [node.kind, numeric.sign, numeric.digits, numeric.magnitude.toString()]
          : [node.kind, value],
      );
      const previous = this.frequencies.get(key);
      if (previous) previous.count++;
      else
        this.frequencies.set(key, {
          type: node.kind,
          ...(value === undefined ? {} : { value }),
          count: 1,
        });
    } else {
      this.skippedValues = true;
      const size = node.kind === 'object' ? node.entries.length : node.items.length;
      const key = node.kind + ':' + size;
      const previous = this.variants.get(key);
      if (previous) previous.count++;
      else if (this.variants.size < MAX_FREQUENCIES)
        this.variants.set(key, { kind: node.kind, size, count: 1 });
      else this.variantsOmitted = true;
    }
  }

  result() {
    const sorted = this.numeric.sort((left, right) => left - right);
    const count = sorted.length;
    const frequencies = [...this.frequencies.values()];
    const median =
      count % 2
        ? sorted[Math.floor(count / 2)]
        : sorted[count / 2 - 1]! / 2 + sorted[count / 2]! / 2;
    const mean = sorted.reduce((sum, value) => sum + value / count, 0);
    return {
      missing: this.missing,
      nulls: this.nulls,
      empty: this.empty,
      types: Object.fromEntries(this.observedTypes),
      ...(this.skippedValues ? { distinctIncomplete: true } : { distinct: frequencies.length }),
      ...(frequencies.length
        ? {
            common: frequencies
              .sort((left, right) => right.count - left.count)
              .slice(0, MAX_FREQUENCIES),
          }
        : {}),
      ...(this.variants.size ? { variants: [...this.variants.values()] } : {}),
      ...(this.variantsOmitted ? { variantsOmitted: true } : {}),
      ...(this.skippedNumbers ? { numericIncomplete: true } : {}),
      ...(count
        ? {
            numeric: {
              count,
              arithmetic: 'binary64' as const,
              min: sorted[0],
              max: sorted[count - 1],
              ...(Number.isFinite(mean) ? { mean } : {}),
              ...(Number.isFinite(median) ? { median } : {}),
            },
          }
        : {}),
    };
  }
}

export function profileInspectNode(
  node: InspectNode,
  fields: readonly { selector: string; steps: SingularStep[] }[],
  infer: boolean,
  charge: Charge,
) {
  const rows = node.kind === 'array' ? node.items : [node];
  const stats = fields.length
    ? fields.map(({ selector, steps }) => ({ selector, steps, stats: new FieldStatistics(infer) }))
    : [{ selector: '$', steps: [], stats: new FieldStatistics(infer) }];
  let observed = 0;
  for (const row of rows.slice(0, MAX_PROFILE_SAMPLE)) {
    if (!charge()) break;
    const values = stats.map(({ steps }) => resolveInspectField(row, steps, charge));
    const size = values.reduce(
      (sum, value) => sum + (value?.kind === 'string' ? value.value.length : 0),
      0,
    );
    if (!charge(Math.max(1, Math.ceil(size / 32)))) break;
    for (const [index, field] of stats.entries()) {
      field.stats.add(values[index]);
    }
    observed++;
  }
  const sampled = observed < rows.length;
  return {
    count: rows.length,
    observed,
    sampled,
    ...(sampled ? { method: 'prefix' as const } : {}),
    fields: stats.map(({ selector, stats: field }) => ({ selector, ...field.result() })),
  };
}

export type InspectProfile = ReturnType<typeof profileInspectNode>;
