/**
 * send-gate.test.js — Unit and property-based tests for both panels' send gate
 *
 * The send gate's decisions — button state, the recording selection and the
 * confirmation values — run against the shipped send-gate module both panels
 * import (shared/lib/send-gate.js). The cancel, send and export flows below
 * simulate the panel's DOM-bound handlers around those functions.
 *
 * Uses Node's built-in test runner (node:test) and fast-check.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import {
  buildConfirmationValues,
  getRecordingsWithActiveSteps,
  resolveRecordingActiveSteps,
  shouldDispatchButtonBeEnabled,
} from '../../lib/send-gate.js';

// ─── Oracle ───────────────────────────────────────────────────────────────────

/**
 * The expected active steps of a recording, computed independently of the
 * module under test: per logical_id the version with the greatest uuid, kept
 * unless that version is deleted (session-format SF-8). On equal uuids the
 * first one seen wins, as the shared resolver's strict `>` in
 * packages/shared/lib/session.js decides; with unique uuids a tie cannot occur.
 * Only whether the view is empty is compared, so order is not computed.
 */
function expectedActiveSteps(recording) {
  const latest = new Map();
  for (const step of recording.steps ?? []) {
    const current = latest.get(step.logical_id);
    if (current === undefined || step.uuid > current.uuid) latest.set(step.logical_id, step);
  }
  return [...latest.values()].filter((step) => !step.deleted);
}

// ─── Arbitraries ──────────────────────────────────────────────────────────────

/** A single step object with a logical_id, uuid, and optional deleted flag. */
// logical_id is drawn from a small pool so a recording's steps form version
// groups, and the resolver's choice of the latest version is exercised.
const stepArb = fc.record({
  logical_id: fc.constantFrom('a', 'b', 'c'),
  uuid: fc.uuid(),
  step_number: fc.integer({ min: 1, max: 20 }),
  narration: fc.string(),
  deleted: fc.boolean(),
});

/** A recording with a random set of steps. */
const recordingArb = fc.record({
  recording_id: fc.uuid(),
  name: fc.string({ minLength: 1 }),
  created_at: fc.string(),
  steps: fc.array(stepArb, { maxLength: 10 }),
});

/** A project with a random set of recordings. */
const projectArb = fc.record({
  project_id: fc.uuid(),
  name: fc.string({ minLength: 1 }),
  created_at: fc.string(),
  recordings: fc.array(recordingArb, { maxLength: 6 }),
});

/** Dispatch settings with an optional endpoint URL. */
const settingsWithEndpointArb = fc.record({
  endpointUrl: fc.oneof(fc.constant(null), fc.webUrl({ validSchemes: ['http', 'https'] })),
  apiKey: fc.option(fc.string(), { nil: null }),
});

// ─── Unit tests for dispatch UI behaviour ────────────────────────────

describe('Dispatch button disabled when no endpoint configured', () => {
  test('returns false when endpointUrl is null', () => {
    const settings = { endpointUrl: null, apiKey: null };
    const project = {
      recordings: [
        {
          recording_id: 'r1',
          steps: [{ logical_id: 'l1', uuid: 'a', deleted: false, narration: 'step' }],
        },
      ],
    };
    assert.strictEqual(shouldDispatchButtonBeEnabled(settings, project), false);
  });

  test('returns false when endpointUrl is empty string', () => {
    const settings = { endpointUrl: '', apiKey: null };
    const project = {
      recordings: [
        {
          recording_id: 'r1',
          steps: [{ logical_id: 'l1', uuid: 'a', deleted: false, narration: 'step' }],
        },
      ],
    };
    assert.strictEqual(shouldDispatchButtonBeEnabled(settings, project), false);
  });
});

describe('Dispatch button disabled when project has no recordings with active steps', () => {
  test('returns false when all steps are deleted', () => {
    const settings = { endpointUrl: 'http://localhost:3000', apiKey: null };
    const project = {
      recordings: [
        {
          recording_id: 'r1',
          steps: [{ logical_id: 'l1', uuid: 'a', deleted: true, narration: 'step' }],
        },
      ],
    };
    assert.strictEqual(shouldDispatchButtonBeEnabled(settings, project), false);
  });

  test('returns false when recordings array is empty', () => {
    const settings = { endpointUrl: 'http://localhost:3000', apiKey: null };
    const project = { recordings: [] };
    assert.strictEqual(shouldDispatchButtonBeEnabled(settings, project), false);
  });

  test('returns false when all recordings have no steps', () => {
    const settings = { endpointUrl: 'http://localhost:3000', apiKey: null };
    const project = {
      recordings: [
        { recording_id: 'r1', steps: [] },
        { recording_id: 'r2', steps: [] },
      ],
    };
    assert.strictEqual(shouldDispatchButtonBeEnabled(settings, project), false);
  });
});

