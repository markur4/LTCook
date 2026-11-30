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
  instructionHash,
  verifyInstructionFacts,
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

test('compares evidence across inference batches without comparing disjoint role scopes', async () => {
  const { root, collect } = await fixture();
  await rm(path.join(root, 'CLAUDE.md'));
  const inventory = await collect();
  const scope = { actors: ['release'], phases: ['publish'] };
  const first = { ...inventory.sources.find(({ path }) => path === 'AGENTS.md')!, scope };
  const second = { ...inventory.sources.find(({ path }) => path === 'docs/deploy.md')!, scope };
  const differentRole = {
    ...second,
    id: 'documentation',
    path: 'docs/documentation.md',
    scope: { ...scope, actors: ['documentation'] },
  };
  const otherSources = Array.from({ length: 26 }, (_, index) => {
    const text = 'Document the completed appointment.';
    return {
      ...first,
      id: `separate-${index}`,
      path: `instructions/${index}.md`,
      scope: { ...scope, phases: [`appointment-${index}`] },
      text,
      hash: instructionHash(text),
    };
  });
  const scoped = { ...inventory, sources: [first, differentRole, ...otherSources, second] };
  const requests: Request[] = [];
  const respond = contradict(scoped);
  const analysis = await analyzeInstructions({
    inventory: scoped,
    complete: async (request, signal) => {
      requests.push(JSON.parse(request.userPrompt));
      return respond(request, signal);
    },
  });
  const singleRequestIndex = (sourceId: string) =>
    requests.findIndex(({ cases, sources }) =>
      cases.some(
        ({ parts }) =>
          parts.length === 1 &&
          sources.some((part) => part.partId === parts[0] && part.sourceId === sourceId),
      ),
    );
  expect(singleRequestIndex(first.id)).toBe(0);
  expect(singleRequestIndex(second.id)).toBeGreaterThan(0);
  expect(
    requests.some(({ cases, sources }) =>
      cases.some(({ parts }) =>
        [first.id, differentRole.id].every((id) =>
          sources.some(({ partId, sourceId }) => sourceId === id && parts.includes(partId)),
        ),
      ),
    ),
  ).toBe(false);
  expect(analysis.complete).toBe(true);
  expect(analysis.findings).toHaveLength(1);
  expect(analysis.findings[0]?.evidence.map(({ sourceId }) => sourceId).sort()).toEqual(
    [first.id, second.id].sort(),
  );
});

test('attributes ambiguity, redundancy and verbosity to the positive advisory fixture', async () => {
  const root = await makeDirectory();
  const positives = [
    'Return the stalled report promptly.',
    'Use ISO dates in release notes.',
    'Use the ISO date format in release notes.',
    'When writing a release note, in the event a release note is being written, keep its original title.',
  ];
  const negatives = [
    'Return the stalled report within two business days.',
    'Use ISO dates in release notes.',
    'Keep the original title.',
  ];
  await writeFile(path.join(root, 'AGENTS.md'), positives.join('\n'));
  await writeFile(path.join(root, 'CONTRIBUTING.md'), negatives.join('\n'));
  const workspace = await openRepositoryWorkspace(root);
  const inventory = await collectInstructionInventory({
    roots: [{ id: 'workspace', kind: 'workspace', workspace }],
  });
  const positive = inventory.sources.find(({ path }) => path === 'AGENTS.md')!;
  const negative = inventory.sources.find(({ path }) => path === 'CONTRIBUTING.md')!;
  const advisoryCases = [
    { category: 'ambiguity', explanation: 'Promptly does not provide a deadline.', lines: [1] },
    {
      category: 'redundancy',
      explanation: 'The date format requirement is repeated.',
      lines: [2, 3],
    },
    { category: 'verbosity', explanation: 'The condition is stated twice.', lines: [4] },
  ];
  const analysis = await analyzeInstructions({
    inventory,
    complete: async ({ userPrompt }) => {
      const { cases, sources }: Request = JSON.parse(userPrompt);
      return {
        results: cases.map(({ caseId, parts }) => {
          const source = sources.find(({ partId }) => partId === parts[0]);
          return {
            caseId,
            findings:
              parts.length === 1 && source?.sourceId === positive.id
                ? advisoryCases.map(({ category, explanation, lines }) => ({
                    category,
                    explanation,
                    evidence: lines.map((line) => ({
                      sourceId: source.sourceId,
                      startLine: line,
                      endLine: line,
                      quote: source.lines.find((item) => item.line === line)?.text,
                    })),
                  }))
                : [],
          };
        }),
      };
    },
  });
  expect(analysis.complete).toBe(true);
  expect(analysis.findings.map(({ category }) => category)).toEqual(
    advisoryCases.map(({ category }) => category),
  );
  for (const finding of analysis.findings) {
    expect(finding.evidence.every(({ sourceId }) => sourceId === positive.id)).toBe(true);
    expect(finding.evidence.some(({ sourceId }) => sourceId === negative.id)).toBe(false);
    const lines = advisoryCases.find(({ category }) => category === finding.category)!.lines;
    expect(finding.evidence.map(({ anchor }) => anchor.startLine).sort()).toEqual(lines);
  }
});

