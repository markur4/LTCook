import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  canonicalModeId,
  modeManifestSchema,
  noMode,
  stockModes,
  type ModeCatalogEntry,
  type ModeHarness,
  type ModeManifest,
} from '../mode-api/index.js';
import { isWithin } from '../path-containment.js';

const declarationSchema = z.object({ ltcookMode: modeManifestSchema });
const excludedPathParts = new Set(['', '.', '..', '.cache', '.git', 'node_modules']);
const scopeChecklistPath = 'runtime/resources/modes/scope.md';

export interface ModePackage {
  manifest: ModeManifest;
  guidance: string;
  skills: readonly { path: string; text: string }[];
  templates: readonly { filename: string; bytes: Buffer }[];
}

function resourceFile(
  directory: string,
  relative: string,
  folder?: 'skills' | 'templates',
): string {
  const parts = relative.split('/');
  if (
    /[\\:\u0000-\u001f]/u.test(relative) ||
    parts.some((part) => excludedPathParts.has(part)) ||
    path.isAbsolute(relative) ||
    (folder && (parts.length < 2 || parts[0] !== folder))
  )
    throw new Error(`Invalid Mode resource path: ${relative}`);
  const file = path.join(directory, ...parts);
  if (!lstatSync(file).isFile() || !isWithin(directory, realpathSync(file)))
    throw new Error(`Mode resource must be a regular file in its package: ${relative}`);
  return file;
}

/** Read Mode packages from the application distribution, which owns the catalog. */
export class ModeRegistry {
  private readonly packages = new Map<string, ModePackage>();

  private constructor(readonly scopeChecklist: { readonly path: string; readonly text: string }) {}

  static load(
    root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
    installedFiles?: ReadonlySet<string>,
  ): ModeRegistry {
    if (installedFiles && !installedFiles.has(scopeChecklistPath))
      throw new Error(`Mode resource is not part of the installed build: ${scopeChecklistPath}`);
    const scopeChecklist = readFileSync(
      resourceFile(realpathSync(root), scopeChecklistPath),
      'utf8',
    );
    if (!scopeChecklist.trim()) throw new Error('Mode scope checklist is empty');
    const registry = new ModeRegistry({ path: scopeChecklistPath, text: scopeChecklist });
    const modules = path.join(root, 'modules', 'modes');
    for (const entry of readdirSync(modules, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue;
      const prefix = `modules/modes/${entry.name}/`;
      if (installedFiles && !installedFiles.has(`${prefix}package.json`)) continue;
      try {
        const directory = realpathSync(path.join(modules, entry.name));
        const resource = (relative: string, folder?: 'skills' | 'templates'): string => {
          if (installedFiles && !installedFiles.has(`${prefix}${relative}`))
            throw new Error(`Mode resource is not part of the installed build: ${relative}`);
          return resourceFile(directory, relative, folder);
        };
        const declaration: unknown = JSON.parse(readFileSync(resource('package.json'), 'utf8'));
        const { ltcookMode: manifest } = declarationSchema.parse(declaration);
        if (registry.packages.has(manifest.id))
          throw new Error(`Duplicate Mode ID: ${manifest.id}`);
        if (manifest.id === noMode || canonicalModeId(manifest.id) !== manifest.id)
          throw new Error(`Reserved Mode ID: ${manifest.id}`);
        if (entry.name !== manifest.id)
          throw new Error(`Mode ID must match its directory: ${manifest.id}`);
        const guidance = readFileSync(resource(manifest.guidance), 'utf8').trim();
        if (!guidance) throw new Error('Mode guidance is empty');
        registry.packages.set(manifest.id, {
          manifest,
          guidance,
          skills: manifest.skills.map((relative) => ({
            path: relative,
            text: readFileSync(resource(relative, 'skills'), 'utf8'),
          })),
          templates: manifest.templates.map((relative) => ({
            filename: path.basename(relative),
            bytes: readFileSync(resource(relative, 'templates')),
          })),
        });
      } catch (error) {
        throw new Error(
          `Invalid Mode package ${entry.name}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    for (const id of Object.values(stockModes)) {
      if (!registry.packages.has(id)) throw new Error(`Missing stock Mode package: ${id}`);
    }
    return registry;
  }

  get(id: string, harness?: ModeHarness): ModePackage | undefined {
    const mode = this.packages.get(id);
    if (harness && mode?.manifest.harnesses && !mode.manifest.harnesses.includes(harness)) return;
    return mode;
  }

  documentTemplate(kind: keyof typeof stockModes): Buffer | undefined {
    const mode = this.get(stockModes[kind]);
    const filename = `${kind.toUpperCase()}.md`;
    return mode?.templates.find((template) => template.filename === filename)?.bytes;
  }

  catalog(): ModeCatalogEntry[] {
    const ids = new Set([...Object.values(stockModes), ...this.packages.keys()]);
    const catalog: ModeCatalogEntry[] = [{ id: noMode, name: 'No-Mode' }];
    for (const id of ids) {
      const mode = this.packages.get(id);
      if (mode) catalog.push({ id, name: mode.manifest.name });
    }
    return catalog;
  }
}
