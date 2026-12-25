# Reference Sync Server

The Reference Sync Server is a small, runnable implementation of the [Docent Sync Protocol](../../docs/api/sync-protocol.md). It is a faithful, easy-to-read example for adopters building their own compatible backend. It is also a protocol-accurate target for the Docent team's manual end-to-end testing of the client sync cycle.

This server is one of the repository's [reference implementations](../README.md), which are in no release.

It runs on Node.js with no third-party dependency (`node:http` and friends), no web framework and no build step. Its ETag derivation imports the repository's shared digest module when the checkout provides it, with a local fallback. It persists to flat JSON files under the OS temp folder through a pluggable storage seam.

Like any compliant server, it is **opaque**. Returning each `Full_Project_Payload` verbatim is [SP-1](../../docs/api/sync-protocol.md)'s rule, and this server stores what it receives unchanged, adding nothing of its own. The two values it keeps or derives beside a payload are under [Storage model](#storage-model) and [Optional conditional write](#optional-conditional-write).

The [Sync Protocol](../../docs/api/sync-protocol.md) is the authoritative contract: it describes what _any_ server must do. This document describes how _this_ server does it.

---

## Scope: a sync target, not a consumer API

A sync server is an **opaque sync target** for Docent clients, not a consumer-facing read API. The protocol's [server-scope and CORS guidance](../../docs/api/sync-protocol.md#server-scope-and-cors) defines:

- that scope;
- why a compliant server needs no CORS headers;
- where a consumer should read from instead;
- why permissive CORS on a local, optionally-open store is a hazard.

This reference server follows that guidance: it sends **no CORS headers** and binds to loopback. If you deliberately expose your own server to a trusted browser origin, scope CORS to that exact origin, never `*`, and never on an unauthenticated server.

---

## Running the server

Node.js 24 or later. There is nothing to install. From `reference-implementations/sync-server/`:

```bash
npm start
```

or equivalently:

```bash
node server.js
```

On startup it logs the bound URL, for example:

```text
Reference Sync Server listening on http://localhost:3000
```

### Configuration