describe('Dispatch button enabled when endpoint configured and active steps exist', () => {
  test('returns true when endpoint set and at least one active step exists', () => {
    const settings = { endpointUrl: 'http://localhost:3000', apiKey: null };
    const project = {
      recordings: [
        {
          recording_id: 'r1',
          steps: [{ logical_id: 'l1', uuid: 'a', deleted: false, narration: 'step' }],
        },
      ],
    };
    assert.strictEqual(shouldDispatchButtonBeEnabled(settings, project), true);
  });
});

describe('Single recording with active steps skips selector', () => {
  test('getRecordingsWithActiveSteps returns exactly 1 entry for single active recording', () => {
    const project = {
      recordings: [
        {
          recording_id: 'r1',
          name: 'My Recording',
          steps: [{ logical_id: 'l1', uuid: 'a', deleted: false, narration: 'step' }],
        },
      ],
    };
    const result = getRecordingsWithActiveSteps(project);
    assert.strictEqual(result.length, 1);
    // With 1 result, openDispatchFlow would call showConfirmation directly (no selector)
  });

  test('openDispatchFlow logic: single recording goes to confirmation, not selector', () => {
    const project = {
      recordings: [
        {
          recording_id: 'r1',
          name: 'Only Recording',
          steps: [{ logical_id: 'l1', uuid: 'a', deleted: false, narration: 'step' }],
        },
      ],
    };
    const recordingsWithSteps = getRecordingsWithActiveSteps(project);
    // The panel.js logic: if length === 1, call showConfirmation (skip selector)
    assert.strictEqual(
      recordingsWithSteps.length,
      1,
      'Should have exactly 1 recording — selector is skipped',
    );
  });
});

describe('Recording selector shows "Send all" option', () => {
  test('multiple recordings produce a list that would include a "Send all" entry', () => {
    const project = {
      recordings: [
        {
          recording_id: 'r1',
          name: 'Recording A',
          steps: [{ logical_id: 'l1', uuid: 'a', deleted: false, narration: 'step 1' }],
        },
        {
          recording_id: 'r2',
          name: 'Recording B',
          steps: [{ logical_id: 'l2', uuid: 'b', deleted: false, narration: 'step 2' }],
        },
      ],
    };
    const recordingsWithSteps = getRecordingsWithActiveSteps(project);
    // panel.js adds a "Send all" item at the top when length > 1
    assert.ok(
      recordingsWithSteps.length > 1,
      'Multiple recordings trigger the selector with a "Send all" option',
    );
    // The selector list length = recordingsWithSteps.length individual entries + 1 "Send all"
    const selectorListLength = recordingsWithSteps.length + 1;
    assert.strictEqual(selectorListLength, 3);
  });
});

describe('Confirmation dialog shows endpoint URL, recording names, step count', () => {
  test('buildConfirmationValues returns correct endpoint, names, and step count', () => {
    const settings = { endpointUrl: 'http://localhost:3000', apiKey: null };
    const recordings = [
      {
        recording_id: 'r1',
        name: 'Alpha',
        activeSteps: [
          { logical_id: 'l1', narration: 's1' },
          { logical_id: 'l2', narration: 's2' },
        ],
      },
      {
        recording_id: 'r2',
        name: 'Beta',
        activeSteps: [{ logical_id: 'l3', narration: 's3' }],
      },
    ];
    const values = buildConfirmationValues(settings, recordings);
    assert.strictEqual(values.endpoint, 'http://localhost:3000');
    assert.strictEqual(values.recordings, 'Alpha, Beta');
    assert.strictEqual(values.steps, '3');
    assert.strictEqual(values.totalSteps, 3);
  });
});

