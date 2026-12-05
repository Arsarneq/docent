/**
 * seam-contract.js — the shared contract of the two platform seams the shared
 * sync and dispatch code is given (shared-core: the adapter seam), written once
 * and run by each platform's unit suite against its real implementation:
 *
 *   - the sync-state store (sync-types.js `SyncStore`; sync-protocol SP-19);
 *   - the HTTP transport (dispatch DI-12).
 *
 * The shared suites drive these seams through fakes; this contract is what
 * holds the platforms' own store and transport to the same behaviour. Each
 * platform suite hands in a harness built over its real store and transport,
 * faking only what lies below them (the browser's storage and `fetch`, or the
 * native commands):
 *
 *   {
 *     sync, loadSyncState, saveSyncState, httpRequest, sendPayload,
 *                         // the platform's own copies of the shared modules
 *     store,              // the platform's real SyncStore
 *     reset(),            // empty storage, writes work, no server
 *     failWrites(reason), // every write below the store fails with `reason`
 *     serve(handler),     // handler(url, { method, headers, body }) answers
 *                         //   { status, headers, body }, or throws a reason
 *                         //   string when the request cannot be sent, which
 *                         //   the harness turns into the platform's own
 *                         //   failure (a rejected fetch, a rejected command)
 *   }
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import assert from 'node:assert/strict';

const SCHEMA = {
  $defs: {
    docent_format: {
      properties: {
        platform: { const: 'stub' },
        schema_version: { const: '0.0.0' },
      },
    },
  },
};

const IDLE = {
  isCaptureActive: () => false,
  getLockedRecordingIds: () => new Set(),
  recordingsWithPendingActions: () => new Set(),
};

const PROJECT = {
  project_id: '019a0000-0000-7000-8000-000000000001',
  name: 'P',
  created_at: '2026-01-01T00:00:00.000Z',
  recordings: [],
};

/**
 * The sync-state store contract: each case, by name, run with a harness over
 * one platform's real store (`reset()` already called).
 *
 * @type {Record<string, (h: object) => Promise<void>>}
 */
export const SYNC_STORE_CASES = {
  'reads as an empty state when nothing is stored': async (h) => {
    const state = await h.loadSyncState(h.store);
    assert.deepEqual(state.baselines, {});
    assert.deepEqual(state.conflicts, {});
    assert.deepEqual(state.reviews, {});
  },

  'reads back what it saved': async (h) => {
    const state = await h.loadSyncState(h.store);
    state.baselines.u = { digest: 'd1' };
    await h.saveSyncState(h.store, state);
    assert.deepEqual((await h.loadSyncState(h.store)).baselines, { u: { digest: 'd1' } });
  },

  'holds a change to a state it handed out only once that state is saved': async (h) => {
    const state = await h.loadSyncState(h.store);
    state.baselines.u = { digest: 'd1' };
    await h.saveSyncState(h.store, state);

    const loaded = await h.loadSyncState(h.store);
    loaded.baselines.u.digest = 'd2';
    assert.deepEqual((await h.loadSyncState(h.store)).baselines, { u: { digest: 'd1' } });
  },

  'rejects a save it could not write, and keeps what it held': async (h) => {
    const state = await h.loadSyncState(h.store);
    state.baselines.u = { digest: 'd1' };
    await h.saveSyncState(h.store, state);

    h.failWrites('the disk is full');
    const next = await h.loadSyncState(h.store);
    next.baselines.u = { digest: 'd2' };
    await assert.rejects(h.saveSyncState(h.store, next), /the disk is full/);
    assert.deepEqual((await h.loadSyncState(h.store)).baselines, { u: { digest: 'd1' } });
  },

  'halts a sync whose state it could not write, and nothing is pushed': async (h) => {
    let pushes = 0;
    h.serve((url, { method }) => {
      if (method === 'PUT') {
        pushes += 1;
        return { status: 200, headers: {}, body: '{}' };
      }
      if (/\/projects$/.test(url)) return { status: 200, headers: {}, body: '[]' };
      return { status: 404, headers: {}, body: '{}' };
    });
    h.failWrites('the disk is full');

    const { result } = await h.sync(
      'https://sync.test',
      'key',
      [PROJECT],
      SCHEMA,
      () => true,
      h.store,
      IDLE,
    );

    assert.equal(result.halted, true);
    assert.equal(result.haltReason, 'internal-error');
    assert.equal(pushes, 0);
  },
};

/**
 * The HTTP transport contract (dispatch DI-12): each case, by name, run with a
 * harness over one platform's real transport (`reset()` already called).
 *
 * @type {Record<string, (h: object) => Promise<void>>}
 */
export const TRANSPORT_CASES = {
  'answers with the fetch subset the shared code reads': async (h) => {
    const seen = [];
    h.serve((url, request) => {
      seen.push({ url, ...request });
      return { status: 201, headers: { 'X-Thing': 'v' }, body: '{"a":1}' };
    });

    const response = await h.httpRequest('https://srv.test/x', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"b":2}',
    });

    assert.equal(response.ok, true);
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('x-thing'), 'v');
    assert.deepEqual(await response.json(), { a: 1 });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'https://srv.test/x');
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].body, '{"b":2}');
  },

  'answers a status outside 2xx as not ok, without rejecting': async (h) => {
    h.serve(() => ({ status: 404, headers: {}, body: 'missing' }));
    const response = await h.httpRequest('https://srv.test/x', { method: 'GET' });
    assert.equal(response.ok, false);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), 'missing');
  },

  'rejects a request it could not send with an Error that has a message': async (h) => {
    h.serve(() => {
      throw 'connection refused';
    });
    await assert.rejects(h.httpRequest('https://srv.test/x', { method: 'GET' }), (err) => {
      assert.ok(err instanceof Error);
      assert.equal(typeof err.message, 'string');
      assert.notEqual(err.message.trim(), '');
      return true;
    });
  },

  'lets a dispatch that could not be sent report that message': async (h) => {
    h.serve(() => {
      throw 'connection refused';
    });
    let reason;
    try {
      await h.httpRequest('https://srv.test/x', { method: 'GET' });
    } catch (err) {
      reason = err.message;
    }
    await assert.rejects(
      h.sendPayload('https://srv.test/hook', null, { a: 1 }, { maxRetries: 0 }),
      (err) => {
        assert.equal(err.message, `Network error: ${reason}`);
        return true;
      },
    );
  },
};
