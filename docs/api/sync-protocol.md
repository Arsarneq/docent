# Docent Sync Protocol

The Docent sync protocol is a simple REST API that enables bidirectional
synchronization of projects and recordings between Docent clients and a remote
server. This document is the formal specification — it contains everything a
backend developer needs to implement a compatible sync server.

Where to look:

| You are                                            | Read                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Building a sync server                             | [Endpoints](#endpoints) and [Payload Shapes](#payload-shapes), which make a server complete, with [Response Codes](#response-codes) and [Implementation Notes](#implementation-notes) beside them; [Authentication](#authentication) and [Server scope and CORS](#server-scope-and-cors) bind a server only where the opening rule below says they do |
| Offering a conditional write on your server        | [Optional conditional write](#optional-conditional-write)                                                                                                                                                                                                                                                                                             |
| Learning how a Docent client runs a sync cycle     | [Overview](#overview), then [Sync Behavior](#sync-behavior); this is context for a server builder, not a server obligation                                                                                                                                                                                                                            |
| Reading the recordings a sync server holds         | [Server scope and CORS](#server-scope-and-cors): read the server's storage, not these endpoints                                                                                                                                                                                                                                                       |
| Weighing what two clients writing at once can lose | [Known limitation: the last-write-wins window](#known-limitation-the-last-write-wins-window)                                                                                                                                                                                                                                                          |

Each rule carries a stable identifier (**SP-n**) so other documents, reviews,
and checks can cite it precisely. Identifiers are never renumbered; a retired
identifier stays reserved and is never reused. How each rule is verified — by
an existing named check, by a check that could be built, or by judgment — is
recorded per rule in the [clause registry](../clause-registry.json). The key
words MUST, MUST NOT, SHOULD, and MAY are to be interpreted as described in
[RFC 2119](https://www.rfc-editor.org/rfc/rfc2119). Keywords appear on a
clause's operative requirement where it has one; definitional clauses bind as
stated without a keyword, and subsidiary absolutes inside a clause inherit its
force. A clause's scope runs from its marker to the next marker or heading;
identifiers reflect minting order and can appear out of numeric sequence.

**SP-1.** The server is **opaque**: it returns each stored
`Full_Project_Payload` verbatim, stores it as received apart from what SP-5
permits a server to add at storage time, and holds no conflict state of its
own. All conflict detection and
resolution is client-side. A server built against the
[Endpoints](#endpoints) and [Payload Shapes](#payload-shapes) sections below is
complete and correct regardless of how the client reconciles — the
[Sync Behavior](#sync-behavior) section documents the client cycle for context,
not as a server obligation. What the other sections add —
[Authentication](#authentication) binding a server that requires it (SP-2), the
[optional conditional write](#optional-conditional-write) binding one that
offers it (SP-14), and [Server scope and CORS](#server-scope-and-cors) binding
the deployment choice to expose the server to a browser origin (SP-25), those
sections among them — is bound to a choice a deployment makes. The same is true
of a choice made inside [Endpoints](#endpoints) and
[Payload Shapes](#payload-shapes) themselves — a server that adds an optional
top-level field takes on what SP-5 says about it.

---

## Overview

Sync may be triggered manually (a Sync button) or automatically (background
event and interval triggers — see
[Automatic sync](#automatic-sync-auto-sync)). Either way, a full sync cycle
runs three phases **in order**:

1. **Pull** — the client fetches the project manifest, then retrieves each
   project's full data into a retained snapshot.
2. **Reconcile** — the client classifies every project and recording against the
   last state it mutually agreed on with the server (its _baseline_), applies the
   safe outcomes automatically, and defers the rest to the user.
3. **Push** — the client writes back each project whose local state needs to
   reach the server, assembling the payload **per recording**.

Conflict resolution is **graded**, not server-wins. Pulling first lets the
client observe a concurrent server change _before_ its own push can overwrite
it, so a divergence is detected and surfaced instead of silently lost. A unit
that only changed locally is pushed automatically; an incoming change to a
recording the user already has is held for review; a unit changed on both sides
becomes a conflict the user resolves. The server is never involved in any of
this — it only stores and returns payloads.

Docent's own clients surface the resulting reviews and conflicts as per-unit
**attention indicators**, derived identically on both platforms by the shared
[`sync-conflict-ui.js`](../../packages/shared/sync-conflict-ui.js); the badge
derivation and resolution workflow are the
[sync-resolution UI design record](../design/ui_ux/sync-resolution-ui.md)'s
territory. This is client presentation, not part of the wire protocol.

> **Replaces the legacy cycle.** Earlier versions pushed first and then pulled,
> and the pull did a **server-wins** merge: a pulled project replaced the local
> project entirely, so local work could be lost without warning. Pushing first
> also made divergence undetectable — the client's own push set the server equal
> to local before the pull could observe a concurrent change. The current cycle
> pulls first, reconciles, and pushes per-unit, and never discards authored work
> without the user's explicit choice.

---

## Server scope and CORS

**SP-24.** A sync server is a **sync target for Docent clients**, not a consumer-facing read
API. Systems that consume recordings SHOULD read from the server's underlying
**storage** through their own service, rather than calling these endpoints
directly.

**SP-25.** A compliant server therefore does **not** need to emit CORS headers: Docent's own
clients do not rely on the browser's cross-origin rules — the Chrome extension
uses its host permissions, and the desktop app issues requests natively rather
than through the webview. A server built against the [Endpoints](#endpoints) and
[Payload Shapes](#payload-shapes) sections already conforms here — it emits no
CORS headers until a deployment adds them — so what this clause binds is that
deployment choice. Adding permissive CORS (e.g.
`Access-Control-Allow-Origin: *`) to a server — especially one bound to localhost
or running without authentication — would let any website the user visits read
and overwrite their data from the browser. If you intentionally expose your
server to a trusted browser origin, you SHOULD scope CORS to that exact origin
and MUST NOT use `*` on an unauthenticated server. This is the deployment choice
SP-1 names.

---

## Authentication

**SP-2.** Authentication is optional. When the user configures an API key in
Docent, the client includes it as a Bearer token on every request:

```text
Authorization: Bearer <api_key>
```

When no API key is configured, the `Authorization` header is omitted entirely.

A server that does not require authentication MAY ignore this header. A server
that requires authentication SHOULD return `401` or `403` when the token is
missing or invalid — the client will halt the entire sync operation on either
status code, and what the interrupted cycle preserves depends on the phase the
failure lands in (see
[Cycle atomicity and halt outcomes](#cycle-atomicity-and-halt-outcomes), SP-20).

---

## Endpoints

The protocol uses three endpoints. They are unchanged from the legacy protocol —
the new reconciliation model is **entirely client-side** and adds no server-side
state, no new endpoints, and no new fields the server must understand.

### GET /projects

**SP-3.** Returns the project manifest — a JSON array listing all projects on
the server.

**Request:**

```http
GET /projects HTTP/1.1
Host: sync.example.com
Authorization: Bearer <api_key>
```

No request body. The `Authorization` header is present only when an API key is
configured.

This endpoint is also used by the client's **connection test**: a normal
successful response means the settings can reach the server; a `401`/`403` is
interpreted as an auth failure; a network or other error means unreachable. No
test-specific server support is required.

**Response (200 OK):**

```json
[
  {
    "project_id": "019e11fd-78ba-7fdb-8362-6fe9f697f641",
    "name": "Expense report submission",
    "last_modified": "2026-05-10T18:30:00.000Z"
  },
  {
    "project_id": "019e2b4a-1234-7abc-9def-abcdef012345",
    "name": "Checkout flow",
    "last_modified": "2026-05-11T09:15:00.000Z"
  }
]
```

**Response fields (Project_Manifest entry)** — the fields this specification defines for an entry:

| Field           | Type              | Description                  |
| --------------- | ----------------- | ---------------------------- |
| `project_id`    | string (UUIDv7)   | Unique project identifier.   |
| `name`          | string            | Human-readable project name. |
| `last_modified` | string (ISO 8601) | Last modification timestamp. |

---

### GET /projects/:id

Returns the full data for a single project, including all recordings and their
complete step history.

**Request:**

```http
GET /projects/019e11fd-78ba-7fdb-8362-6fe9f697f641 HTTP/1.1
Host: sync.example.com
Authorization: Bearer <api_key>
```

No request body. The `Authorization` header is present only when an API key is
configured.

**Response (200 OK):**

Returns a `Full_Project_Payload` object (see [Payload Shapes](#payload-shapes)
below for the complete example).

---

### PUT /projects/:id

**SP-4.** Creates or updates a project on the server. The `:id` path
parameter MUST match the `project_id` inside the request body.

**Request:**

```http
PUT /projects/019e11fd-78ba-7fdb-8362-6fe9f697f641 HTTP/1.1
Host: sync.example.com
Content-Type: application/json
Authorization: Bearer <api_key>
```

The request body is a `Full_Project_Payload` object (see
[Payload Shapes](#payload-shapes) below). It is a **whole-project write**:
the client sends the project's recordings with their full step history, and the
server stores it as received (apart from what SP-5 permits a server to add at
storage time), replacing any prior stored copy.
The client assembles the body per recording (see [Push phase](#push-phase)), but
that assembly is invisible to the server, which does not reconstruct it and
interprets nothing in it beyond the `project_id`, which it checks (below), and
the `name` its [manifest](#get-projects) lists.

The `Content-Type` header is always `application/json`. The `Authorization`
header is present only when an API key is configured.

**Response:**

The server SHOULD respond with `200 OK` when updating an existing project or
`201 Created` when storing a new project. The client treats any `2xx` status as
success and does not distinguish `200` from `201`, so the code is a recommended
create-vs-replace convention rather than a value the client depends on. The
response body is not consumed by the client — a minimal acknowledgment is
sufficient:

```json
{ "ok": true }
```

A server SHOULD reject a request whose body is not valid JSON, or whose
`project.project_id` does not match the path `:id`, with `400 Bad Request`,
leaving any stored project unchanged.

---

## Payload Shapes

### Full_Project_Payload

The canonical shape for a complete project with all its recordings and step
history. Used as the response body for `GET /projects/:id` and the request body
for `PUT /projects/:id`.

> **Note:** The sync payload carries the same `docent_format` stamp as a
> `.docent.json` export. A single server can hold projects from different Docent
> platforms (e.g. an extension project and a desktop project), and — once client
> auto-update is in play — clients on different schema versions. The stamp lets
> the pulling client identify each project's platform and schema version and
> validate or route it accordingly, instead of guessing. The server treats the
> payload as opaque — it stores it as received apart from what SP-5 permits,
> returns the stored copy verbatim, and never reads the stamp.

The `schema_version` shown is an example value — the composed schema's
`docent_format` const, not this page, states the current one.

```json
{
  "docent_format": {
    "platform": "extension",
    "schema_version": "3.0.0"
  },
  "project": {
    "project_id": "019e11fd-78ba-7fdb-8362-6fe9f697f641",
    "name": "Expense report submission",
    "created_at": "2026-05-10T13:04:44.730Z",
    "metadata": {
      "jira": "EXP-123",
      "tags": ["expenses", "submission"]
    }
  },
  "recordings": [
    {
      "recording_id": "019e12a4-0278-7c8e-aae6-01c26f002efb",
      "name": "Submit a new expense report",
      "created_at": "2026-05-10T16:06:38.968Z",
      "metadata": { "ticket": "EXP-456" },
      "steps": [
        {
          "uuid": "019e12a4-633d-74d2-acd5-584085fb57f9",
          "logical_id": "019e12a4-633d-74d2-acd5-584085fb57f9",
          "step_number": 1,
          "created_at": "2026-05-10T16:06:39.000Z",
          "narration": "Open the expense form and enter the report details",
          "narration_source": "typed",
          "actions": [
            {
              "type": "navigate",
              "timestamp": 1715353599000,
              "context_id": 1,
              "capture_mode": "dom",
              "nav_type": "typed",
              "url": "https://app.example.com/expenses"
            },
            {
              "type": "type",
              "timestamp": 1715353601000,
              "context_id": 1,
              "capture_mode": "dom",
              "element": {
                "tag": "INPUT",
                "id": "amount",
                "name": "amount",
                "role": "textbox",
                "type": "text",
                "text": null,
                "selector": "#amount"
              },
              "value": "129.99"
            }
          ],
          "deleted": false
        },
        {
          "uuid": "019e12a4-733d-74d2-acd5-584085fb5800",
          "logical_id": "019e12a4-733d-74d2-acd5-584085fb5800",
          "step_number": 2,
          "created_at": "2026-05-10T16:06:40.000Z",
          "step_type": "validation",
          "expect": "present",
          "actions": [
            {
              "type": "click",
              "timestamp": 1715353602000,
              "context_id": 1,
              "capture_mode": "dom",
              "x": 512,
              "y": 340,
              "element": {
                "tag": "BUTTON",
                "id": "submit-btn",
                "name": null,
                "role": "button",
                "type": "submit",
                "text": "Submit report",
                "selector": "#submit-btn"
              }
            }
          ],
          "deleted": false
        }
      ]
    }
  ]
}
```

#### Top-level fields

| Field           | Type   | Required | Description                                                                                                              |
| --------------- | ------ | -------- | ------------------------------------------------------------------------------------------------------------------------ |
| `docent_format` | object | yes      | Self-describing stamp `{ platform, schema_version }`. See [session format](../technical/session-format.md#format-stamp). |
| `project`       | object | yes      | Project metadata (see below).                                                                                            |
| `recordings`    | array  | yes      | Array of recording objects (see below).                                                                                  |

#### Project fields

| Field        | Type              | Required | Description                                                                        |
| ------------ | ----------------- | -------- | ---------------------------------------------------------------------------------- |
| `project_id` | string (UUIDv7)   | yes      | Unique project identifier.                                                         |
| `name`       | string            | yes      | Human-readable project name.                                                       |
| `created_at` | string (ISO 8601) | yes      | Creation timestamp.                                                                |
| `metadata`   | object            | no       | User-defined key-value pairs. Omitted when absent; an empty object is sent as one. |

#### Recording fields

| Field          | Type              | Required | Description                                                                        |
| -------------- | ----------------- | -------- | ---------------------------------------------------------------------------------- |
| `recording_id` | string (UUIDv7)   | yes      | Unique recording identifier.                                                       |
| `name`         | string            | yes      | Human-readable recording name.                                                     |
| `created_at`   | string (ISO 8601) | yes      | Creation timestamp.                                                                |
| `metadata`     | object            | no       | User-defined key-value pairs. Omitted when absent; an empty object is sent as one. |
| `steps`        | array             | yes      | Full step history including re-recorded and deleted steps.                         |

The `steps` array contains the **complete version history** — it is not filtered
to active steps only. See the [Docent Session Format](../technical/session-format.md)
documentation for the step structure (the per-platform schemas define it
authoritatively).

#### How unrecognized top-level fields are handled

> **SP-5.** **Forward compatibility.** A server MAY add optional top-level fields
> to the payload it stores, whether it is storing a client's `PUT` or rewriting
> its stored copy in a later write of its own. SP-1's verbatim return leaves it
> no way to inject one on read, so a stored field is the only kind this clause
> is about.
> The client ignores any unrecognized top-level fields
> the server returns, so a future protocol version can add fields without
> breaking clients built against this specification. The tolerance belongs to
> the client's transport layer: a pulled payload is validated and reconstructed
> on its **known-field projection** — the top-level fields tabled above, which
> are the top-level properties the client's platform schema declares, required
> and optional alike — so a field this specification does not name is dropped
> there. The projection also decides what a push carries: the client
> builds every `PUT` body from these same named top-level fields, so **a push that
> lands replaces the stored payload with one built without the added field**. A
> top-level field therefore lasts no longer than the next landing push of its
> project — a refused push replaces nothing, whatever refuses it; SP-4's `400`
> and SP-14's `412` are where this specification states the store-unchanged
> outcome — and whether a given cycle writes a given project at all is SP-13's. Adding one is
> not itself a change a client can observe: the projection drops it before the
> content comparison SP-13 makes, so the field never triggers the push that would
> clear it. A server is free to write it again — in a later store write, or as
> part of the very write that lands the client's push; either way that is a fresh
> addition, not the earlier field surviving.
>
> Only the top level behaves this way. The places the schemas leave open inside
> the payload — the user-defined `metadata` maps, whose arbitrary keys take typed
> values, and the action objects, both described in
> [Session Format §SF-14](../technical/session-format.md#field-stability) — are
> reconstructed into client state, so what a server writes there becomes the
> client's own data: re-pushed on a later cycle, and inside the canonical digest
> SP-9 classifies on, which surfaces it as a review or a conflict on a unit
> nobody edited. Every other object is closed, so an unknown key there fails
> validation on pull rather than travelling at all.
>
> Server-maintained response data lives beside
> the payload instead — the manifest's `last_modified` and the
> [conditional write](#optional-conditional-write)'s `ETag` are both produced by
> the server rather than sent by the client. The `ETag` derives from the stored
> content, and `last_modified` records when the server last wrote it, so neither
> is a place to park any other fact of the server's own. The
> `.docent.json` format keeps its own
> [field-stability posture](../technical/session-format.md#field-stability),
> which states per object where an unknown key is an extension and where it is a
> validation error. (The optional
> [conditional write](#optional-conditional-write) below adds no payload field —
> it rides entirely on HTTP headers.)

---

### Project_Manifest

The manifest is a JSON array returned by `GET /projects`. Each entry is a
lightweight summary used by the client to determine which projects to fetch.

```json
[
  {
    "project_id": "019e11fd-78ba-7fdb-8362-6fe9f697f641",
    "name": "Expense report submission",
    "last_modified": "2026-05-10T18:30:00.000Z"
  },
  {
    "project_id": "019e2b4a-1234-7abc-9def-abcdef012345",
    "name": "Checkout flow",
    "last_modified": "2026-05-11T09:15:00.000Z"
  }
]
```

| Field           | Type              | Required | Description                                                      |
| --------------- | ----------------- | -------- | ---------------------------------------------------------------- |
| `project_id`    | string (UUIDv7)   | yes      | Unique project identifier. Used as `:id` in subsequent requests. |
| `name`          | string            | yes      | Human-readable project name.                                     |
| `last_modified` | string (ISO 8601) | yes      | Last modification timestamp.                                     |

---

## Response Codes

The client interprets the following HTTP status codes:

| Code | Meaning                                                            | Client behavior                                                                                                                              |
| ---- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 200  | OK — request succeeded                                             | Pull: payload snapshotted and reconciled. Push: project marked as pushed.                                                                    |
| 201  | Created — new project stored                                       | Same as 200 (treated as success).                                                                                                            |
| 400  | Bad Request — invalid JSON body or path/body `project_id` mismatch | Server rejects the write; store unchanged (SP-4). The client never sends such a request; a received 400 is non-fatal (skipped like 404/500). |
| 401  | Unauthorized — API key missing or not accepted                     | Sync halted immediately. Error reported to user.                                                                                             |
| 403  | Forbidden — API key missing or not accepted                        | Sync halted immediately. Error reported to user.                                                                                             |
| 404  | Not found — project does not exist                                 | Error recorded for that project. Other projects continue.                                                                                    |
| 500  | Internal server error                                              | Error recorded for that project. Other projects continue.                                                                                    |

**Important:** A `401` or `403` response on any request (pull or push) causes the
client to halt the entire sync operation (SP-2 leaves the split between the two
to the server; the reference server's own split is in
[its README](../../reference-implementations/sync-server/README.md#optional-bearer-authentication)). A halt on the pull returns before any
reconcile or push runs, so all baselines, conflicts, and review items are
preserved exactly as they were. All other error codes are non-fatal — the client
skips the failing project and continues with the rest. What a skipped project,
a `404` included, and a failed manifest read mean for the rest of the cycle is
[SP-8](#pull-phase)'s. What each halt leaves
behind, by phase, is specified in
[Cycle atomicity and halt outcomes](#cycle-atomicity-and-halt-outcomes).

---

## Sync Behavior

**SP-6.** A sync cycle runs **pull → reconcile → push**, in that order. The ordering is the
whole point: pulling first lets the client observe a concurrent server change
before it pushes, which is the precondition for detecting a divergence rather
than overwriting it.

The reconcile phase works on the user's work as it stands when that phase runs,
in one step, the _reconcile step_, that no action of the user's comes between.
In it the client reads its local projects, the live-work state (SP-7) and its
durable sync state ([SP-19](#cycle-atomicity-and-halt-outcomes)), reconciles
them with the pull, and puts the reconciled projects in place of its local
ones. So the user can keep working while a cycle runs, and the cycle loses
nothing they do:

- work done before the reconcile step, while the pull runs, is reconciled in
  this cycle;
- work done after it, while the push runs, stays here and is not part of this
  cycle's push. The next cycle reconciles it as local work
  ([SP-10](#reconcile-phase)).

**SP-7.** Three local protections apply. They block or exclude, they do not
merely warn. The client applies them before any transport, and again in the
reconcile step (SP-6) to the live-work state as it stands then. A halt in the
reconcile step ends the cycle as an internal failure does
([SP-19](#cycle-atomicity-and-halt-outcomes)): nothing is written, local data
stays as it is, and nothing is pushed.

- **Capture-active halt** — while a capture is running, no cycle starts and no
  reconcile step runs.
- **Pending-actions safety halt** — a recording holding pending actions
  (actions captured but not yet committed into a step) is always protected:
  during capture, by the capture halt above; otherwise it MUST be locked
  (below), or the entire cycle halts (halt reason
  `pending-actions-unprotected`) rather than sync around it. This is the
  guarantee that uncommitted captured work is never reached by the later
  phases.
- **Locked recordings** — a recording open in a recording view at the reconcile
  step is _locked_ and excluded from the inbound merge. A recording is open
  from the moment the user opens it in a recording view of the client, in any
  of the client's open windows, until the user leaves it; a view opened over
  it, such as settings, a step's detail, its history or a review, does not
  leave it. A client MAY also keep a recording that holds pending actions
  locked while it holds them, open or not; that lock meets the pending-actions
  halt above. A project deleted on the server while it holds a locked
  recording is held whole: the deletion is neither applied nor offered while
  the lock holds, once the lock is gone the project is classified like any
  other, and [SP-13](#push-phase) states what the push does with it. Every
  other unit still syncs.
  So a cycle never removes or replaces a recording that is open when its
  reconcile step runs, nor one a client keeps locked for its pending actions,
  and never stops a running capture: a capture running at the reconcile step
  halts the cycle instead.

A cycle that leaves a locked recording out while a change waits for it reports
that to the user:

- **What waits** is a difference between the two sides that the cycle would act
  on without the lock. A server version or deletion the user declined
  ([SP-18](#declining-a-review)) does not wait while the local copy is
  unchanged.
- **What is said** is the recording's name, why it was left out, and what the
  user can do so that a later cycle takes it. The report never reads like that
  of a cycle with nothing to send.
- **Where** is a place the user finds after an automatic cycle too. It stays
  there until a cycle that reads the project leaves the recording out no more.

### Pull phase

1. The client fetches `GET /projects` to retrieve the manifest.
2. For each entry, the client fetches `GET /projects/<project_id>` to retrieve the
   full payload.
3. **SP-8.** Each pulled payload is checked before it is accepted:
   - **Stamp compatibility** — the payload's `docent_format` MUST pass the
     stamp rule of [session-format §SF-13](../technical/session-format.md#import-acceptance).
     A project whose stamp fails it is **skipped and reported to the user**
     (not merged), with the rule's reason, and is never turned into a
     conflict.
   - **Schema validation** — the payload's known-field projection
     ([SP-5](#full_project_payload)) MUST validate against the client's platform
     schema in every part but the stamp's version, which the stamp rule has
     judged. A payload whose projection fails that check is skipped and reported
     as an error (never as a conflict).
   - Each check, like each project's own read, is per-project. A project the
     manifest lists but the pull does not accept, for any reason short of a
     halt (a `404` included; [Response Codes](#response-codes) separates the
     responses that skip a project from those that halt the sync), is not read
     as deleted on the server and is not classified in that cycle. Neither is
     any project absent from a manifest that does not name every project. Such
     a project's sync state (the set
     [SP-19](#cycle-atomicity-and-halt-outcomes) names) stays as it was, and the
     next cycle that reads it classifies it as usual. A manifest does not name
     every project when:
     - its request fails;
     - its body is not a list;
     - it holds an entry the pull skips for its id. The entries the pull reads
       are read as usual. While the server keeps listing such an entry, no
       project absent from its list is read as deleted or pushed; that loses
       nothing, and each sync reports the skipped entry.
4. Each accepted payload is landed into a retained **snapshot** rather than
   overwriting local data directly, so both the local version and the incoming
   version stay recoverable through reconciliation.

**SP-15.** The client issues both pull reads — the manifest `GET /projects`
and each `GET /projects/:id` — and the [connection test](#get-projects) with
the HTTP cache bypassed (`cache: 'no-store'`): they MUST NOT be satisfied from
a locally cached response. A cached payload would read as already-converged
and silently suppress the review or conflict a concurrent server change should
raise, and a cached connection test would not reflect the live server. This is
client-side transport behavior, not a server obligation: a server needs no
cache-control support (it may legitimately send an `ETag` with no
`Cache-Control` — exactly the combination a browser-backed transport would
otherwise serve stale), and on a client whose transport has no shared HTTP
cache the bypass is inert.

### Reconcile phase

**SP-9.** For every project and recording (the _units_), the client classifies
each unit it compares into exactly one row of the table below by comparing three
states: the **local** version, the **incoming** (pulled) version, and the
**baseline** — the last state this client and the server mutually agreed on.
Classification uses content equality (a canonical digest), not timestamps,
because `last_modified` is unreliable against an opaque store. The digest's
inputs are what `sync-digest.js`'s projection takes: a recording's id,
`created_at`, name, metadata and full step history; a project's id, name,
`created_at` and metadata; and the whole-project digest, those with its
recording digests in order. That digest canonicalizes
the values it covers, so key order never shifts identity, but it copies a field's
presence rather than defaulting it: an absent `metadata` and an empty one are
distinct inputs and yield distinct digests, so a client that materializes one
into the other before comparing reads a round-tripped unit as changed.

| Classification         | Condition                                                                                                           | Outcome                                                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Already-converged      | Incoming equals local                                                                                               | Advance/repair baseline, unit by unit; settle a stored review or conflict (SP-10).                                                                                          |
| Brand-new              | No local counterpart, none in baseline, and, for a recording, no version SP-10 keeps of it                          | Auto-add the project/recording; record it in the baseline.                                                                                                                  |
| Changed-local-outgoing | Local moved, and incoming equals baseline or SP-10 attributes the change to this side                               | Auto-push the local version (see [Push phase](#push-phase)).                                                                                                                |
| Changed-incoming       | Local equals baseline, incoming moved                                                                               | Hold for **review-and-accept** (or auto-apply a fast-forward if the user opted in).                                                                                         |
| Diverged               | Both local and incoming differ from baseline (or no baseline), and SP-10 does not attribute the change to this side | Record a **conflict**; defer to the user.                                                                                                                                   |
| Deletion case          | A unit present in baseline, or a recording deleted here with a version SP-10 keeps, is absent on one side           | Propagate an agreed deletion (of a recording; a project deleted here stays on the server, SP-13), hold a server deletion for review, or record a delete-vs-change conflict. |

Two that are here and not in the pull have nothing to be compared with and take
no row: a recording with no baseline entry, and a project of which the baseline
holds nothing. SP-13 states what the push does with them.

Key rules (the headline guarantees; the clauses below state further ones):

- **Safe outcomes are automatic** — adding brand-new units, advancing the
  baseline on agreement, and pushing changed-local-outgoing units never require
  user interaction, nor does propagating an agreed deletion; the table above
  decides which outcomes are automatic.
- **Adopting an incoming change into an existing recording is always user-gated**
  — it happens only through review-and-accept (or the explicit conflict-resolution
  workflow), never silently. (Two opt-in client-local settings can auto-apply a
  fast-forward update or a server deletion of a unit the user has not changed, but
  these never auto-resolve a divergence.)
- **No silent data loss** — a local or incoming version is discarded only as the
  explicit outcome of resolution. Deferred units leave local data untouched.
- **Durable and idempotent** — conflict and review state persists across restarts
  and never multiplies across repeated syncs.
- **SP-10.** **Baseline advances only on confirmed agreement or adoption, never on push.** A
  push is not proof of agreement (a concurrent client may overwrite it first), so
  the baseline advances only when a later pull confirms incoming equals local, or
  when the user adopts a change. When a pull finds a unit equal on both sides (or gone
  from both), its stored review is cleared. Its stored conflict is cleared only when the
  version this device held when a cycle last recorded the conflict, a deletion
  counting as one, is what both sides now hold; otherwise the conflict stays.
  That recorded version is read for this rule alone: SP-16 decides on the unit
  as it is here. A unit whose item is cleared has its entry
  advance; a unit whose item stays keeps its entry, also when the whole
  project is equal. A dismissal stays. The project's own unit is settled this way
  only when the whole project is equal; until then its item stays. On adoption the baseline advances to the **resolved-against
  incoming version** of the adopted unit — a recording's own baseline entry, its
  siblings' entries untouched, or, for the project's own unit, the agreement on
  its name and metadata alone when a review of a change to them is accepted for
  a project held here, and otherwise the whole project baseline — so the adopted state is re-validated against the server
  (and re-detected as a conflict if another client moved it) on the next cycle.
  Accepting a review of a change to a project's name and metadata, for a project
  held here, adopts those fields alone: every recording keeps its local version,
  its entry and its own review, conflict or dismissal. Accepting such a review
  for a project no longer held here adds the incoming copy whole. A review of the
  project's deletion on the server is decided whole: accepting it removes the
  project, its baseline and every unit's item.
  A recording's agreement recorded in a project that has no baseline records no agreement on the project's own name and metadata: that unit keeps no baseline. Until a pull finds the whole project equal on both sides or the user adopts a side of the project's own unit, three things follow:
  - SP-11's no-baseline case classifies the unit when the two sides differ;
  - equal sides converge without recording agreement on that unit (only whole-project convergence does);
  - a deletion of the project on one side is a delete-vs-change conflict (SP-11): the project counts as changed, and it is in the baseline through its recording's entry.

A unit with no baseline entry is a recording with none, or a project's own name
and metadata while they hold no agreement. Of each unit, this client keeps the
versions it sends at its version here that differ from the unit's baseline
entry; of a unit with no baseline entry, every one. It keeps at most two: the
oldest and the newest. Keeping a third drops the one between them. A pull that
shows the server holding one of them drops those sent before that one, and a
pull that shows the server not holding the unit, or holding it at its baseline
entry, drops them all. So does the user's decision on the unit: resolving its
conflict, or accepting or declining its review. Resolving a conflict on a
project's own name and metadata, deciding a review of its deletion on the
server, or accepting a review for a project no longer held here drops them for
every unit of the project; accepting or declining any other review of the
project's own unit drops theirs alone. A kept version is
not agreement: it is read only as the next two paragraphs state.

A unit here whose local version differs from its pulled version and from its
baseline entry (or it has none), and whose pulled version is a kept version, is
local work: the server holds a version this client sent, so the change is
attributed to this side and the push sends its version here (SP-13). This holds
also when another device put that version back. Kept versions are not read for a
unit whose review or conflict is stored.

A recording deleted here, of which this client knows a version the server held,
stays deleted while its project is here, until a pull shows that the server no
longer holds it; SP-13 states what comes back with a project deleted here. The
versions it knows are its baseline entry, which a deletion here does not clear,
and its kept versions. Until then, each cycle compares the pulled recording with
them. One equal to any of them is a deletion still to propagate, any change to
it attributed to this side: it is not added back here, and the push leaves it
out again (SP-13). One equal to none of them is a delete-vs-change conflict
(SP-11), and so is one equal only to a kept version while its review or conflict
is stored.

A version this client sent before it kept the versions it sends is not kept: an
edit to its unit before a pull brings that version back is a conflict (SP-11),
and a recording with no baseline entry deleted here meanwhile is read as new on
the server and added back here.

A locked recording is skipped in this phase entirely: its incoming changes are
neither applied nor offered until a reconcile step finds it no longer locked. SP-7 states how a project that
holds one is held when the server deletes it.

#### What causes a conflict that must be resolved

**SP-11.** A **conflict** — the only outcome that forces the user to choose
between two versions — arises in exactly two situations. Everything else reconciles
automatically or is held as a non-blocking **review**.

A conflict is recorded when, for a single unit (a project's own
name+metadata, or one recording):

1. **Diverged — both sides changed.** The unit's content differs from the
   baseline on _both_ the local and the incoming side (and the two sides are not
   identical to each other), and SP-10 does not attribute the change to this
   side. Neither change can be applied without discarding the other, so the user
   picks which version to keep.
   - The no-baseline case counts here too: for a unit with no agreed baseline,
     local and incoming versions that differ count as both sides changed.
2. **Delete-vs-change.** The unit existed in the baseline, and one side **deleted**
   it while the other side **changed** it, and SP-10 does not attribute that
   change to this side. Deleting and editing are irreconcilable, so the user
   chooses delete or keep-the-change.
   - The deletion of a project whose own name and metadata hold no agreement is such a case, for as long as SP-10 states.
   - The deletion here of a recording is such a case where SP-10 states.

Because content identity is SP-9's canonical digest, a unit changed on both
sides diverges whichever of its inputs moved — its name or metadata as much as a
recording's steps. Worked examples (all verified against the
classifier):

| Local change            | Incoming (server) change          | Result                            |
| ----------------------- | --------------------------------- | --------------------------------- |
| Edit recording steps    | Edit the same recording's steps   | **Conflict** (recording diverged) |
| Add recording metadata  | Rename the same recording         | **Conflict** (recording diverged) |
| Rename a recording      | Different rename, same recording  | **Conflict** (recording diverged) |
| Change project metadata | Different project-metadata change | **Conflict** (project diverged)   |
| Edit a recording        | Delete that recording             | **Conflict** (delete-vs-change)   |
| Delete a recording      | Edit that recording               | **Conflict** (delete-vs-change)   |

What is **NOT** a conflict — the two situations above close the conflict set,
so these illustrate the rest:

- **Only one side changed.** A change on only the local side is auto-pushed
  (`changed-local-outgoing`), and so is one whose server version SP-10
  attributes to this side; a change on only the incoming side is held as a
  **review** (`changed-incoming`) — a non-blocking prompt to accept, not a
  conflict. (With the opt-in "Auto-accept updates" setting, an append-only
  fast-forward review is applied automatically; it never auto-resolves a
  divergence.)
- **Both sides made the identical change.** Already-converged (SP-9, SP-10).
- **Brand-new unit** — one new on the server is auto-added here; one new here is auto-pushed (SP-9, SP-13).
- **Agreed deletion** — a unit deleted on one side and unchanged since its baseline on the other, or a recording deleted here whose server version SP-10 attributes to this side, is propagated, except a project deleted here, which stays on the server (SP-13); a server-side deletion of an unchanged unit is a **review**, not a conflict, unless "Auto-accept deletions" is on.
- **Same-metadata / same-rename on both sides** — identical content is convergence,
  not divergence.

The throughline: a conflict requires **two competing changes to the same unit**
(or a delete racing a change). One-sided changes, identical changes, and brand-new
units never force a choice.

#### How a conflict resolves

**SP-16.** Resolution is **per unit** and **always an explicit user choice**:
a conflicted unit's data changes only through resolution, resolution never
runs as part of a sync cycle, and an absent choice resolves nothing — in
particular, a conflict MUST NOT resolve to a deletion on its own. A conflict
that SP-10 clears on a pull is not a resolution: nothing is adopted and no data
changes. The **local version** that is shown and decided is the unit as it is
here at that moment, never the version a cycle recorded. A choice is carried
out only on the conflict as the person was shown it: where either side has
changed since, by a sync or by an edit here, or a sync cleared the conflict, it
resolves nothing, and a conflict that stays is shown again as it now is. SP-7's
locks hold a sync back, not the person: a unit that is open or holds pending
actions can be decided, and its pending actions stay with it unless the
decision removes it. The chosen outcome is one of two:

- **Keep a version (local or incoming).** The chosen side's name and
  metadata become the active ones; the other side's are not kept in the
  adopted state.
  - **A recording.** The adopted state MUST hold every step record present
    in either conflicting history, with its identity and its content and no
    other content under that identity; a state that would drop or change a
    record is rejected rather than adopted. The one exception: where, under an
    identity both sides hold, the other side holds a content the chosen side
    lacks, the adopted state holds the chosen side's records under that
    identity and discards those, and the client adopts it only after naming
    the steps they belong to (up to a limit, the rest counted) and the person
    confirming that discard. The **chosen side's active view wins**: per logical
    step, a fresh version record makes the chosen side's latest version, or
    its tombstone, the active one, so at most one version per step is active
    and a step deleted in the chosen version stays deleted.
  - **A project present on both sides.** The conflict is on the project's own
    name and metadata (SP-9), so only they change: every recording stays as
    this device holds it, a unit of its own.

  "Keep the changed version" of a delete-vs-change conflict adopts the
  surviving version whole: a recording with its full step history, or a
  project with its recordings.

- **Accept the deletion.** The delete side of a delete-vs-change conflict is
  adopted only through an explicit delete choice: the unit is removed locally.
  Where this side deleted it, a recording's deletion propagates on a later
  push, and a project comes back on a later sync (SP-13). Where the server
  deleted it, the server already holds the deletion.

Resolution itself pushes nothing; the baseline advances per-unit to the
resolved-against incoming version (SP-10), so the adopted state is
re-validated against the server on the next cycle — and re-surfaces as a
conflict if another client moved it meanwhile. Like the rest of
reconciliation, all of this is client-side: the server sees a resolution only
as an ordinary payload on a later push.

#### What results in a non-blocking review

A **review** (review-and-accept) is the softer counterpart to a conflict: the
server has a change to a unit you have **not** touched locally, so there is no
competing local edit to weigh against it. Nothing is lost either way, so it is
surfaced as a non-blocking prompt — accept the incoming version, or decline to
keep your (unchanged-since-baseline) local one — rather than a forced choice. A
pending review never blocks the rest of the cycle, and the unit is never changed
until you act.

A review is recorded when, for a single unit (a project's own name+metadata, or
one recording), the **local side still equals the baseline** while the
**incoming side moved**:

1. **Changed-incoming.** Local content equals the last-agreed baseline; the
   server's version differs. The incoming change is held for accept/decline.
2. **Server deletion of an unchanged unit.** The unit existed in the baseline,
   the server deleted it, and your local copy is unchanged from the baseline. The
   deletion is held for review (accept the deletion, or keep your copy) rather
   than applied silently.

A review holds only while the unit here still equals its baseline. Once the unit
is changed or deleted here so that it meets SP-11, it is a conflict, shown and
decided as one without waiting for the next sync. It stays a review where both
sides now hold the same, and for a project deleted here, whose review of a
change to its name and metadata offers the incoming copy whole (SP-10). Accept
and decline are carried out only on the review the person was shown (SP-16),
and what accepting changes, the name and metadata alone or the project whole,
is part of what was shown.

Worked examples (all verified against the classifier):

| Local side               | Incoming (server) change        | Result                           |
| ------------------------ | ------------------------------- | -------------------------------- |
| Unchanged since baseline | Recording's steps edited        | **Review** (changed-incoming)    |
| Unchanged since baseline | Recording renamed               | **Review** (changed-incoming)    |
| Unchanged since baseline | Recording metadata changed      | **Review** (changed-incoming)    |
| Unchanged since baseline | Project metadata changed        | **Review** (changed-incoming)    |
| Unchanged since baseline | Recording deleted on the server | **Review** (accept the deletion) |

Two opt-in, client-local settings turn specific reviews into **silent
auto-applies** (they change only what happens to a review — they never touch a
conflict):

- **SP-12.** **Auto-accept updates** — a `changed-incoming` review is applied automatically
  **only** when the incoming version is an _append-only fast-forward_ of your
  baseline: it holds every baseline step record unchanged and no other record
  under its identity, adds new ones, **and changes nothing else** — same name, same
  metadata. Any other change — dropping or changing a step record, renaming the
  unit, editing metadata — still becomes a review even with this on (a step append is lossless to
  adopt silently; a rename of a unit you may have open is a separate, surprising
  change). The predicate is a
  step-history concept, so auto-apply is scoped to **recording-level** units:
  a project-level `changed-incoming` (a project-metadata change) always defers
  to review. A version the user previously
  [declined](#declining-a-review) is never auto-applied.
- **Auto-accept deletions** — a server deletion of a unit you have not changed is
  applied automatically instead of being held for review; a project whose own
  name and metadata hold no agreement is not such a unit (SP-10).

Neither setting ever auto-resolves a **divergence**: if your local copy also
moved from the baseline, it is a conflict regardless of these toggles, unless
SP-10 attributes the server's version to this side.

**SP-17.** Both settings are **client-local**: they live only in the client's
own settings store and are never transmitted to the server. Each cycle's
reconcile reads them afresh, so a change takes effect from the **next cycle**
and never resolves anything at the moment of toggling — including for a unit
already held for review: a pending incoming version that satisfies the
predicate is applied on the first cycle after the setting is turned on.

What is **NOT** a review (illustrations; SP-9's classification decides every
unit):

- **You changed it too** — that is a conflict (diverged), not a review.
- **You changed it, the server didn't** — auto-pushed (`changed-local-outgoing`),
  no prompt.
- **Brand-new or agreed/identical** — auto-added or converged, nothing to review.

#### Declining a review

**SP-18.** Declining a review is a **dismissal of exactly that incoming
version**, never a counter-write: the local version is kept, nothing is
pushed, and no baseline advances. The client durably records a content digest
of the declined incoming version (for a declined server deletion, a stable
deletion marker), keyed per unit, and later cycles honor it — the same
incoming version is neither re-offered for review nor auto-applied, while an
incoming version with any different content matches no recorded dismissal and
is classified afresh, so a newer server change is offered normally. A unit
changed here after its review was declined differs from its baseline on both
sides, so the next cycle records a conflict (SP-11) for the version declined
too. A
dismissal on a project's own unit covers its name and metadata alone, so a
later change to a recording alone does not offer it again; one stored for a
whole-project version holds only while the server holds that same version. The
declined version itself stays retained in recoverable form (the pull snapshot,
or the review item's own retained copy), so declining loses nothing. A later
decline replaces the unit's recorded dismissal, and resolving or accepting the
unit clears it, returning the unit to a clean state.

### Push phase

Push runs **only after** the pull and reconcile phases of the same cycle complete
without halting. A unit in an unresolved conflict or pending review is **never
pushed**; a resolved/accepted unit is pushed only on a _subsequent_ cycle (which
begins with a fresh pull, so a concurrent server change is re-detected rather than
overwritten).

**SP-13.** Because the server only offers a whole-project `PUT`, the client
assembles each project's payload **per recording**. "The pull" here is this
cycle's pull: a project it did not return (one the user kept by resolving its
server deletion) has no pulled version, and no older copy stands in for one.
"Here", a recording's local version, and whether it is locked are as the
reconcile step ([SP-6](#sync-behavior)) found them: each payload is fixed in
that step, so a change the user makes while the push runs is not in it, and
the version this client keeps of what it sends (SP-10) is the version the
payload holds.

| Recording                                                                                                                                                                           | Here | In the pull | The payload holds  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ----------- | ------------------ |
| Neither deferred nor locked: new here with no baseline entry, changed-local-outgoing, already-converged, or an auto-applied incoming version                                        | yes  | either      | its local version  |
| Deferred (a stored review or conflict, or a pulled version the user declined with the local copy unchanged, SP-18) or locked                                                        | yes  | yes         | its pulled version |
| Deferred, or locked with a baseline entry: the server deleted it and this client keeps it                                                                                           | yes  | no          | left out           |
| Locked, with no baseline entry and not deferred                                                                                                                                     | yes  | no          | its local version  |
| Deleted here outside a conflict                                                                                                                                                     | no   | yes         | left out           |
| Any other: deleted here in a delete-vs-change conflict ([SP-11](#reconcile-phase)), or new on the server and its adoption here failed ([SP-19](#cycle-atomicity-and-halt-outcomes)) | no   | yes         | its pulled version |

The table is closed: each recording here or in the pull falls in exactly one
row.

The reasons for the table:

- A deferred or locked recording goes at its pulled version, not its
  un-reconciled local edits, so the whole-project write does not clobber a
  server change the client has not adopted. A project-level deferral likewise
  sends the pulled project metadata.
- Omitting a recording reads to other clients as a deliberate deletion (the
  data model has no recording-level tombstone), so **a push never drops a
  recording the server holds, unless this client deleted it outside a
  conflict**.
- A recording deleted here outside a conflict stays out of every push for as
  long as SP-10 keeps it deleted here, so its deletion reaches the server on a
  later cycle when a push fails, and it does not come back here meanwhile.
- A recording with a stored conflict or review is kept, not new: the server
  has held it.
- An auto-applied server deletion is absent on both sides and is not sent.

A project the server deleted is not pushed in a cycle that classifies it as
absent on the server and does not apply the deletion. A project the user kept
by resolving its deletion is no longer classified that way, and is pushed as
local work (SP-16). It has no pulled version and no baseline, so within it a
deferred recording stays out until its review or conflict is decided, and a
locked recording goes at its local version.

No request removes a project on the server
([docent#927](https://github.com/Arsarneq/docent/issues/927)), so one deleted
here stays there, and a later sync adds it back here as the server holds it
(SP-9). That holds for a project deleted:

- outside a conflict;
- by keeping the deletion side of its conflict, where this side deleted it
  (SP-16);
- while one of its recording deletions had not reached the server (SP-10):
  that recording comes back too.

A project leaves every client only once the server removes it, outside this
protocol; each client then reconciles it as deleted there (SP-9).

A project with **nothing to write** is skipped rather than re-sending an
unchanged payload: its payload holds exactly the pulled version's recordings,
each content-identical (by canonical digest) to its pulled version, with the
same project metadata, so the `PUT` would only re-send the server's own bytes.

A project with no pulled version always has something to write. A recording
left out because it was deleted here makes the payload differ, so that
deletion is pushed even when it is the project's only change. Skipped projects
include, for example:

- a project auto-added from the server this cycle;
- a fully converged project;
- a project whose only change is a deferred unit, or a recording absent here
  and sent at its pulled version;
- a project whose only non-converged unit is a **locked** recording with a
  pulled version: its live local edits are held back at that version this cycle
  and reach the server only on a later cycle, after the recording is unlocked
  and reconciled (no authored work is lost).

Push reads only committed `recording.steps`; uncommitted captured actions live
in a separate store and never enter the payload. A pushed payload carries the
pushing client's own stamp
([session-format §SF-7](../technical/session-format.md#format-stamp)).

A project [SP-8](#pull-phase) leaves unclassified in a cycle is not pushed in
that cycle.

Push never advances the baseline.

### Cycle atomicity and halt outcomes

**SP-19.** The reconcile phase persists its outcome **atomically**: the
client's durable sync state (baselines, snapshots, reviews, conflicts,
dismissals and the sent versions SP-10 keeps among them — the client's
sync-state store holds the set) transitions from its prior state to the
fully-reconciled state in a single persist, or not at all. The versions SP-10
keeps for this cycle's push are written in that same persist, before the push
is sent. The state persisted is the one the reconcile step
([SP-6](#sync-behavior)) read, reconciled. No other change to the durable sync
state comes between that read and the persist, so the persist overwrites no
change of the user's: a decision on a review or conflict, or a change to the
sync settings, taken while a cycle runs lands either before the read, and this
cycle reconciles it, or after the persist, which it then changes. Any internal
failure during detection or the
persist — including a version that cannot be retained in recoverable form
while a conflict is being recorded — halts the whole cycle with **no
changes**: no durable state is written, local data is returned untouched (no
partial merge), and nothing is pushed. Docent's clients surface this halt as
"Sync stopped to protect your data and made no changes. Your work and any
pending items are preserved." — client presentation, not wire protocol. One
exception to the halt: a failure while adopting a brand-new unit (one with no
baseline)
leaves that unit unsynced — it is classified brand-new again on the next
cycle — and the cycle continues with the rest.

**SP-20.** An authentication halt (`401`/`403` — see
[Response Codes](#response-codes)) always preserves the durable state the cycle
owns; only the sync settings can move, and only as SP-23 states, on an
automatically triggered cycle's auth halt in either phase. What the interrupted
cycle keeps differs by the phase the failure lands in, one of two:

- **Pull-phase auth halt** — the cycle returns before any reconcile or push,
  so nothing the cycle owns is touched: local data and the durable sync state
  SP-19 names are exactly as they were.
- **Push-phase auth halt** — the same cycle's pull and reconcile have already
  completed and been persisted; that reconcile outcome (newly recorded reviews
  and conflicts, advanced baselines and merged projects among them — whatever
  the reconcile phase persisted or merged) is kept, and the
  halt stops only the remaining server writes.

Either way nothing is lost; the phases differ only in whether the current
cycle's completed reconcile is retained.

### Automatic sync (Auto-Sync)

Auto-Sync changes only **what starts** a cycle. An automatically triggered
cycle invokes the same shared cycle as a manual one — one code path, so the
three local protections (SP-7) and every phase above apply identically.
Nothing in this subsection adds server obligations; it specifies the client's
trigger and enablement machinery. The observable server-side effect is request
timing: an idle client with Auto-Sync enabled reads the manifest roughly once
a minute.

**SP-21.** A cycle is requested by exactly two kinds of trigger:

- **Local data events** — a closed set of six: a step commit, a recording
  close (leaving the recording view), a project creation, a project deletion, a
  recording creation, and a recording deletion. No other local event requests a
  cycle; a capture stop that leaves the recording view open is not a recording
  close, and neither is closing the panel or window that shows it: the
  periodic backstop carries what follows.
- **A periodic backstop** (~60 s) — so a locally idle client still pulls other
  clients' changes, and a follow-up deferred by the cooldown (SP-22) is
  guaranteed a trigger that dispatches it.

**SP-22.** Triggers pass through a coalescing scheduler shared by both
platforms, whose contract is exactly:

- **At most one cycle per cooldown window** (5 s by default): a burst of
  triggers collapses into one running cycle plus at most a single pending
  follow-up, no matter how many triggers arrive.
- **Cycles MUST NOT overlap**: a trigger arriving while a cycle is in flight
  is coalesced into the single pending follow-up, which runs when the
  in-flight cycle settles (subject to the cooldown).
- **Triggers are dropped, not queued, while capture is active**: no cycle
  starts during capture, and the dropped trigger is not replayed afterwards —
  the next data event or backstop tick starts the next cycle. (The in-cycle
  capture halt (SP-7) remains authoritative; the drop is an optimization in
  front of it.)
- A failing cycle leaves scheduling enabled — the next trigger retries;
  disabling Auto-Sync stops the scheduler and clears any pending follow-up.

**SP-23.** Enabling Auto-Sync is gated on the [connection test](#get-projects),
and the gate is **fingerprint-exact**: Auto-Sync can be turned on only when an
endpoint is configured AND a test has passed **against the current settings**
— the client records the endpoint-plus-key fingerprint the passing test was
taken against, and the pass counts only while the settings still match it.
Changing the server settings invalidates the prior test and forces Auto-Sync
off until a fresh test passes. An authentication failure (`401`/`403`) during
an automatically triggered cycle durably disables Auto-Sync and records the
failed-auth test outcome in place of the pass — bad credentials are never
retried on the backstop interval, and re-enabling requires a fresh passing
test. All of this state is client-local and never sent to the server.

---

## Known limitation: the last-write-wins window

In its baseline form the server is an opaque **last-write-wins** blob store:
every `PUT /projects/:id` is accepted unconditionally and overwrites whatever
was stored. A server without the optional
[conditional write](#optional-conditional-write) has no way to reject a write
that is based on a stale read.

Pull-then-push **narrows but does not fully eliminate** the overwrite window.
Between a client's pull and its push, another client can still write, and
the opaque server will accept the later write. The pull-first ordering bounds the
_consequence_ — no client's own committed local work is permanently lost, because:

- the divergence is detected on the _next_ cycle's pull (the late writer's change
  now differs from both this client's local version and its baseline, so it is
  classified as a conflict and surfaced), and
- a deferred unit is never pushed over an un-reconciled server change.

So the residual window can cause a redundant round-trip and a deferred conflict,
but not silent data loss.

Eliminating the window entirely requires **server-side optimistic concurrency
control** — a conditional write where the client sends the version it based its
edit on and the server rejects the write if its stored version has moved. The
protocol defines exactly that as the **optional
[conditional write](#optional-conditional-write)** below
([docent#152](https://github.com/Arsarneq/docent/issues/152) delivered its
server half; the reference server implements it). The shipped clients do not
yet send `If-Match`, so today the window **closes** only for a client that opts
in against a server implementing the capability; for everyone else the
pull-first ordering keeps narrowing it as described above.

---

## Optional conditional write

**SP-14.** A server MAY implement optimistic concurrency, the capability being
exactly the two behaviors below. When the
`If-Match` request header is absent the server behaves as the plain
last-write-wins store above — the capability has no effect on clients that do not opt in, and a
server without it remains fully conformant.

- **ETag advertisement** — a successful `GET /projects/:id` and a successful
  `PUT /projects/:id` return an `ETag` header derived deterministically from the
  stored payload's content only (never from `last_modified`): two reads of the
  same unchanged project return the same value, and any change to the content
  yields a different one.
- **`If-Match` on `PUT /projects/:id`** — the header matches under HTTP's
  `If-Match` rule ([RFC 9110 §13.1.1](https://www.rfc-editor.org/rfc/rfc9110#section-13.1.1)):
  `*` matches when a project is stored under the request's id, and an
  entity-tag list matches when a member equals the stored project's ETag under
  strong comparison, so a weak tag (`W/"…"`) never matches; a value of neither
  form does not match. The three cases below cover every request:

| `If-Match` on the `PUT`                                              | Behavior                                                                                           |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Absent                                                               | Last-write-wins: the payload is stored per the normal `PUT` rules, regardless of the current ETag. |
| Present and matches under that rule                                  | The write proceeds (`200`) and returns a fresh `ETag`.                                             |
| Present and does **not** match (including when no project is stored) | `412 Precondition Failed`; the store is left unchanged.                                            |

The [reference server](../../reference-implementations/sync-server/README.md)
implements this capability; the shipped clients do not yet send `If-Match`.

---

## Implementation Notes

- The server stays **opaque and unchanged** (SP-1). A compatible server needs only
  the endpoints above; baseline tracking, classification, snapshot retention, and
  conflict resolution all run in the client.
- Each push is a whole-project write — there is no incremental/delta sync. Which
  version of each unit that write carries, and which projects are written at all,
  are SP-13's.
- The `last_modified` field in the manifest is informational: the client does not
  use it for conditional fetching, and classification does not read it either.
  What classification compares instead, and why it compares that, is SP-9's.
- A `metadata` that is absent and one that is present but empty are both
  well-formed, and they are distinct on the wire. Returning whichever arrived is
  already SP-1's verbatim rule — collapsing one into the other is the same defect
  as dropping any other field, and it changes what the client reads back. What
  the distinction means for classification is SP-9's.
- The `steps` array may be empty for recordings that have no captured steps yet.
- IDs use UUIDv7 format (time-ordered), but the server does not need to validate
  or generate them — the client sends them with every write (SP-4).
- The server does not need to understand the internal structure of steps or
  actions; storing and returning them as received is SP-1's rule.
- What the `docent_format` stamp is for, and why the server never reads it, is in
  the [Full_Project_Payload](#full_project_payload) note above; the check the
  pulling client runs on it is SP-8's.
- Adding an optional top-level field is SP-5's: the permission, the tolerance a
  client built against this specification gives it, and how long such a field
  lasts.

> **Working example.** For a small, runnable implementation of this contract, see
> the [Reference Sync Server](../../reference-implementations/sync-server/README.md).
