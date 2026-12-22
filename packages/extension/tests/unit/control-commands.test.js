/**
 * control-commands.test.js — Unit tests for the mapping from a control-channel
 * command to the side panel action that carries it out.
 *
 * The executor is driven with a fake panel, so each case states which panel
 * action a command becomes, what the command is told back, and when the panel's
 * own state refuses it.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createControlExecutor,
  NOTICES,
  STORAGE_NOTICES,
  storageNotice,
} from '../../sidepanel/control-commands.js';
import { CONTROL_COMMANDS } from '../../sidepanel/control-channel.js';
import { buildOpenProjectExport } from '../../sidepanel/project-export.js';
import { buildExport } from '../../shared/lib/export-project.js';

/** A composed schema as far as the export stamp reads it. */
const SCHEMA = {
  $defs: {
    docent_format: {
      properties: { platform: { const: 'extension' }, schema_version: { const: '9.9.9' } },
    },
  },
};

/**
 * A worker holding two stored projects, the second of them its worker-wide
 * active project, answering PROJECT_EXPORT the way the service worker does: by
 * the project id the message names.
 */
function fakeWorker() {
  const projects = [
    {
      project_id: 'p1',
      name: 'P',
      created_at: 1,
      recordings: [
        {
          recording_id: 'r1',
          name: 'R',
          created_at: 2,
          steps: [{ logical_id: 'l1', step_number: 1, actions: [{ type: 'click', value: 's' }] }],
        },
      ],
    },
    { project_id: 'p2', name: 'Other', created_at: 3, recordings: [] },
  ];
  const messages = [];
  return {
    projects,
    messages,
    async send(message) {
      messages.push(message);
      const project = projects.find((p) => p.project_id === message.project_id);
      return project ? { ok: true, project } : { ok: false, error: 'Project not found' };
    },
  };
}

function fakePanel(initial = {}, worker = fakeWorker()) {
  const calls = [];
  const state = {
    project: null,
    recording: null,
    capturing: false,
    pendingCount: 0,
    stepCount: 0,
    rerecording: false,
    busy: false,
    asking: false,
    storageQuota: null,
    ...initial,
  };
  const panel = {
    calls,
    state,
    getState: () => ({ ...state }),
    // Each action resolves with the service worker's answer, as the panel's does.
    async createProject(name) {
      calls.push(['createProject', name]);
      state.project = { project_id: 'p1', name, recordings: [{ secret: true }] };
      state.recording = null;
      state.capturing = false;
      return { ok: true, project: state.project };
    },
    async createRecording(name) {
      calls.push(['createRecording', name]);
      state.recording = { recording_id: 'r1', name, steps: [{ secret: true }] };
      state.capturing = true;
      return { ok: true, recording: state.recording, project: state.project };
    },
    // Resolves with the service worker's answer, as the panel's action does.
    async setCapture(on) {
      calls.push(['setCapture', on]);
      state.capturing = on;
      return { ok: true };
    },
    async commitStep(payload) {
      calls.push(['commitStep', payload]);
      if (state.pendingCount === 0)
        return { ok: false, error: 'No actions recorded for this step' };
      const step = {
        logical_id: 'l1',
        step_number: state.stepCount + 1,
        narration: payload.narration,
        actions: Array.from({ length: state.pendingCount }, () => ({ type: 'click', value: 's' })),
      };
      state.stepCount += 1;
      state.pendingCount = 0;
      return { ok: true, step, activeSteps: [step] };
    },
    // The panel's Export action, as shipped, over the panel's open project.
    async exportProject() {
      calls.push(['exportProject']);
      return buildOpenProjectExport({
        project: state.project,
        send: (message) => worker.send(message),
        loadSchema: async () => SCHEMA,
      });
    },
  };
  return panel;
}

const run = (panel, name, args = {}, channel) =>
  createControlExecutor(panel)({ id: '1', name, args }, channel);

const GRANTED = { exportAllowed: true };

