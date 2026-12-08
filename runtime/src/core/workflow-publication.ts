import type {
  DeliverBinding,
  DeliverMutation,
  DeliverRecord,
} from '../operations/deliver-service.js';
import type { DeliverPublicationState } from '../operations/deliver-publication.js';
import type { DeliverRemoteResult } from '../operations/deliver-remote.js';
import type { PassWorktreeRecord } from '../integrations/pass-worktree-preparation.js';
import type { DeliverAction, DeliverInput, DeliverResult } from '../tools/deliver.js';
import type { ToolContext } from '../tools/types.js';
import type { PlanningRecord, RuntimeEvent } from '../workflow-api/index.js';
import type { GoalRecord } from './goal.js';
import { workflowAnchorCheckout } from './workflow-documents.js';

export const deliverPublicationActions = new Set<DeliverAction>([
  'publish-document',
  'publish-index',
  'set-lifecycle',
]);

interface WorkflowPublicationDependencies {
  invokeDelivery?: (input: DeliverInput, context: ToolContext) => Promise<DeliverResult>;
  closed(): boolean;
  initialized(sessionId: string): boolean;
  leaderAgentId(sessionId: string): string | undefined | null;
  plan(sessionId: string, planId: string): PlanningRecord;
  goal(sessionId: string, planId: string): GoalRecord | undefined;
  checkoutRecords(sessionId: string): PassWorktreeRecord[];
  preparationCheckoutId(planId: string): string;
  deliveryScopeIds(sessionId: string): string[];
  deliverBinding(
    sessionId: string,
    agentId: string,
    action: DeliverAction,
    mutation?: DeliverMutation,
    scope?: string,
  ): DeliverBinding;
  deliverJournal(
    binding: Pick<DeliverBinding, 'sessionId' | 'passId' | 'scopeId'>,
  ): readonly DeliverRecord[];
  profileOwnsPlanPublication(binding: DeliverBinding): boolean;
  designIssue(
    sessionId: string,
    planId: string,
    repository: string,
    targetBranch: string,
  ): string | undefined;
  writeDeliveryTasks(binding: DeliverBinding): void;
  emit(event: RuntimeEvent): void;
}

export class WorkflowPublication {
  private readonly deliveryUpdates = new Map<string, boolean>();

  constructor(private readonly dependencies: WorkflowPublicationDependencies) {}

  queue(sessionId: string): void {
    if (
      !this.dependencies.invokeDelivery ||
      this.dependencies.closed() ||
      !this.dependencies.initialized(sessionId)
    )
      return;
    if (this.deliveryUpdates.has(sessionId)) {
      this.deliveryUpdates.set(sessionId, true);
      return;
    }
    this.deliveryUpdates.set(sessionId, false);
    void this.publishWorkflow(sessionId)
      .catch(() => this.dependencies.emit({ type: 'delivery.publication-pending', sessionId }))
      .finally(() => {
        const refresh = this.deliveryUpdates.get(sessionId);
        this.deliveryUpdates.delete(sessionId);
        if (refresh) this.queue(sessionId);
      });
  }

  private async publishWorkflow(sessionId: string): Promise<void> {
    const agentId = this.dependencies.leaderAgentId(sessionId);
    if (!agentId || !this.dependencies.invokeDelivery) return;
    const observedRemotes = new Map<string, DeliverRemoteResult>();
    for (const scope of this.dependencies.deliveryScopeIds(sessionId)) {
      if (this.dependencies.closed()) return;
      let binding: DeliverBinding;
      try {
        binding = this.dependencies.deliverBinding(sessionId, agentId, 'status', undefined, scope);
      } catch {
        continue;
      }
      try {
        await this.publishWorkflowScope(binding, scope, observedRemotes);
      } catch {
        this.dependencies.emit({ type: 'delivery.publication-pending', sessionId });
      }
    }
  }

