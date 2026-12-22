/**
 * left-out-recordings.test.js — what a sync cycle reports of the recordings it
 * left out.
 *
 * A locked recording is excluded from the cycle (sync-protocol SP-7). Where a
 * change waits for it, here or on the server, the cycle names it with the
 * reason, in its result and in the durable sync state, so that both the summary
 * of a manual sync and the panel after an automatic one can say so. Where
 * nothing waits for it, it is not named.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { sync } from '../../sync-client.js';
import { createEmptySyncState } from '../../sync-store.js';
import { advanceBaseline } from '../../sync-baseline.js';
import { declineReview } from '../../conflict-resolution.js';
import { stampFromSchema } from '../../lib/format-stamp.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';

const PROJECT_ID = '01900000-0000-7000-8000-000000000001';
const FLOW_ID = '01900000-0000-7000-8000-000000000002';
const OTHER_ID = '01900000-0000-7000-8000-000000000003';
const NEW_ID = '01900000-0000-7000-8000-000000000004';
const CREATED = '2026-01-01T00:00:00.000Z';

const step = (n) => {
  const uuid = `01900000-0000-7000-8000-0000000000a${n}`;
  return { uuid, logical_id: uuid, step_number: n, deleted: false };
};
const recording = (recording_id, name, ...steps) => ({
  recording_id,
  name,
  created_at: CREATED,
  steps,
});
const project = (...recordings) => ({
  project_id: PROJECT_ID,
  name: 'Synced',
  created_at: CREATED,
  recordings,
});

/** The version both sides agreed on. */
const AGREED = Object.freeze(
  project(recording(FLOW_ID, 'Flow', step(1)), recording(OTHER_ID, 'Other', step(2))),
);
const flowWith = (...steps) =>
  project(recording(FLOW_ID, 'Flow', ...steps), recording(OTHER_ID, 'Other', step(2)));

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const json = (status, body = null) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
});

/** A server that holds `held`, or no project when null, and takes each push. */
function serve(held) {
  let current = held;
  globalThis.fetch = async (url, options) => {
    if ((options?.method ?? 'GET') === 'PUT') {
      const { project: meta, recordings } = JSON.parse(options.body);
      current = { ...meta, recordings };
      return json(200, { ok: true });
    }
    if (url.endsWith('/projects')) {
      return json(200, current ? [{ project_id: PROJECT_ID, name: current.name }] : []);
    }
    if (!current) return json(404);
    const { recordings, ...meta } = current;
    return json(200, {
      docent_format: stampFromSchema(STUB_SCHEMA),
      project: meta,
      recordings,
    });
  };
}

function makeStore(initial) {
  let saved = structuredClone(initial);
  return {
    load: async () => structuredClone(saved),
    save: async (state) => {
      saved = structuredClone(state);
    },
    getState: () => saved,
  };
}

function agreedStore() {
  const state = createEmptySyncState();
  advanceBaseline(state, PROJECT_ID, structuredClone(AGREED));
  return makeStore(state);
}

const pass = () => true;
pass.errors = [];

/** One cycle over `local`, with the given recordings open and holding pending actions. */
async function cycle(local, store, { open = [], pending = [], capture = false } = {}) {
  const { result, projects } = await sync(
    'https://srv.test',
    null,
    [structuredClone(local)],
    STUB_SCHEMA,
    pass,
    store,
    {
      isCaptureActive: () => capture,
      getLockedRecordingIds: () => new Set([...open, ...pending]),
      recordingsWithPendingActions: () => new Set(pending),
    },
  );
  return { result, projects };
}

const flowLeftOut = (over = {}) => ({
  project_id: PROJECT_ID,
  recording_id: FLOW_ID,
  projectName: 'Synced',
  recordingName: 'Flow',
  reason: 'open',
  wholeProject: false,
  ...over,
});

