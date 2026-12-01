import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { nativePiIncludesCoreGuidance } from '../../integrations/native-guidance.js';
import type { TeamCatalogEntry, TeamRegistry } from '../../integrations/team-loader.js';
import { isWithin } from '../../path-containment.js';
import { openRepositoryWorkspace } from '../../repository/workspace.js';
import {
  instructionHash,
  type InstructionCoverage,
  type InstructionRoot,
  type InstructionSeed,
} from './inventory.js';

interface InstructionSourceOptions {
  appRoot: string;
  environment: NodeJS.ProcessEnv;
  teams: Pick<TeamRegistry, 'catalog' | 'resolve'>;
}

export interface ResolvedInstructionSources {
  roots: InstructionRoot[];
  seeds: InstructionSeed[];
  unavailable: InstructionCoverage[];
  exactRoots?: ReadonlySet<string>;
}

const coreCatalogSchema = z.array(z.object({ path: z.string(), kind: z.enum(['rule', 'skill']) }));

/** Resolve shared guidance alongside repository roots already authorized by the caller. */
export async function resolveInstructionSources({
  appRoot,
  environment,
  teams,
  roots: workspaceRoots = [],
  selectTeam,
  includeCatalogSources = false,
}: InstructionSourceOptions & {
  roots?: readonly InstructionRoot[];
  selectTeam: (entry: TeamCatalogEntry) => boolean;
  includeCatalogSources?: boolean;
}): Promise<ResolvedInstructionSources> {
  const roots = [...workspaceRoots];
  const seeds: InstructionSeed[] = [];
  const unavailable: InstructionCoverage[] = [];
  const exactRoots = new Set<string>();
  function omit(rootId: string, relative: string, reason: string) {
    unavailable.push({
      rootId,
      path: relative,
      reason,
      state: 'inaccessible',
      applicability: 'unknown',
      observedLoaded: false,
    });
  }
  async function sourceRoot(
    id: string,
    kind: InstructionRoot['kind'],
    directory?: string,
    scope?: InstructionRoot['scope'],
  ) {
    if (!directory) return;
    if (!path.isAbsolute(directory)) {
      omit(id, '.', 'The configured source root is not an absolute directory.');
      return;
    }
    try {
      const root = await openRepositoryWorkspace(directory);
      roots.push({ id, kind, workspace: root, scope });
      return root;
    } catch {
      omit(id, '.', 'The configured source root could not be opened.');
    }
  }

  const core = await sourceRoot(
    'core-guidance',
    'core',
    path.join(appRoot, 'runtime', 'resources'),
  );
  if (core) {
    try {
      const catalogPath = await core.resolvePath('catalog.json', { kind: 'file' });
      const catalog = coreCatalogSchema.parse(
        JSON.parse(await readFile(catalogPath.absolute, 'utf8')),
      );
      for (const resource of catalog)
        seeds.push({
          rootId: 'core-guidance',
          path: resource.path,
          kind: resource.kind,
          scope: {
            authority: 'LTCook Core',
            harnesses: ['pi'],
            precedence: { subjectTo: ['Platform policy', 'Authorized user instructions'] },
          },
          applicability:
            resource.kind === 'rule' && nativePiIncludesCoreGuidance(resource.path)
              ? 'applies'
              : 'unknown',
        });
    } catch {
      omit('core-guidance', 'catalog.json', 'The authoritative Core catalog was not available.');
    }
  }
  await sourceRoot('global-guidance', 'global', environment.LTCOOK_GUIDANCE_DIR);
  await sourceRoot('shared-skills', 'global', environment.LTCOOK_SHARED_SKILLS_DIR);
  const piDirectory = environment.LTCOOK_PI_AUTH_DIR;
  if (
    piDirectory &&
    (await stat(path.join(piDirectory, 'skills')).catch(() => undefined))?.isDirectory()
  )
    await sourceRoot('native-pi-skills', 'harness', path.join(piDirectory, 'skills'));

  if (includeCatalogSources) {
    const home = environment.HOME || homedir();
    const codexDirectory = environment.CODEX_HOME || path.join(home, '.codex');
    const scope = { authority: 'Codex user configuration', harnesses: ['codex'] };
    if (
      path.isAbsolute(codexDirectory) &&
      (await stat(codexDirectory).catch(() => undefined))?.isDirectory()
    ) {
      if (await sourceRoot('codex-user-instructions', 'global', codexDirectory, scope)) {
        exactRoots.add('codex-user-instructions');
        for (const name of ['AGENTS.override.md', 'AGENTS.md'])
          seeds.push({
            rootId: 'codex-user-instructions',
            path: name,
            kind: 'rule',
            scope,
          });
      }
      const skills = path.join(codexDirectory, 'skills');
      if ((await stat(skills).catch(() => undefined))?.isDirectory())
        await sourceRoot('codex-user-skills', 'global', skills, scope);
    } else if (environment.CODEX_HOME) {
      omit(
        'codex-user-instructions',
        '.',
        'The configured Codex home is unavailable or not absolute.',
      );
    }
    const shared = path.join(home, '.agents', 'skills');
    if (path.isAbsolute(shared) && (await stat(shared).catch(() => undefined))?.isDirectory())
      await sourceRoot('user-agent-skills', 'global', shared, { authority: 'User agent skills' });
  }

  for (const entry of teams.catalog()) {
    if (entry.status !== 'installed' || !selectTeam(entry)) continue;
    const id = `team-${entry.selection}`;
    const teamRoot = await sourceRoot(
      id,
      'team',
      path.join(appRoot, 'teams', entry.selection, 'resources'),
      includeCatalogSources ? { conditions: { teamId: entry.teamId } } : undefined,
    );
    if (!teamRoot) continue;
    const definition = teams.resolve(entry.selection).definition;
    for (const resource of definition.resources) {
      if (!resource.url.startsWith('file:')) continue;
      const absolute = fileURLToPath(resource.url);
      if (!isWithin(teamRoot.root, absolute)) continue;
      const members = definition.members.filter(
        ({ rules, skills }) => rules.includes(resource.path) || skills.includes(resource.path),
      );
      seeds.push({
        rootId: id,
        path: path.relative(teamRoot.root, absolute).split(path.sep).join('/'),
        kind: resource.kind,
        applicability: members.length && resource.kind === 'rule' ? 'applies' : 'unknown',
        scope: {
          authority: 'Installed Team',
          actors: members.map(({ key }) => key),
          harnesses: ['pi'],
        },
      });
    }
  }
  return { roots, seeds, unavailable, ...(exactRoots.size ? { exactRoots } : {}) };
}

/** Resolve the same workspace and Team scope for existing Instruction Audit runs. */
export async function resolveAuditWorkspaceSources({
  id,
  directory,
  listTeamIds,
  teamSelection,
  ...options
}: InstructionSourceOptions & {
  id: string;
  directory: string;
  listTeamIds: (directory: string) => ReadonlySet<string>;
  teamSelection?: string;
}) {
  const checkout = await openRepositoryWorkspace(directory);
  const teamIds = listTeamIds(checkout.root);
  return {
    id,
    identity: instructionHash(JSON.stringify([id, checkout.root, checkout.cacheIdentity])),
    ...(await resolveInstructionSources({
      ...options,
      roots: [{ id: 'workspace', kind: 'workspace', workspace: checkout }],
      selectTeam: ({ teamId, selection }) =>
        teamIds.size ? teamIds.has(teamId) : selection === (teamSelection || 'default-minimal'),
    })),
  };
}
