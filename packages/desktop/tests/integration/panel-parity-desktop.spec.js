/**
 * Panel parity, desktop side: the shared panel flows
 * (`packages/shared/tests/support/panel-parity-scenarios.js`) driven through
 * the desktop panel against the mocked backend. The extension runs the same
 * flows in `packages/extension/tests/e2e/specs/panel-parity.spec.js`.
 *
 * A captured action arrives as the backend's would: as a `capture:action`
 * event, given the accessibility mode and the window the desktop records with.
 */

import { test as base, expect } from './coverage-fixture.js';
import { fireCaptureActions, installTauriMockServer, openPanel } from './tauri-mock-fixture.js';
import { definePanelParityScenarios } from '../../../shared/tests/support/panel-parity-scenarios.js';

const server = installTauriMockServer();

const test = base.extend({
  panel: async ({ page }, use) => {
    await openPanel(page, server);

    const capture = (action) =>
      fireCaptureActions(page, [
        {
          ...action,
          capture_mode: 'accessibility',
          context_id: 1,
          element: { ...action.element, tag: 'Button' },
        },
      ]);

    const savedRecording = async (projectName, recordingName) => {
      const saved = await page.evaluate(() => JSON.parse(window.__TAURI__._getSavedState()));
      const project = saved.projects.find((p) => p.name === projectName);
      return project.recordings.find((r) => r.name === recordingName);
    };

    await use({ page, capture, savedRecording });
  },
});

definePanelParityScenarios({ test, expect });
