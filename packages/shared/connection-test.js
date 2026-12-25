/**
 * connection-test.js — Connection_Test + settings fingerprint for Auto-Sync.
 *
 * Auto-Sync is a client-local mode that can be enabled only
 * after a Connection_Test confirms the configured server settings can reach the
 * Sync_Server. This module is the small, pure shared helper the settings state
 * machine in each platform panel consumes; the panels own the enable rule and
 * the Sync_Trigger lifecycle, while the WHEN/WHETHER-to-test logic and the
 * fingerprint that detects a settings change live here so both platforms behave
 * identically.
 *
 * Two exports:
 *
 *   - `testConnection(serverUrl, apiKey)` — issues a single `GET /projects`
 *     against the existing read endpoint and classifies the outcome as
 *     `pass` / `auth` / `unreachable`. It adds no test-specific server support:
 *     a normal successful response is `pass`, a 401/403 is an `auth` failure,
 *     and a network error or any other non-success status is `unreachable`.
 *
 *   - `settingsFingerprint(serverUrl, apiKey)` — a stable, deterministic
 *     fingerprint of the server settings a test was taken against, so a later
 *     change to the endpoint or API key no longer matches the stored
 *     `testedSettingsFingerprint` and forces Auto-Sync off until a fresh test
 *     passes.
 *
 * Design decisions:
 *
 *   - **Existing endpoint only.** The Connection_Test reuses the same
 *     `GET /projects` manifest read the pull path uses (see `pullProjects` in
 *     sync-client.js) and the same Bearer-token header builder, so it requires
 *     no Sync_Server change and no test-specific endpoint.
 *
 *   - **Non-empty endpoint assumed.** The panel enable rule verifies an
 *     endpoint is present BEFORE invoking the Connection_Test, so this helper
 *     does not re-validate an empty/absent `serverUrl` — it composes the request
 *     URL directly, exactly as the pull path does.
 *
 *   - **Plaintext key in the fingerprint.** The fingerprint is computed
 *     over the endpoint and the PLAINTEXT API key the client holds in memory —
 *     never the at-rest encrypted envelope — so re-encrypting or re-deriving the
 *     stored secret across restarts does not spuriously invalidate a still-valid
 *     test.
 *
 *   - **The fingerprint IS the canonical projection string.** Like sync-digest's
 *     content digest, the fingerprint is the canonical JSON of the
 *     settings projection rather than a fixed-size hash: equality of
 *     fingerprints is exactly equality of (endpoint, plaintext key), with zero
 *     collision risk, and it needs no synchronous strong-hash primitive (which
 *     is unavailable in the Tauri webview). It is a local, opaque marker — never
 *     transmitted to the Sync_Server.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { buildHeaders } from './sync-client.js';
import { canonicalize } from './sync-digest.js';
import { httpRequest } from './lib/http-transport.js';

/**
 * Issue a single `GET /projects` against the configured server and classify the
 * outcome for the Auto-Sync settings state machine.
 *
 * Classification:
 *   - a successful response (HTTP 2xx) → `{ ok: true, reason: 'pass' }`;
 *   - HTTP 401 or 403 → `{ ok: false, reason: 'auth' }` (bad/absent credentials);
 *   - a thrown fetch (network failure) or any other non-success status (e.g.
 *     404/500) → `{ ok: false, reason: 'unreachable' }`.
 *
 * Assumes a non-empty `serverUrl`: the panel enable rule checks an endpoint is
 * present before calling this, so the Connection_Test is never invoked with an
 * empty or absent endpoint. The request reuses the existing
 * read endpoint and Bearer-token header, adding no test-specific server support.
 *
 * @param {string} serverUrl - base URL of the sync server (non-empty)
 * @param {string|null} apiKey - Bearer token, or null for unauthenticated
 * @returns {Promise<{ ok: boolean, reason: ('pass'|'auth'|'unreachable') }>}
 */
export async function testConnection(serverUrl, apiKey) {
  const headers = buildHeaders(apiKey);

  let response;
  try {
    response = await httpRequest(`${serverUrl}/projects`, {
      method: 'GET',
      headers,
      // Bypass the HTTP cache so a connection test reflects the live server, not
      // a cached response from the browser's `fetch` (extension). See sync-client.
      cache: 'no-store',
    });
  } catch {
    // Network failure (DNS, refused, offline, CORS, …) — the server could not
    // be reached at all. Not an auth distinction; report unreachable.
    return { ok: false, reason: 'unreachable' };
  }

  if (response.status === 401 || response.status === 403) {
    return { ok: false, reason: 'auth' };
  }

  if (response.ok) {
    return { ok: true, reason: 'pass' };
  }

  // Reachable but the request did not succeed (e.g. 404/500). Treat as
  // unreachable for the purpose of enabling Auto-Sync — the settings are not
  // confirmed working, and this is not an auth-credential problem.
  return { ok: false, reason: 'unreachable' };
}

