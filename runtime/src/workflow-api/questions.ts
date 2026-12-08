import { Type, type Static } from 'typebox';
import type { RuntimeActor } from './index.js';

const id = Type.String({ minLength: 1, maxLength: 200 });
const text = Type.String({ minLength: 1, maxLength: 4000 });
const strict = { additionalProperties: false };

export const QuestionSubjectSchema = Type.Union([
  Type.Object({ kind: Type.Literal('session') }, strict),
  Type.Object({ kind: Type.Literal('design'), planId: id }, strict),
  Type.Object({ kind: Type.Literal('plan'), planId: id }, strict),
  Type.Object({ kind: Type.Literal('task'), taskId: id }, strict),
  Type.Object({ kind: Type.Literal('workflow-publication'), planId: id, followUpId: id }, strict),
  Type.Object(
    {
      kind: Type.Literal('scope'),
      planId: id,
      revision: Type.String({ pattern: '^[a-f0-9]{64}$' }),
    },
    strict,
  ),
  Type.Object(
    {
      kind: Type.Literal('plan-approval'),
      planId: id,
      presentationId: id,
      revision: Type.String({ pattern: '^[a-f0-9]{64}$' }),
      goal: Type.Optional(
        Type.Object(
          {
            goalId: id,
            revision: Type.String({ pattern: '^[a-f0-9]{64}$' }),
            expectedVersion: Type.Integer({ minimum: 1 }),
          },
          strict,
        ),
      ),
    },
    strict,
  ),
]);

export const QuestionDraftSchema = Type.Object(
  {
    requestId: id,
    subject: QuestionSubjectSchema,
    prompt: text,
    evidence: text,
    reason: text,
    whyNow: text,
    blocking: Type.Boolean(),
    options: Type.Array(Type.Object({ id, label: id, consequence: text }, strict), { maxItems: 8 }),
    recommendation: Type.Optional(text),
  },
  strict,
);

export const QuestionAnswerSchema = Type.Union([
  Type.Object({ kind: Type.Literal('option'), optionId: id }, strict),
  Type.Object({ kind: Type.Literal('text'), text }, strict),
]);

export const QuestionCommandSchemas = [
  Type.Object({ type: Type.Literal('question.ask'), question: QuestionDraftSchema }, strict),
  Type.Object({ type: Type.Literal('question.list') }, strict),
  Type.Object(
    {
      type: Type.Literal('question.answer'),
      questionId: id,
      expectedRevision: Type.Integer({ minimum: 1 }),
      answer: QuestionAnswerSchema,
    },
    strict,
  ),
] as const;

export type QuestionSubject = Static<typeof QuestionSubjectSchema>;
export type QuestionDraft = Static<typeof QuestionDraftSchema>;
export type QuestionAnswer = Static<typeof QuestionAnswerSchema>;
export type QuestionRecord = QuestionDraft & {
  id: string;
  sessionId: string;
  proposer: RuntimeActor;
  revision: number;
  createdAt: string;
  attachment?: { markdown: string };
} & (
    | { status: 'pending' | 'superseded' }
    | {
        status: 'answered';
        answer: QuestionAnswer;
        answeredAt: string;
        answeredBy: 'user';
        deliveredAt?: string;
      }
  );
