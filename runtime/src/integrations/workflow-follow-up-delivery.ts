import { createHash } from 'node:crypto';
import path from 'node:path';
import type { RuntimeController } from '../core/runtime.js';
import type {
  WorkflowFollowUpPorts,
  WorkflowFollowUpSource,
  WorkflowPublicationTarget,
} from '../core/workflow-follow-ups.js';
import { readDocumentBytes } from '../core/planning-documents.js';
import { createDeliverGit } from '../operations/deliver-git.js';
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

const preparationDirectory = 'agents/draft-pr';
const designFile = `${preparationDirectory}/DESIGN.md`;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const unavailableDiff = 'No verified work-branch diff or eligible Design snapshot is available.';
const unavailableBase = 'Confirm the work branch starting revision on the GitHub target branch.';
const localGit = createDeliverGit(runDeliverCommand);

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
  assertPublishable: (markdown: string) => void,
  checkedDesigns = new Map<string, string>(),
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
  const design =
    source.design?.path === path.join(worktree, designFile) ? source.design : undefined;
  if (revision === baseRevision) {
    if (!design) return;
    const bytes = readDocumentBytes(design.path);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== design.revision) return;
    const markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (markdown.includes('\0')) return;
    assertPublishable(markdown);
    return { source: `design:${design.revision}`, head: revision, needsCommit: true };
  }
  const [changes, history] = await Promise.all([
    git(
      worktree,
      [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        '--name-only',
        '-z',
        baseRevision,
        revision,
        '--',
      ],
      signal,
    ),
    localGit.preparationHistoryPaths(
      { worktree, branch, baseRevision, targetBranch: binding.targetBranch, signal },
      revision,
    ),
  ]);
  if (
    changes.code ||
    history.some(
      (file) =>
        !source.paths.has(file) ||
        (file.startsWith(`${preparationDirectory}/`) && file !== designFile),
    )
  )
    return;
  const files = changes.stdout.split('\0').filter(Boolean);
  if (!files.length) return;
  let finalDesign: string | undefined;
  if (history.includes(designFile)) {
    const commits = await git(
      worktree,
      ['rev-list', '--full-history', `${baseRevision}..${revision}`, '--', designFile],
      signal,
    );
    if (commits.code) return;
    const revisions = new Set([revision, ...commits.stdout.trim().split('\n').filter(Boolean)]);
    for (const candidate of revisions) {
      if (!oid.test(candidate)) return;
      const entry = await git(worktree, ['ls-tree', '-z', candidate, '--', designFile], signal);
      if (entry.code) return;
      if (!entry.stdout) continue;
      const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry.stdout)?.[1];
      if (!blob || !oid.test(blob)) return;
      let digest = checkedDesigns.get(blob);
      if (!digest) {
        const content = await git(worktree, ['cat-file', 'blob', blob], signal);
        const bytes = Buffer.from(content.stdout);
        const object = createHash(blob.length === 40 ? 'sha1' : 'sha256')
          .update(`blob ${bytes.length}\0`)
          .update(bytes)
          .digest('hex');
        if (content.code || object !== blob || content.stdout.includes('\0')) return;
        assertPublishable(content.stdout);
        digest = createHash('sha256').update(bytes).digest('hex');
        checkedDesigns.set(blob, digest);
      }
      if (candidate === revision) finalDesign = digest;
    }
  }
  if (design && files.length === 1 && files[0] === designFile) {
    const parent = await git(
      worktree,
      ['show', '--no-show-signature', '-s', '--format=%P', revision],
      signal,
    );
    if (!parent.code && parent.stdout.trim() === baseRevision && finalDesign === design.revision)
      return { source: `design:${design.revision}`, head: revision, needsCommit: false };
  }
  return { source: `git:${revision}`, head: revision, needsCommit: false };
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

async function sourceBranch(root: string, source: WorkflowFollowUpSource, signal: AbortSignal) {
  if (source.binding?.repositoryRoot === root) return source.binding.branch;
  const result = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], signal);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

async function targetContainsBase(
  binding: DeliverBinding,
  targetHead: string | undefined,
  signal: AbortSignal,
) {
  if (!targetHead || !oid.test(targetHead) || !oid.test(binding.baseRevision)) return false;
  const result = await git(
    binding.worktree,
    ['merge-base', '--is-ancestor', binding.baseRevision, targetHead],
    signal,
  );
  return result.code === 0;
}