  private async publishWorkflowScope(
    binding: DeliverBinding,
    scope: string,
    observedRemotes: Map<string, DeliverRemoteResult>,
  ): Promise<void> {
    const { sessionId, agentId } = binding;
    this.dependencies.writeDeliveryTasks(binding);
    if (!binding.remoteRepository || !binding.planId || binding.phase === 'preparation') return;
    const plan = this.dependencies.plan(sessionId, binding.planId);
    if (plan.preparationOnly && binding.phase !== 'abandoned') return;
    const checkouts = this.dependencies.checkoutRecords(sessionId);
    const goal = this.dependencies.goal(sessionId, plan.id);
    const primary = workflowAnchorCheckout(
      plan,
      checkouts,
      this.dependencies.preparationCheckoutId(plan.id),
      goal?.skippedPassIds,
    );
    const anchorScope = primary?.deliveryScopeId ?? primary?.id;
    const context: ToolContext = {
      sessionId,
      agentId,
      workspaceRoot: binding.worktreeRetired ? binding.repositoryRoot : binding.worktree,
      workspaceFileAccess: false,
      signal: AbortSignal.timeout(90_000),
    };
    const invoke = async (input: DeliverInput) => {
      if (this.dependencies.closed()) return { status: 'blocked' } satisfies DeliverResult;
      const selection = input.deliveryScopeId ?? scope;
      const current = this.dependencies.deliverBinding(
        sessionId,
        agentId,
        input.action,
        undefined,
        selection,
      );
      if (
        selection === scope &&
        (current.scopeId !== scope ||
          current.passId !== binding.passId ||
          current.phase !== binding.phase ||
          current.worktreeIncarnation !== binding.worktreeIncarnation ||
          current.worktreeRetired !== binding.worktreeRetired ||
          current.remoteRepository !== binding.remoteRepository)
      )
        throw new Error('The publication scope changed.');
      return this.dependencies.invokeDelivery!({ ...input, deliveryScopeId: selection }, context);
    };
    let status = await invoke({ action: 'status' });
    if (status.status !== 'success') return;
    const queued = status.recovery as Array<{ id: string; action: DeliverAction }> | undefined;
    const journal = this.dependencies.deliverJournal(binding);
    for (const operation of queued ?? []) {
      if (journal.some(({ id, followUpId }) => id === operation.id && followUpId)) continue;
      if (
        deliverPublicationActions.has(operation.action) ||
        operation.action === 'pr' ||
        (binding.phase === 'abandoned' && operation.action === 'abandon')
      )
        await invoke({ action: 'recover', operationId: operation.id });
    }
    if (binding.phase === 'abandoned') {
      await invoke({ action: 'abandon' });
      return;
    }
    if (queued?.length) status = await invoke({ action: 'status' });
    if (goal?.approvedLink && ['pausing', 'paused'].includes(goal.status)) return;
    const remote = status.remote as DeliverRemoteResult | undefined;
    if (!remote?.pullRequest) return;
    if (binding.scopeId === anchorScope && !this.dependencies.profileOwnsPlanPublication(binding)) {
      if (goal) await invoke({ action: 'publish-document', document: 'goal' });
      await invoke({ action: 'publish-document', document: 'plan' });
    }
    await invoke({ action: 'publish-document', document: 'tasks' });
    const currentLabel = (status.publication as DeliverPublicationState | undefined)?.lifecycle;
    if (binding.worktreeRetired || remote.pullRequestState === 'MERGED')
      await invoke({ action: 'set-lifecycle', label: null });
    else if (currentLabel !== 'failed-implementation' && currentLabel !== 'failed-integration')
      await invoke({ action: 'set-lifecycle', label: 'in-progress' });
    status = await invoke({ action: 'status' });
    const state = status.publication as DeliverPublicationState | undefined;
    if (!state || status.status !== 'success') return;
    const published = status.remote as DeliverRemoteResult | undefined;
    if (published?.status === 'success') observedRemotes.set(scope, published);
    const worktrees = checkouts.filter(
      (record) => record.passId && plan.passIds?.includes(record.passId),
    );
    const anchor =
      anchorScope && anchorScope !== binding.scopeId
        ? await invoke({ action: 'status', deliveryScopeId: anchorScope })
        : undefined;
    const anchorPublication = anchor?.publication as DeliverPublicationState | undefined;
    const anchorRemote = anchor?.remote as DeliverRemoteResult | undefined;
    if (anchorScope && anchorRemote?.status === 'success')
      observedRemotes.set(anchorScope, anchorRemote);
    const sameRepository = Boolean(
      primary?.remoteRepository &&
      primary.remoteRepository.toLowerCase() === binding.remoteRepository?.toLowerCase(),
    );
    const isPublicLink = (remote: DeliverRemoteResult | undefined, url: string) =>
      remote?.status === 'success' && remote.privateRepository === false && remote.url === url;
    const anchorVisible =
      sameRepository || (anchorPublication && isPublicLink(anchorRemote, anchorPublication.url));
    const publishedLinks = worktrees.flatMap((record) => {
      if (!record.passId || !record.remoteRepository) return [];
      const history = this.dependencies.deliverJournal({
        sessionId,
        passId: record.passId,
        scopeId: record.deliveryScopeId ?? record.id,
      });
      const last = history.findLast(
        ({ outcome }) =>
          outcome.status === 'success' && Boolean(outcome.url || outcome.publication?.url),
      );
      const url = last?.outcome.publication?.url ?? last?.outcome.url;
      return url
        ? [{ url, repository: record.remoteRepository, scope: record.deliveryScopeId ?? record.id }]
        : [];
    });
    const publicLinks = new Set<string>();
    if (
      publishedLinks.some(
        ({ repository }) =>
          repository !== binding.remoteRepository || repository !== primary?.remoteRepository,
      )
    ) {
      await Promise.all(
        publishedLinks.map(async (link) => {
          let remote = observedRemotes.get(link.scope);
          if (!remote) {
            try {
              const status = await invoke({ action: 'status', deliveryScopeId: link.scope });
              remote = status.remote as DeliverRemoteResult | undefined;
              if (remote?.status === 'success') observedRemotes.set(link.scope, remote);
            } catch {
              // > A publication target may link only to public PRs with verified visibility.
              return;
            }
          }
          if (isPublicLink(remote, link.url)) publicLinks.add(link.url);
        }),
      );
    }
    const siblings = publishedLinks
      .filter(
        ({ url, repository }) =>
          url !== state.url && (repository === binding.remoteRepository || publicLinks.has(url)),
      )
      .map(({ url }) => url);
    if (anchorPublication?.url && anchorVisible && anchorPublication.url !== state.url)
      siblings.push(anchorPublication.url);
    const title =
      anchorScope === scope
        ? plan.title
        : `Pass ${(plan.passIds?.indexOf(binding.passId) ?? -1) + 1} of ${plan.passIds?.length ?? 0}`;
    await invoke({
      action: 'publish-index',
      body: this.workflowIndex(
        plan,
        title,
        state,
        siblings,
        this.dependencies.designIssue(
          sessionId,
          plan.id,
          binding.remoteRepository,
          binding.targetBranch,
        ),
      ),
    });
    if (
      anchorScope &&
      anchorPublication &&
      anchorPublication.url !== state.url &&
      (sameRepository || isPublicLink(published, state.url))
    ) {
      const known = publishedLinks
        .filter(
          ({ url, repository }) =>
            url !== anchorPublication.url &&
            (repository === primary?.remoteRepository || publicLinks.has(url)),
        )
        .map(({ url }) => url);
      await invoke({
        action: 'publish-index',
        body: this.workflowIndex(
          plan,
          plan.title,
          anchorPublication,
          [...known, state.url],
          primary?.remoteRepository &&
            this.dependencies.designIssue(
              sessionId,
              plan.id,
              primary.remoteRepository,
              primary.intent.targetBranch,
            ),
        ),
        deliveryScopeId: anchorScope,
      });
    }
  }

  private workflowIndex(
    plan: PlanningRecord,
    title: string,
    state: DeliverPublicationState,
    related: string[],
    designIssue?: string,
  ): string {
    const names = {
      goal: 'Goal',
      design: 'Design',
      plan: 'Plan',
      tasks: 'Tasks',
      report: 'Pass report',
    };
    const links = Object.entries(state.documents ?? {}).flatMap(([kind, document]) =>
      document.parts.map(({ url }, index) => {
        const title = names[kind as keyof typeof names];
        return `[${title}${document.parts.length > 1 ? ` (${index + 1})` : ''}](${url})`;
      }),
    );
    const pulls = [...new Set(related)]
      .sort()
      .map((url) => `- [Pass PR](${url})`)
      .join('\n');
    return [
      `### ${title}`,
      `Plan status: ${plan.stage}`,
      links.join(' · '),
      ...(designIssue ? [`[Design issue](${designIssue})`] : []),
      pulls,
    ]
      .filter(Boolean)
      .join('\n\n');
  }
}
