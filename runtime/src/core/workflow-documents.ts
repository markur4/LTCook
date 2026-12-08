import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import {
  worktreeIncarnation,
  type PassWorktreeRecord,
} from '../integrations/pass-worktree-preparation.js';
import { publishedDeliverDocument, type DeliverRecord } from '../operations/deliver-service.js';
import type {
  NativeWorkflowSnapshot,
  NativeWorkflowDocumentLink,
  DocumentReference,
  PlanningRecord,
  PlanPresentation,
  SessionSnapshot,
  Task,
  WorkflowDocumentKind,
  WorkflowDocumentResult,
} from '../workflow-api/index.js';
import type { GoalRecord, GoalRevision } from './goal.js';
import { approvedPlanComplete, planPassIds } from './planning.js';
import { readPlanMarkdown, safeDocument } from './planning-documents.js';
import { formatPresentedPlan } from '../paseo-plugin/shared/plan-markdown.js';

type WorkflowSource = Pick<
  SessionSnapshot,
  'assignments' | 'documentsDirectory' | 'passes' | 'planning' | 'tasks'
>;
type WorkflowReadPorts = {
  checkouts: PassWorktreeRecord[];
  leaderAgentIds?: readonly string[];
  leaderWorkspace?: string;
  selectedPlanId?: string;
  preparationId(planId: string): string;
  presented(planId: string): PlanPresentation | undefined;
  passAccepted(passId: string): boolean;
  goal?(planId: string): GoalRecord | undefined;
  goalRevision?(goalId: string, revision: string): GoalRevision | undefined;
  journal(checkout: PassWorktreeRecord): readonly DeliverRecord[];
};
type DocumentSource =
  | { kind: 'local'; file?: string; read(): string }
  | Exclude<WorkflowDocumentResult, { kind: 'local' }>;
const unavailable = { kind: 'unavailable' } as const;

function checkoutIsReady(checkout: PassWorktreeRecord | undefined): checkout is PassWorktreeRecord {
  return (
    checkout?.state === 'ready' &&
    Boolean(
      checkout.incarnation && worktreeIncarnation(checkout.intent.path) === checkout.incarnation,
    )
  );
}

function localDocument(plan: PlanningRecord, file: string): DocumentSource {
  try {
    safeDocument(path.dirname(file), file);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile())
      return {
        kind: 'local',
        file,
        read: () => readPlanMarkdown({ ...plan, plan: { ...plan.plan, path: file } }),
      };
  } catch {
    // Missing or replaced documents are unavailable to this Session.
  }
  return unavailable;
}

