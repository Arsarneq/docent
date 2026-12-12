/**
 * guarded-test.js — the `test` every spec of this suite starts from: the
 * runner's own, with the isolation guard that fails a test leaving a
 * process, a listening server or a temp folder behind
 * (packages/shared/tests/support/playwright-isolation.js). Everything else
 * the runner exports is passed through, so a spec imports from here in place
 * of `@playwright/test`.
 */

import { test as base } from '@playwright/test';
import { isolationFixtures } from '../../../../shared/tests/support/playwright-isolation.js';

export * from '@playwright/test';
export const test = base.extend(isolationFixtures);
