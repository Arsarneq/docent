/**
 * http-transport.js — Platform HTTP transport seam
 *
 * Docent's sync, dispatch, and connection-test logic live in the shared layer
 * and must issue HTTP requests to a user-configured server. WHICH mechanism
 * actually performs the request is platform-specific:
 *
 *   - **Extension** — the browser's global `fetch`. Cross-origin requests to the
 *     configured endpoint succeed because the extension declares
 *     `host_permissions: ["<all_urls>"]`, which bypasses the browser's CORS at
 *     the network layer.
 *   - **Desktop (Windows + Linux, Tauri)** — a native HTTP request issued from
 *     Rust (the `sync_http_request` command). The desktop has no
 *     `host_permissions` equivalent, so a webview `fetch` to a server that does
 *     not emit CORS headers (the reference server, and any correctly-scoped
 *     adopter backend) has its response discarded by the webview and surfaces as
 *     "could not reach the server". Issuing the request below the webview removes
 *     CORS from the path entirely, identically on WebView2 (Windows) and
 *     WebKitGTK (Linux).
 *
 * Rather than thread a transport argument through every entry point and every
 * call site (panels, auto-sync hosts, and the shared tests that mock
 * `globalThis.fetch`), the shared HTTP code calls {@link httpRequest}, and each
 * platform binds its transport ONCE at startup via {@link setHttpTransport}.
 *
 * **The default IS `globalThis.fetch`, read lazily at call time.** When no
 * transport is bound (the extension, and every shared unit/property test),
 * `httpRequest` simply forwards to `globalThis.fetch`. Reading the global at
 * call time — not at module load — is deliberate: it preserves the existing test
 * architecture, which injects fetch behaviour by assigning `globalThis.fetch`
 * before driving `sync()`/`sendPayload()`/`testConnection()`.
 *
 * The contract is intentionally a strict subset of `fetch` — dispatch DI-12
 * states it, and the `cache` option rides it for sync SP-15's no-store reads:
 *
 *   transport(url: string, options?: {
 *     method?: string, headers?: Record<string,string>,
 *     body?: string|null, signal?: AbortSignal, cache?: string
 *   }) => Promise<{
 *     ok: boolean, status: number,
 *     headers: { get(name: string): string | null },
 *     json(): Promise<any>, text(): Promise<string>
 *   }>
 *
 * A bound transport need only honour the fields the shared callers use. The
 * desktop transport ignores `signal` (the native command ends the request at
 * its own timeout, and {@link httpRequest} ends the wait at its bound either
 * way) and `cache` (its native client keeps no HTTP cache, so the no-store
 * reads sync SP-15 requires hold by construction; dispatch DI-12 states the
 * condition). A transport that has an HTTP cache MUST honour `cache`.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

/**
 * The platform-bound transport, or `null` when none is bound (→ `globalThis.fetch`).
 * @type {((url: string, options?: object) => Promise<object>) | null}
 */
let boundTransport = null;

/**
 * Bind the platform HTTP transport. Called ONCE per platform at startup — the
 * desktop binds its native (Rust-backed) transport; the extension leaves it
 * unbound so requests use `globalThis.fetch` (host-permission-backed).
 *
 * @param {(url: string, options?: object) => Promise<object>} transport
 *   a `fetch`-shaped function (see the module contract above)
 * @returns {void}
 */
export function setHttpTransport(transport) {
  boundTransport = typeof transport === 'function' ? transport : null;
}

/**
 * Clear any bound transport so {@link httpRequest} falls back to
 * `globalThis.fetch`. Primarily for tests that bind a transport and want to
 * restore the default afterwards; a no-op when nothing is bound.
 *
 * @returns {void}
 */
export function resetHttpTransport() {
  boundTransport = null;
}

/**
 * The time limit on one request, from sending it to reading its body: the
 * same bound on both platforms (dispatch DI-12). The desktop's native client
 * enforces the same 30 seconds on its side (DI-11).
 */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Issue an HTTP request through the platform-bound transport, or
 * `globalThis.fetch` when none is bound. The shared sync / dispatch /
 * connection-test code calls this in place of `fetch`.
 *
 * Every request is held to the endpoint URL policy ({@link validateEndpointUrl})
 * before anything is sent, and to {@link REQUEST_TIMEOUT_MS} until its body is
 * read: a refused URL or a request past the bound rejects, as a failed fetch
 * does. A caller's own `signal` still aborts the request.
 *
 * @param {string} url
 * @param {object} [options] - `fetch`-shaped options (method, headers, body, signal, cache)
 * @returns {Promise<object>} a `fetch`-shaped response (see the module contract)
 */
