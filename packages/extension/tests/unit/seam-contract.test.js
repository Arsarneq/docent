/**
 * seam-contract.test.js — the shared seam contract
 * (packages/shared/tests/support/seam-contract.js) run against the extension's
 * real sync-state store (adapter-chrome.js `loadSyncState`/`saveSyncState`,
 * the members the service worker's sync-cycle store forwards to) and its real HTTP
 * transport (the unbound seam, which uses the environment's `fetch`, dispatch
 * DI-12). Only what lies below them is faked: `chrome.storage.local`, which
 * hands out structured clones and rejects a write it cannot make, and `fetch`,
 * which answers with a real `Response` and rejects a request it cannot send
 * with Chrome's `TypeError`.
 */

import { describe, it } from 'node:test';
import { SYNC_STORE_CASES, TRANSPORT_CASES } from '../../../shared/tests/support/seam-contract.js';

let stored = {};
let failure = null;
let handler = null;

globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        const result = {};
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          if (k in stored) result[k] = structuredClone(stored[k]);
        }
        return result;
      },
      set: async (items) => {
        if (failure) throw new Error(failure);
        Object.assign(stored, structuredClone(items));
      },
      remove: async (keys) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) delete stored[k];
      },
    },
    onChanged: { addListener: () => {} },
    session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
  },
  runtime: {
    sendMessage: async () => ({}),
    getURL: (path) => `chrome-extension://fake-id/${path}`,
    onMessage: { addListener: () => {} },
  },
};

globalThis.fetch = async (url, options = {}) => {
  let reply;
  try {
    reply = handler(String(url), {
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
      body: options.body ?? null,
    });
  } catch {
    throw new TypeError('Failed to fetch');
  }
  return new Response(reply.status === 204 ? null : reply.body, {
    status: reply.status,
    headers: reply.headers,
  });
};

const { default: adapter } = await import('../../sidepanel/adapter-chrome.js');
const { sync } = await import('../../shared/sync-client.js');
const { loadSyncState, saveSyncState } = await import('../../shared/sync-store.js');
const { httpRequest } = await import('../../shared/lib/http-transport.js');
const { sendPayload } = await import('../../shared/dispatch-core.js');

async function makeHarness() {
  return {
    sync,
    loadSyncState,
    saveSyncState,
    httpRequest,
    sendPayload,
    // The service worker's store has this shape over the same adapter members.
    store: {
      load: () => adapter.loadSyncState(),
      save: (state) => adapter.saveSyncState(state),
    },
    reset() {
      stored = {};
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

describe('extension: the sync-state store contract', () => {
  for (const [name, run] of Object.entries(SYNC_STORE_CASES)) {
    it(name, async () => run(await harness()));
  }
});

describe('extension: the HTTP transport contract', () => {
  for (const [name, run] of Object.entries(TRANSPORT_CASES)) {
    it(name, async () => run(await harness()));
  }
});