type PublicationRuntime = Pick<
  RuntimeController,
  'workflowFollowUpSource' | 'verifyWorkflowFollowUpPublication' | 'bindFollowUpDelivery'
> & {
  delivery: Pick<RuntimeController['delivery'], 'assertPublishableMarkdown' | 'deliverJournal'>;
};

export function createUserWorkflowPublication(
  profile: UserWorkflowProfile,
  runtime: () => PublicationRuntime,
  deliver: Pick<ReturnType<typeof managedDeliverTool>, 'invokeFollowUp'>,
  stateDirectory: string,
  openRemote = remote,
): Pick<WorkflowFollowUpPorts, 'targets' | 'publish'> {
  const githubAt = (scope: DeliverRemoteScope, prepare?: () => void | Promise<void>) =>
    openRemote(scope, stateDirectory, prepare);
  const visibility = async (definition: DeliverRemoteScope) => {
    const result = await githubAt(definition).repositoryVisibility(definition);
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
        if (!binding?.scopeId || !binding.remoteRepository || !binding.worktreeIncarnation) {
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
        const candidate = await branchSource(binding, source, signal, (markdown) =>
          runtime().delivery.assertPublishableMarkdown(binding, markdown),
        ).catch(() => undefined);
        if (!candidate) return { reason: unavailableDiff };
        const [audience, targetHead] = await Promise.all([
          visibility(scope),
          githubAt(scope)
            .remoteRef(scope, scope.targetBranch)
            .catch(() => undefined),
        ]);
        if (!(await targetContainsBase(binding, targetHead, signal)))
          return { reason: unavailableBase };
        return audience
          ? [
              {
                repository: scope.repository,
                branch: scope.branch,
                targetBranch: scope.targetBranch,
                scopeId: binding.scopeId,
                checkoutIncarnation: binding.worktreeIncarnation,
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
        const current = await sourceBranch(root, source, signal);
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
          (await sourceBranch(root, source, signal)) !== target.branch ||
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
        const github = githubAt(scope, async () => {
          const current = checkSource();
          if (
            (await sourceBranch(root, current, signal)) !== target.branch ||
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
        binding.worktreeIncarnation !== target.checkoutIncarnation ||
        scope.repository !== target.repository ||
        scope.branch !== target.branch ||
        scope.targetBranch !== target.targetBranch ||
        (await visibility(scope)) !== target.visibility
      )
        return { kind: 'blocked', reason: 'The confirmed Plan repository or audience changed.' };
      owner.delivery.assertPublishableMarkdown(binding, source.markdown);
      const checkedDesigns = new Map<string, string>();
      const verifyBranch = (current: DeliverBinding, snapshot: WorkflowFollowUpSource) =>
        branchSource(
          current,
          snapshot,
          signal,
          (markdown) => owner.delivery.assertPublishableMarkdown(current, markdown),
          checkedDesigns,
        );
      const work = await verifyBranch(binding, source);
      if (!work || work.source !== target.source)
        return { kind: 'blocked', reason: unavailableDiff };
      let expectedHead = work.head;
      const github = githubAt(scope);
      const journal = owner.delivery.deliverJournal(binding);
      const known = await github.status(scope);
      if (known.status !== 'success')
        return {
          kind: 'uncertain',
          reason: known.code ?? 'GitHub could not confirm the branch status.',
        };
      if (!(await targetContainsBase(binding, known.remoteTarget, signal)))
        return { kind: 'blocked', reason: unavailableBase };
      let expectedDraft = known.pullRequest;
      if (
        (expectedDraft && (known.pullRequestState !== 'OPEN' || !known.draft)) ||
        journal.some(({ outcome }) => outcome.pullRequest && outcome.pullRequest !== expectedDraft)
      )
        return { kind: 'blocked', reason: 'The existing pull request is unavailable as a draft.' };

      const requireDraft = async (requiredHead?: string) => {
        const [draft, remoteHead] = await Promise.all([
          github.readPullRequest(scope),
          github.remoteRef(scope, scope.branch),
        ]);
        if (
          (requiredHead && remoteHead !== requiredHead) ||
          (expectedDraft && draft?.number !== expectedDraft) ||
          (draft && (draft.state !== 'OPEN' || !draft.isDraft || draft.headRefOid !== remoteHead))
        )
          throw new Error('The publication draft or branch head changed.');
        return draft;
      };
      const context = {
        sessionId,
        agentId: binding.agentId,
        workspaceRoot: binding.worktree,
        workspaceFileAccess: false,
        signal,
      };
      const invoke = async (
        input: DeliverInput,
        observeSuperseded = false,
      ): Promise<DeliverResult> =>
        deliver.invokeFollowUp(
          input,
          context,
          async (_context, action, _expected, mutation) => {
            const current = owner.bindFollowUpDelivery(sessionId, record, action, mutation);
            const [currentRemote, audience] = await Promise.all([
              scopedRemote(current, signal),
              visibility(scope),
            ]);
            if (audience !== target.visibility)
              throw new Error('The publication audience changed.');
            if (
              !currentRemote ||
              currentRemote.remote !== scope.remote ||
              currentRemote.branch !== target.branch ||
              currentRemote.targetBranch !== target.targetBranch ||
              currentRemote.repository !== target.repository ||
              current.repositoryIdentity !== binding.repositoryIdentity ||
              current.worktree !== binding.worktree
            )
              throw new Error('The confirmed branch scope changed.');
            if (mutation && (action === 'commit' || action === 'push' || action === 'pr')) {
              const verified = await verifyBranch(current, checkSource());
              if (
                verified?.source !== target.source ||
                verified.head !== expectedHead ||
                (mutation.head && mutation.head !== expectedHead)
              )
                throw new Error('The exact work-branch source changed.');
              if (
                action === 'push' &&
                !(await targetContainsBase(
                  current,
                  await github.remoteRef(scope, scope.targetBranch),
                  signal,
                ))
              )
                throw new Error(unavailableBase);
              if (action !== 'commit') {
                const draft = await requireDraft(action === 'pr' ? expectedHead : undefined);
                expectedDraft ??= draft?.number;
              }
            }
            if (mutation?.publication) {
              if (!expectedDraft || !(await requireDraft(expectedHead)))
                throw new Error('The authorized draft is unavailable.');
              if (
                mutation.publication.kind === 'document' &&
                (mutation.publication.document !== 'plan' ||
                  mutation.publication.revision !== record.event.revision)
              )
                throw new Error('The presented Plan revision changed.');
            }
            return owner.bindFollowUpDelivery(sessionId, record, action, mutation);
          },
          observeSuperseded,
        );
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
      for (const pending of journal) {
        if (!pending.followUpId || !['pending', 'unknown'].includes(pending.outcome.status))
          continue;
        const recovered = await invoke(
          { action: 'recover', operationId: pending.id },
          pending.followUpId !== record.id,
        );
        if (
          recovered.status !== 'success' &&
          recovered.code !== 'SUPERSEDED_FOLLOW_UP_RECONCILED' &&
          !recovered.code?.endsWith('_RETRY_ALLOWED')
        )
          return remember(recovered);
      }
      if (work.needsCommit) {
        const saved = await invoke({
          action: 'commit',
          paths: [designFile],
          message: 'docs(workflow): record settled Design',
        });
        if (saved.status !== 'success' && saved.code !== 'NOTHING_TO_COMMIT')
          return remember(saved);
        const verified = await verifyBranch(binding, checkSource());
        if (verified?.source !== target.source || verified.needsCommit)
          return { kind: 'blocked', reason: unavailableDiff };
        expectedHead = verified.head;
      }
      const pushed = await invoke({ action: 'push' });
      if (pushed.status !== 'success') return remember(pushed);
      const pr = await invoke({
        action: 'pr',
        ...(!expectedDraft && {
          title: source.title
            .replace(/[\r\n]/g, ' ')
            .trim()
            .slice(0, 256),
        }),
      });
      if (
        pr.status !== 'success' ||
        typeof pr.pullRequest !== 'number' ||
        typeof pr.url !== 'string'
      )
        return remember(pr);
      expectedDraft ??= pr.pullRequest;
      if (pr.pullRequest !== expectedDraft || !(await requireDraft(expectedHead)))
        return { kind: 'blocked', reason: 'The authorized draft is unavailable.' };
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
      return { kind: 'published', url: pr.url };
    },
  };
}
