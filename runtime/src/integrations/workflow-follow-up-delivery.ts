import { createHash } from 'node:crypto';
import path from 'node:path';
import type { RuntimeController } from '../core/runtime.js';
import type {
  WorkflowFollowUpPorts,
  WorkflowFollowUpSource,
  WorkflowPublicationTarget,
} from '../core/workflow-follow-ups.js';
import { documentDigest } from '../core/planning-documents.js';
import { createDeliverRemote, type DeliverRemoteScope } from '../operations/deliver-remote.js';
import type { DeliverPublicationState } from '../operations/deliver-publication.js';
import type { DeliverBinding } from '../operations/deliver-service.js';
import type { DeliverInput, DeliverResult } from '../tools/deliver.js';
import {
  configuredRemote,
  managedDeliverTool,
  resolveDeliverRepository,
  runDeliverCommand,
} from './deliver-runtime.js';
import { subscribedToWorkflowEvent, type UserWorkflowProfile } from './user-workflow-profile.js';
import { createDeliverTransport } from './deliver-transport.js';

const designFile = 'agents/draft-pr/DESIGN.md';
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const unavailableDiff = 'No verified work-branch diff or eligible Design snapshot is available.';

async function git(cwd: string, args: string[], signal: AbortSignal) {
  return runDeliverCommand({
    cwd,
    command: 'git',
    args: ['-c', 'core.fsmonitor=false', ...args],
    timeout: 12_000,
    maxOutputBytes: 512 * 1024,
    signal,
  });
}

async function branchSource(
  binding: DeliverBinding,
  source: WorkflowFollowUpSource,
  signal: AbortSignal,
) {
  if (binding.worktreeRetired || binding.branch === binding.targetBranch) return;
  const { worktree, branch, baseRevision } = binding;
  const [head, active] = await Promise.all([
    git(worktree, ['rev-parse', '--verify', 'HEAD'], signal),
    git(worktree, ['symbolic-ref', '--quiet', 'HEAD'], signal),
  ]);
  const revision = head.stdout.trim();
  if (
    head.code ||
    !oid.test(revision) ||
    active.code ||
    active.stdout.trim() !== `refs/heads/${branch}` ||
    (await git(worktree, ['merge-base', '--is-ancestor', baseRevision, revision], signal)).code
  )
    return;
  const changes = await git(
    worktree,
    ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', baseRevision, revision, '--'],
    signal,
  );
  if (changes.code) return;
  const files = changes.stdout.split('\0').filter(Boolean);
  const design =
    source.design?.path === path.join(worktree, designFile) ? source.design : undefined;
  if (design && files.length === 0 && documentDigest(design.path) === design.revision)
    return { source: `design:${design.revision}`, needsCommit: true };
  if (!files.length || files.some((file) => !source.paths.has(file))) return;
  if (design && files.length === 1 && files[0] === designFile) {
    const written = await git(worktree, ['show', `${revision}:${designFile}`], signal);
    if (
      written.code === 0 &&
      createHash('sha256').update(written.stdout).digest('hex') === design.revision
    )
      return { source: `design:${design.revision}`, needsCommit: false };
  }
  return { source: `git:${revision}`, needsCommit: false };
}

function remote(
  scope: DeliverRemoteScope,
  stateDirectory: string,
  prepare?: () => void | Promise<void>,
) {
  const run = (input: Parameters<typeof runDeliverCommand>[0]) =>
    runDeliverCommand(
      input,
      scope.repositoryRoot ? [scope.repositoryRoot, scope.cwd] : [scope.cwd],
    );
  const gitTransport = createDeliverTransport(stateDirectory, run);
  return createDeliverRemote({
    run,
    transport: (target, input) =>
      input.command === 'gh' ? run(input) : gitTransport(target, input),
    async beforeMutation(_scope, action) {
      if (action !== 'publish' || !prepare)
        throw new Error('Remote workflow authority is unavailable.');
      await prepare();
    },
  });
}

async function scopedRemote(binding: DeliverBinding, signal: AbortSignal) {
  const configured = await configuredRemote(binding, signal);
  return (
    configured && {
      ...configured,
      cwd: binding.worktreeRetired ? binding.repositoryRoot : binding.worktree,
      branch: binding.branch,
      targetBranch: binding.targetBranch,
      signal,
    }
  );
}

function rootScope(
  repository: string,
  root: string,
  branch: string,
  targetBranch: string,
  signal: AbortSignal,
) {
  return {
    cwd: root,
    repositoryRoot: root,
    remote: 'origin',
    repository,
    branch,
    targetBranch,
    signal,
  };
}

function rootIdentity(root: string) {
  return createHash('sha256').update(root).digest('hex');
}

