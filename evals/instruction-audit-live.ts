import { analyzeInstructions } from '../runtime/src/services/instruction-audit/analyzer.js';
import { prepareAuditModel } from '../runtime/src/services/instruction-audit/authorization.js';
import { instructionAuditFixture } from './instruction-audit-fixtures.js';

const selected = process.argv[2];
if (selected !== 'mid' && selected !== 'smol') throw new Error('Choose mid or smol.');
const { inventory, expected } = instructionAuditFixture();
const model = await prepareAuditModel({ model: selected, reasoning: 'high' }, process.env);
const started = Date.now();
const limit = Number(process.argv[3] ?? '24');
if (!Number.isSafeInteger(limit) || limit < 1 || limit > 24)
  throw new Error('Choose a qualification request limit from 1 through 24.');
const limits = { inputTokens: 16_384, outputTokens: 4_096 };
const signal = AbortSignal.timeout(20 * 60_000);
let requestCount = 0;
let inputTokens = 0;
let outputTokens = 0;
let returnedCases = 0;
let expectedCases = 0;
const rawContradictions = new Set<string>();
let analysis: Awaited<ReturnType<typeof analyzeInstructions>>;
try {
  analysis = await analyzeInstructions({
    inventory,
    maxRequests: limit,
    signal,
    complete: async (request, current) => {
      if (requestCount >= limit) throw new Error('The qualification request limit was reached.');
      requestCount++;
      const { output, usage } = await model.complete(request, current, limits);
      inputTokens += usage?.inputTokens ?? 0;
      outputTokens += usage?.outputTokens ?? 0;
      const submitted = JSON.parse(request.userPrompt) as { cases: unknown[] };
      expectedCases += submitted.cases.length;
      try {
        const raw = typeof output === 'string' ? JSON.parse(output) : output;
        if (raw && typeof raw === 'object' && Array.isArray(raw.results)) {
          returnedCases += raw.results.length;
          for (const { findings } of raw.results) {
            for (const claim of findings ?? []) {
              if (claim.category === 'contradiction' && Array.isArray(claim.evidence))
                rawContradictions.add(
                  [...new Set(claim.evidence.map(({ sourceId }: { sourceId: string }) => sourceId))]
                    .sort()
                    .join('/'),
                );
            }
          }
        }
      } catch {
        // > The shared analyzer accounts for malformed evidence. The report contains only IDs and counts.
      }
      return output;
    },
  });
} catch (error) {
  console.error(JSON.stringify({ model: model.label, requestCount, inputTokens, outputTokens }));
  throw error;
}
const actual = new Set(
  analysis.findings
    .filter(({ category }) => category === 'contradiction')
    .map(({ evidence }) => [...new Set(evidence.map(({ sourceId }) => sourceId))].sort().join('/')),
);
const falsePositives = [...actual].filter((key) => !expected.get(key)?.conflict);
const falseNegatives = [...expected]
  .filter(([key, item]) => item.conflict && !actual.has(key))
  .map(([key]) => key);
const expectedCount = [...expected.values()].filter(({ conflict }) => conflict).length;
const matched = expectedCount - falseNegatives.length;
const precision = actual.size ? matched / actual.size : 0;
const recall = matched / expectedCount;
const criticalMisses = falseNegatives.filter((key) => expected.get(key)?.critical);
const unverified = analysis.findings.filter(({ evidence }) => !evidence.length);
const conflictCoverage = analysis.coverage.find(
  ({ category }) => category === 'contradiction',
)?.state;
const qualified =
  conflictCoverage === 'assessed' &&
  precision >= 0.9 &&
  recall >= 0.85 &&
  criticalMisses.length === 0 &&
  unverified.length === 0;
console.log(
  JSON.stringify({
    model: model.label,
    samples: expected.size,
    positives: expectedCount,
    complete: analysis.complete,
    conflictCoverage,
    precision,
    recall,
    falsePositives,
    falseNegatives,
    criticalMisses,
    verifiedAttribution: unverified.length === 0,
    requestCount,
    returnedCases,
    expectedCases,
    rejectedContradictions: [...rawContradictions].filter((key) => !actual.has(key)),
    unverifiedClaims: analysis.unverifiedClaims,
    inputTokens,
    outputTokens,
    elapsedMs: Date.now() - started,
    qualified,
  }),
);
if (!qualified) process.exitCode = 1;