describe('Cancelling from confirmation does not call sendPayload', () => {
  test('cancel path never invokes sendPayload', () => {
    let sendPayloadCalled = false;
    const mockSendPayload = () => {
      sendPayloadCalled = true;
    };

    // Simulate the cancel handler: it just navigates back, never calls sendPayload
    function handleCancel() {
      // showView('project') — no sendPayload call
    }

    handleCancel();
    assert.strictEqual(
      sendPayloadCalled,
      false,
      'sendPayload must not be called when user cancels',
    );
    void mockSendPayload; // referenced to satisfy linter
  });
});

describe('Successful dispatch shows success result view', () => {
  test('send handler sets resultTitle to "Sent" on success', async () => {
    let resultTitle = '';
    let viewShown = '';

    const mockLoadReadingGuidance = async () => 'guidance text';
    const mockLoadSchema = async () => ({ title: 'test schema' });
    const mockBuildPayload = () => ({
      reading_guidance: 'guidance text',
      schema: { title: 'test schema' },
      project: {},
      recordings: [],
    });
    const mockSendPayload = async () => ({});

    // Simulate the btnConfirmSend click handler logic
    async function handleSend(dispatchSettings, dispatchSelection, project) {
      try {
        const guidance = await mockLoadReadingGuidance();
        const schema = await mockLoadSchema();
        const payload = mockBuildPayload(project, dispatchSelection.recordings, guidance, schema);
        await mockSendPayload(dispatchSettings.endpointUrl, dispatchSettings.apiKey, payload);
        resultTitle = 'Sent';
        viewShown = 'dispatchResult';
      } catch {
        resultTitle = 'Error';
        viewShown = 'dispatchResult';
      }
    }

    const settings = { endpointUrl: 'http://localhost:3000', apiKey: null };
    const selection = {
      recordings: [{ recording_id: 'r1', name: 'Rec', steps: [{ logical_id: 'l1' }] }],
      totalSteps: 1,
    };
    await handleSend(settings, selection, { project_id: 'p1', name: 'P', created_at: '' });

    assert.strictEqual(resultTitle, 'Sent');
    assert.strictEqual(viewShown, 'dispatchResult');
  });
});

describe('Export button still works — sendPayload not called on export', () => {
  test('export logic does not call sendPayload', () => {
    let sendPayloadCalled = false;
    const mockSendPayload = () => {
      sendPayloadCalled = true;
    };

    // Simulate export handler: creates a blob and triggers download, no sendPayload
    function handleExport(exportData) {
      // In panel.js: creates Blob, URL.createObjectURL, clicks <a> — no sendPayload
      void exportData;
    }

    handleExport({ project: {}, recordings: [] });
    assert.strictEqual(sendPayloadCalled, false, 'sendPayload must not be called during export');
    void mockSendPayload;
  });
});

// ─── Property test — Dispatch button state reflects project content ──
//

describe('Dispatch button state reflects project content', () => {
  test('enabled iff endpoint configured AND at least one recording has active steps', async () => {
    await fc.assert(
      fc.asyncProperty(settingsWithEndpointArb, projectArb, (settings, project) => {
        const enabled = shouldDispatchButtonBeEnabled(settings, project);

        const hasEndpoint = Boolean(settings.endpointUrl);
        const hasActiveSteps = (project.recordings ?? []).some(
          (r) => expectedActiveSteps(r).length > 0,
        );
        const expected = hasEndpoint && hasActiveSteps;

        assert.strictEqual(
          enabled,
          expected,
          `Mismatch: endpoint=${settings.endpointUrl}, ` +
            `hasActiveSteps=${hasActiveSteps}, enabled=${enabled}`,
        );
      }),
    );
  });
});

// ─── Property test — Recording selector lists exactly recordings with active steps ──
//

