import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ModelAliasSettingValueSchema,
  ModelAliasSettingsResponseSchema,
  type ModelAliasSettingsEdit,
  type ModelAliasSettingsResponse,
} from '@ltcook/model-contracts';
import { z } from 'zod';
import {
  modelAliasGroups,
  modelAliasSetting,
  validateModelAliasSetting,
} from '../models/aliases.js';

const exec = promisify(execFile);
const helperResponse = z.union([
  z.object({ settings: z.record(z.string(), ModelAliasSettingValueSchema) }),
  z.object({ error: z.string() }),
]);

export function createModelAliasSettings(options: {
  python: string;
  environment?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}) {
  async function settings(workspaceRoot?: string, edit?: ModelAliasSettingsEdit) {
    if (workspaceRoot !== undefined && !path.isAbsolute(workspaceRoot)) {
      throw new Error('Choose a workspace with an absolute directory.');
    }
    const args = ['-m', 'ltcook.launch', 'model-alias-settings'];
    if (workspaceRoot !== undefined) args.push(`--workspace=${workspaceRoot}`);
    if (edit) args.push('--edit');
    const running = exec(options.python, args, {
      env: options.environment,
      signal: options.signal,
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 128 * 1024,
      windowsHide: true,
    });
    if (edit) {
      // > execFile reports child failures independently of its stdin stream.
      running.child.stdin?.on('error', () => undefined);
      running.child.stdin?.end(
        JSON.stringify({
          setting: modelAliasSetting(edit.alias),
          value: edit.value?.trim() ?? null,
          expectedSavedValue: edit.expectedSavedValue,
        }),
      );
    }
    const result = await running.catch(() => {
      throw new Error('Could not access model alias settings through AppRC.');
    });
    const parsed = helperResponse.parse(JSON.parse(result.stdout));
    if ('error' in parsed) throw new Error(parsed.error);
    return parsed.settings;
  }

  function groups(values: Awaited<ReturnType<typeof settings>>): ModelAliasSettingsResponse {
    return ModelAliasSettingsResponseSchema.parse({
      groups: modelAliasGroups.map((group) => {
        const value = values[group.setting];
        if (!value) throw new Error(`AppRC did not report ${group.setting}.`);
        try {
          return { ...group, ...value, ...validateModelAliasSetting(group, value.effectiveValue) };
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          return { ...group, ...value, error: error.message };
        }
      }),
    });
  }

  return {
    async read(workspaceRoot?: string) {
      return groups(await settings(workspaceRoot));
    },
    async edit(input: ModelAliasSettingsEdit) {
      const setting = modelAliasSetting(input.alias);
      const group = modelAliasGroups.find((candidate) => candidate.setting === setting);
      if (!group) throw new Error('Unknown model alias setting.');
      if (input.value !== null) validateModelAliasSetting(group, input.value);
      return groups(await settings(undefined, input));
    },
    async environment(workspaceRoot?: string): Promise<Record<string, string | undefined>> {
      const values = await settings(workspaceRoot);
      return Object.fromEntries(
        modelAliasGroups.map(({ setting }) => [
          setting,
          values[setting]?.effectiveValue ?? undefined,
        ]),
      );
    },
  };
}

export type ModelAliasSettings = ReturnType<typeof createModelAliasSettings>;