| Setting | Source (in precedence order)                   | Default                                                |
| ------- | ---------------------------------------------- | ------------------------------------------------------ |
| Port    | `--port <n>` argv flag → `PORT` env var        | `3000`                                                 |
| Token   | `--token <t>` argv flag → `SYNC_TOKEN` env var | unset ([open server](#optional-bearer-authentication)) |

The argv flag wins over the environment variable, so you can override a shell export on a single run:

```bash
# Listen on port 4000 with a static Bearer token
node server.js --port 4000 --token my-secret-token

# Same, via environment variables
PORT=4000 SYNC_TOKEN=my-secret-token node server.js
```

---

## Protocol endpoints

The server implements the three endpoints of the [Sync Protocol](../../docs/api/sync-protocol.md) exactly as specified there. This section notes how this implementation behaves.

### GET /projects

Returns the [project manifest](../../docs/api/sync-protocol.md#get-projects): a JSON array of `{ project_id, name, last_modified }` entries, one per stored project, with HTTP `200`. An empty store returns `200` with `[]`.

Each entry's `project_id` and `name` come from the stored payload's `project` object. `last_modified` is a server-maintained timestamp recorded on write (see [Storage model](#storage-model)). The server reads nothing else from the payload: not the `docent_format` stamp, not the recordings or steps.

### GET /projects/:id

Returns the stored [`Full_Project_Payload`](../../docs/api/sync-protocol.md#get-projectsid) verbatim with HTTP `200` and `Content-Type: application/json`, or `404` when no project with that id is stored. The payload is the JSON value that was written, without validation or reshaping. The server re-serializes it, so the bytes (whitespace, key order) need not match the request's.

Successful reads also carry an `ETag` header (see [Optional conditional write](#optional-conditional-write)).

### PUT /projects/:id

Creates or replaces a whole project per the [protocol contract](../../docs/api/sync-protocol.md#put-projectsid). The path `:id` must match the `project_id` in the request body.

| Outcome                                                                               | Status                    | Body                                 |
| ------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------ |
| New project stored                                                                    | `201 Created`             | `{ "ok": true }`                     |
| Existing project replaced                                                             | `200 OK`                  | `{ "ok": true }`                     |
| Path id ≠ body `project_id`                                                           | `400 Bad Request`         | `{ "error": "…" }` (store unchanged) |
| Body is not valid JSON                                                                | `400 Bad Request`         | `{ "error": "…" }` (store unchanged) |
| `If-Match` does not match ([Optional conditional write](#optional-conditional-write)) | `412 Precondition Failed` | `{ "error": "…" }` (store unchanged) |

The server stores the payload verbatim and never interprets the stamp, recordings, or steps. On a successful write it records a fresh `last_modified` timestamp and returns an `ETag` header reflecting the newly stored content.

If your own server adds a top-level field to the payloads it stores, [SP-5](../../docs/api/sync-protocol.md#full_project_payload) says how long the field lasts.

---

## Storage model

Request handling reaches stored projects **only** through a `Storage_Provider` interface. No project handler touches the filesystem directly (the debug seed route reads the committed samples). This is the pluggable seam. An adopter swaps in a different backend (a database, an object store, etc.) by passing a provider to `startServer` in `server.js`, with no change to the request-handling logic. `npm start` goes through `startServer`; `createServer` takes a provider the same way, and each defaults to the file provider.

The default provider is the **File Storage Provider**. It persists each project as a flat JSON file under a directory inside the OS temp folder:

```text
<os.tmpdir()>/docent-reference-sync-server/<project_id>.json
```

Each file wraps the verbatim payload alongside the server-maintained timestamp:

```json
{
  "last_modified": "2026-06-04T10:00:00.000Z",
  "payload": { "...": "the Full_Project_Payload, stored verbatim" }
}
```

Key properties:

- `last_modified` is stored **alongside** the payload, never inside it.
- The timestamp persists durably, so manifest entries remain correct after a restart (as long as the OS has not cleared the temp folder).
- The provider validates the `project_id` shape and rejects ids containing path separators or `..`, so a hostile id from a seed or `PUT` cannot escape the storage directory.

The OS temp folder is a deliberate signal: this storage is ephemeral and not intended for production use.

---

## Optional Bearer authentication

Authentication is optional and controlled entirely by whether a token is configured (via `--token` or `SYNC_TOKEN`; see [Configuration](#configuration)).

**When a token is set**, every request requires a matching `Authorization: Bearer <token>` header:

| Request                     | Status             |
| --------------------------- | ------------------ |
| Header present and matching | served normally    |
| Header missing              | `401 Unauthorized` |
| Bearer token does not match | `403 Forbidden`    |

**When no token is set**, the server runs open: it serves every request without an `Authorization` header, and ignores any header that is sent.

The auth check runs first for **every** request: both the protocol endpoints and the non-protocol [debug affordances](#debug-affordances-non-protocol). A configured token therefore leaves no unauthenticated state-mutating endpoint.

---

## Optional conditional write

The server implements the protocol's optional [conditional write](../../docs/api/sync-protocol.md#optional-conditional-write). The wire contract, with what an absent, matching or mismatching `If-Match` header does, lives in that protocol section; what follows describes this implementation.

**ETag advertisement (this implementation).** The ETag is a SHA-256 over a canonical-JSON projection of the stored payload's content. The server derives it for each response that carries one, and stores it nowhere.

The conditional-write logic lives in its own clearly named unit, not as a hidden side effect of normal write handling.

---

## Debug affordances (non-protocol)

For manual end-to-end testing, the server provides three development conveniences under a distinct `/__debug/` path prefix. **These are not part of the Sync Protocol.** A protocol-only client never touches them, and their path clearly separates them from the three protocol endpoints.

### POST /\_\_debug/reset

Clears every stored project and reports the count removed:

```json
{ "ok": true, "cleared": 3 }
```

A subsequent `GET /projects` returns `[]`.

### GET /\_\_debug/dump

Returns a read-only summary of the current stored state, without mutating anything:

```json
{
  "count": 1,
  "projects": [
    {
      "project_id": "019e11fd-78ba-7fdb-8362-6fe9f697f641",
      "name": "Expense report submission",
      "last_modified": "2026-06-04T10:00:00.000Z",
      "etag": "\"a1b2c3...\""
    }
  ]
}
```

This is a per-project summary, not the verbatim payloads. To retrieve a full payload, use `GET /projects/:id`.

### POST /\_\_debug/seed

Stores one or more payloads directly through the storage provider exactly as a `PUT` would (verbatim, opaque, with a server-set `last_modified`), **without** requiring a client push, so a tester can stage a known server-side state. It responds with the count seeded:

```json
{ "ok": true, "seeded": 2 }
```

The request body is either:

- an **array of `Full_Project_Payload` objects** supplied by the caller, or
- `{ "samples": true }` to seed the bundled both-platform sample payloads (one stamped `platform: "extension"` and one stamped `platform: "desktop-windows"`), so you can stage a mixed-platform server state for cross-platform pull testing.

The server stores each seeded payload verbatim without reading its `docent_format` stamp (it stays opaque, so it never validates which platform a payload claims). It rejects invalid JSON with `400 Bad Request` and leaves the store unchanged.

---

## Running the tests

[CONTRIBUTING](../../.github/CONTRIBUTING.md#running-tests) has the command for the whole suite. After `npm ci` in the repository root, each layer also runs alone, from `reference-implementations/sync-server/`:

```bash
npm run test:unit        # the handlers, storage, ETag and sample payloads
npm run test:integration # the running server, over HTTP and with Docent's own sync client
```

CI runs both layers in the `reference-server-tests` job ([CI gates](../../docs/guides/ci.md#path-filtered-test-jobs)).

---

## See also

- [Sync Protocol](../../docs/api/sync-protocol.md): the authoritative protocol contract this server implements.
- [Session Format](../../docs/technical/session-format.md): orientation prose for the `.docent.json` format whose schemas define the `Full_Project_Payload` shape.