/**
 * Compute a stable, deterministic fingerprint of the server settings a
 * Connection_Test was taken against, so a later change to the endpoint or API
 * key invalidates a prior passing test.
 *
 * Computed over the endpoint and the PLAINTEXT `apiKey` held in memory — never
 * the at-rest encrypted envelope — so re-encrypting or re-deriving the stored
 * secret across restarts does not change the fingerprint and therefore does not
 * spuriously invalidate a still-valid test. The result is the
 * canonical JSON of the `{ serverUrl, apiKey }` projection: two settings that
 * differ in either field yield different fingerprints, identical settings yield
 * byte-identical fingerprints, and there is no collision risk (the fingerprint
 * IS the canonical projection).
 *
 * A missing key (`undefined`) is normalized to `null` so "no key" has a single,
 * stable representation regardless of how the caller spells it.
 *
 * @param {string} serverUrl - the configured endpoint
 * @param {string|null} [apiKey] - the plaintext API key, or null/undefined when none
 * @returns {string} an opaque, client-local fingerprint string (never sent to the server)
 */
export function settingsFingerprint(serverUrl, apiKey) {
  return canonicalize({
    serverUrl,
    apiKey: apiKey === undefined ? null : apiKey,
  });
}

/**
 * The settings an automatic cycle rejected for its key leaves behind, on both
 * hosts (sync protocol SP-23): Auto-Sync off, and the failed authentication
 * stored in place of the pass. The tested fingerprint is kept, so the failure
 * belongs to the settings it was taken against and the status line shows it.
 *
 * @returns {{ autoSync: false, connectionTest: 'auth' }}
 */
export function authDisablePatch() {
  return { autoSync: false, connectionTest: 'auth' };
}

/**
 * The Settings status line for the stored connection-test result, as both
 * panels show it: the result counts only while it was taken against the
 * current settings, so a result for other settings, or none, shows no line.
 *
 * @param {{ connectionTest?: ('pass'|'auth'|'unreachable'|null), testedSettingsFingerprint?: (string|null) }} settings
 *   the stored client-local settings
 * @param {string|null} serverUrl - the configured sync server, or null
 * @param {string|null} [apiKey] - the plaintext API key, or null
 * @returns {{ text: string, tone: ('ok'|'error') } | null}
 */
export function connectionStatusLine(settings, serverUrl, apiKey) {
  if (!serverUrl || !settings.connectionTest) return null;
  if (settings.testedSettingsFingerprint !== settingsFingerprint(serverUrl, apiKey)) return null;
  switch (settings.connectionTest) {
    case 'pass':
      return { text: 'Connection OK.', tone: 'ok' };
    case 'auth':
      return {
        text: 'Authentication failed — check your API key, then test again.',
        tone: 'error',
      };
    default:
      return { text: 'Server unreachable — check the address, then test again.', tone: 'error' };
  }
}

/**
 * The hint under the Auto-sync toggle, as both panels show it: what is missing
 * while Auto-sync cannot be turned on, including a re-test after a rejected
 * key, whether a manual test or an automatic cycle met it; nothing while it is
 * on or can be.
 *
 * @param {{ connectionTest?: ('pass'|'auth'|'unreachable'|null) }} settings - the stored client-local settings
 * @param {{ hasServer: boolean, active: boolean, enableable: boolean }} state
 * @returns {{ text: string, isError: boolean } | null}
 */
export function autoSyncHint(settings, { hasServer, active, enableable }) {
  if (active || enableable) return null;
  if (!hasServer) {
    return { text: 'Configure a sync server above to enable Auto-sync.', isError: false };
  }
  // A rejected key reads the same whether a manual test or an automatic cycle
  // met it: the status line says what failed, and Auto-sync may never have
  // been on.
  if (settings.connectionTest === 'auth') {
    return { text: 'Test the connection again to enable Auto-sync.', isError: true };
  }
  return { text: 'Test the connection to enable Auto-sync.', isError: false };
}
