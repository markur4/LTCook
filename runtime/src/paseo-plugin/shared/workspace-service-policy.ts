import { z } from 'zod';

export const DEFAULT_ARCHIVE_AFTER_DAYS = 7;
export const archiveAfterDaysSchema = z.number().int().positive();

export const WORKSPACE_TITLE_LIMIT = 25;
export const AGENT_TAB_TITLE_LIMIT = 20;
