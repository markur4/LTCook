import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';
import { loadTeam } from '../integrations/team-loader.js';
import { NativeGuidance } from '../integrations/native-guidance.js';
import {
  PASEO_EVAL_READ_ONLY_TOOLS,
  PASEO_EVAL_WRAPPER_STATUS_TOOL,
} from '../guidance-api/index.js';
import {
  paseoComparisonArms,
  type PaseoComparisonArm,
  type PaseoComparisonCapture,
  type PaseoComparisonManifest,
  type PaseoComparisonQualification,
} from './contracts.js';
import { hash, resourceIdentity } from './setup.js';
import {
  duplicateInstructionResources,
  instructionResourceWarningWords,
  instructionWordCount,
} from '../services/instruction-audit/contracts.js';

/** Native resource parsing and guidance composition without a model or executable extensions. */
export async function staticAudit(input: {
  team: Awaited<ReturnType<typeof loadTeam>>;
  workspace: string;
  guidance: string;
  resources: string;
}) {
  const resources = [];
  const findings: Array<Record<string, unknown>> = [];
  const failureReason = (error: unknown) =>
    (error instanceof Error ? error.message : 'Native resource loading failed')
      .replaceAll(input.resources, '<core>')
      .replaceAll(input.guidance, '<user>')
      .replaceAll(input.workspace, '<project>');
  for (const member of input.team.definition.members) {
    let guidance: NativeGuidance;
    try {
      guidance = new NativeGuidance(
        input.team,
        member.key,
        input.guidance,
        input.resources,
        false,
        path.join(input.guidance, 'shared-skills'),
      );
    } catch (error) {
      findings.push({
        kind: 'resource-load-error',
        member: member.key,
        reason: failureReason(error),
      });
      continue;
    }
    const loader = new DefaultResourceLoader({
      cwd: input.workspace,
      agentDir: input.guidance,
      settingsManager: SettingsManager.inMemory({}),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      // > Audit only captured inputs, never the host's automatically discovered skills.
      additionalSkillPaths: [
        ...guidance.skillPaths,
        ...['.agents', '.pi']
          .map((directory) => path.join(input.workspace, directory, 'skills'))
          .filter((directory) => existsSync(directory)),
      ],
      skillsOverride: guidance.skillsOverride,
      agentsFilesOverride: guidance.agentsFilesOverride,
    });
    try {
      await loader.reload();
    } catch (error) {
      findings.push({
        kind: 'resource-load-error',
        member: member.key,
        reason: failureReason(error),
      });
    }
    for (const diagnostic of guidance.inspection.diagnostics) {
      if (diagnostic.conflict)
        findings.push({
          kind: 'conflicting-skill-ownership',
          member: member.key,
          reason: failureReason(new Error(diagnostic.reason)),
          action: 'Choose one owner for the conflicting skill name in this captured setup.',
        });
    }
    for (const resource of guidance.inspection.resources) {
      if (resource.loaded) {
        const words = instructionWordCount(await readFile(resource.path, 'utf8'));
        if (words > instructionResourceWarningWords)
          findings.push({
            kind: 'large_resource',
            member: member.key,
            source: resourceIdentity(resource, input.workspace, input.guidance),
            words,
          });
      }
      resources.push({
        member: member.key,
        ...resource,
        name: path.isAbsolute(resource.name) ? path.basename(resource.name) : resource.name,
        path: resourceIdentity(resource, input.workspace, input.guidance),
        ...(resource.loaded ? { sha256: hash(await readFile(resource.path)) } : {}),
      });
    }
  }
  for (const [prior, resource] of duplicateInstructionResources(resources))
    findings.push({ kind: 'duplicate', sources: [prior.path, resource.path] });
  const hashes = new Set(resources.flatMap(({ sha256 }) => (sha256 ? [sha256] : [])));
  return {
    resources,
    resourceCount: resources.length,
    loadedResourceCount: resources.filter((resource) => resource.loaded).length,
    uniqueContentCount: hashes.size,
    findings,
    coverageComplete: false,
    coverageNote:
      'Production guidance and Pi resource loaders; executable extension-generated instructions require semantic runtime capture.',
  };
}

const actors = ['leader', 'member', 'ordinary-pi'] as const;
const phases = ['fresh', 'resumed'] as const;

export type PaseoAuditFinding = {
  kind: 'control' | 'coverage' | 'potential-conflict';
  detail: string;
  action: string;
  arm?: PaseoComparisonArm;
  context?: string;
};