// Regression: https://github.com/Arsarneq/docent/issues/1168
describe('a cycle names each recording it left out', () => {
  it('regression_1168_an_open_recording_with_steps_the_server_lacks', async () => {
    serve(structuredClone(AGREED));
    const store = agreedStore();

    const { result } = await cycle(flowWith(step(1), step(3)), store, { open: [FLOW_ID] });

    assert.deepEqual(result.pushed, [], 'the steps are not sent');
    assert.deepEqual(result.leftOut, [flowLeftOut()]);
    assert.deepEqual(store.getState().leftOut, [flowLeftOut()], 'kept for after the cycle');
  });

  it('regression_1168_a_recording_that_holds_captured_actions', async () => {
    serve(structuredClone(AGREED));
    const { result } = await cycle(flowWith(step(1), step(3)), agreedStore(), {
      pending: [FLOW_ID],
    });
    assert.deepEqual(result.leftOut, [flowLeftOut({ reason: 'pending-actions' })]);
  });

  it('gives the captured actions as the reason for one that is open too', async () => {
    serve(structuredClone(AGREED));
    const { result } = await cycle(flowWith(step(1), step(3)), agreedStore(), {
      open: [FLOW_ID],
      pending: [FLOW_ID],
    });
    assert.deepEqual(result.leftOut, [flowLeftOut({ reason: 'pending-actions' })]);
  });

  it('names one the server changed, and one the server deleted', async () => {
    serve(flowWith(step(1), step(4)));
    const changed = await cycle(AGREED, agreedStore(), { open: [FLOW_ID] });
    assert.deepEqual(changed.result.leftOut, [flowLeftOut()]);

    serve(project(recording(OTHER_ID, 'Other', step(2))));
    const deleted = await cycle(AGREED, agreedStore(), { open: [FLOW_ID] });
    assert.deepEqual(deleted.result.leftOut, [flowLeftOut()]);
  });

  it('names one deleted here while another window shows it, by its name on the server', async () => {
    serve(structuredClone(AGREED));
    const { result } = await cycle(project(recording(OTHER_ID, 'Other', step(2))), agreedStore(), {
      open: [FLOW_ID],
    });
    assert.deepEqual(result.leftOut, [flowLeftOut()]);
  });

  it('names the locked recording of a project the server deleted, held whole', async () => {
    serve(null);
    const { result } = await cycle(AGREED, agreedStore(), { open: [FLOW_ID] });
    assert.deepEqual(result.leftOut, [flowLeftOut({ wholeProject: true })]);
  });

  it('names it while the rest of the project is sent', async () => {
    serve(structuredClone(AGREED));
    const local = project(
      recording(FLOW_ID, 'Flow', step(1), step(3)),
      recording(OTHER_ID, 'Other', step(2), step(5)),
    );
    const { result } = await cycle(local, agreedStore(), { open: [FLOW_ID] });
    assert.deepEqual(result.pushed, [PROJECT_ID]);
    assert.deepEqual(result.leftOut, [flowLeftOut()]);
  });
});

describe('a cycle names no recording it did not leave out', () => {
  it('an open recording that is the same here and on the server', async () => {
    serve(structuredClone(AGREED));
    const { result } = await cycle(AGREED, agreedStore(), { open: [FLOW_ID] });
    assert.deepEqual(result.leftOut, []);
  });

  it('an open recording that is new here, which the cycle sends', async () => {
    serve(structuredClone(AGREED));
    const local = structuredClone(AGREED);
    local.recordings.push(recording(NEW_ID, 'New', step(6)));
    const { result } = await cycle(local, agreedStore(), { open: [NEW_ID] });
    assert.deepEqual(result.pushed, [PROJECT_ID]);
    assert.deepEqual(result.leftOut, []);
  });

  for (const [what, held] of [
    ['version', flowWith(step(1), step(4))],
    ['deletion', project(recording(OTHER_ID, 'Other', step(2)))],
  ]) {
    it(`an open recording whose server ${what} the person declined`, async () => {
      serve(structuredClone(held));
      const store = agreedStore();
      const { result, projects } = await cycle(AGREED, store);
      assert.equal(result.review.length, 1, 'offered');
      const state = store.getState();
      assert.equal(declineReview(state, projects, result.review[0]).ok, true);
      await store.save(state);

      const after = await cycle(AGREED, store, { open: [FLOW_ID] });
      assert.deepEqual(after.result.leftOut, []);

      // Changed here since, both sides differ from what was agreed: that waits.
      const changed = await cycle(flowWith(step(1), step(3)), store, { open: [FLOW_ID] });
      assert.deepEqual(changed.result.leftOut, [flowLeftOut()]);
    });
  }
});

describe('what the sync state keeps of the recordings left out', () => {
  it('is replaced by the next cycle, which sends the steps once the recording is left', async () => {
    serve(structuredClone(AGREED));
    const store = agreedStore();
    const local = flowWith(step(1), step(3));
    await cycle(local, store, { open: [FLOW_ID] });

    const { result } = await cycle(local, store);

    assert.deepEqual(result.pushed, [PROJECT_ID]);
    assert.deepEqual(result.leftOut, []);
    assert.deepEqual(store.getState().leftOut, []);
  });

  it('stays as it was after a cycle that halts, whose result names none', async () => {
    serve(structuredClone(AGREED));
    const store = agreedStore();
    const local = flowWith(step(1), step(3));
    await cycle(local, store, { open: [FLOW_ID] });

    const { result } = await cycle(local, store, { capture: true });

    assert.equal(result.halted, true);
    assert.deepEqual(result.leftOut, []);
    assert.deepEqual(store.getState().leftOut, [flowLeftOut()]);
  });

  // The person has the recording open still, so nothing was sent: the notice
  // stays until a cycle reads the project again.
  const failing = {
    'the server cannot be reached': async () => {
      throw new TypeError('Failed to fetch');
    },
    'the list of projects is not given': async () => json(500),
    'the project is not given': async (url) =>
      url.endsWith('/projects')
        ? json(200, [{ project_id: PROJECT_ID, name: 'Synced' }])
        : json(500),
  };
  for (const [what, fetchStub] of Object.entries(failing)) {
    it(`stays as it was after a cycle in which ${what}`, async () => {
      serve(structuredClone(AGREED));
      const store = agreedStore();
      const local = flowWith(step(1), step(3));
      await cycle(local, store, { open: [FLOW_ID] });

      globalThis.fetch = fetchStub;
      const { result } = await cycle(local, store, { open: [FLOW_ID] });

      assert.equal(result.halted, false);
      assert.deepEqual(result.leftOut, [], 'this cycle reconciled nothing of it');
      assert.deepEqual(store.getState().leftOut, [flowLeftOut()]);
    });
  }
});
