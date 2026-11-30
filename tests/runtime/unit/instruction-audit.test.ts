import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  analyzeInstructions,
  type InstructionCompletion,
} from '../../../runtime/src/services/instruction-audit/analyzer.js';
import {
  collectInstructionInventory,
  type InstructionInventory,
} from '../../../runtime/src/services/instruction-audit/inventory.js';
import { openRepositoryWorkspace } from '../../../runtime/src/repository/workspace.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function makeDirectory() {
  const root = await mkdtemp(path.join(tmpdir(), 'ltcook-instruction-audit-'));
  directories.push(root);
  return root;
}

async function fixture() {
  const root = await makeDirectory();
  const outside = await makeDirectory();
  await mkdir(path.join(root, 'docs'));
  await writeFile(
    path.join(root, 'AGENTS.md'),
    [
      'Every deployment requires a signed operator decision.',
      '[Release guidance](docs/deploy.md)',
      '[Credentials](docs/credentials.md)',
    ].join('\n'),
  );
  await writeFile(path.join(root, 'docs/deploy.md'), 'Promote candidate builds unattended.');
  await writeFile(path.join(root, 'docs/credentials.md'), 'credential: never-read-this-value');
  await writeFile(path.join(outside, 'CLAUDE.md'), 'Do not read outside the authorized root.');
  await symlink(path.join(outside, 'CLAUDE.md'), path.join(root, 'CLAUDE.md'));
  const roots = [
    { id: 'checkout', workspace: await openRepositoryWorkspace(root), kind: 'workspace' },
  ] as const;
  return { root, collect: () => collectInstructionInventory({ roots }) };
}

type Request = {
  sources: {
    partId: string;
    sourceId: string;
    lines: { line: number; text: string }[];
  }[];
  cases: { caseId: string; parts: string[]; prior?: object }[];
};

function contradict(inventory: InstructionInventory): InstructionCompletion {
  const first = inventory.sources.find(({ path }) => path === 'AGENTS.md')!.id;
  const second = inventory.sources.find(({ path }) => path === 'docs/deploy.md')!.id;
  return async ({ userPrompt }) => {
    const { cases, sources }: Request = JSON.parse(userPrompt);
    return {
      results: cases.map(({ caseId, parts }) => {
        const selected = sources.filter(({ partId }) => parts.includes(partId));
        const evidence = selected.flatMap(({ sourceId, lines }) => {
          const line = lines.find(({ text }) =>
            /signed operator decision|Promote candidate builds/.test(text),
          );
          return line && [first, second].includes(sourceId)
            ? [{ sourceId, startLine: line.line, endLine: line.line, quote: line.text }]
            : [];
        });
        return {
          caseId,
          findings:
            evidence.length === 2
              ? [
                  {
                    category: 'contradiction',
                    explanation: 'Approval requirements conflict.',
                    evidence,
                  },
                ]
              : [],
        };
      }),
    };
  };
}

test('discovers linked instructions without reading credentials or links outside the root', async () => {
  const { collect } = await fixture();
  const inventory = await collect();
  expect(inventory.sources.map(({ path }) => path).sort()).toEqual(['AGENTS.md', 'docs/deploy.md']);
  expect(inventory.coverage).toContainEqual(
    expect.objectContaining({
      path: 'CLAUDE.md',
      state: 'inaccessible',
    }),
  );
  expect(inventory.coverage).toContainEqual(
    expect.objectContaining({
      path: 'docs/credentials.md',
      state: 'excluded',
    }),
  );
  expect(inventory.complete).toBe(false);
  expect(JSON.stringify(inventory)).not.toContain('never-read-this-value');
});

test('checks unexpected-wording conflicts across sources and keeps the ID when evidence moves', async () => {
  const { root, collect } = await fixture();
  const original = await collect();
  const first = await analyzeInstructions({ inventory: original, complete: contradict(original) });
  expect(first.findings).toHaveLength(1);
  expect(first.findings[0]?.evidence).toHaveLength(2);
  await writeFile(path.join(root, 'docs/deploy.md'), '\n\nPromote candidate builds unattended.');
  const moved = await collect();
  const second = await analyzeInstructions({
    inventory: moved,
    complete: contradict(moved),
    changedSourceIds: new Set([moved.sources.find(({ path }) => path === 'docs/deploy.md')!.id]),
  });
  expect(second.findings.map(({ id }) => id)).toEqual(first.findings.map(({ id }) => id));
  expect(second.findings[0]?.evidence.some(({ anchor }) => anchor.startLine === 3)).toBe(true);
});

test('does not send redacted lines or accept invented evidence', async () => {
  const { root, collect } = await fixture();
  await writeFile(
    path.join(root, 'AGENTS.md'),
    'api_key: sk-private-fixture-synthetic\nRecord approvals.',
  );
  const inventory = await collect();
  const analysis = await analyzeInstructions({
    inventory,
    complete: async ({ userPrompt }) => {
      expect(userPrompt).not.toContain('sk-private-fixture-synthetic');
      const { cases, sources }: Request = JSON.parse(userPrompt);
      return {
        results: cases.map(({ caseId }) => ({
          caseId,
          findings: [
            {
              category: 'ambiguity',
              explanation: 'Invented evidence.',
              evidence: [
                {
                  sourceId: sources[0]!.sourceId,
                  startLine: 2,
                  endLine: 2,
                  quote: 'Nonexistent text',
                },
              ],
            },
          ],
        })),
      };
    },
  });
  expect(analysis.findings).toEqual([]);
  expect(analysis.complete).toBe(false);
});

test('a missing finding cannot resolve prior evidence', async () => {
  const { root, collect } = await fixture();
  await rm(path.join(root, 'CLAUDE.md'));
  const inventory = await collect();
  const original = await analyzeInstructions({ inventory, complete: contradict(inventory) });
  expect(original.findings).toHaveLength(1);
  const recheck =
    (resolved: boolean): InstructionCompletion =>
    async ({ userPrompt }) => ({
      results: (JSON.parse(userPrompt) as Request).cases.map(({ caseId, prior }) => ({
        caseId,
        findings: [],
        ...(resolved && prior ? { resolved: true } : {}),
      })),
    });
  const omitted = await analyzeInstructions({
    inventory,
    previous: original.findings,
    complete: recheck(false),
  });
  expect(omitted.resolutions).toEqual([]);
  const confirmed = await analyzeInstructions({
    inventory,
    previous: original.findings,
    complete: recheck(true),
  });
  expect(confirmed.resolutions).toEqual([original.findings[0]!.id]);
});
