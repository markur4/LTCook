import { Type, type Static } from 'typebox';

const description = Type.String({ minLength: 1, maxLength: 1000 });
const relativePath = Type.String({ minLength: 1, maxLength: 320 });
const digest = Type.String({ pattern: '^[a-f0-9]{64}$' });
const strict = { additionalProperties: false };

const ChangeEstimateSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('lines'),
      added: Type.Integer({ minimum: 0, maximum: 100000 }),
      removed: Type.Integer({ minimum: 0, maximum: 100000 }),
    },
    strict,
  ),
  Type.Object({ kind: Type.Literal('move'), destination: relativePath }, strict),
  Type.Object({ kind: Type.Literal('binary') }, strict),
  Type.Object({ kind: Type.Literal('unknown') }, strict),
]);

const ScopeChangeSchema = Type.Object(
  {
    repository: Type.Optional(relativePath),
    path: relativePath,
    purpose: description,
    generated: Type.Optional(Type.Boolean()),
    estimate: ChangeEstimateSchema,
  },
  strict,
);

export const ScopeProposalSchema = Type.Object(
  {
    designDigest: digest,
    repositories: Type.Optional(
      Type.Array(
        Type.Object(
          { name: relativePath, root: Type.String({ minLength: 1, maxLength: 4096 }) },
          strict,
        ),
        { minItems: 1, maxItems: 16 },
      ),
    ),
    changes: Type.Array(ScopeChangeSchema, { maxItems: 160 }),
    simplification: description,
    uncertainty: Type.Optional(description),
    estimateCorrection: Type.Optional(description),
  },
  strict,
);

export const ScopeCommandSchemas = [
  Type.Object(
    {
      type: Type.Literal('scope.propose'),
      planId: Type.String({ minLength: 1 }),
      proposal: ScopeProposalSchema,
    },
    strict,
  ),
  Type.Object(
    {
      type: Type.Literal('scope.show'),
      planId: Type.String({ minLength: 1 }),
    },
    strict,
  ),
] as const;

export type ScopeProposal = Static<typeof ScopeProposalSchema>;
export type ScopeChange = Static<typeof ScopeChangeSchema>;
export type PreparationScope = ScopeProposal & {
  id: string;
  revision: string;
  questionId: string;
  tree: string;
  estimateBasis: ScopeChange[];
  repositories: NonNullable<ScopeProposal['repositories']>;
};
