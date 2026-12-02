import { defineSettings } from '@getpaseo/plugin';
import { z } from 'zod';

/** User-facing options for the turn-speed plugin. */
export const preferences = defineSettings({
  id: 'preferences',
  scope: 'host',
  version: 1,
  schema: z.object({
    /** Smoothing window for the live tok/s number, in seconds. */
    liveWindowSec: z.union([z.literal(1), z.literal(2), z.literal(5)]).default(2),
    /** What the pill leads with, while running and after the turn. */
    numerator: z.enum(['live', 'decode', 'turn']).default('live'),
    /** Keep pills visible for agents with no locally observed turn. */
    showIdlePills: z.boolean().default(false),
    /** Token count rendering: 1.2k or 1 240. */
    tokenFormat: z.enum(['compact', 'plain']).default('compact'),
    /** Append the turn's prompt cache hit rate to the pill label. */
    showCacheInPill: z.boolean().default(false),
    /** How the provider reports cache reads relative to the prompt counter. */
    cacheCounting: z.enum(['auto', 'inclusive', 'separate']).default('auto'),
    /** Usage steps implying a faster decode than this are misattributed
     * (late usage from a previous message) and get dropped from the turn. */
    maxPlausibleTokPerSec: z.number().int().min(50).max(100000).default(400),
  }),
});

export type Preferences = z.output<typeof preferences.schema>;

export const DEFAULT_PREFERENCES: Preferences = preferences.schema.parse({});
