import { createHash } from 'node:crypto';
import type { CoordinationStore } from '../storage/coordination.js';
import type {
  PlanningRecord,
  PreparationScope,
  RuntimeActor,
  RuntimeCommand,
  ScopeChange,
  ScopeProposal,
} from '../workflow-api/index.js';
import type { CommandRoutes } from './command-dispatch.js';
import { CommandRejectedError, recordStoredCommand } from './command-outcome.js';
import { readDocumentBytes } from './planning-documents.js';
import type { Questions } from './questions.js';

type ScopeCommand = Extract<RuntimeCommand['type'], `scope.${string}`>;
const scopePrompt =
  'Does this match the scope and scale of change you expected, or should we adjust it before I draft the complete plan?';

function isRelativePath(value: string): boolean {
  return (
    !/[\\:\p{Cc}]/u.test(value) &&
    value.split('/').every((part) => part.trim() && part !== '.' && part !== '..')
  );
}

function changeKey({ repository, path }: ScopeChange): string {
  return JSON.stringify([repository ?? '', path]);
}

function treeMarkdown(changes: ScopeChange[]): string {
  if (changes.length === 0) return '**Expected file changes**\n\nNo file changes are proposed.';
  type Tree = { children: Map<string, Tree>; file?: ScopeChange };
  const root: Tree = { children: new Map() };
  const repositories = new Set(changes.map(({ repository }) => repository));
  const qualified = repositories.size > 1 || !repositories.has(undefined);
  let added = 0;
  let removed = 0;
  let omitted = false;
  for (const change of changes) {
    let node = root;
    const segments = qualified
      ? [change.repository ?? 'Current repository', ...change.path.split('/')]
      : change.path.split('/');
    for (const segment of segments) {
      if (node.file)
        throw new CommandRejectedError(
          'invalid-request',
          'A scoped path cannot be a file and directory',
        );
      const child: Tree = node.children.get(segment) ?? { children: new Map() };
      node.children.set(segment, child);
      node = child;
    }
    if (node.children.size)
      throw new CommandRejectedError(
        'invalid-request',
        'A scoped path cannot be a file and directory',
      );
    node.file = change;
  }
  const render = (node: Tree, prefix: string): string[] =>
    [...node.children].flatMap(([name, child], position) => {
      const last = position === node.children.size - 1;
      const branch = last ? '└── ' : '├── ';
      if (!child.file)
        return [`${prefix}${branch}${name}/`, ...render(child, prefix + (last ? '    ' : '│   '))];
      const { purpose, estimate, generated } = child.file;
      const evidence = generated ? `Generated. ${purpose}` : purpose;
      let suffix = '';
      switch (estimate.kind) {
        case 'lines':
          added += estimate.added;
          removed += estimate.removed;
          suffix = `[+${estimate.added} −${estimate.removed}] ${evidence}`;
          break;
        case 'move':
          suffix = `[move only] → ${estimate.destination}. ${evidence}`;
          break;
        case 'binary':
          omitted = true;
          suffix = `[binary, N/A] ${evidence}`;
          break;
        case 'unknown':
          omitted = true;
          suffix = `[unknown] ${evidence}`;
          break;
      }
      return [`${prefix}${branch}${name}  ${suffix}`];
    });
  const text = render(root, '').join('\n');
  const fence = '`'.repeat(
    Math.max(3, ...[...text.matchAll(/`+/g)].map(([run]) => run.length + 1)),
  );
  return [
    '**Expected file changes**',
    '',
    `${fence}text`,
    text,
    '',
    `Total: +${added} −${removed} lines.`,
    fence,
    ...(omitted ? ['', 'Binary and unknown counts are excluded from the totals.'] : []),
  ].join('\n');
}

function smallEstimateCorrection(previous: ScopeChange[], changes: ScopeChange[]): boolean {
  if (previous.length !== changes.length) return false;
  return changes.every((change, index) => {
    const before = previous[index]!;
    if (JSON.stringify(before) === JSON.stringify(change)) return true;
    if (before.estimate.kind !== 'lines' || change.estimate.kind !== 'lines') return false;
    const { estimate, ...path } = change;
    const { estimate: oldEstimate, ...oldPath } = before;
    return (
      JSON.stringify(path) === JSON.stringify(oldPath) &&
      (['added', 'removed'] as const).every(
        (count) =>
          Math.abs(estimate[count] - oldEstimate[count]) <=
          Math.max(1, Math.floor(oldEstimate[count] / 10)),
      )
    );
  });
}

export class PreparationScopes {
  constructor(
    private readonly store: CoordinationStore,
    private readonly questions: Questions,
    private readonly designTemplate: () => Buffer | undefined,
  ) {}

  current(sessionId: string, planId: string) {
    return this.store.record<PreparationScope>(sessionId, 'preparation-scope', planId);
  }

  accepted(sessionId: string, planId: string): PreparationScope | undefined {
    const proposal = this.current(sessionId, planId);
    if (!proposal) return;
    const question = this.questions.get(sessionId, proposal.questionId);
    if (
      question?.status === 'answered' &&
      question.answer.kind === 'option' &&
      question.answer.optionId === 'agree'
    )
      return proposal;
  }

  private plan(sessionId: string, planId: string): PlanningRecord {
    const plan = this.store.record<PlanningRecord>(sessionId, 'planning', planId);
    if (!plan)
      throw new CommandRejectedError(
        'state-conflict',
        'Preparation is unavailable in this Session',
      );
    return plan;
  }

  private propose(
    sessionId: string,
    plan: PlanningRecord,
    actor: RuntimeActor,
    draft: ScopeProposal,
  ) {
    if (!['preparing', 'prefill', 'finalize'].includes(plan.stage))
      throw new CommandRejectedError(
        'state-conflict',
        'Revise the Plan before proposing a different scope',
      );
    const design = readDocumentBytes(plan.design.path);
    if (!design || createHash('sha256').update(design).digest('hex') !== draft.designDigest)
      throw new CommandRejectedError(
        'state-conflict',
        'The Design changed. Recheck it before proposing scope.',
      );
    if (!design.toString('utf8').trim() || design.equals(this.designTemplate() ?? Buffer.alloc(0)))
      throw new CommandRejectedError(
        'state-conflict',
        'Write the minimum Design before proposing its scope',
      );
    const changes = draft.changes.map<ScopeChange>(
      ({ repository, path, purpose, generated, estimate }) => ({
        ...(repository && { repository }),
        path,
        purpose: purpose.trim(),
        ...(generated && { generated }),
        estimate:
          estimate.kind === 'lines'
            ? { kind: estimate.kind, added: estimate.added, removed: estimate.removed }
            : estimate.kind === 'move'
              ? { kind: estimate.kind, destination: estimate.destination }
              : { kind: estimate.kind },
      }),
    );
    changes.sort((first, second) => changeKey(first).localeCompare(changeKey(second), 'en'));
    if (
      !draft.simplification.trim() ||
      changes.some(
        ({ repository, path, purpose, estimate }) =>
          (repository !== undefined && (!isRelativePath(repository) || repository.includes('/'))) ||
          !isRelativePath(path) ||
          !purpose ||
          /\p{Cc}/u.test(purpose) ||
          (estimate.kind === 'move' &&
            (!isRelativePath(estimate.destination) || estimate.destination === path)),
      ) ||
      new Set(changes.map(changeKey)).size !== changes.length
    )
      throw new CommandRejectedError(
        'invalid-request',
        'Use unique repository-relative file paths and describe each expected change',
      );

    const tree = treeMarkdown(changes);
    const previous = this.current(sessionId, plan.id);
    const contextUnchanged =
      previous &&
      previous.simplification === draft.simplification &&
      previous.uncertainty === draft.uncertainty;
    const reusable =
      contextUnchanged &&
      (JSON.stringify(previous.changes) === JSON.stringify(changes) ||
        (draft.estimateCorrection?.trim() &&
          this.accepted(sessionId, plan.id) &&
          smallEstimateCorrection(previous.estimateBasis, changes)));
    if (previous && reusable)
      return this.store.putRecord<PreparationScope>(sessionId, 'preparation-scope', {
        ...previous,
        ...draft,
        changes,
        tree,
      });

    const revision = createHash('sha256')
      .update(
        JSON.stringify([
          plan.id,
          previous?.revision,
          changes,
          draft.simplification,
          draft.uncertainty,
        ]),
      )
      .digest('hex');
    const question = this.questions.ask(
      sessionId,
      actor,
      {
        requestId: `scope-${revision}`,
        subject: { kind: 'scope', planId: plan.id, revision },
        prompt: scopePrompt,
        evidence: draft.simplification,
        reason:
          draft.uncertainty ?? 'The user confirms the expected scope before full Plan drafting.',
        whyNow:
          'Agreement covers Plan drafting. Execution requires approval of the presented Plan.',
        blocking: true,
        options: [
          {
            id: 'agree',
            label: 'Agree to draft',
            consequence: 'Draft the Plan for this proposed scope.',
          },
          {
            id: 'request-changes',
            label: 'Request changes',
            consequence: 'Discuss what to change before drafting.',
          },
        ],
      },
      { markdown: tree },
    );
    const current = this.store.putRecord<PreparationScope>(sessionId, 'preparation-scope', {
      ...draft,
      changes,
      tree,
      id: plan.id,
      revision,
      questionId: question.id,
      estimateBasis: changes,
    });
    if (previous) this.questions.supersede(sessionId, previous.questionId);
    return current;
  }

  commands(): CommandRoutes<ScopeCommand> {
    return {
      'scope.show': {
        effects: [],
        run: ({ session }, { planId }) => {
          this.plan(session.id, planId);
          const current = this.current(session.id, planId);
          return current && { ...current, accepted: Boolean(this.accepted(session.id, planId)) };
        },
      },
      'scope.propose': {
        effects: ['planning'],
        run: ({ session, actor, leader, recordCommit }, { planId, proposal }) => {
          const plan = this.plan(session.id, planId);
          if (
            actor.kind === 'agent' &&
            !leader &&
            (!plan.assignmentId ||
              this.store.getAssignment(session.id, plan.assignmentId).nativeAgentId !==
                actor.nativeAgentId)
          )
            throw new CommandRejectedError(
              'forbidden',
              'Only the Session owner or current assignee may propose scope',
            );
          return recordStoredCommand(
            recordCommit,
            'scope.propose',
            this.propose(session.id, plan, actor, proposal),
          );
        },
      },
    };
  }
}