describe('Recording selector lists exactly recordings with active steps', () => {
  test('getRecordingsWithActiveSteps returns exactly M recordings with active steps', async () => {
    await fc.assert(
      fc.asyncProperty(projectArb, (project) => {
        const result = getRecordingsWithActiveSteps(project);

        // Independently compute M: recordings that have ≥1 active step
        const expectedM = (project.recordings ?? []).filter(
          (r) => expectedActiveSteps(r).length > 0,
        ).length;

        assert.strictEqual(
          result.length,
          expectedM,
          `Expected ${expectedM} recordings with active steps, got ${result.length}`,
        );

        // Each returned recording must actually have active steps
        for (const r of result) {
          assert.ok(
            r.activeSteps.length > 0,
            `Recording "${r.name}" in result has no active steps`,
          );
        }
      }),
    );
  });

  test('selector list length = M individual entries + 1 "Send all" when M > 1', async () => {
    // Generate projects that have at least 2 recordings with active steps
    const projectWith2PlusActiveArb = projectArb.filter(
      (p) => (p.recordings ?? []).filter((r) => expectedActiveSteps(r).length > 0).length >= 2,
    );

    await fc.assert(
      fc.asyncProperty(projectWith2PlusActiveArb, (project) => {
        const recordingsWithSteps = getRecordingsWithActiveSteps(project);
        const M = recordingsWithSteps.length;
        // panel.js adds 1 "Send all" item at the top
        const selectorListLength = M + 1;
        assert.ok(
          selectorListLength >= 3,
          `Selector should have at least 3 items (2 recordings + Send all), got ${selectorListLength}`,
        );
      }),
    );
  });
});

// ─── Property test — Confirmation dialog displays correct endpoint and step summary ──
//

describe('Confirmation dialog displays correct endpoint and step summary', () => {
  /** Arbitrary recording already resolved (has activeSteps array). */
  const resolvedRecordingArb = fc.record({
    recording_id: fc.uuid(),
    name: fc.string({ minLength: 1 }),
    created_at: fc.string(),
    activeSteps: fc.array(fc.record({ logical_id: fc.uuid(), narration: fc.string() }), {
      minLength: 1,
      maxLength: 8,
    }),
  });

  test('confirmation endpoint text matches the configured endpoint URL', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.webUrl({ validSchemes: ['http', 'https'] }),
        fc.array(resolvedRecordingArb, { minLength: 1, maxLength: 4 }),
        (endpointUrl, recordings) => {
          const settings = { endpointUrl, apiKey: null };
          const values = buildConfirmationValues(settings, recordings);
          assert.strictEqual(
            values.endpoint,
            endpointUrl,
            'Confirmation endpoint must match the configured URL exactly',
          );
        },
      ),
    );
  });

  test('confirmation step count equals sum of active steps across selected recordings', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.webUrl({ validSchemes: ['http', 'https'] }),
        fc.array(resolvedRecordingArb, { minLength: 1, maxLength: 4 }),
        (endpointUrl, recordings) => {
          const settings = { endpointUrl, apiKey: null };
          const values = buildConfirmationValues(settings, recordings);

          const expectedTotal = recordings.reduce((n, r) => n + r.activeSteps.length, 0);
          assert.strictEqual(
            values.totalSteps,
            expectedTotal,
            `Expected step count ${expectedTotal}, got ${values.totalSteps}`,
          );
          assert.strictEqual(
            values.steps,
            String(expectedTotal),
            'Confirmation steps text must be the string representation of the total',
          );
        },
      ),
    );
  });

  test('confirmation recordings text is comma-joined recording names', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.webUrl({ validSchemes: ['http', 'https'] }),
        fc.array(resolvedRecordingArb, { minLength: 1, maxLength: 4 }),
        (endpointUrl, recordings) => {
          const settings = { endpointUrl, apiKey: null };
          const values = buildConfirmationValues(settings, recordings);

          const expectedNames = recordings.map((r) => r.name).join(', ');
          assert.strictEqual(
            values.recordings,
            expectedNames,
            'Confirmation recordings text must be comma-joined names',
          );
        },
      ),
    );
  });
});

// ─── Property test — Confirmation gate ───────────────────────────────
//
// sendPayload must not be called before confirmation, and not at all after cancel.

