import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openRepositoryWorkspace } from '../runtime/src/repository/workspace.js';
import { prepareAuditModel } from '../runtime/src/services/instruction-audit/authorization.js';
import { InstructionAuditService } from '../runtime/src/services/instruction-audit/service.js';
import { InstructionAuditState } from '../runtime/src/services/instruction-audit/state.js';
import type { AuditStatus } from '../runtime/src/paseo-plugin/shared/instruction-audit.js';

const limit = Number(process.argv[2] ?? 12);
if (!Number.isSafeInteger(limit) || limit < 1 || limit > 12)
  throw new Error('Choose a remaining synthetic incremental request allowance from 1 through 12.');
const config = { model: 'smol', reasoning: 'high' } as const;
const prepared = await prepareAuditModel(config, process.env);
const root = await mkdtemp(path.join(tmpdir(), 'ltcook-audit-incremental-'));
const workspaceId = 'synthetic-incremental-audit';
const start = Date.now();
let requestCount = 0;
let inputTokens = 0;
let outputTokens = 0;
let phase: 'baseline' | 'edit' | 'correction' = 'baseline';
const phaseCases = { baseline: 0, edit: 0, correction: 0 };
let comparedWithUnchanged = false;
let targetedPrior = false;
let excludedUnrelatedComparison = true;
const stateFile = path.join(root, 'state.json');
const checkout = path.join(root, 'checkout');
await mkdir(checkout);
const paths = ['AGENTS.md', 'CONTRIBUTING.md', 'review-format.md'] as const;
async function edit(filename: (typeof paths)[number], content: string) {
  await writeFile(path.join(checkout, filename), content + '\n');
}
await edit('AGENTS.md', 'Keep the final review report concise.');
await edit('CONTRIBUTING.md', 'Every final review report must include the phrase "review ready".');
await edit('review-format.md', 'Use clear headings in final review reports.');
const workspace = await openRepositoryWorkspace(checkout);
const service = new InstructionAuditService({
  environment: process.env,
  continuous: { cooldownMs: 0, workspaceRequestsPerHour: limit },
  state: new InstructionAuditState(stateFile),
  async workspace(id) {
    if (id !== workspaceId) return;
    return {
      id,
      identity: workspace.cacheIdentity,
      roots: [{ id: 'workspace', kind: 'workspace', workspace }],
      seeds: paths.map((path) => ({
        path,
        rootId: 'workspace',
        applicability: 'applies',
        scope: { authority: 'Synthetic review rules', phases: ['review'] },
      })),
    };
  },
  async model(preference) {
    if (preference.model !== config.model || preference.reasoning !== config.reasoning)
      throw new Error('Unexpected synthetic model configuration.');
    return {
      ...prepared,
      async complete(request, signal, limits) {
        if (requestCount >= limit)
          throw new Error('The incremental evaluation request allowance was reached.');
        requestCount++;
        const prompt = JSON.parse(request.userPrompt) as {
          sources: { partId: string; path: string }[];
          cases: { parts: string[]; prior?: { id: string } }[];
        };
        const files = new Map(prompt.sources.map(({ partId, path }) => [partId, path]));
        phaseCases[phase] += prompt.cases.length;
        for (const item of prompt.cases) {
          const paths = item.parts.map((part) => files.get(part));
          if (phase === 'edit') {
            comparedWithUnchanged ||=
              paths.includes('AGENTS.md') && paths.includes('CONTRIBUTING.md');
            excludedUnrelatedComparison &&= paths.includes('AGENTS.md');
          }
          if (phase === 'correction' && item.prior) targetedPrior = true;
        }
        const result = await prepared.complete(request, signal, limits);
        inputTokens += result.usage?.inputTokens ?? 0;
        outputTokens += result.usage?.outputTokens ?? 0;
        return result;
      },
    };
  },
});

const status = () => service.command({ action: 'status', workspaceId });
async function until(predicate: (value: AuditStatus) => boolean) {
  const bounded = AbortSignal.timeout(180_000);
  for (;;) {
    const value = await status();
    if (predicate(value)) return value;
    if (
      value.phase === 'incomplete' ||
      value.phase === 'error' ||
      value.phase === 'budget-limited' ||
      (value.phase === 'paused' && value.detail)
    )
      throw new Error(
        `Incremental evaluation stopped at ${phase}: ${value.phase} (${value.detail ?? 'no detail'}).`,
      );
    bounded.throwIfAborted();
    await Bun.sleep(250);
  }
}

let qualified = false;
let verifiedAttribution = false;
let resolved = false;
try {
  const authorization = await service.command({ action: 'continuous', workspaceId, enabled: true });
  if (!authorization.settings.enabled) {
    if (authorization.approval?.mode !== 'continuous')
      throw new Error(
        'The runtime did not expose the recurring boundary for the synthetic fixture.',
      );
    await service.command({
      action: 'continuous',
      workspaceId,
      enabled: true,
      boundaryRevision: authorization.approval.boundary.revision,
    });
  }
  const baseline = await until((value) => value.phase === 'monitoring');
  if (baseline.conflictCount !== 0)
    throw new Error('The synthetic baseline must have no conflicts.');
  phase = 'edit';
  await edit('AGENTS.md', 'A final review report must never include the phrase "review ready".');
  const conflict = await until(
    (value) => value.phase === 'monitoring' && value.conflictCount !== 0,
  );
  const finding = conflict.conflicts[0];
  if (conflict.conflictCount !== 1 || !finding || finding.sources.length !== 2)
    throw new Error('The edit must produce exactly one verified cross-file contradiction.');
  const targets = await Promise.all(
    finding.sources.map(({ id }) => service.source(workspaceId, id)),
  );
  verifiedAttribution =
    targets.every(
      (target) =>
        target?.lineStart === 1 && target.lineEnd === 1 && target.workspaceId === workspaceId,
    ) &&
    targets.some((target) => target?.path.endsWith('/AGENTS.md')) &&
    targets.some((target) => target?.path.endsWith('/CONTRIBUTING.md'));
  phase = 'correction';
  await edit('AGENTS.md', 'A final review report must include the phrase "review ready".');
  const corrected = await until(
    (value) => phaseCases.correction > 0 && value.phase === 'monitoring',
  );
  if (corrected.conflictCount !== 0)
    throw new Error('The model did not affirm the resolution in its targeted correction case.');
  resolved =
    new InstructionAuditState(stateFile)
      .workspace(workspaceId, workspace.cacheIdentity)
      .findings.find(({ id }) => id === finding.id)?.status === 'resolved';
  qualified =
    resolved &&
    comparedWithUnchanged &&
    excludedUnrelatedComparison &&
    verifiedAttribution &&
    targetedPrior &&
    phaseCases.edit < phaseCases.baseline;
  if (!qualified)
    throw new Error('The incremental evaluation did not satisfy its acceptance checks.');
} finally {
  await service.close();
  await rm(root, { recursive: true, force: true });
  console.log(
    JSON.stringify({
      model: prepared.label,
      qualified,
      phase,
      phaseCases,
      comparedWithUnchanged,
      excludedUnrelatedComparison,
      targetedPrior,
      verifiedAttribution,
      resolved,
      requestCount,
      inputTokens,
      outputTokens,
      elapsedMs: Date.now() - start,
    }),
  );
}
