import { test } from 'bun:test';

/**
 * Codex is frozen: LTCook keeps its Codex integration but no longer tests it by default.
 * Set `LTCOOK_TEST_CODEX=1` to run the Codex-specific Traditional Tests explicitly.
 */
export const codexTestsEnabled = process.env.LTCOOK_TEST_CODEX === '1';

/** Declare a Codex-specific test that runs only when `LTCOOK_TEST_CODEX=1`. */
export const codexTest = test.skipIf(!codexTestsEnabled);