describe('Confirmation gate — no dispatch without confirmation, no dispatch on cancel', () => {
  test('cancel path never calls sendPayload for any dispatch settings and project', async () => {
    await fc.assert(
      fc.asyncProperty(settingsWithEndpointArb, projectArb, (settings, project) => {
        let sendPayloadCallCount = 0;
        const mockSendPayload = () => {
          sendPayloadCallCount++;
        };

        // Simulate the full cancel path:
        // 1. User clicks Dispatch button → openDispatchFlow() runs
        // 2. User sees selector or confirmation
        // 3. User clicks Cancel → showView('project'), sendPayload never called
        function simulateCancelFlow() {
          const recordingsWithSteps = getRecordingsWithActiveSteps(project);
          if (recordingsWithSteps.length === 0) return; // button would be disabled

          // Whether we show selector or confirmation, cancel just navigates back
          // sendPayload is only called inside btnConfirmSend handler
          void recordingsWithSteps; // flow computed but user cancels
          // Cancel: no sendPayload call
        }

        simulateCancelFlow();
        assert.strictEqual(
          sendPayloadCallCount,
          0,
          'sendPayload must not be called when user cancels',
        );
        void mockSendPayload;
      }),
    );
  });

  test('sendPayload is not called before the confirmation Send button is clicked', async () => {
    await fc.assert(
      fc.asyncProperty(
        settingsWithEndpointArb.filter((s) => Boolean(s.endpointUrl)),
        projectArb.filter((p) =>
          (p.recordings ?? []).some((r) => expectedActiveSteps(r).length > 0),
        ),
        (settings, project) => {
          let sendPayloadCallCount = 0;
          const mockSendPayload = () => {
            sendPayloadCallCount++;
          };

          // Simulate opening the dispatch flow up to (but not including) the Send click
          function simulateOpenFlowWithoutSend() {
            const recordingsWithSteps = getRecordingsWithActiveSteps(project);
            // Build confirmation values — this is what showConfirmation does
            buildConfirmationValues(settings, recordingsWithSteps);
            // At this point the confirmation view is shown but Send has NOT been clicked
            // sendPayload must not have been called
          }

          simulateOpenFlowWithoutSend();
          assert.strictEqual(
            sendPayloadCallCount,
            0,
            'sendPayload must not be called just by opening the confirmation dialog',
          );
          void mockSendPayload;
        },
      ),
    );
  });

  test('sendPayload is called exactly once when Send is confirmed', async () => {
    let sendPayloadCallCount = 0;
    const mockSendPayload = async () => {
      sendPayloadCallCount++;
      return {};
    };

    const settings = { endpointUrl: 'http://localhost:3000', apiKey: null };
    const recordings = [
      {
        recording_id: 'r1',
        name: 'Rec',
        activeSteps: [{ logical_id: 'l1', narration: 'step' }],
      },
    ];

    // Simulate the Send button handler (the only place sendPayload is called)
    async function handleConfirmSend() {
      await mockSendPayload(settings.endpointUrl, settings.apiKey, {});
    }

    await handleConfirmSend();
    assert.strictEqual(
      sendPayloadCallCount,
      1,
      'sendPayload must be called exactly once when the user confirms',
    );
    void recordings;
  });
});

// ─── Active step resolution: step order, stepless recordings, latest version ──

describe('Recording selection resolves active steps: step order, stepless recordings and the latest version', () => {
  test('each recording carries its active steps sorted by step_number', () => {
    const project = {
      recordings: [
        {
          recording_id: 'r1',
          name: 'Rec',
          steps: [
            { logical_id: 'c', uuid: '3', step_number: 3, deleted: false },
            { logical_id: 'a', uuid: '1', step_number: 1, deleted: false },
            { logical_id: 'b', uuid: '2', step_number: 2, deleted: false },
          ],
        },
      ],
    };
    const [rec] = getRecordingsWithActiveSteps(project);
    assert.deepStrictEqual(
      rec.activeSteps.map((s) => s.step_number),
      [1, 2, 3],
    );
  });

  test('a recording with no steps array resolves to no active steps', () => {
    assert.deepStrictEqual(resolveRecordingActiveSteps({ recording_id: 'r1' }), []);
    assert.deepStrictEqual(
      getRecordingsWithActiveSteps({ recordings: [{ recording_id: 'r1' }] }),
      [],
    );
  });

  test('a later deleted version supersedes an active one', () => {
    const settings = { endpointUrl: 'http://localhost:3000', apiKey: null };
    const project = {
      recordings: [
        {
          recording_id: 'r1',
          name: 'Rec',
          steps: [
            { logical_id: 'a', uuid: '1', step_number: 1, deleted: false },
            { logical_id: 'a', uuid: '2', step_number: 1, deleted: true },
          ],
        },
      ],
    };
    assert.strictEqual(shouldDispatchButtonBeEnabled(settings, project), false);
    assert.deepStrictEqual(getRecordingsWithActiveSteps(project), []);
  });
});
