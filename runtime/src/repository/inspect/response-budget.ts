import { countCharacters } from '../../paseo-plugin/shared/token-estimation.js';

type Size = { bytes: number; characters: number };

// > Reserving ASCII metadata consumes the same amount of each budget.
export function inspectResponseBudget(
  { budgetBytes, budgetCharacters }: { budgetBytes: number; budgetCharacters?: number },
  reserve = 0,
) {
  const bytes = Math.max(0, budgetBytes - reserve);
  const characters = Math.max(0, (budgetCharacters ?? Infinity) - reserve);

  function measure(value: unknown): Size {
    const text = JSON.stringify(value);
    return {
      bytes: Buffer.byteLength(text),
      characters: budgetCharacters === undefined ? 0 : countCharacters(text),
    };
  }

  return {
    bytes,
    measure,
    accepts(value: unknown, alongside?: Size): boolean {
      const size = measure(value);
      return (
        size.bytes + (alongside?.bytes ?? 0) <= bytes &&
        size.characters + (alongside?.characters ?? 0) <= characters
      );
    },
  };
}