const OPEN = {
  project: { project_id: 'p1', name: 'P' },
  recording: { recording_id: 'r1', name: 'R' },
};

describe('createControlExecutor — status', () => {
  it('reports an idle panel', async () => {
    assert.deepEqual(await run(fakePanel(), 'status'), {
      ok: true,
      project: null,
      recording: null,
      capturing: false,
      pending_actions: 0,
      steps: 0,
      export_allowed: false,
      notices: [],
    });
  });

  it('reports whether the person allowed export at turn-on', async () => {
    assert.equal((await run(fakePanel(), 'status', {}, GRANTED)).export_allowed, true);
    assert.equal(
      (await run(fakePanel(), 'status', {}, { exportAllowed: false })).export_allowed,
      false,
    );
    assert.equal(
      (await run(fakePanel(), 'status', {}, { exportAllowed: 'yes' })).export_allowed,
      false,
    );
  });

  it('reports the open project and recording by id and name only', async () => {
    const panel = fakePanel({
      project: { project_id: 'p1', name: 'P', recordings: [{ steps: ['x'] }] },
      recording: { recording_id: 'r1', name: 'R', steps: ['x'] },
      capturing: true,
      pendingCount: 3,
      stepCount: 2,
    });
    assert.deepEqual(await run(panel, 'status'), {
      ok: true,
      project: { project_id: 'p1', name: 'P' },
      recording: { recording_id: 'r1', name: 'R' },
      capturing: true,
      pending_actions: 3,
      steps: 2,
      export_allowed: false,
      notices: [],
    });
    assert.deepEqual(panel.calls, []);
  });

  it('reports each storage pressure state as its notice code', async () => {
    const notices = async (storageQuota) =>
      (await run(fakePanel({ storageQuota }), 'status')).notices;
    assert.deepEqual(await notices({ band: 'exceeded', paused: true }), [
      'storage_full_capture_stopped',
    ]);
    assert.deepEqual(await notices({ band: 'warn', paused: true }), [
      'storage_almost_full_capture_paused',
    ]);
    assert.deepEqual(await notices({ band: 'warn', paused: false, override: true }), [
      'storage_almost_full_still_recording',
    ]);
    assert.deepEqual(await notices({ band: 'ok', paused: false }), []);
    assert.deepEqual(await notices(null), []);
  });

  it('reports a re-record under way as its notice code, and only the code', async () => {
    const panel = fakePanel({ ...OPEN, rerecording: true });
    const result = await run(panel, 'status');
    // The one command answered while a person re-records a step.
    assert.equal(result.ok, true);
    assert.deepEqual(result.notices, ['rerecording_step']);
    assert.deepEqual(await run(fakePanel({ ...OPEN, rerecording: false }), 'status'), {
      ...result,
      notices: [],
    });
    assert.deepEqual(panel.calls, []);
  });

  it('lists a storage notice and the re-record notice together, in the fixed order', async () => {
    for (const [storageQuota, code] of [
      [{ band: 'exceeded', paused: true }, 'storage_full_capture_stopped'],
      [{ band: 'warn', paused: true }, 'storage_almost_full_capture_paused'],
      [{ band: 'warn', paused: false }, 'storage_almost_full_still_recording'],
    ]) {
      const panel = fakePanel({ ...OPEN, rerecording: true, storageQuota });
      assert.deepEqual((await run(panel, 'status')).notices, [code, 'rerecording_step']);
    }
    const neither = fakePanel({ ...OPEN, rerecording: false, storageQuota: { band: 'ok' } });
    assert.deepEqual((await run(neither, 'status')).notices, []);
  });

  it('answers notices as a fresh list, codes of the closed set only', async () => {
    const panel = fakePanel({ storageQuota: { band: 'warn', paused: true } });
    const first = await run(panel, 'status');
    first.notices.push('tampered');
    const second = await run(panel, 'status');
    assert.deepEqual(second.notices, ['storage_almost_full_capture_paused']);
    for (const code of second.notices) assert.ok(NOTICES.includes(code));
  });
});