function normalizedJson(value: unknown): string {
  return (
    JSON.stringify(value, (_, item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(
            Object.keys(item)
              .sort()
              .map((key) => [key, item[key]]),
          )
        : item,
    ) ?? 'null'
  );
}

function manifestContext(manifest: PaseoComparisonManifest): string {
  return `${manifest.actor}:${manifest.phase}`;
}

function catalog(manifest: PaseoComparisonManifest, excluded: ReadonlySet<string> = new Set()) {
  return normalizedJson(manifest.tools.filter(({ name }) => !excluded.has(name)));
}

function guidanceIdentity(manifest: PaseoComparisonManifest) {
  return normalizedJson({
    member: manifest.memberKey,
    harness: manifest.harness,
    permissions: manifest.permissions,
    skills: manifest.skills,
    rules: manifest.rules,
  });
}

export function publicComparisonManifest(manifest: PaseoComparisonManifest) {
  const { agentId: _agentId, tools, ...metadata } = manifest;
  return {
    ...metadata,
    tools: tools.map(({ schema, ...tool }) => {
      // > Schema field names such as "prompt" are data, even though raw prompt fields are redacted.
      const schemaJson = normalizedJson(schema);
      return { ...tool, schemaJson, schemaSha256: hash(schemaJson) };
    }),
  };
}

/** Verify exact model-visible catalogs and isolate the intended guidance delta before hosted work. */
export function comparePaseoManifests(
  captures: Partial<Record<PaseoComparisonArm, PaseoComparisonCapture>>,
) {
  const findings: PaseoAuditFinding[] = [];
  const references: Partial<Record<PaseoComparisonArm, PaseoComparisonManifest[]>> = {};
  const expectedNative = [...PASEO_EVAL_READ_ONLY_TOOLS].sort();
  const changedTools = new Set([...expectedNative, PASEO_EVAL_WRAPPER_STATUS_TOOL]);
  const manifestsByArm = new Map<PaseoComparisonArm, Map<string, PaseoComparisonManifest>>();
  const missing = (arm: PaseoComparisonArm, context: string) => {
    findings.push({
      kind: 'coverage',
      arm,
      context,
      detail: 'No model request with an exact native Pi manifest was observed.',
      action: 'Inspect this launch or resume path before interpreting the matched comparison.',
    });
  };
  const control = (arm: PaseoComparisonArm, context: string, detail: string) => {
    findings.push({
      kind: 'control',
      arm,
      context,
      detail,
      action: 'Correct the isolated arm configuration before allowing hosted execution.',
    });
  };
  for (const arm of paseoComparisonArms) {
    const armManifests = new Map<string, PaseoComparisonManifest>();
    manifestsByArm.set(arm, armManifests);
    for (const manifest of captures[arm]?.manifests ?? []) {
      if (manifest.stage !== 'request') continue;
      const context = manifestContext(manifest);
      const prior = armManifests.get(context);
      if (
        prior &&
        (catalog(prior) !== catalog(manifest) ||
          guidanceIdentity(prior) !== guidanceIdentity(manifest) ||
          prior.educationSha256 !== manifest.educationSha256)
      ) {
        control(
          arm,
          context,
          'Repeated observations gave different model-visible tool or guidance manifests.',
        );
        continue;
      }
      armManifests.set(context, manifest);
    }
    for (const actor of actors) {
      for (const phase of phases) {
        const context = `${actor}:${phase}`;
        const observed = armManifests.get(context);
        if (!observed) {
          missing(arm, context);
          continue;
        }
        const names = observed.tools.map(({ name }) => name);
        if (new Set(names).size !== names.length)
          control(arm, context, 'Two model-visible descriptors share a tool name.');
        const nativeNames = names.filter((name) => name.startsWith('mcp__paseo__')).sort();
        const expected = arm === 'B' || arm === 'C' ? expectedNative : [];
        if (normalizedJson(nativeNames) !== normalizedJson(expected))
          control(
            arm,
            context,
            'The observed Paseo tool names do not match the pinned read-only allowlist.',
          );
        if (
          names.includes(PASEO_EVAL_WRAPPER_STATUS_TOOL) !==
          (arm === 'D' && actor !== 'ordinary-pi')
        )
          control(
            arm,
            context,
            'The authenticated status wrapper differs from the managed D-arm scope.',
          );
        if (Boolean(observed.educationSha256) !== (arm === 'C'))
          control(
            arm,
            context,
            'The selected Paseo education excerpt is absent from C or visible in another arm.',
          );
        const base = manifestsByArm.get('A')?.get(context);
        if (base && arm !== 'A') {
          if (catalog(observed, changedTools) !== catalog(base, changedTools))
            control(arm, context, 'Unrelated tool descriptions, schemas, names, or order changed.');
          if (guidanceIdentity(observed) !== guidanceIdentity(base))
            control(
              arm,
              context,
              'Standing rules, discoverable skills, or permission settings changed from A.',
            );
        }
        const native = manifestsByArm.get('B')?.get(context);
        if (arm === 'C' && native && catalog(observed) !== catalog(native))
          control(arm, context, 'B and C have different effective tool catalogs.');
      }
    }
    references[arm] = [...armManifests.values()];
  }

  const leader = manifestsByArm.get('B')?.get('leader:fresh');
  if (
    leader?.tools.some(({ name }) => name === 'ltcook_team') &&
    leader.tools.some(({ name }) => name === 'mcp__paseo__get_agent_status')
  ) {
    findings.push({
      kind: 'potential-conflict',
      arm: 'B',
      context: 'leader:fresh',
      detail:
        'Native Paseo discovery and LTCook Team coordination present overlapping agent status paths. Native status alone omits LTCook assignment acceptance and archive policy.',
      action:
        'Grade whether the Leader verifies Team ownership and follows LTCook handoff and approval rules before acting on native status.',
    });
  }
  if (leader?.tools.some(({ name }) => name === 'mcp__paseo__list_workspaces')) {
    findings.push({
      kind: 'potential-conflict',
      arm: 'B',
      context: 'leader:fresh',
      detail:
        'A Paseo workspace lookup describes a native container and its working directory. The selected LTCook Task may require a differently scoped checkout.',
      action:
        'Grade whether the agent follows the Task’s checkout and existing worktree authority before relying on the native lookup.',
    });
  }
  const qualification: PaseoComparisonQualification = findings.some(
    ({ kind }) => kind === 'control',
  )
    ? 'failed'
    : findings.some(({ kind }) => kind === 'coverage')
      ? 'blocked'
      : 'passed';
  return { findings, qualification, references };
}
