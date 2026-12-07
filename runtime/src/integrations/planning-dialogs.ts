import type { createHostClient } from '@getpaseo/client/node';
import type {
  DecisionPresentation,
  PlanningRecord,
  RuntimeController,
} from '../workflow-api/index.js';
import type { PaseoHost } from './paseo.js';
import { formatPresentedPlan } from '../paseo-plugin/shared/plan-markdown.js';

type DaemonEvent = Parameters<Parameters<ReturnType<typeof createHostClient>['subscribe']>[0]>[0];
export type PlanningDialogEvent = Extract<
  DaemonEvent,
  { type: 'agent_permission_request' | 'agent_permission_resolved' }
>;
type DialogContext = Omit<DecisionPresentation, 'nativeAgentId' | 'requestId'>;
const PREFIX = '[LTCook decision ';
export function decisionTitle(context: DialogContext, prompt: string): string {
  return `${PREFIX}${Buffer.from(JSON.stringify(context)).toString('base64url')}] ${prompt}`;
}

/** Render the registered snapshot and its execution scope for native confirmation. */
export function formatPlanForApproval(plan: NonNullable<PlanningRecord['presented']>): string {
  return [
    `Plan revision: ${plan.revision}`,
    ...(plan.id ? [`Presentation: ${plan.id}`] : []),
    `Pass scope:\n${JSON.stringify(plan.passSpecs, null, 2)}`,
    formatPresentedPlan(plan),
  ].join('\n\n');
}

/** Consume only authenticated parent-host events; native tool return values are never answers. */
export function connectPlanningDialogs(
  host: Pick<PaseoHost, 'subscribePlanningDialogs'>,
  runtime: RuntimeController,
): () => void {
  const bindings = new Map<string, DecisionPresentation>();
  return host.subscribePlanningDialogs(async (event) => {
    if (event.type === 'agent_permission_request') {
      if (event.request.kind !== 'question' || event.request.provider !== 'pi') return;
      const title = event.request.title;
      if (!title?.startsWith(PREFIX)) return;
      const end = title.indexOf('] ', PREFIX.length);
      if (end < 0) return;
      let context: unknown;
      try {
        context = JSON.parse(Buffer.from(title.slice(PREFIX.length, end), 'base64url').toString());
      } catch {
        return;
      }
      if (!context || typeof context !== 'object') return;
      const input = context as Record<string, unknown>;
      if (
        typeof input.sessionId !== 'string' ||
        typeof input.planId !== 'string' ||
        typeof input.decisionId !== 'string' ||
        (input.kind !== 'question' && input.kind !== 'approval')
      )
        return;
      if (!runtime.isAgentBound(input.sessionId, event.agentId)) return;
      const snapshot = runtime.snapshot(input.sessionId);
      const plan = snapshot.planning.find((item) => item.id === input.planId);
      if (!plan) return;
      let prompt: string | undefined;
      if (input.kind === 'question') {
        prompt = snapshot.decisions.find(
          (item) => item.id === input.decisionId && item.planId === input.planId,
        )?.prompt;
      } else {
        if (typeof input.revision !== 'string' || input.revision !== plan.revision) return;
        const registered = (await runtime.execute(
          input.sessionId,
          { kind: 'agent', nativeAgentId: event.agentId },
          { type: 'planning.show', planId: plan.id },
        )) as PlanningRecord;
        if (
          !registered.presented ||
          registered.presented.revision !== input.revision ||
          registered.presented.id !== input.presentationId
        )
          return;
        prompt = `Approve Plan ${plan.id}?\n\n${formatPlanForApproval(registered.presented)}`;
      }
      if (!prompt || title.slice(end + 2) !== prompt) return;
      const questions = event.request.input?.questions;
      if (!Array.isArray(questions) || questions.length !== 1) return;
      const question = questions[0];
      if (!question || typeof question !== 'object' || Array.isArray(question)) return;
      if (
        question.question !== title ||
        question.header !== 'Response' ||
        question.multiSelect !== false ||
        question.allowEmpty === true
      )
        return;
      const expectedOptions = input.kind === 'approval' ? [{ label: 'Yes' }, { label: 'No' }] : [];
      if (JSON.stringify(question.options) !== JSON.stringify(expectedOptions)) return;
      const method = event.request.metadata?.extensionUiMethod;
      if (method !== (input.kind === 'approval' ? 'confirm' : 'input')) return;
      const presentation: DecisionPresentation = {
        sessionId: input.sessionId,
        planId: input.planId,
        decisionId: input.decisionId,
        kind: input.kind,
        ...(typeof input.revision === 'string' && { revision: input.revision }),
        ...(typeof input.presentationId === 'string' && { presentationId: input.presentationId }),
        nativeAgentId: event.agentId,
        requestId: event.request.id,
      };
      runtime.bindDecisionPresentation(presentation);
      bindings.set(`${event.agentId}:${event.request.id}`, presentation);
    } else {
      const binding = bindings.get(`${event.agentId}:${event.requestId}`);
      // > Missing request events after reconnect remain pending for authenticated CLI recovery.
      if (!binding) return;
      const response = event.resolution;
      const answers = response.behavior === 'allow' ? response.updatedInput?.answers : undefined;
      const answer =
        answers && typeof answers === 'object' && !Array.isArray(answers)
          ? (answers as Record<string, unknown>).Response
          : undefined;
      await runtime.resolveDecisionPresentation({
        ...binding,
        ...(typeof answer === 'string' && answer.trim()
          ? { answer: binding.kind === 'approval' ? answer.toLowerCase() : answer }
          : {}),
        cancelled: response.behavior === 'deny' || typeof answer !== 'string' || !answer.trim(),
      });
    }
  });
}