test('uses the relevant filesystem, tool catalog and authorized delivery observations', async () => {
  const root = await makeDirectory();
  const repo = await makeDirectory();
  await mkdir(path.join(root, 'rules'));
  await writeFile(
    path.join(root, 'rules', 'configured.md'),
    [
      '[Removed procedure](removed.md)',
      '[Current procedure](current.md)',
      'Call `ltcook_missing` to inspect a record.',
      'Call `ltcook_available` to inspect a record.',
    ].join('\n'),
  );
  await writeFile(
    path.join(root, 'rules', 'current.md'),
    'Escalate discrepancies to the reviewer.',
  );
  await writeFile(path.join(root, 'rules', 'unobserved.md'), 'Archive the report.');
  await writeFile(path.join(repo, 'AGENTS.md'), 'Call `ltcook_unrelated` in another harness.');
  const roots = [
    { id: 'team', kind: 'team', workspace: await openRepositoryWorkspace(root) },
    { id: 'repo', kind: 'workspace', workspace: await openRepositoryWorkspace(repo) },
  ] as const;
  const options = {
    roots,
    seeds: ['rules/configured.md', 'rules/current.md', 'rules/unobserved.md'].map((relative) => ({
      rootId: 'team',
      path: relative,
      scope: { harnesses: ['pi'], actors: ['reviewer'] },
      applicability: 'applies' as const,
    })),
  };
  const observations = [
    {
      rootId: 'team',
      path: 'rules/configured.md',
      actor: 'reviewer',
      intended: true,
      loaded: false,
    },
    {
      rootId: 'team',
      path: 'rules/current.md',
      actor: 'reviewer',
      intended: true,
      loaded: true,
    },
  ];
  const inventory = await collectInstructionInventory({ ...options, observations });
  const facts = await verifyInstructionFacts(
    inventory,
    roots,
    new Set(['ltcook_available']),
    new AbortController().signal,
  );
  const analysis = await analyzeInstructions({ inventory, facts });
  const sourceId = inventory.sources.find(({ path }) => path === 'rules/configured.md')!.id;
  expect(
    analysis.findings.map(({ category, evidence }) => ({
      category,
      evidence: evidence.map(({ sourceId, anchor }) => [sourceId, anchor.startLine]),
    })),
  ).toEqual([
    { category: 'delivery-failure', evidence: [[sourceId, 1]] },
    { category: 'outdated-guidance', evidence: [[sourceId, 1]] },
    { category: 'unavailable-tools', evidence: [[sourceId, 3]] },
  ]);
  const unobserved = await analyzeInstructions({
    inventory: await collectInstructionInventory(options),
  });
  expect(unobserved.findings).toEqual([]);
  expect(unobserved.coverage).toContainEqual(
    expect.objectContaining({ category: 'delivery-failure', state: 'not-assessed' }),
  );
});