describe('notices — the closed set', () => {
  it('is exactly the storage pressure states, then the re-record, in a fixed order', () => {
    assert.deepEqual(NOTICES, [
      'storage_full_capture_stopped',
      'storage_almost_full_capture_paused',
      'storage_almost_full_still_recording',
      'rerecording_step',
    ]);
  });

  it('names the storage codes the panel renders its banner from, as members of the set', () => {
    assert.ok(Object.isFrozen(STORAGE_NOTICES));
    assert.deepEqual(STORAGE_NOTICES, {
      full: 'storage_full_capture_stopped',
      paused: 'storage_almost_full_capture_paused',
      stillRecording: 'storage_almost_full_still_recording',
    });
    assert.deepEqual(Object.values(STORAGE_NOTICES), NOTICES.slice(0, 3));
  });

  it('the notice set cannot be extended in place', () => {
    assert.ok(Object.isFrozen(NOTICES));
    assert.throws(() => NOTICES.push('extra'));
  });

  it('maps each storage pressure state to its notice code', () => {
    const cases = [
      [{ band: 'exceeded', paused: true }, 'storage_full_capture_stopped'],
      // The hard wall is the same state whatever the pause flag says.
      [{ band: 'exceeded', paused: false }, 'storage_full_capture_stopped'],
      [{ band: 'warn', paused: true }, 'storage_almost_full_capture_paused'],
      [{ band: 'warn', paused: false }, 'storage_almost_full_still_recording'],
      // Only `true` is a pause.
      [{ band: 'warn', paused: 'yes' }, 'storage_almost_full_still_recording'],
      [{ band: 'ok', paused: false }, null],
      [{ band: 'ok', paused: true }, null],
      [{}, null],
      [null, null],
      [undefined, null],
      // A band outside the classifier's three is no pressure state and no notice.
      [{ band: 'unknown', paused: true }, null],
    ];
    for (const [state, code] of cases) {
      assert.equal(storageNotice(state), code, JSON.stringify(state));
    }
  });
});

describe('createControlExecutor — project and recording', () => {
  it('creates a project through the panel and answers its id and name only', async () => {
    const panel = fakePanel();
    assert.deepEqual(await run(panel, 'project.create', { name: 'Checkout' }), {
      ok: true,
      project: { project_id: 'p1', name: 'Checkout' },
    });
    assert.deepEqual(panel.calls, [['createProject', 'Checkout']]);
  });

  it('creates a recording in the open project', async () => {
    const panel = fakePanel({ project: OPEN.project });
    assert.deepEqual(await run(panel, 'recording.create', { name: 'Happy path' }), {
      ok: true,
      recording: { recording_id: 'r1', name: 'Happy path' },
    });
    assert.deepEqual(panel.calls, [['createRecording', 'Happy path']]);
  });

  it('answers a project create the service worker refused with a fixed text', async () => {
    const panel = fakePanel();
    panel.createProject = async (name) => {
      panel.calls.push(['createProject', name]);
      return { ok: false, error: 'worker detail' };
    };
    assert.deepEqual(await run(panel, 'project.create', { name: 'Checkout' }), {
      ok: false,
      error: 'The project was not created',
    });
    assert.deepEqual(panel.calls, [['createProject', 'Checkout']]);
  });

  it('regression_661_answers_a_recording_create_the_service_worker_refused_with_a_fixed_text', async () => {
    // The open project was deleted in another panel.
    const panel = fakePanel({ project: OPEN.project });
    panel.createRecording = async (name) => {
      panel.calls.push(['createRecording', name]);
      return { ok: false, error: 'Project not found' };
    };
    assert.deepEqual(await run(panel, 'recording.create', { name: 'Happy path' }), {
      ok: false,
      error: 'The recording was not created',
    });
    assert.deepEqual(panel.calls, [['createRecording', 'Happy path']]);
  });

  it('refuses a recording when no project is open', async () => {
    const panel = fakePanel();
    assert.deepEqual(await run(panel, 'recording.create', { name: 'R' }), {
      ok: false,
      error: 'No open project',
    });
    assert.deepEqual(panel.calls, []);
  });
});

