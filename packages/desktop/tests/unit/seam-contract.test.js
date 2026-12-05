/**
 * seam-contract.test.js — the shared seam contract
 * (packages/shared/tests/support/seam-contract.js) run against the desktop's
 * real sync-state store (persistence.js `createSessionSyncStore` writing
 * through `saveSessionState`; that the panel's sync cycle is given this
 * rejecting store is pinned by the panel suite, panel-dispatch-sync.spec.js)
 * and its real HTTP
 * transport (adapter-tauri.js over the native `sync_http_request` command).
 * Only the native commands are faked, with the shapes they answer: a session
 * blob from `load_state`, a `{ status, headers, body }` reply, and a plain
 * string when a command fails.
 */

import { describe, it, mock } from 'node:test';
import { SYNC_STORE_CASES, TRANSPORT_CASES } from '../../../shared/tests/support/seam-contract.js';

let failure = null;
let handler = null;

const invoke = mock.fn(async (cmd, args) => {
  if (cmd === 'save_state') {
    if (failure) throw failure;
    return undefined;
  }
  if (cmd === 'sync_http_request') {
    const reply = handler(args.url, {
      method: args.method,
      headers: args.headers,
      body: args.body,
    });
    // The command answers with lower-cased header names (application-shell,
    // native HTTP transport).
    const headers = {};
    for (const [name, value] of Object.entries(reply.headers ?? {})) {
      headers[name.toLowerCase()] = value;
    }
    return { ...reply, headers };
  }
  return undefined;
});

globalThis.window = {
  __TAURI__: { core: { invoke }, event: { listen: async () => () => {} } },
};

await import('../../src/adapter-tauri.js');
const { createSessionSyncStore, saveSessionState } = await import('../../src/persistence.js');
const { sync } = await import('../../shared/sync-client.js');
const { loadSyncState, saveSyncState } = await import('../../shared/sync-store.js');
const { httpRequest } = await import('../../shared/lib/http-transport.js');
const { sendPayload } = await import('../../shared/dispatch-core.js');

async function makeHarness() {
  const session = { projects: [], settings: {} };
  return {
    sync,
    loadSyncState,
    saveSyncState,
    httpRequest,
    sendPayload,
    store: createSessionSyncStore(
      () => session,
      () => saveSessionState(invoke, session),
    ),
    reset() {
      failure = null;
      handler = () => {
        throw 'no server';
      };
    },
    failWrites(reason) {
      failure = reason;
    },
    serve(fn) {
      handler = fn;
    },
  };
}

/** A fresh harness, reset, for one case. */
async function harness() {
  const h = await makeHarness();
  h.reset();
  return h;
}

describe('desktop: the sync-state store contract', () => {
  for (const [name, run] of Object.entries(SYNC_STORE_CASES)) {
    it(name, async () => run(await harness()));
  }
});

describe('desktop: the HTTP transport contract', () => {
  for (const [name, run] of Object.entries(TRANSPORT_CASES)) {
    it(name, async () => run(await harness()));
  }
});
