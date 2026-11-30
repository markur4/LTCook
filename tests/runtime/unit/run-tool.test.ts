import { expect, test } from 'bun:test';
import { createRunTool, validRunInput } from '../../../runtime/src/tools/run.js';

const run = 'run-00000000-0000-4000-8000-000000000001';

test('Run defaults to direct execution and rejects mixed action arguments', async () => {
  expect(validRunInput({ task: 'lint', args: ['--check'] })).toBe(true);
  expect(validRunInput({ argv: ['node', ''] })).toBe(true);
  expect(validRunInput({ argv: ['node'], task: 'lint' })).toBe(false);
  expect(validRunInput({ argv: ['node'], args: [] })).toBe(false);
  expect(validRunInput({ argv: ['node', 'before\0after'] })).toBe(false);
  expect(validRunInput({ argv: [' '] })).toBe(false);
  expect(validRunInput({ action: 'list', run })).toBe(false);
  expect(validRunInput({ action: 'cancel' })).toBe(false);
  expect(validRunInput({ action: 'status', run })).toBe(true);

  const tool = createRunTool(async (request) => {
    expect(request).toEqual({ action: 'exec', task: 'lint' });
    return { status: 'running', run };
  });
  expect(
    await tool.invoke(
      { task: 'lint' },
      {
        agentId: 'native',
        workspaceRoot: '/checkout',
        workspaceFileAccess: false,
        signal: new AbortController().signal,
      },
    ),
  ).toEqual({ status: 'running', run });
});

test('Run validates wait and bounded log queries independently', () => {
  expect(validRunInput({ action: 'wait', run, timeout: 1 })).toBe(true);
  expect(validRunInput({ action: 'wait', run, timeout: 0 })).toBe(false);
  expect(validRunInput({ action: 'wait', run, background: true })).toBe(false);
  expect(validRunInput({ action: 'logs', run, pattern: 'failed', context: 5 })).toBe(true);
  expect(validRunInput({ action: 'logs', run, context: 5 })).toBe(false);
  expect(validRunInput({ action: 'logs', run, head: 5, tail: 5 })).toBe(false);
  expect(validRunInput({ action: 'logs', run, tail: 5, startLine: 10 })).toBe(false);
  expect(validRunInput({ action: 'logs', run, startLine: 10, endLine: 3 })).toBe(false);
  expect(validRunInput({ action: 'logs', run, limit: 101 })).toBe(false);
});
