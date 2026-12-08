import { createHash } from 'node:crypto';
import {
  hasStandingWorkflowGrant,
  subscribedToWorkflowEvent,
  type UserWorkflowEvent,
  type UserWorkflowProfile,
} from '../integrations/user-workflow-profile.js';
import type { CoordinationStore } from '../storage/coordination.js';
import type { RuntimeEvent } from '../workflow-api/index.js';
import type { DeliverBinding } from '../operations/deliver-service.js';
import type { Questions } from './questions.js';

const eventRecords = 'confirmed-workflow-event';
const publicationRecords = 'workflow-follow-up';
export const workflowPublicationRecord = publicationRecords;

export interface ConfirmedWorkflowEvent {
  id: string;
  type: UserWorkflowEvent;
  planId: string;
  revision: string;
}

export interface WorkflowPublicationTarget {
  repository: string;
  targetBranch: string;
  branch: string;
  visibility: 'private' | 'public';
  scopeId: string;
  checkoutIncarnation?: string;
  source: string;
}
export interface WorkflowFollowUpSource {
  title: string;
  markdown: string;
  roots: string[];
  binding?: DeliverBinding;
  design?: { path: string; revision: string };
  paths: ReadonlySet<string>;
}

type PublicationResult =
  | { kind: 'published'; url: string }
  | {
      kind: 'blocked' | 'uncertain';
      reason: string;
    };

export interface WorkflowFollowUp {
  id: string;
  event: ConfirmedWorkflowEvent;
  target?: WorkflowPublicationTarget;
  questionId?: string;
  status: 'pending' | 'declined' | 'publishing' | 'published' | 'blocked' | 'uncertain';
  detail?: string;
  url?: string;
}

export interface WorkflowFollowUpPorts {
  current(sessionId: string, event: ConfirmedWorkflowEvent): boolean;
  initialized(sessionId: string): boolean;
  targets(
    sessionId: string,
    event: ConfirmedWorkflowEvent,
    signal: AbortSignal,
  ): Promise<WorkflowPublicationTarget[] | { reason: string }>;
  publish(
    sessionId: string,
    record: WorkflowFollowUp & { target: WorkflowPublicationTarget },
    priorIssueUrl: string | undefined,
    signal: AbortSignal,
  ): Promise<PublicationResult>;
  emit(event: RuntimeEvent): void;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function destination({ repository, targetBranch, branch }: WorkflowPublicationTarget) {
  return { repository: repository.toLowerCase(), targetBranch, branch };
}

export class WorkflowFollowUps {
  private readonly processing = new Map<string, boolean>();
  private readonly publishingPlans = new Map<string, string>();
  private readonly shutdown = new AbortController();
  constructor(
    private readonly store: CoordinationStore,
    private readonly questions: Questions,
    private readonly profile: UserWorkflowProfile | undefined,
    private readonly ports: WorkflowFollowUpPorts,
  ) {}

  confirm(sessionId: string, event: ConfirmedWorkflowEvent): void {
    if (this.profile?.subscriptions.some(({ event: type }) => type === event.type))
      this.store.putRecord(sessionId, eventRecords, event);
  }

  project(sessionId: string): WorkflowFollowUp[] {
    return this.store.records(sessionId, publicationRecords);
  }

  isPublishingPlan(sessionId: string, planId: string): boolean {
    return this.publishingPlans.get(sessionId) === planId;
  }

  designIssue(
    sessionId: string,
    planId: string,
    repository: string,
    targetBranch: string,
  ): string | undefined {
    return this.project(sessionId).findLast(
      (item) =>
        item.event.type === 'design.finished' &&
        item.event.planId === planId &&
        item.target?.repository.toLowerCase() === repository.toLowerCase() &&
        item.target.targetBranch === targetBranch &&
        item.status === 'published',
    )?.url;
  }

  assertPublishing(sessionId: string, record: WorkflowFollowUp): void {
    const current = this.store.record<WorkflowFollowUp>(sessionId, publicationRecords, record.id);
    if (
      this.shutdown.signal.aborted ||
      current?.status !== 'publishing' ||
      current.event.id !== record.event.id ||
      JSON.stringify(current.target) !== JSON.stringify(record.target) ||
      !this.ports.current(sessionId, record.event)
    )
      throw new Error('The publication approval or destination changed.');
  }

  retry(sessionId: string, id: string): void {
    const record = this.store.record<WorkflowFollowUp>(sessionId, publicationRecords, id);
    if (
      !record ||
      !['blocked', 'uncertain'].includes(record.status) ||
      !this.ports.current(sessionId, record.event)
    )
      throw new Error('No retryable publication is available.');
    this.queue(sessionId);
  }

  close(): void {
    this.shutdown.abort();
  }

  queue(sessionId: string): void {
    if (
      !this.profile?.subscriptions.length ||
      this.shutdown.signal.aborted ||
      !this.ports.initialized(sessionId)
    )
      return;
    if (this.processing.has(sessionId)) {
      this.processing.set(sessionId, true);
      return;
    }
    this.processing.set(sessionId, false);
    void this.process(sessionId)
      .catch(() => undefined)
      .finally(() => {
        const again = this.processing.get(sessionId);
        this.processing.delete(sessionId);
        if (again) this.queue(sessionId);
      });
  }