describe('createControlExecutor — pause and resume', () => {
  it('pauses a capturing recording', async () => {
    const panel = fakePanel({ ...OPEN, capturing: true });
    assert.deepEqual(await run(panel, 'recording.pause'), { ok: true, capturing: false });
    assert.deepEqual(panel.calls, [['setCapture', false]]);
  });

  it('resumes a paused recording', async () => {
    const panel = fakePanel({ ...OPEN, capturing: false });
    assert.deepEqual(await run(panel, 'recording.resume'), { ok: true, capturing: true });
    assert.deepEqual(panel.calls, [['setCapture', true]]);
  });

  it('answers a pause of a paused recording without touching the panel', async () => {
    const panel = fakePanel({ ...OPEN, capturing: false });
    assert.deepEqual(await run(panel, 'recording.pause'), { ok: true, capturing: false });
    assert.deepEqual(panel.calls, []);
  });

  it('answers a resume of a capturing recording without touching the panel', async () => {
    const panel = fakePanel({ ...OPEN, capturing: true });
    assert.deepEqual(await run(panel, 'recording.resume'), { ok: true, capturing: true });
    assert.deepEqual(panel.calls, []);
  });

  // Regression: #661 — with two side panels open, a pause or resume of a
  // recording the other panel had since replaced as the active one acted on
  // that other panel's capture, and the channel answered that it succeeded.
  // https://github.com/Arsarneq/docent/issues/661
  /** A panel whose Pause / Resume the service worker refuses. */
  function refusingPanel(capturing) {
    const panel = fakePanel({ ...OPEN, capturing });
    panel.setCapture = async (on) => {
      panel.calls.push(['setCapture', on]);
      return { ok: false, error: 'worker detail' };
    };
    return panel;
  }

  it('regression_661_answers_a_pause_the_service_worker_refused_with_a_fixed_text', async () => {
    const panel = refusingPanel(true);
    assert.deepEqual(await run(panel, 'recording.pause'), {
      ok: false,
      error: 'The recording was not paused',
    });
    assert.deepEqual(panel.calls, [['setCapture', false]]);
  });

  it('regression_661_answers_a_resume_the_service_worker_refused_with_a_fixed_text', async () => {
    const panel = refusingPanel(false);
    assert.deepEqual(await run(panel, 'recording.resume'), {
      ok: false,
      error: 'The recording was not resumed',
    });
    assert.deepEqual(panel.calls, [['setCapture', true]]);
  });

  for (const name of ['recording.pause', 'recording.resume']) {
    it(`refuses ${name} when no recording is open`, async () => {
      const panel = fakePanel({ project: OPEN.project });
      assert.deepEqual(await run(panel, name), { ok: false, error: 'No open recording' });
      assert.deepEqual(panel.calls, []);
    });
  }
});

