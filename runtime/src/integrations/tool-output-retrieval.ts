import { Type, type Static } from 'typebox';

export const originalOutputToolName = 'ltcook_original_tool_output';
export const originalOutputDescription =
  'Read original retained output from this agent session. Prefer a numbered range or literal search with context. Use full only when the entire available result is required.';

export const originalOutputParameters = Type.Object(
  {
    reference: Type.String({ minLength: 1, maxLength: 256 }),
    selection: Type.Union([
      Type.Object({
        mode: Type.Literal('range'),
        start: Type.Integer({ minimum: 1 }),
        end: Type.Integer({ minimum: 1 }),
      }),
      Type.Object({
        mode: Type.Literal('search'),
        literal: Type.String({ minLength: 1, maxLength: 256 }),
        context: Type.Optional(Type.Integer({ minimum: 0, maximum: 8 })),
      }),
      Type.Object({ mode: Type.Literal('full') }),
    ]),
  },
  { additionalProperties: false },
);
export type OriginalOutputRequest = Static<typeof originalOutputParameters>;
type OriginalOutputSelection = OriginalOutputRequest['selection'];

const outputBudgetBytes = 16_000;

export function boundedOutput(original: string, selection: OriginalOutputSelection) {
  const lines = original.split('\n');
  const selected = new Set<number>();
  if (selection.mode === 'search') {
    const context = selection.context ?? 2;
    for (let index = 0; index < lines.length; index++) {
      if (!lines[index]!.includes(selection.literal)) continue;
      for (
        let ordinal = Math.max(0, index - context);
        ordinal <= Math.min(lines.length - 1, index + context);
        ordinal++
      )
        selected.add(ordinal);
    }
  } else {
    const start = selection.mode === 'range' ? selection.start - 1 : 0;
    const end = selection.mode === 'range' ? Math.min(selection.end, lines.length) : lines.length;
    for (let index = start; index < end; index++) selected.add(index);
  }
  if (!selected.size) return 'No available original lines match the request.';
  let result = '';
  let count = 0;
  for (const index of selected) {
    const line = `${index + 1}: ${lines[index]}\n`;
    if (Buffer.byteLength(result) + Buffer.byteLength(line) > outputBudgetBytes - 256) break;
    result += line;
    count++;
  }
  const limit = count < selected.size ? ' Retrieval clipped by its byte limit.' : '';
  return `Original available output, ${count} of ${lines.length} retained lines returned.${limit}\n${result}`;
}