export function createUserWorkflowPublication(
  profile: UserWorkflowProfile,
  runtime: () => RuntimeController,
  deliver: ReturnType<typeof managedDeliverTool>,
  stateDirectory: string,
): Pick<WorkflowFollowUpPorts, 'targets' | 'publish'> {
  const visibility = async (definition: DeliverRemoteScope) => {
    const result = await remote(definition, stateDirectory).repositoryVisibility(definition);
    return result === undefined ? undefined : result ? ('private' as const) : ('public' as const);
  };
  const matches = (
    type: 'design.finished' | 'plan.presented',
    scope: Pick<DeliverRemoteScope, 'repository' | 'branch' | 'targetBranch'>,
  ) =>
    subscribedToWorkflowEvent(profile, {
      event: type,
      repository: scope.repository.toLowerCase(),
      branch: scope.branch,
      targetBranch: scope.targetBranch,
    });
  return {
    async targets(sessionId, event, signal) {
      const source = runtime().workflowFollowUpSource(sessionId, event);
      if (!source) return [];
      if (event.type === 'plan.presented') {
        const binding = source.binding;
        if (!binding?.scopeId || !binding.remoteRepository) {
          const known = await Promise.all(
            source.roots.map((root) =>
              resolveDeliverRepository(root, undefined, signal).catch(() => undefined),
            ),
          );
          return profile.subscriptions.some(
            (value) =>
              value.event === event.type &&
              known.some((repo) => repo?.toLowerCase() === value.repository),
          )
            ? { reason: unavailableDiff }
            : [];
        }
        const scope = await scopedRemote(binding, signal);
        if (!scope || !matches(event.type, scope)) return [];
        const candidate = await branchSource(binding, source, signal);
        if (!candidate) return { reason: unavailableDiff };
        const audience = await visibility(scope);
        return audience
          ? [
              {
                repository: scope.repository,
                branch: scope.branch,
                targetBranch: scope.targetBranch,
                scopeId: binding.scopeId,
                source: candidate.source,
                visibility: audience,
              },
            ]
          : { reason: 'GitHub could not confirm the repository visibility.' };
      }

      const targets: WorkflowPublicationTarget[] = [];
      for (const root of source.roots) {
        const slug = await resolveDeliverRepository(root, undefined, signal).catch(() => undefined);
        if (!slug) continue;
        const entries = profile.subscriptions.filter(
          ({ event: type, repository }) => type === event.type && repository === slug.toLowerCase(),
        );
        if (!entries.length) continue;
        const current =
          source.binding?.repositoryRoot === root
            ? source.binding.branch
            : (
                await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], signal)
              ).stdout.trim();
        if (!current) continue;
        for (const target of new Set(entries.map(({ targetBranch }) => targetBranch))) {
          const scope = rootScope(slug, root, current, target, signal);
          if (!matches(event.type, scope)) continue;
          const audience = await visibility(scope);
          if (!audience) return { reason: 'GitHub could not confirm the repository visibility.' };
          targets.push({
            repository: slug,
            branch: current,
            targetBranch: target,
            scopeId: rootIdentity(root),
            source: event.revision,
            visibility: audience,
          });
        }
      }
      if (
        new Set(
          targets.map(({ repository, branch, targetBranch }) =>
            JSON.stringify([repository, branch, targetBranch]),
          ),
        ).size !== targets.length
      )
        return { reason: 'Several local checkouts match the same GitHub destination.' };
      return targets;
    },
    async publish(sessionId, record, issueUrl, signal) {
      const owner = runtime();
      const checkSource = () => owner.verifyWorkflowFollowUpPublication(sessionId, record);
      const source = checkSource();
      const { target } = record;
      if (record.event.type === 'design.finished') {
        const root = source.roots.find((item) => rootIdentity(item) === target.scopeId);
        if (
          !root ||
          (await resolveDeliverRepository(root, undefined, signal)) !== target.repository
        )
          return { kind: 'blocked', reason: 'The confirmed Design repository changed.' };
        owner.delivery.assertPublishableMarkdown(
          {
            sessionId,
            planId: record.event.planId,
            repositoryRoot: root,
            worktree: root,
          },
          source.markdown,
        );
        const scope = rootScope(
          target.repository,
          root,
          target.branch,
          target.targetBranch,
          signal,
        );
        const github = remote(scope, stateDirectory, async () => {
          checkSource();
          if (
            (await resolveDeliverRepository(root, undefined, signal)) !== target.repository ||
            (await visibility(scope)) !== target.visibility
          )
            throw new Error('The publication repository or audience changed.');
          checkSource();
        });
        const result = await github.featureRequest(scope, {
          id: createHash('sha256')
            .update(
              JSON.stringify([
                sessionId,
                record.event.planId,
                target.repository,
                target.targetBranch,
              ]),
            )
            .digest('hex'),
          title: source.title
            .replace(/[\r\n]/g, ' ')
            .trim()
            .slice(0, 256),
          markdown: source.markdown,
        });
        if (result.status === 'success' && result.url)
          return { kind: 'published', url: result.url };
        return {
          kind: result.status === 'blocked' ? 'blocked' : 'uncertain',
          reason: result.code ?? 'GitHub could not confirm the feature-request issue.',
        };
      }
      const binding = source.binding;
      const scope = binding && (await scopedRemote(binding, signal));
      if (
        !binding ||
        !scope ||
        binding.scopeId !== target.scopeId ||
        scope.repository !== target.repository ||
        (await visibility(scope)) !== target.visibility
      )
        return { kind: 'blocked', reason: 'The confirmed Plan repository or audience changed.' };
      const work = await branchSource(binding, source, signal);
      if (!work || work.source !== target.source)
        return { kind: 'blocked', reason: unavailableDiff };
      const context = {
        sessionId,
        agentId: binding.agentId,
        workspaceRoot: binding.worktree,
        workspaceFileAccess: false,
        signal,
      };
      const invoke = async (input: DeliverInput): Promise<DeliverResult> =>
        deliver.invokeFollowUp(input, context, async (_context, action, _expected, mutation) => {
          if ((await visibility(scope)) !== target.visibility)
            throw new Error('The publication audience changed.');
          const current = owner.bindFollowUpDelivery(sessionId, record, action, mutation);
          if (
            current.branch !== target.branch ||
            current.targetBranch !== target.targetBranch ||
            current.remoteRepository !== target.repository
          )
            throw new Error('The confirmed branch scope changed.');
          if (mutation && (action === 'commit' || action === 'push' || action === 'pr')) {
            const verified = await branchSource(current, checkSource(), signal);
            if (verified?.source !== target.source)
              throw new Error('The exact work-branch source changed.');
            checkSource();
          }
          return current;
        });
      const remember = (result: DeliverResult) =>
        result.status === 'pending' || result.status === 'unknown' || result.status === 'partial'
          ? {
              kind: 'uncertain' as const,
              reason: result.code ?? 'The GitHub acknowledgement is pending.',
            }
          : {
              kind: 'blocked' as const,
              reason: result.code ?? 'Workflow publication did not complete.',
            };
      for (const pending of owner.delivery.deliverJournal(binding)) {
        if (
          pending.followUpId !== record.id ||
          !['pending', 'unknown', 'partial'].includes(pending.outcome.status)
        )
          continue;
        const recovered = await invoke({ action: 'recover', operationId: pending.id });
        if (recovered.status !== 'success' && !recovered.code?.endsWith('_RETRY_ALLOWED'))
          return remember(recovered);
      }
      const known = await remote(scope, stateDirectory).status(scope);
      if (known.status !== 'success')
        return {
          kind: 'uncertain',
          reason: known.code ?? 'GitHub could not confirm the branch status.',
        };
      if (known.pullRequest && (known.pullRequestState !== 'OPEN' || !known.draft))
        return { kind: 'blocked', reason: 'The existing pull request is unavailable as a draft.' };
      if (work.needsCommit) {
        const saved = await invoke({
          action: 'commit',
          paths: [designFile],
          message: 'docs(workflow): record settled Design',
        });
        if (saved.status !== 'success' && saved.code !== 'NOTHING_TO_COMMIT')
          return remember(saved);
      }
      const pushed = await invoke({ action: 'push' });
      if (pushed.status !== 'success') return remember(pushed);
      const pr = await invoke({
        action: 'pr',
        ...(!known.pullRequest && {
          title: source.title
            .replace(/[\r\n]/g, ' ')
            .trim()
            .slice(0, 256),
        }),
        ...(issueUrl && !known.pullRequest && { body: `Design issue: ${issueUrl}` }),
      });
      if (pr.status !== 'success' || typeof pr.url !== 'string') return remember(pr);
      const presented = await invoke({ action: 'publish-document', document: 'plan' });
      if (presented.status !== 'success') return remember(presented);
      const details = await invoke({ action: 'status' });
      const publication = details.publication as DeliverPublicationState | undefined;
      const plan = publication?.documents?.plan;
      if (
        details.status !== 'success' ||
        plan?.revision !== record.event.revision ||
        !plan.parts.length
      )
        return {
          kind: 'uncertain',
          reason: 'The complete presented Plan could not be confirmed on GitHub.',
        };
      const index = await invoke({
        action: 'publish-index',
        body: [
          `- Presented Plan \`${plan.revision.slice(0, 12)}\``,
          ...plan.parts.map(({ url }, index) => `  - [Plan part ${index + 1}](${url})`),
          ...(issueUrl ? [`- [Design issue](${issueUrl})`] : []),
        ].join('\n'),
      });
      if (index.status !== 'success') return remember(index);
      if (binding.phase === 'preparation')
        await invoke({ action: 'set-lifecycle', label: 'planned' });
      return { kind: 'published', url: pr.url };
    },
  };
}