describe('createControlExecutor — step commit', () => {
  it('commits with narration and claims no narration source', async () => {
    const panel = fakePanel({ ...OPEN, capturing: true, pendingCount: 2 });
    assert.deepEqual(await run(panel, 'step.commit', { narration: 'Open the cart' }), {
      ok: true,
      step: { logical_id: 'l1', step_number: 1, actions: 2 },
      steps: 1,
    });
    // The panel's own commit states `narration_source: "typed"`; a narration a
    // local process sent was not typed, so the channel's commit states none.
    assert.deepEqual(panel.calls, [['commitStep', { narration: 'Open the cart' }]]);
  });

  it('commits a classified step', async () => {
    const panel = fakePanel({ ...OPEN, pendingCount: 1 });
    await run(panel, 'step.commit', { step_type: 'validation', expect: 'absent' });
    assert.deepEqual(panel.calls, [['commitStep', { step_type: 'validation', expect: 'absent' }]]);
  });

  it('answers counts, never the captured actions themselves', async () => {
    const panel = fakePanel({ ...OPEN, pendingCount: 2 });
    const result = await run(panel, 'step.commit', { narration: 'n' });
    assert.equal(JSON.stringify(result).includes('"value"'), false);
    assert.equal('activeSteps' in result, false);
  });

  it('refuses a commit with no captured actions without touching the panel', async () => {
    const panel = fakePanel({ ...OPEN, pendingCount: 0 });
    assert.deepEqual(await run(panel, 'step.commit', { narration: 'n' }), {
      ok: false,
      error: 'No captured actions',
    });
    assert.deepEqual(panel.calls, []);
  });

  it('answers a commit the panel could not make with a fixed text', async () => {
    const panel = fakePanel({ ...OPEN, pendingCount: 2 });
    panel.commitStep = async () => ({ ok: false, error: 'storage detail /a/b' });
    assert.deepEqual(await run(panel, 'step.commit', { narration: 'n' }), {
      ok: false,
      error: 'The step was not committed',
    });
  });

  it('refuses when no recording is open', async () => {
    const panel = fakePanel({ project: OPEN.project, pendingCount: 2 });
    assert.deepEqual(await run(panel, 'step.commit', { narration: 'n' }), {
      ok: false,
      error: 'No open recording',
    });
    assert.deepEqual(panel.calls, []);
  });
});

describe('createControlExecutor — project export', () => {
  it('refuses an export the person did not allow at turn-on, touching nothing', async () => {
    for (const channel of [undefined, {}, { exportAllowed: false }, { exportAllowed: 'yes' }]) {
      const worker = fakeWorker();
      const panel = fakePanel(OPEN, worker);
      assert.deepEqual(await run(panel, 'project.export', {}, channel), {
        ok: false,
        error: 'Export was not allowed when local control was turned on',
      });
      assert.deepEqual(panel.calls, []);
      assert.deepEqual(worker.messages, []);
    }
  });

  it('refuses an export when no project is open, touching nothing', async () => {
    const worker = fakeWorker();
    const panel = fakePanel({}, worker);
    assert.deepEqual(await run(panel, 'project.export', {}, GRANTED), {
      ok: false,
      error: 'No open project',
    });
    assert.deepEqual(panel.calls, []);
    assert.deepEqual(worker.messages, []);
  });

  it('exports the project open in this panel, as its Export button builds it', async () => {
    // The worker's active project is another one; the panel has p1 open.
    const worker = fakeWorker();
    const panel = fakePanel({ project: { project_id: 'p1', name: 'P' } }, worker);
    const result = await run(panel, 'project.export', {}, GRANTED);
    assert.deepEqual(result, {
      ok: true,
      project: { project_id: 'p1', name: 'P' },
      export: buildExport(worker.projects[0], SCHEMA),
    });
    assert.deepEqual(worker.messages, [{ type: 'PROJECT_EXPORT', project_id: 'p1' }]);
  });

  it('carries the full step history of the open project', async () => {
    const worker = fakeWorker();
    const panel = fakePanel({ project: { project_id: 'p1', name: 'P' } }, worker);
    const result = await run(panel, 'project.export', {}, GRANTED);
    assert.deepEqual(result.export.recordings[0].steps, worker.projects[0].recordings[0].steps);
    assert.deepEqual(result.export.docent_format, {
      platform: 'extension',
      schema_version: '9.9.9',
    });
  });

  it('answers an export the panel could not make with a fixed text, opening no dialog', async () => {
    const dialogs = [];
    const saved = { alert: globalThis.alert, confirm: globalThis.confirm };
    globalThis.alert = (text) => dialogs.push(['alert', text]);
    globalThis.confirm = (text) => {
      dialogs.push(['confirm', text]);
      return true;
    };
    try {
      for (const failing of [
        async () => ({ ok: false, error: 'storage detail /a/b' }),
        async () => undefined,
        async () => {
          throw new Error('secret /home/someone');
        },
      ]) {
        const worker = fakeWorker();
        worker.send = failing;
        const panel = fakePanel({ project: { project_id: 'p1', name: 'P' } }, worker);
        assert.deepEqual(await run(panel, 'project.export', {}, GRANTED), {
          ok: false,
          error: 'The project was not exported',
        });
      }
      // An open project the worker no longer holds.
      const panel = fakePanel({ project: { project_id: 'gone', name: 'Gone' } });
      assert.deepEqual(await run(panel, 'project.export', {}, GRANTED), {
        ok: false,
        error: 'The project was not exported',
      });
    } finally {
      // Node has neither, so putting back means taking away.
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete globalThis[name];
        else globalThis[name] = value;
      }
    }
    assert.deepEqual(dialogs, []);
  });

  it('answers a panel Export action that rejects with the same fixed text', async () => {
    const panel = fakePanel({ project: { project_id: 'p1', name: 'P' } });
    panel.exportProject = async () => {
      throw new Error('secret /home/someone');
    };
    assert.deepEqual(await run(panel, 'project.export', {}, GRANTED), {
      ok: false,
      error: 'The project was not exported',
    });
  });
});

