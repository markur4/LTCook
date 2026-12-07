import { z } from 'zod';

import { modeIdPattern } from '../paseo-plugin/shared/mode-selection.js';

export {
  canonicalModeId,
  modeDocument,
  modeIdPattern,
  noMode,
  stockModes,
} from '../paseo-plugin/shared/mode-selection.js';
export const modeIdSchema = z.string().regex(modeIdPattern);
const modeHarnessSchema = z.enum(['pi', 'codex']);
export type ModeHarness = z.infer<typeof modeHarnessSchema>;

export const modeManifestSchema = z.strictObject({
  apiVersion: z.literal(1),
  id: modeIdSchema,
  name: z.string().trim().min(1),
  harnesses: z.array(modeHarnessSchema).min(1).optional(),
  guidance: z.string().min(1),
  skills: z.array(z.string().min(1)),
  templates: z.array(z.string().min(1)),
  actions: z.array(modeIdSchema),
});
export type ModeManifest = z.infer<typeof modeManifestSchema>;

export type ModeCatalogEntry = Pick<ModeManifest, 'id' | 'name'>;
