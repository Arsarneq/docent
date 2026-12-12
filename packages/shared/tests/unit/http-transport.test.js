/**
 * http-transport.test.js — the platform HTTP transport seam.
 *
 * Verifies that the shared HTTP code's indirection point:
 *   - defaults to `globalThis.fetch` when no transport is bound (the extension
 *     and every shared test rely on this — they stub `globalThis.fetch`);
 *   - routes through a bound transport when one is set (the desktop's native
 *     Rust-backed transport);
 *   - reads `globalThis.fetch` lazily (per call), so a test that swaps the
 *     global after import still takes effect;
 *   - treats a non-function binding as "unbound" and `resetHttpTransport`
 *     restores the default.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  httpRequest,
  setHttpTransport,
  resetHttpTransport,
  REQUEST_TIMEOUT_MS,
} from '../../lib/http-transport.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  resetHttpTransport();
  globalThis.fetch = originalFetch;
});

describe('httpRequest — default (unbound)', () => {
  it('forwards to globalThis.fetch with the URL and options, adding its own signal', async () => {
    const calls = [];
    globalThis.fetch = async (url, options) => {
      calls.push({ url, options });
      return { ok: true, status: 200 };
    };

    const res = await httpRequest('https://example.com/projects', { method: 'GET' });

    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://example.com/projects');
    assert.equal(calls[0].options.method, 'GET');
    assert.ok(
      calls[0].options.signal instanceof globalThis.AbortSignal,
      'the time limit rides a signal',
    );
  });

  it('reads globalThis.fetch lazily (a later swap takes effect)', async () => {
    // Bind nothing; swap the global AFTER import — the lazy default must use it.
    let used = 'none';
    globalThis.fetch = async () => {
      used = 'swapped';
      return { ok: true, status: 204 };
    };
    const res = await httpRequest('https://example.com');
    assert.equal(used, 'swapped');
    assert.equal(res.status, 204);
  });
});

describe('httpRequest — bound transport', () => {
  it('routes through the bound transport instead of fetch', async () => {
    globalThis.fetch = async () => {
      throw new Error('fetch must not be called when a transport is bound');
    };
    const seen = [];
    setHttpTransport(async (url, options) => {
      seen.push({ url, options });
      return { ok: true, status: 201, json: async () => ({ ok: true }) };
    });

    const res = await httpRequest('https://sync.example.com/projects/1', {
      method: 'PUT',
      body: '{}',
    });

    assert.equal(res.status, 201);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'https://sync.example.com/projects/1');
    assert.equal(seen[0].options.method, 'PUT');
  });

  it('resetHttpTransport restores the globalThis.fetch default', async () => {
    setHttpTransport(async () => ({ ok: true, status: 418 }));
    resetHttpTransport();

    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return { ok: true, status: 200 };
    };

    await httpRequest('https://example.com');
    assert.ok(fetchCalled, 'after reset, the default global fetch is used again');
  });

  it('treats a non-function binding as unbound (falls back to fetch)', async () => {
    setHttpTransport(/** @type {any} */ (null));
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return { ok: true, status: 200 };
    };
    await httpRequest('https://example.com');
    assert.ok(fetchCalled);
  });
});

describe('httpRequest — the request policy (DI-11, both platforms)', () => {
  it('regression_noissue_refuses_plaintext_http_to_a_lan_host_before_sending', async () => {
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      return { ok: true, status: 200 };
    };
    await assert.rejects(() => httpRequest('http://192.168.1.10:8080/projects'), /localhost/);
    assert.equal(called, false, 'nothing is sent');
  });

  it('refuses a link-local address on either scheme before sending', async () => {
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      return { ok: true, status: 200 };
    };
    await assert.rejects(() => httpRequest('https://169.254.169.254/projects'), /link-local/);
    assert.equal(called, false, 'nothing is sent');
  });

  it('sends plaintext http to loopback and https to any host', async () => {
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(url);
      return { ok: true, status: 200 };
    };
    await httpRequest('http://localhost:8787/projects');
    await httpRequest('https://sync.example.com/projects');
    assert.deepEqual(urls, ['http://localhost:8787/projects', 'https://sync.example.com/projects']);
  });
});

describe('httpRequest — the time limit (one bound on both platforms)', () => {
  it('regression_noissue_a_request_that_never_answers_fails_at_the_bound', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      globalThis.fetch = (_url, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason));
        });
      const pending = httpRequest('https://sync.example.com/projects');
      t.mock.timers.tick(REQUEST_TIMEOUT_MS);
      await assert.rejects(pending, { name: 'TimeoutError', message: /timed out/ });
    } finally {
      t.mock.timers.reset();
    }
  });

  it('the bound is 30 seconds, the same as the desktop native client', () => {
    assert.equal(REQUEST_TIMEOUT_MS, 30_000);
  });

  it("keeps the caller's own abort", async () => {
    const controller = new AbortController();
    globalThis.fetch = (_url, options) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason));
      });
    const pending = httpRequest('https://sync.example.com/projects', { signal: controller.signal });
    controller.abort(new Error('aborted by caller'));
    await assert.rejects(pending, /aborted by caller/);
  });

  it('a body read after the answer is held to the same bound', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      globalThis.fetch = async (_url, options) => ({
        ok: true,
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason));
          }),
      });
      const res = await httpRequest('https://sync.example.com/projects');
      const body = res.json();
      t.mock.timers.tick(REQUEST_TIMEOUT_MS);
      await assert.rejects(body, /timed out/);
    } finally {
      t.mock.timers.reset();
    }
  });

  it('regression_noissue_a_transport_that_ignores_the_signal_still_fails_at_the_bound', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      setHttpTransport(() => new Promise(() => {}));
      const pending = httpRequest('https://sync.example.com/projects');
      t.mock.timers.tick(REQUEST_TIMEOUT_MS);
      await assert.rejects(pending, /timed out/);
    } finally {
      t.mock.timers.reset();
    }
  });

  it('a body read that ignores the signal still fails at the bound', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      setHttpTransport(async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) }));
      const res = await httpRequest('https://sync.example.com/projects');
      const body = res.json();
      t.mock.timers.tick(REQUEST_TIMEOUT_MS);
      await assert.rejects(body, /timed out/);
    } finally {
      t.mock.timers.reset();
    }
  });
});