describe('createControlExecutor — bounds', () => {
  it('refuses every changing command while the panel is re-recording a step', async () => {
    for (const [name, args] of [
      ['project.create', { name: 'P' }],
      ['recording.create', { name: 'R' }],
      ['recording.pause', {}],
      ['recording.resume', {}],
      ['step.commit', { narration: 'n' }],
      ['project.export', {}],
    ]) {
      const panel = fakePanel({ ...OPEN, capturing: true, pendingCount: 1, rerecording: true });
      const result = await run(panel, name, args, GRANTED);
      assert.equal(result.ok, false, name);
      assert.match(result.error, /re-record/i);
      assert.deepEqual(panel.calls, [], name);
    }
  });

  it('refuses every changing command while the panel is committing a step', async () => {
    for (const [name, args] of [
      ['project.create', { name: 'P' }],
      ['recording.create', { name: 'R' }],
      ['recording.pause', {}],
      ['recording.resume', {}],
      ['step.commit', { narration: 'n' }],
      ['project.export', {}],
    ]) {
      const panel = fakePanel({ ...OPEN, capturing: true, pendingCount: 1, busy: true });
      assert.deepEqual(await run(panel, name, args, GRANTED), {
        ok: false,
        error: 'The panel is committing a step',
      });
      assert.deepEqual(panel.calls, [], name);
    }
  });

  it('refuses every changing command while a question is open', async () => {
    for (const [name, args] of [
      ['project.create', { name: 'N' }],
      ['recording.create', { name: 'R' }],
      ['recording.pause', {}],
      ['recording.resume', {}],
      ['step.commit', { narration: 'n' }],
      ['project.export', {}],
    ]) {
      const panel = fakePanel({ ...OPEN, capturing: true, pendingCount: 1, asking: true });
      assert.deepEqual(await run(panel, name, args, GRANTED), {
        ok: false,
        error: 'A question is open in the panel',
      });
      assert.deepEqual(panel.calls, [], name);
    }
    assert.equal((await run(fakePanel({ ...OPEN, asking: true }), 'status')).ok, true);
  });

  it('still answers status while re-recording', async () => {
    const panel = fakePanel({ ...OPEN, rerecording: true });
    assert.equal((await run(panel, 'status')).ok, true);
  });

  it('refuses a name outside the command set', async () => {
    const panel = fakePanel(OPEN);
    assert.deepEqual(await run(panel, 'project.delete'), { ok: false, error: 'Unknown command' });
    assert.deepEqual(await run(panel, 'constructor'), { ok: false, error: 'Unknown command' });
    assert.deepEqual(panel.calls, []);
  });

  it('carries out every command of the closed set', async () => {
    for (const name of CONTROL_COMMANDS) {
      const panel = fakePanel({ ...OPEN, pendingCount: 1 });
      const result = await run(panel, name, { name: 'N', narration: 'n' }, GRANTED);
      assert.notEqual(result.error, 'Unknown command', name);
      assert.equal(result.ok, true, name);
    }
  });
});
