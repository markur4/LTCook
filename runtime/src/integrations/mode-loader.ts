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
  type ModeManifest,
} from '../mode-api/index.js';
import { isWithin } from '../path-containment.js';

const declarationSchema = z.object({ ltcookMode: modeManifestSchema });

export interface ModePackage {
  manifest: ModeManifest;
  guidance: string;
  skillPaths: readonly string[];
  templatePaths: readonly string[];
}

function resourceFile(
  directory: string,
  relative: string,
  folder?: 'skills' | 'templates',
): string {
  const parts = relative.split('/');
  if (
    relative.includes('\\') ||
    parts.some((part) => !part || part === '.' || part === '..') ||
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

  static load(
    root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
  ): ModeRegistry {
    const registry = new ModeRegistry();
    const modules = path.join(root, 'modules', 'modes');
    for (const entry of readdirSync(modules, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue;
      try {
        const directory = realpathSync(path.join(modules, entry.name));
        const declaration: unknown = JSON.parse(
          readFileSync(resourceFile(directory, 'package.json'), 'utf8'),
        );
        const { ltcookMode: manifest } = declarationSchema.parse(declaration);
        if (registry.packages.has(manifest.id))
          throw new Error(`Duplicate Mode ID: ${manifest.id}`);
        if (manifest.id === noMode || canonicalModeId(manifest.id) !== manifest.id)
          throw new Error(`Reserved Mode ID: ${manifest.id}`);
        if (entry.name !== manifest.id)
          throw new Error(`Mode ID must match its directory: ${manifest.id}`);
        const guidance = readFileSync(resourceFile(directory, manifest.guidance), 'utf8').trim();
        if (!guidance) throw new Error('Mode guidance is empty');
        registry.packages.set(manifest.id, {
          manifest,
          guidance,
          skillPaths: manifest.skills.map((relative) =>
            resourceFile(directory, relative, 'skills'),
          ),
          templatePaths: manifest.templates.map((relative) =>
            resourceFile(directory, relative, 'templates'),
          ),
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

  get(id: string): ModePackage | undefined {
    return this.packages.get(id);
  }

  catalog(): ModeCatalogEntry[] {
    const ids = new Set([...Object.values(stockModes), ...this.packages.keys()]);
    const catalog: ModeCatalogEntry[] = [{ id: noMode, name: 'No Mode' }];
    for (const id of ids) {
      const mode = this.packages.get(id);
      if (mode) catalog.push({ id, name: mode.manifest.name });
    }
    return catalog;
  }
}