export async function httpRequest(url, options = {}) {
  const refusal = validateEndpointUrl(url);
  if (refusal) throw new Error(refusal);

  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new globalThis.DOMException(
          `The request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds`,
          'TimeoutError',
        ),
      ),
    REQUEST_TIMEOUT_MS,
  );
  // In Node (the tests, the CLI) an armed timer must not keep the process alive.
  timer?.unref?.();
  const callerSignal = options.signal;
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else
      callerSignal.addEventListener('abort', () => controller.abort(callerSignal.reason), {
        once: true,
      });
  }

  const send = boundTransport ?? globalThis.fetch;
  let response;
  try {
    response = await withinBound(
      send(url, { ...options, signal: controller.signal }),
      controller.signal,
    );
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
  return withBodyBound(response, timer, controller.signal);
}

/**
 * The pending work, rejected once the request's signal aborts, whether or not
 * the transport itself listens to the signal (the desktop's native one does not).
 *
 * @param {Promise<any>} work
 * @param {AbortSignal} signal - the request's own signal
 * @returns {Promise<any>}
 */
function withinBound(work, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(work).then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * The response with its body reads ending the time limit once they settle.
 *
 * @param {object} response - a `fetch`-shaped response
 * @param {ReturnType<typeof setTimeout>} timer - the request's time limit
 * @param {AbortSignal} signal - the request's own signal
 * @returns {object} the same response shape
 */
function withBodyBound(response, timer, signal) {
  if (response == null || typeof response !== 'object') {
    clearTimeout(timer);
    return response;
  }
  const boundRead = (read) => async () => {
    try {
      return await withinBound(response[read](), signal);
    } finally {
      clearTimeout(timer);
    }
  };
  // A plain object with the contract's members: a fetch Response's getters
  // check their receiver, so the members are read here, not inherited.
  return {
    ok: response.ok,
    status: response.status,
    headers: response.headers,
    json: boundRead('json'),
    text: boundRead('text'),
  };
}

// ─── The endpoint URL policy (dispatch DI-10, DI-12) ─────────────────────

/**
 * Validates an endpoint URL string.
 *
 * One policy for dispatch and sync on both platforms (dispatch DI-10): the
 * settings forms check a URL with it when it is saved, and {@link httpRequest}
 * holds every request to it (DI-12). Plaintext `http://` is accepted only for
 * loopback, with or without an API key: the session payload, which may hold
 * personal data, and any `Authorization: Bearer` header must not travel
 * unencrypted past the local machine.
 *
 * @param {string} url
 * @returns {string|null} null if valid, error string if invalid
 */
export function validateEndpointUrl(url) {
  if (url === '') return null;
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return 'Endpoint URL must start with http:// or https://';
  }
  // Validate URL is well-formed
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'Endpoint URL is not a valid URL';
  }
  // Reject embedded credentials (security risk)
  if (parsed.username || parsed.password) {
    return 'Endpoint URL must not contain embedded credentials';
  }
  // Reject empty hostname
  if (!parsed.hostname) {
    return 'Endpoint URL must have a hostname';
  }

  const host = normalizeHostname(parsed.hostname);

  // Always reject the link-local / cloud-metadata range (169.254.0.0/16,
  // including the 169.254.169.254 metadata endpoint) — never a legitimate
  // dispatch/sync target, and a classic SSRF pivot.
  if (isLinkLocalIpv4(host)) {
    return 'Endpoint URL must not target a link-local address (169.254.0.0/16)';
  }

  // Plaintext http:// exposes the payload (and any API key) in transit.
  // Permit http:// only for loopback (local dev); require https:// otherwise.
  if (parsed.protocol === 'http:' && !isLoopbackHost(host)) {
    return 'Use https:// (http:// is allowed only for a loopback address such as localhost)';
  }

  return null;
}

/** Lower-cases and strips IPv6 brackets from a URL hostname. */
function normalizeHostname(hostname) {
  return hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
}

/** True for loopback hosts: localhost, 127.0.0.0/8, and ::1. */
function isLoopbackHost(host) {
  if (host === 'localhost' || host === '::1') return true;
  // 127.0.0.0/8
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return m !== null && Number(m[1]) === 127;
}

/** True for IPv4 link-local 169.254.0.0/16 (cloud metadata endpoint range). */
function isLinkLocalIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return m !== null && Number(m[1]) === 169 && Number(m[2]) === 254;
}