  private save(sessionId: string, record: WorkflowFollowUp): void {
    const previous = this.store.record<WorkflowFollowUp>(sessionId, publicationRecords, record.id);
    if (JSON.stringify(previous) === JSON.stringify(record)) return;
    this.store.putRecord(sessionId, publicationRecords, record);
    this.ports.emit({ type: 'workflow.follow-up.changed', sessionId, planId: record.event.planId });
  }

  private async process(sessionId: string): Promise<void> {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(90_000)]);
    for (const event of this.store.records<ConfirmedWorkflowEvent>(sessionId, eventRecords)) {
      signal.throwIfAborted();
      if (!this.ports.current(sessionId, event)) continue;
      const found = await this.ports.targets(sessionId, event, signal).catch(() => ({
        reason: 'The publication destination could not be verified.',
      }));
      signal.throwIfAborted();
      const unavailableId = digest([sessionId, event.id, 'destination']);
      if ('reason' in found) {
        this.save(sessionId, { id: unavailableId, event, status: 'blocked', detail: found.reason });
        continue;
      }
      const targets = found.filter((target) =>
        subscribedToWorkflowEvent(this.profile!, { event: event.type, ...destination(target) }),
      );
      for (const target of targets) {
        if (!this.ports.current(sessionId, event)) break;
        await this.publish(sessionId, event, target, signal);
      }
    }
  }

  private async publish(
    sessionId: string,
    event: ConfirmedWorkflowEvent,
    target: WorkflowPublicationTarget,
    signal: AbortSignal,
  ): Promise<void> {
    const id = digest([sessionId, event.planId, event.type, event.revision, destination(target)]);
    const previous = this.store.record<WorkflowFollowUp>(sessionId, publicationRecords, id);
    if (previous?.status === 'published' || previous?.status === 'declined') return;
    const record = { id, event, target, status: 'pending' } as const;
    let questionId = previous?.questionId;
    if (previous?.target && JSON.stringify(previous.target) !== JSON.stringify(target)) {
      this.save(sessionId, {
        ...previous,
        status: 'blocked',
        detail: 'The approved checkout or publication destination changed.',
      });
      return;
    }
    if (
      !hasStandingWorkflowGrant(this.profile!, {
        event: event.type,
        ...destination(target),
        visibility: target.visibility,
      })
    ) {
      const action =
        event.type === 'design.finished'
          ? 'Publish the completed Design as a feature-request issue'
          : 'Publish the complete presented Plan to a draft pull request';
      const [sourceKind, sourceRevision] = target.source.split(':');
      const consequence =
        event.type === 'design.finished'
          ? 'Create a feature-request issue containing the frozen Design.'
          : sourceKind === 'design'
            ? `Commit the eligible Design snapshot if needed, push it to the work branch, and publish the frozen Plan on its draft pull request. Design snapshot \`${sourceRevision}\`.`
            : `Push the scoped work branch at \`${sourceRevision ?? target.source}\` and publish the frozen Plan on its draft pull request.`;
      if (!previous) this.save(sessionId, record);
      const question = questionId
        ? this.questions.get(sessionId, questionId)
        : this.questions.ask(
            sessionId,
            { kind: 'user' },
            {
              requestId: `publication-${id}`,
              subject: { kind: 'workflow-publication', planId: event.planId, followUpId: id },
              prompt: `${action} in ${target.repository}?`,
              reason: 'This action shares the frozen workflow document on GitHub.',
              evidence: `Revision ${event.revision.slice(0, 12)} · ${target.visibility} · ${target.branch} → ${target.targetBranch}`,
              whyNow: 'The workflow event is confirmed and the destination has been verified.',
              blocking: false,
              options: [
                { id: 'publish', label: 'Publish', consequence },
                {
                  id: 'decline-publication',
                  label: 'Keep local',
                  consequence: 'Keep reviewing locally.',
                },
              ],
            },
          );
      if (!question) return;
      questionId = question.id;
      if (question.status !== 'answered') {
        this.save(sessionId, { ...record, questionId });
        return;
      }
      if (question.answer.kind !== 'option' || question.answer.optionId !== 'publish') {
        this.save(sessionId, { ...record, questionId, status: 'declined' });
        return;
      }
    }
    signal.throwIfAborted();
    this.publishingPlans.set(sessionId, event.planId);
    this.save(sessionId, { ...record, questionId, status: 'publishing' });
    const priorIssueUrl = this.designIssue(
      sessionId,
      event.planId,
      target.repository,
      target.targetBranch,
    );
    const result = await this.ports
      .publish(sessionId, { ...record, questionId }, priorIssueUrl, signal)
      .catch(() => ({
        kind: 'uncertain' as const,
        reason: 'The remote effect could not be confirmed.',
      }))
      .finally(() => this.publishingPlans.delete(sessionId));
    if (this.shutdown.signal.aborted) return;
    this.save(
      sessionId,
      result.kind === 'published'
        ? { ...record, questionId, status: 'published', url: result.url }
        : { ...record, questionId, status: result.kind, detail: result.reason },
    );
  }
}