function repositoryLink(value: string | undefined, repository: string, comment = false) {
  if (!value) return;
  try {
    const url = new URL(value);
    const segments = url.pathname.split('/').filter(Boolean);
    const [owner, name, pull, number, ...rest] = segments;
    if (
      url.origin === 'https://github.com' &&
      !url.username &&
      !url.password &&
      !url.search &&
      [owner, name].join('/').toLowerCase() === repository.toLowerCase() &&
      pull === 'pull' &&
      number &&
      /^[1-9][0-9]*$/.test(number) &&
      !rest.length &&
      (comment ? /^#issuecomment-[1-9][0-9]*$/.test(url.hash) : !url.hash)
    )
      return `https://github.com/${owner}/${name}/pull/${number}${url.hash}`;
  } catch {
    return;
  }
}

function publishedRecords(checkout: PassWorktreeRecord | undefined, ports: WorkflowReadPorts) {
  const repository = checkout?.remoteRepository;
  const records =
    checkout && repository
      ? ports
          .journal(checkout)
          .filter(
            ({ repositoryIdentity, worktree, branch, outcome }) =>
              repositoryIdentity === checkout.repository &&
              worktree === checkout.intent.path &&
              branch === checkout.intent.branch &&
              outcome.status === 'success',
          )
      : [];
  return {
    pullRequest() {
      if (!repository) return;
      return records
        .map(({ outcome }) => repositoryLink(outcome.publication?.url ?? outcome.url, repository))
        .findLast((url) => url !== undefined);
    },
    document(kind: WorkflowDocumentKind, revision?: string): DocumentSource {
      if (!repository) return unavailable;
      const current = records
        .flatMap((record) => {
          const published = publishedDeliverDocument(record);
          const publication = record.outcome.publication;
          const document =
            published?.document === kind
              ? published
              : !record.checkpoint.publicationRequest && record.action === 'publish-document'
                ? publication?.documents?.[kind]
                : undefined;
          const pull = repositoryLink(publication?.url, repository);
          return document && pull && (!revision || document.revision === revision)
            ? [{ document, pull }]
            : [];
        })
        .at(-1);
      if (!current) return unavailable;
      const { document, pull } = current;
      const parts = document.parts.flatMap(({ url, id }) => {
        const part = repositoryLink(url, repository, true);
        return part === `${pull}#issuecomment-${id}` ? [part] : [];
      });
      if (!parts[0] || parts.length !== document.parts.length) return unavailable;
      return {
        kind: 'published',
        url: parts[0],
        ...(parts.length > 1 && { parts }),
      };
    },
  };
}

function executionPhase(tasks: Task[], blocked: boolean): NativeWorkflowSnapshot['phase'] {
  const current =
    tasks.findLast((task) => task.status === 'running') ??
    tasks.find((task) => task.status === 'pending');
  if (blocked && !tasks.some((task) => task.status === 'running')) return 'blocked';
  switch (current?.phase) {
    case 'review':
    case 'review-fix':
      return 'review';
    case 'verification':
    case 'verification-fix':
      return 'verification';
    case 'integration':
    case 'integration-fix':
      return 'integration';
    case 'cleanup':
      return 'cleanup';
    default:
      return 'implementation';
  }
}

export function workflowAnchorCheckout(
  plan: PlanningRecord,
  checkouts: PassWorktreeRecord[],
  preparationId: string,
  skippedPassIds: readonly string[] = [],
): PassWorktreeRecord | undefined {
  const passIds = planPassIds(plan);
  const firstRepoPass =
    plan.passSpecs?.findIndex(
      ({ repositories }, index) =>
        repositories.length && !skippedPassIds.includes(passIds[index] ?? ''),
    ) ?? -1;
  const firstPass =
    firstRepoPass >= 0
      ? passIds[firstRepoPass]
      : plan.passSpecs === undefined
        ? passIds[0]
        : undefined;
  const firstRepository = plan.passSpecs?.[firstRepoPass]?.repositories[0]?.root;
  const firstPassScopes = firstPass
    ? checkouts.filter((checkout) => checkout.passId === firstPass)
    : [];
  return (
    checkouts.find(
      (checkout) =>
        checkout.deliveryScopeId === preparationId &&
        checkout.passId &&
        passIds.includes(checkout.passId),
    ) ??
    checkouts.find(({ id }) => id === preparationId) ??
    firstPassScopes.find((checkout) => checkout.repositoryRoot === firstRepository)
  );
}

export function resolveWorkflow(source: WorkflowSource, ports: WorkflowReadPorts) {
  const cancelled = new Set(
    source.passes.filter((pass) => pass.status === 'cancelled').map(({ id }) => id),
  );
  const planComplete = (plan: PlanningRecord) => {
    const skipped = ports.goal?.(plan.id)?.skippedPassIds ?? [];
    return approvedPlanComplete(plan, (id) => skipped.includes(id) || ports.passAccepted(id));
  };
  const planAbandoned = (plan: PlanningRecord) => {
    if (plan.stage === 'abandoned') return true;
    const goal = ports.goal?.(plan.id);
    if (plan.stage !== 'approved' || (goal && goal.status !== 'abandoned')) return false;
    const required = planPassIds(plan).filter((id) => !goal?.skippedPassIds.includes(id));
    return (
      required.some((id) => cancelled.has(id)) &&
      required.every((id) => cancelled.has(id) || ports.passAccepted(id))
    );
  };
  const current = source.planning.filter((plan) => !planAbandoned(plan) && !planComplete(plan));
  const selected = current.find(({ id }) => id === ports.selectedPlanId);
  // An explicit choice can select among live records. Never guess when several remain.
  if (!selected && current.length > 1) return;
  const plan = selected ?? current[0] ?? source.planning.at(-1);
  if (!plan) return;

  const passIds = planPassIds(plan);
  const goal = ports.goal?.(plan.id);
  const passes = passIds.flatMap((id) => source.passes.find((pass) => pass.id === id) ?? []);
  const applicable = passes.filter(({ id }) => !goal?.skippedPassIds.includes(id));
  const pass =
    applicable.find(({ status }) => status === 'running') ??
    applicable.find(({ id }) => !ports.passAccepted(id)) ??
    applicable.at(-1);
  const scopes = pass ? ports.checkouts.filter((checkout) => checkout.passId === pass.id) : [];
  const repositories = plan.passSpecs?.[pass ? passIds.indexOf(pass.id) : -1]?.repositories;
  const tasks = source.tasks.filter((task) =>
    pass ? task.passId === pass.id : task.id === plan.taskId,
  );
  const activeLeaderTasks = new Set(
    source.assignments
      .filter(
        ({ nativeAgentId, status }) =>
          ports.leaderAgentIds?.includes(nativeAgentId) && status !== 'reported',
      )
      .map(({ taskId }) => taskId),
  );
  const assignedScopes = new Set(
    tasks.flatMap((task) =>
      task.repositoryRoot &&
      activeLeaderTasks.has(task.id) &&
      !['completed', 'cancelled', 'failed'].includes(task.status)
        ? [task.repositoryRoot]
        : [],
    ),
  );
  const leaderCheckout = ports.leaderWorkspace
    ? scopes.find((checkout) => checkout.intent.path === ports.leaderWorkspace)
    : undefined;
  const passCheckout =
    scopes.length === 1 && (repositories?.length ?? 0) <= 1
      ? scopes[0]
      : assignedScopes.size === 1
        ? scopes.find(
            (checkout) => checkout.repositoryRoot && assignedScopes.has(checkout.repositoryRoot),
          )
        : leaderCheckout;
  const preparationId = ports.preparationId(plan.id);
  const prepCheckout = ports.checkouts.find(({ id }) => id === preparationId);
  const anchor = workflowAnchorCheckout(plan, ports.checkouts, preparationId, goal?.skippedPassIds);
  const anchorRemote = publishedRecords(anchor, ports);
  const passRemote = publishedRecords(pass ? passCheckout : prepCheckout, ports);

  const registeredFile = (reference: DocumentReference) => {
    const { kind, id, path: file } = reference;
    const directory = path.dirname(file);
    const collection = path.join(source.documentsDirectory, `${kind}s`);
    const canonicalName = `${kind.toUpperCase()}.md`;
    if (
      (kind !== 'goal' && directory === collection) ||
      (/^[a-f0-9-]+$/.test(id) && file === path.join(collection, id, canonicalName))
    )
      return localDocument(plan, file);
    if (
      checkoutIsReady(anchor) &&
      plan.documentCheckout === anchor.intent.path &&
      file === path.join(anchor.intent.path, 'agents/draft-pr', canonicalName)
    )
      return localDocument(plan, file);
    return unavailable;
  };

  const designFile = registeredFile(plan.design);
  const planFile = registeredFile(plan.plan);
  const presented = ['awaiting-approval', 'approved'].includes(plan.stage)
    ? ports.presented(plan.id)
    : undefined;
  const publishedPlan = anchorRemote.document('plan', presented?.revision);
  const goalReference =
    goal?.approvedLink?.revision === presented?.revision && goal?.approvedRevision
      ? { id: goal.id, revision: goal.approvedRevision }
      : presented?.goal;
  const goalRevision =
    goalReference && ports.goalRevision?.(goalReference.id, goalReference.revision);
  const goalFile = goal ? registeredFile(goal.document) : unavailable;
  const publishedGoal = goalReference
    ? anchorRemote.document('goal', goalReference.revision)
    : unavailable;
  const tasksFile = checkoutIsReady(passCheckout)
    ? localDocument(plan, path.join(passCheckout.intent.path, 'agents/draft-pr/TODO.md'))
    : unavailable;
  const publishedDesign = anchorRemote.document('design');
  const retiredDesign =
    path.dirname(path.dirname(plan.design.path)) ===
    path.join(source.documentsDirectory, 'retired-passes')
      ? localDocument(plan, plan.design.path)
      : unavailable;
  const documents: Record<WorkflowDocumentKind, DocumentSource> = {
    goal: goalRevision
      ? goalFile.kind !== 'local' && publishedGoal.kind === 'published'
        ? publishedGoal
        : { kind: 'local', read: () => goalRevision.markdown }
      : goalFile,
    design:
      designFile.kind === 'local'
        ? designFile
        : publishedDesign.kind === 'published'
          ? publishedDesign
          : retiredDesign,
    plan: presented
      ? planFile.kind !== 'local' && publishedPlan.kind === 'published'
        ? publishedPlan
        : { kind: 'local', read: () => formatPresentedPlan(presented) }
      : planFile.kind === 'local'
        ? planFile
        : publishedPlan,
    tasks: tasksFile.kind === 'local' ? tasksFile : passRemote.document('tasks'),
  };

  const blockers = tasks
    .filter((task) => task.status === 'failed' || (task.status === 'blocked' && task.blocker))
    .map((task) => task.blocker ?? `Task ${task.id} failed`);
  if (plan.preparationBlocker) blockers.push(plan.preparationBlocker);
  if (pass && ['blocked', 'failed', 'cancelled'].includes(pass.status) && !blockers.length)
    blockers.push(`Pass ${pass.title} is ${pass.status}`);
  if (pass?.status === 'completed' && !ports.passAccepted(pass.id) && !blockers.length)
    blockers.push(`Pass ${pass.title} is missing accepted delivery or cleanup evidence`);
  const abandoned = planAbandoned(plan);
  const finished = planComplete(plan);
  const executing = plan.stage === 'approved';
  const snapshot: NativeWorkflowSnapshot = {
    planId: plan.id,
    mode: abandoned || finished ? 'complete' : executing ? 'execution' : 'preparation',
    phase: abandoned
      ? 'abandoned'
      : finished
        ? 'complete'
        : executing
          ? executionPhase(tasks, blockers.length > 0)
          : plan.preparationBlocker
            ? 'blocked'
            : plan.stage === 'preparing'
              ? 'design'
              : 'planning',
    approvalPending: plan.stage === 'awaiting-approval',
    ...(pass && {
      pass: {
        id: pass.id,
        title: pass.title,
        index: passIds.indexOf(pass.id) + 1,
        total: passIds.length,
      },
    }),
    progress: {
      completed: tasks.filter((task) => task.status === 'completed').length,
      total: tasks.length,
    },
    blockers,
    documents: {
      ...(goal && { goal: documentLink(documents.goal) }),
      design: documentLink(documents.design),
      plan: documentLink(documents.plan),
      tasks: documentLink(documents.tasks),
    },
    ...(passCheckout &&
      documents.tasks.kind !== 'unavailable' && {
        tasksScopeId: createHash('sha256')
          .update(JSON.stringify([passCheckout.id, passCheckout.incarnation]))
          .digest('hex'),
      }),
    pullRequest: passRemote.pullRequest(),
    ...(anchor && { planAnchorPullRequest: anchorRemote.pullRequest() }),
  };
  const working = { goal: goalFile, design: designFile, plan: planFile, tasks: tasksFile };
  return { snapshot, documents, working };
}

function documentLink(source: DocumentSource): NativeWorkflowDocumentLink {
  return source.kind === 'local' ? { kind: 'local' } : source;
}

export function readWorkflowDocument(source: DocumentSource): WorkflowDocumentResult {
  try {
    return source.kind === 'local' ? { kind: 'local', markdown: source.read() } : source;
  } catch {
    return unavailable;
  }
}
