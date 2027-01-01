# Docent Session Format

The `.docent.json` format is Docent's contract with anything that consumes a
recording. It is defined per platform by independently versioned JSON Schemas —
the authoritative source of truth for the format. This document is the
companion prose that orients a reader in both schemas, with annotated
examples.

This document and the JSON Schemas are licensed under the Apache License 2.0
(`Apache-2.0`), so a reader or validator of the format can be built from them
without taking on the GPL that covers Docent's code ([README §Licence](../../README.md#licence)).

Where to look:

| You want to                                        | Read                                                                                                                                                                    |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read a recording                                   | [Overview](#overview), then the sections from [Format stamp](#format-stamp) through [Locator candidates](#locator-candidates-locators), which follow the file's nesting |
| Validate a file, or find the schema for a platform | [Format stamp](#format-stamp), [JSON Schema files](#json-schema-files) and [Import acceptance](#import-acceptance)                                                      |
| Read a recording made by an earlier version        | [Older recordings](#older-recordings)                                                                                                                                   |
| Know what can change between versions              | [Versioning](#versioning) and [Field stability](#field-stability)                                                                                                       |
| Add a field                                        | [Adding a field](#adding-a-field)                                                                                                                                       |
| Receive a recording over dispatch                  | [Dispatch payload structure](#dispatch-payload-structure)                                                                                                               |

Each rule this document makes in its own right carries a stable identifier (**SF-n**). [Reading a clause](../guides/docs-governance.md#reading-a-clause) says how a rule binds, with or without a key word such as MUST, how far its clause runs, what the identifier promises, and where to see how the rule is verified.

**SF-1.** Where this prose and a schema disagree, the schema governs.

The format is not Docent's only external contract: sync servers implement the [Sync Protocol](../api/sync-protocol.md)
and treat this format as an opaque payload, and dispatch endpoints receive it
inside the [Dispatch Protocol](../api/dispatch.md)'s payload wrapper. All of
Docent's external contracts
are data — versioned schemas and documented protocols — never shipped code or
a shipped consumer. What a recording must be sufficient _for_ is defined by
the [Replay Sufficiency](../requirements/replay-sufficiency.md) principle.

---

## Overview

A `.docent.json` file describes a project containing one or more recordings.
Each recording contains an ordered list of steps. Each step pairs either a
free-text narration or a structured action/validation classification with the
exact user interactions captured during that step.

The format is platform-specific. The Chrome extension and the Windows desktop
application each produce a slightly different schema (different action types,
different fields). Both are documented here.

### One recording, whole

[`corpus/sessions/ext-type-blur/truth.docent.json`](../../corpus/sessions/ext-type-blur/truth.docent.json) is a whole file in the extension's format, short enough to read from top to bottom: one project, one recording, one step. It is the truth file of a [scripted session](../verification/scripted-truth-corpus.md#truth-doctrine). [Its script](../../corpus/sessions/ext-type-blur/script.js) runs on [a page with one field and one button](../../corpus/sessions/ext-type-blur/pages/form.html). The table gives what the script does there, in order, and the action the step holds for each:

| The script                      | The action in the file                                              |
| ------------------------------- | ------------------------------------------------------------------- |
| Clicks the field labelled Email | `click`, with the field as its `element`                            |
| Types `user@example.com`        | `type`, with the field as its `element` and the text as its `value` |
| Clicks the button Elsewhere     | `click`, with the button as its `element`                           |

The second action, as the file holds it:

```json
{
  "capture_mode": "dom",
  "context_id": 34779661,
  "element": {
    "autocomplete": null,
    "id": "email",
    "language": "en",
    "locators": [
      {
        "match_count": 1,
        "match_index": 0,
        "strategy": "id",
        "value": "email"
      },
      {
        "attribute": "data-testid",
        "match_count": 1,
        "match_index": 0,
        "strategy": "test_id",
        "value": "email"
      },
      {
        "match_count": 1,
        "match_index": 0,
        "strategy": "name",
        "value": "email"
      },
      {
        "match_count": 1,
        "match_index": 0,
        "strategy": "tag_name",
        "value": "input"
      },
      {
        "match_count": 1,
        "match_index": 0,
        "name": "Email",
        "name_from": "label",
        "role": "textbox",
        "role_source": "implicit",
        "strategy": "role_name"
      },
      {
        "match_count": 1,
        "match_index": 0,
        "mechanism": "for",
        "strategy": "label",
        "value": "Email"
      },
      {
        "match_count": 1,
        "match_index": 0,
        "strategy": "placeholder",
        "value": "you@example.com"
      },
      {
        "match_count": 1,
        "match_index": 0,
        "strategy": "css",
        "value": "#email"
      }
    ],
    "name": "email",
    "role": null,
    "selector": "#email",
    "tag": "INPUT",
    "text": null,
    "type": "text"
  },
  "frame_src": null,
  "preferred_languages": ["en-US"],
  "timestamp": 1783348328630,
  "type": "type",
  "value": "user@example.com"
}
```

The sections from [Actions](#actions) through [Locator candidates](#locator-candidates-locators) state what each of its fields holds.

---

## Versioning

Schemas are versioned independently per platform:

<!-- VERSION_TABLE_START -->

| Schema file                                | Platform          | Current |
| ------------------------------------------ | ----------------- | ------- |
| `schemas/dist/extension.schema.json`       | Chrome Extension  | 3.0.0   |
| `schemas/dist/desktop-windows.schema.json` | Desktop (Windows) | 2.0.0   |

<!-- VERSION_TABLE_END -->

**SF-2.** **Version bumps** are determined **mechanically at release time** by
[`scripts/auto-version-schemas.js`](../../scripts/auto-version-schemas.js), which diffs the last
released schema (`schemas/dist/<platform>.schema.json`) against the schema composed from the current
source layers and classifies the change, through
[`scripts/classify-schema-change.js`](../../scripts/classify-schema-change.js), into exactly one of
three levels — that classifier is the complete statement of which change takes which level, and the
kinds below name each level's:

- **Patch** (x.x.1): documentation-only changes (description and title clarifications)
- **Minor** (x.1.0):
  - new optional fields
  - new action types
  - new enum values on existing fields
  - pure type widenings (the old accepted type set is kept and extended — e.g. a string field additionally allowing null)
  - `additionalProperties` relaxations (a closed object opting to accept unknown keys)
  - a `dependentRequired` entry whose field and every field it lists are optional fields added in the same change, on an object that accepted no key beyond its declared fields before it, by a pattern or otherwise (no file the earlier schema accepted holds any of them there)
- **Major** (1.0.0):
  - new required fields
  - removed or renamed fields
  - changed semantics
  - changed or narrowed types
  - removed enum values
  - added/removed/changed value constraints, any other `dependentRequired` entry among them
  - a changed `$schema` or `$id`
  - any change to a field's required status in either direction (a field no longer guaranteed present changes what a consumer may rely on)

**SF-3.** `x-`-prefixed keys on schema definitions are **annotations** — machine-read
contract markers, not validation keywords (validators ignore them; `x-value-derived` below
is one). Introducing an annotation the classifier knows documents behaviour that already
ships (patch); changing or removing one, or introducing a kind the classifier has never
judged, rewrites what the contract says and escalates to major. A kind enters the
classifier's known set only together with a drift guard that pins the annotation against
the behaviour it documents — for `x-value-derived`, the per-platform guards pin it against
the real redaction code.

**SF-4.** The classifier is intentionally conservative: anything it cannot
confidently place as patch or minor is escalated to **major**, so a release can
never silently under-version a breaking change. Contributors MUST NOT bump
versions by hand during development — the release pipeline does it. (A level for a
semantic change the structural diff cannot see — same shape, changed meaning —
is forced with `scripts/bump-schema.js`, a release-time tool: it refuses to run
outside a release context, and the release-output guard refuses its output on a
feature branch, so the forced level is applied at release time, never ahead of
it.)

The base (`schemas/shared.schema.json`) and the desktop-family layer
(`schemas/desktop.shared.schema.json`) are not versioned independently — the
`version` lives in each per-surface leaf (`schemas/<surface>.delta.json`). A
change to the base or a family layer is reflected in every published schema it
feeds, and each is versioned according to its own resulting diff.

### Schema version pinning

The Chrome extension is distributed via the Chrome Web Store, which pushes
updates automatically. There is no built-in mechanism to hold the emitted schema
version back when a new release bumps it — the extension always emits the schema
version it ships with.

**Desktop** users are unaffected: the desktop app has no auto-updater (it is
intentionally disabled — there is no updater plugin configured), so you control
which binary you run and can stay on any version indefinitely.

**Extension** users whose downstream consumers depend on a specific schema
version can pin by installing from source instead of the Chrome Web Store.
Follow the [development installation steps](../../README.md#installation-development),
but check out the commit that carries the schema version you need before syncing
and loading. For 2.0.0 that is the tag `extension-v2.0.0`. From 3.0.0 on, a
release's tag can still hold the version before the release's own
([PUBLISHING — release assets](../../.github/PUBLISHING.md#release-assets--what-ships-vs-the-auto-generated-source-archives)),
and the commit to check out is the one that set the version on `main`:

```bash
git fetch origin
git log --oneline -L '/"version"/,+1:schemas/dist/extension.schema.json' origin/main
git checkout <commit>
```

Chrome will not auto-update an unpacked extension. When you are ready to adopt a
newer schema version, check out its commit, sync and reload.

Pre-release tags (`extension-vX.Y.Z-rc.N` / `desktop-vX.Y.Z-rc.N`) are **beta
builds** that commit no schema version bump: the candidate's artifact carries
the schema version the release tooling computes for it (a preview of the next
release's), while the committed version stays as it was — the publishing guide's
[pre-release section](../../.github/PUBLISHING.md#pre-release-rc-builds) owns
the rule. At the candidate's tag, `npm ci` and `npm run build:schemas` compose its
schemas into `schemas/dist/`, with the committed version as `schema_version`: where
the tooling computed a higher one, a file the candidate exports does not match them
in that value. Do not pin to a pre-release tag.

A file's [format stamp](#format-stamp) names the schema version that produced it,
so a consumer can fail loudly on a mismatch rather than silently misinterpreting
data.

---

## Dispatch payload structure

When Docent dispatches to a configured endpoint, the HTTP POST body wraps the
schema-governed data in additional fields. That wrapper's defining
specification — its fields, the transport contract around it, and the
obligation that the shipped `reading_guidance` prose track the schemas — is
the [Dispatch Protocol](../api/dispatch.md). The `.docent.json` export file
contains `docent_format`, `project`, and `recordings` (no `reading_guidance`
or `schema` wrapper).

---

## Format stamp

Every `.docent.json` export and every dispatch payload carries a required
`docent_format` object at its root — for example (the `schema_version` shown is
an example value; the composed schema's `docent_format` const, not this page,
states the current one). [Older recordings](#older-recordings) says which have none.

```json
{
  "docent_format": {
    "platform": "extension",
    "schema_version": "3.0.0"
  }
}
```

| Field            | Type   | Required | Description                                                                    |
| ---------------- | ------ | -------- | ------------------------------------------------------------------------------ |
| `platform`       | string | yes      | Which Docent platform produced the file (e.g. `extension`, `desktop-windows`). |
| `schema_version` | string | yes      | The schema version the file conforms to.                                       |

**SF-7.** The stamp makes every file self-describing: a consumer can pick the
correct schema and route migrations without inspecting the contents or
guessing. In each published schema both values are fixed as `const`, so the
stamp is validated, not just carried — a file whose stamp does not match a schema's platform/version will
not validate against it. (Docent's own test and verification harnesses relax the
`schema_version` `const` to validate recordings by _shape_ across schema versions
— a harness-local convenience that never weakens the published contract a
consumer receives.) The values are sourced from the schema itself (the single
source of truth), never hand-written. Every export and every sync push carries
the stamp of the client that sends it, whatever version the project's content
was recorded, imported or pulled at.

---

## Project

```json
{
  "project_id": "019e11fd-78ba-7fdb-8362-6fe9f697f641",
  "name": "Expense report submission",
  "created_at": "2026-05-10T13:04:44.730Z",
  "metadata": {
    "jira": "EXP-123",
    "tags": ["expenses", "submission"]
  }
}
```

| Field        | Type     | Required | Description                                                            |
| ------------ | -------- | -------- | ---------------------------------------------------------------------- |
| `project_id` | UUIDv7   | yes      | Time-ordered unique identifier.                                        |
| `name`       | string   | yes      | Human-readable project name.                                           |
| `created_at` | ISO 8601 | yes      | Creation timestamp.                                                    |
| `metadata`   | object   | no       | User-defined key-value pairs. Values are strings or arrays of strings. |

---

## Recording

```json
{
  "recording_id": "019e12a4-0278-7c8e-aae6-01c26f002efb",
  "name": "Submit a new expense report",
  "created_at": "2026-05-10T16:06:38.968Z",
  "metadata": { "ticket": "EXP-456" },
  "steps": [ ... ]
}
```

| Field          | Type     | Required | Description                                                            |
| -------------- | -------- | -------- | ---------------------------------------------------------------------- |
| `recording_id` | UUIDv7   | yes      | Time-ordered unique identifier.                                        |
| `name`         | string   | yes      | Human-readable recording name.                                         |
| `created_at`   | ISO 8601 | yes      | Creation timestamp.                                                    |
| `metadata`     | object   | no       | User-defined key-value pairs. Values are strings or arrays of strings. |
| `steps`        | array    | yes      | Full step history (see below).                                         |

---

## Steps

The `steps` array contains the **full version history** of all steps in the
recording. This includes re-recorded versions and soft-deleted steps.

**SF-8.** To resolve the "active" view (what the user last committed):

1. Group steps by `logical_id`
2. Within each group, take the step with the latest `uuid` (UUIDv7 is time-ordered)
3. Exclude steps where `deleted: true`
4. Sort by `step_number`

**SF-9.** The step history is append-only: a producer MUST NOT edit a version
record in place. Every mutation appends a new record with a fresh `uuid` — for
example, a re-record appends the replacement version; a deletion appends a
**tombstone**, a full copy of the last active version with a fresh `uuid`, a
fresh `created_at`, and `deleted: true` (content preserved, so history stays
recoverable); a reorder appends new records only for the steps whose
`step_number` changed.

The history and its tombstones are the recording's audit trail: every version
that was committed and every change made to it, in the order it happened.
Docent never prunes that trail on its own — which parts of a record stop being
worth keeping is an opinionated call about someone else's work, and the format
does not make it; a record leaves it only by the person's confirmed choice in a
sync conflict ([sync protocol SP-16](../api/sync-protocol.md#how-a-conflict-resolves)).
The consequence of never pruning is disclosed rather than designed away: a
long-lived recording's history can grow past the size the validated ingestion
paths accept — import, and the sync pull (both scoped in
[Import acceptance](#import-acceptance)) — so a file can be exportable and
still not accepted back. That bound is a safety valve on ingestion, not a
bound on the format.

### Step modes

A step is either **narration mode** or **simple mode**. At least one of
`narration` or `step_type` must be present.

**Narration mode** — free-text description of intent:

```json
{
  "uuid": "019e12a4-633d-74d2-acd5-584085fb57f9",
  "logical_id": "019e12a4-633d-74d2-acd5-584085fb57f9",
  "step_number": 1,
  "created_at": "2026-05-10T16:07:03.741Z",
  "narration": "Open the expense form and enter the report details",
  "narration_source": "typed",
  "actions": [ ... ],
  "deleted": false
}
```

**Simple mode** — structured action/validation classification:

```json
{
  "uuid": "019e12a4-733d-74d2-acd5-584085fb5800",
  "logical_id": "019e12a4-733d-74d2-acd5-584085fb5800",
  "step_number": 2,
  "created_at": "2026-05-10T16:07:07.837Z",
  "step_type": "validation",
  "expect": "present",
  "actions": [ ... ],
  "deleted": false
}
```

### Step fields

| Field              | Type                         | Required | Description                                                                                             |
| ------------------ | ---------------------------- | -------- | ------------------------------------------------------------------------------------------------------- |
| `uuid`             | UUIDv7                       | yes      | Unique version identifier. Later UUID = newer version.                                                  |
| `logical_id`       | UUIDv7                       | yes      | Groups versions of the same step.                                                                       |
| `step_number`      | integer ≥ 1                  | yes      | Display order.                                                                                          |
| `created_at`       | ISO 8601                     | yes      | When this version was created.                                                                          |
| `narration`        | string (min 1 char)          | one of   | Free-text intent description. Present in narration mode.                                                |
| `narration_source` | `"typed"`                    | no       | How narration was provided. Written at capture alongside narration; the pairing is not schema-enforced. |
| `step_type`        | `"action"` \| `"validation"` | one of   | Step classification. Present in simple mode.                                                            |
| `expect`           | `"present"` \| `"absent"`    | no       | Assertion type for validation steps.                                                                    |
| `actions`          | array                        | yes      | Captured user interactions.                                                                             |
| `deleted`          | boolean                      | yes      | Soft-delete marker.                                                                                     |

"one of" means at least one of `narration` or `step_type` must be present.

---

## Actions

Every action has:

| Field                 | Type                     | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `type`                | string                   | Action type identifier.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `timestamp`           | integer                  | Unix milliseconds when the action occurred.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `context_id`          | integer \| null          | Session-scoped window/tab identifier.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `capture_mode`        | string                   | How the action was captured (platform-specific).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `preferred_languages` | array of strings \| null | The user's ordered language preference that applications are offered, as language tags, most preferred first: the browser's `navigator.languages` on the extension, on the desktop Windows' list of the user's display languages, which is not the list under Preferred languages in Windows Settings, and an application can go by that one instead. Null when the platform could not read it. Optional: a recording made before the field was added carries none ([Older recordings](#older-recordings)). Recorded context beside the action (core CP-3); see [Shown text](#shown-text). |

**SF-10.** Contexts are introduced in order: reading the full step history's
actions in serialization order, every non-null `context_id` is either the
recording's initial context (the first one observed) or first appears on a
`context_open` or `context_switch` action. A context that materializes mid-stream on any other
action type has no introduction, and the recording fails the sufficiency
lint's fail-class `context-introduced` check
([static sufficiency lint](../verification/sufficiency-lint.md), implemented
by [`scripts/sufficiency-lint.js`](../../scripts/sufficiency-lint.js)).

The rule is stated over the **full** step history — superseded and
soft-deleted versions included — because the history stays recoverable: a
version that can be read later must be as well-formed as one read today. The
resolved active view ([SF-8](#steps)) lies outside this rule's domain: a later
deletion can remove the action that introduces a context there.

### Platform-specific fields

**Extension only:**

- `frame_src` (string \| null) — iframe URL, masked as a `navigate` url is, or null for the top frame; absent on the actions the extension's worker records (`navigate` and the context lifecycle) — a departure for `navigate`, always a top-frame navigation whose null the worker could write (core CP-18).

**Desktop (Windows) only:**

- `window_rect` (object \| null) — window position/size `{x, y, width, height}` in physical screen pixels, of the top-level window the action happened in, regardless of capture mode, as it stood when the input came. Null when no window handle was resolvable, the rectangle could not be read, or it read as empty (a read rectangle left unwritten — a departure; core CP-18).

**Coordinate spaces:** each coordinate and scroll-geometry field's space and unit is stated by its schema description — in summary, extension `x`/`y` are viewport coordinates of the capturing frame (CSS pixels), and desktop `x`/`y` are physical screen pixels, the same space as `window_rect`.

### Capture modes

| Platform  | Values            | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Extension | `"dom"`           | Always DOM-based capture.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Desktop   | `"accessibility"` | Native UI Automation API. Full element description.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Desktop   | `"coordinate"`    | Fallback: no specific control resolved at the point. The element describes the container the point fell in — the window or generic pane that resolved (its control type, `Window` or `Pane`, with its tree path) — or carries `tag: "unknown"` with a `coord:x,y` selector when nothing did, or when what resolved is outside the recording's scope (the desktop capture document's DCP-14); either way it makes no element-identity claims (no locators, no provider facts, no describe latency; the field set this mode leaves out, with `language` stated as null, core CP-18). |

---

## Action types

### Shared (both platforms)

Where the base schema's `description` stays platform-neutral, these rows carry
the per-platform meaning. Some of what a recording made before a
rule here can hold otherwise stands in [Older recordings](#older-recordings).

| Type             | Key fields                                                                                                        | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `click`          | `x`, `y`, `modifiers`, `held_keys`, `element`                                                                     | Left-click on an element; the desktop also records a middle-button press as a `click` (DCP-10), an input the extension does not capture — a departure the extension capture document lists (ECP-12). The extension's `element` is the clicked element or its nearest interactive ancestor: an `a`, `button`, `label` or `select`, an element with role `button`, `option`, `menuitem`, `menuitemcheckbox`, `menuitemradio`, `listitem`, `tab`, `checkbox`, `radio`, `switch`, `treeitem` or `gridcell`, or an `input` of type submit, button, checkbox, radio or reset (core CP-18). On the extension a click on a `label` is written once, against its picked element as any click is, the click the browser sends on to the labelled control not being written again. On the extension the click the browser derives from a key press (Enter or Space on a button, an arrow key in a radio group, for example) is that key's effect and is not written, the `key` being the record. The extension capture document's [ECP-12](../architecture/application/extension/capture-principles.md#exceptions-within-the-surface) lists the clicks the extension writes otherwise or not at all. The desktop's `element` is the element pressed, as it stood at the press ([DCP-1](../architecture/application/desktop/windows/capture-principles.md#architecture), save the clicks [DCP-13](../architecture/application/desktop/windows/capture-principles.md#exceptions-within-the-surface) lists), and a left click's `x` and `y` are where the button was released. `modifiers` is the modifier keys held, as on `key`, and `held_keys` the other keys that were down, as `key` states them. Both stand as they were at the release of the left button, which is when the browser sends the extension its `click` event; on the desktop's middle-button `click` they stand as they were at the press of that button.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `right_click`    | `x`, `y`, `modifiers`, `held_keys`, `element`                                                                     | Right-click on an element; the extension picks its `element` as for `click`. `modifiers` is the modifier keys held, as on `key`, and `held_keys` the other keys that were down, as `key` states them. The action stands for the press of the right button on both platforms: `timestamp`, `x`, `y`, `modifiers` and `held_keys` are those of the press, whether the system opens its menu at the press or at the release. A context menu asked for with a key is recorded as that `key` alone. The extension capture document's [ECP-12](../architecture/application/extension/capture-principles.md#exceptions-within-the-surface) lists the right-clicks the extension writes otherwise or not at all.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `type`           | `element`, `value`                                                                                                | Text entered into a field; on the extension also the stand-in for an autofill pick in the browser's own interface. A paste or a drop writes no `type` for the text it put in a field, and in a field that took one the typing is written as `key` actions for the rest of the recording, and longer where the platform's capture document says so, since `value` is the field's whole value and would hold that text (core CP-21; the extension's [ECP-15](../architecture/application/extension/capture-principles.md#typing) and the desktop's [DCP-9](../architecture/application/desktop/windows/capture-principles.md#typing) state each platform's rule, and its capture document the limits). Sensitive values (passwords, credit-card/SSN/secret fields) are masked as `"••••••••"` and the element flagged `redacted`. `value` is written whole, however long, and no value is cut: on the extension an input's or textarea's `value`, and a contenteditable's trimmed text; on the desktop the element's accessibility Value (an element that has none gives no `type`). On both platforms a field that was emptied is a `type` whose `value` is the empty string, and text typed into one field is one `type` however long the pauses between its keys (save on the desktop where the field's value was read after later keys were pressed: the keys typed since the last value taken are then `key` actions after its `type`, or alone, and a value taken only after the key that ended the typing is a second `type` after that key, departures [DCP-18](../architecture/application/desktop/windows/capture-principles.md#a-value-read-after-later-keys) states): the `type` is written when the typing in the field ends (a key that enters no text or a pointer press, for example; each platform's capture document states its list). On both platforms the text a key enters by itself in a field that is no password field (Tab's tab character, Enter's line break), with nothing selected there and no key pressed since, is that key's effect and in no `type`; in another sensitive field the extension writes its masked `type`, as the desktop capture document's DCP-9 states; text typed after it is the field's next `type`, holding its whole value. On the extension a key pressed after the entry (Enter or Tab, for example) is written after the `type` that entry gives; the `type` is not written after a same-form submit press, a departure the extension capture document lists; on the desktop [DCP-13](../architecture/application/desktop/windows/capture-principles.md#exceptions-within-the-surface) states which value changes are written as a `type` and which are not. |
| `select`         | `element`, `value`                                                                                                | Option selected from a dropdown/list. On the extension `value` is the text of the first selected option (a multiple select's other selected options are not written), else the control's `value`. On the desktop the element is the control the choice was made in: the list, tree or data grid, or the combo box the list belongs to, and `value` is the UIA Name of the first item of its current selection, else the control's name; an item outside the recording's scope gives no value (the desktop capture document's DCP-14). A choice made with the mouse in a list or combo box is written as its `click` and then the `select`, as on the extension; a click on an item of a tree or data grid is the `click` alone. One key or click writes one `select` per control; a list the program changed in a control the person is not in (one list refilled for the choice made in another) writes none. A control left with no item chosen writes none. Letters typed in a combo box's own edit field are its `type`, with no `select` for the list that follows them; the item a key that enters no text (an arrow key) shows in a classic combo box's own edit field is that `select`, not a `type`; a combo box drawn inside its window (WPF, WinUI) reports no edit field of its own, and there the field's change is also written as a `type`. Where the selection is in no such control, the element is the focused one and `value` its value where it holds one, else its text; such a selection behind a click (a tab chosen) is the click's, and is not written. A departure: a list in a program drawn by a browser engine (an ARIA listbox in an Electron or WebView2 program) is a list here, so a mouse choice in it writes a `select` that the extension, which writes one only for a `<select>`, does not. When the focused control could not be described, the element is the stand-in a `key` writes for an element it cannot describe ([The `key` action](#the-key-action); a departure, [docent#713](https://github.com/Arsarneq/docent/issues/713)), and `value` the first item of the selection the accessibility layer still reports, else empty.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `key`            | `key`, `modifiers`, `repeat`, `code`, `input_method_open`, `input_method_conversion_mode`, `held_keys`, `element` | A key press, on both platforms, where it is not part of a `type`. [The `key` action](#the-key-action) below is this row's description: which presses are which, and what each field states.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `focus`          | `element`                                                                                                         | The element that took the focus, standing in for an input that moved the focus and that the platform did not deliver to the capture layer (core CP-7). A focus that a recorded input moved (a Tab press or a click, for example) is that input's effect and is not written (core CP-6, CP-21). Neither platform writes a `focus` today, as its capture document states ([ECP-12](../architecture/application/extension/capture-principles.md#exceptions-within-the-surface); [DCP-13](../architecture/application/desktop/windows/capture-principles.md#exceptions-within-the-surface)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `drag_start`     | `modifiers`, `held_keys`, `element`                                                                               | Drag operation began. On the desktop the element comes from the point and is written under `coordinate` mode ([Capture modes](#capture-modes)) only where nothing resolved there or what resolved is outside the recording's scope; a window or generic pane keeps its locators under `accessibility` mode, since a `drag_start` carries no point of its own and coordinate mode would drop the only facts that say where the drag began: a departure from the desktop capture document's DCP-3, taken 2026-12-05 until `drag_start` carries its point. On the desktop `drag_start`'s `context_id` and `window_rect` are the window pressed in, with its position and size at the press, and the `drop`'s the window released in; `drag_start`'s `timestamp` is the release moment, a departure (core CP-18; [docent#1263](https://github.com/Arsarneq/docent/issues/1263)). `modifiers` is the modifier keys held, as on `key`, and `held_keys` the other keys that were down, as `key` states them. Both stand as they were when the drag started: on the extension at the browser's `dragstart` event, on the desktop at the first pointer position past its drag threshold after the button-down, though the desktop action's `timestamp` is the release moment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `drop`           | `x`, `y`, `modifiers`, `held_keys`, `element`, `source_element`                                                   | Drop completed. A drop on a field writes no `type` for what it put there, and marks the field as having taken a drop (the `type` row; core CP-21). On the desktop the element and the capture mode come from the drop point as for a `click` ([Capture modes](#capture-modes)); on the extension a drop a script sends is written like the person's own while a drag the person started in the same document is in flight: a departure from core CP-1 ([docent#868](https://github.com/Arsarneq/docent/issues/868)). On the extension a drop is written where the item is dropped on a drop target (an element the page made one, or an editable field the browser makes one for text); a drag released elsewhere, or given up with Escape, writes its `drag_start` alone, where the desktop writes the pair — a difference that comes from the platforms themselves (core CP-19); the extension capture document (ECP-12) states what the browser gives the extension. `source_element` is the dragged item, as its `drag_start` wrote it whatever mode the drop is written under; null when no drag start was observed for it: on the extension a drag begun before recording, or outside the capturing document or worker; on the desktop a drag begun in a window outside the captured scope, whose `drop` is written alone wherever it is released in the scope, drop target or not (the desktop capture document's DCP-10). It is judged on its own, and a sensitive one is masked as an action's element is (core CP-11). `modifiers` is the modifier keys held, as on `key`, and `held_keys` the other keys that were down, as `key` states them, both as they stood at the release that dropped the item. On the extension `held_keys` is empty at a `drop`: the browser sends a page no key events while a drag lasts and gives it no interface that reads the keyboard's state, so no key is known to be down at its end, where the desktop's keyboard hook still names the keys — a difference that comes from the platforms themselves (core CP-19); the extension capture document (ECP-18) states what the browser gives the extension.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `scroll`         | `element`, `scroll_top`, `scroll_left`, `delta_y`, `delta_x`, `modifiers`                                         | Scroll gesture (debounced). `modifiers` is the modifier keys held at every scroll input of the scroll (the desktop's input is the wheel; the extension's is the input extension ECP-12 lists), so a wheel turned with Shift or Ctrl held says so whichever way the application then moved; a scroll input made with other modifier keys held ends the scroll (core CP-16). Absent on the extension where the last scroll input before the scroll's last movement was a touch, whose events report no AltGr, or a character typed into a sensitive element, whose keys are not written. `delta_y`/`delta_x` carry the sequence's net displacement (core CP-16); the extension reads its start offset from the first scroll event's target, after that event's movement, and its end offset from the last event's target, so the first increment is not included ([docent#251](https://github.com/Arsarneq/docent/issues/251)) and a sequence that moves across containers subtracts two targets' offsets ([docent#863](https://github.com/Arsarneq/docent/issues/863)) — two departures from the quantity core CP-16 names. The extension writes only a scroll that begins during the person's scroll input (extension ECP-12), with the container its last scroll event moved as `element`, null for the page, and that container's offset as `scroll_top`/`scroll_left`; the desktop writes as `element` the nearest container that scrolls at its last wheel event and as `scroll_top`/`scroll_left` that container's position in percent of its scroll range, -1 on an axis it does not scroll, where it read them (desktop DCP-13 states when), and otherwise `element` null with both at 0, not read, as also where the container read is outside the recording's scope or in another window of another process (desktop DCP-14); it carries the `context_id` and `window_rect` of its last wheel event, and a scroll written with no arriving wheel event (its timer or a press ends it, for example) carries the time it was written as its `timestamp`, the time of the press where a press ends it ([docent#225](https://github.com/Arsarneq/docent/issues/225)) — a departure (core CP-18).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `context_switch` | `source`, `title`                                                                                                 | User switched to a different window/tab; on the extension a switch between browser windows records no action — a departure the extension capture document lists (ECP-12). `source` is the tab URL on the extension, masked as a `navigate` url is, empty where the tab was gone when a switch written ahead of an action was written ([ECP-19](../architecture/application/extension/capture-principles.md)); on the desktop the process executable name, or `pid:<n>` when the process cannot be read, `<n>` being the process id read with the switch. `title` is the tab title on the extension (null when the browser reports none; an empty title passes through as an empty string) and the window title on the desktop, read with the switch, so a window that closes before the switch is written keeps it, or, where that read gave no title, read as the switch is written (null when empty; at most 511 UTF-16 units, as for the executable path behind `source`; a longer executable path leaves a fragment of it as the name — core CP-18). On the desktop the two foreground activations core CP-17 calls cascades write no `context_switch`; the desktop capture document lists them in [DCP-7](../architecture/application/desktop/windows/capture-principles.md#input-correlation). On both platforms a `context_switch` is also written, with the action's timestamp, before the first action taken in a window or tab whose context the recording has not introduced, as core [CP-17](../architecture/system/capture-principles.md#context-establishment) states; the desktop capture document's [DCP-20](../architecture/application/desktop/windows/capture-principles.md) and the extension capture document's [ECP-19](../architecture/application/extension/capture-principles.md) state each platform's own part, with the switches into the same window or tab that can follow. The extension capture document's [ECP-12](../architecture/application/extension/capture-principles.md#exceptions-within-the-surface) lists the tab activations the extension does not write.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `context_open`   | `opener_context_id`, `source`                                                                                     | New window/tab opened. `opener_context_id` is the opening tab's id on the extension when the browser reports one, else null; always null on the desktop. `source` is the tab URL (or null) on the extension, masked as a `navigate` url is; on the desktop the process executable name, read as `context_switch`'s is, so a window that closes before the open is written keeps it (`pid:<n>` when the process cannot be read, `<n>` being the process id read with the open), or null when it is empty (core CP-18). On the extension `source` is null where the browser reported only a pending URL — a departure (core CP-18); the extension capture document's [ECP-12](../architecture/application/extension/capture-principles.md#exceptions-within-the-surface) lists the tab opens whose `context_open` departs from what the person did.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `context_close`  | `window_closing`                                                                                                  | Window/tab closed. `window_closing` is false on the extension (a tab closed within a surviving window; a whole-window close records no action — a departure the extension capture document lists) and true on the desktop, where the context is the window. On the extension the close of a tab created within 500 ms after an in-page action is not written when it comes within 2000 ms after an in-page action — an exception the extension capture document lists, with the departures it marks for a tab the user opened and for the user's close of a tab a page opened.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### The `key` action

The shortcut modifiers are Meta, Ctrl held without Alt or AltGr, and Alt held without Ctrl or AltGr (AltGr, and Ctrl and Alt held together, enter characters of the layout). On the extension running on a Mac, Alt alone is the Option key, which enters characters, and is no shortcut modifier.

The first row that fits, from the top, decides what is written for a press:

| The press                                                                                                                                                                                                                                                                | What is written                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An Alt pressed with no other modifier held, and released with no key or pointer button pressed and no wheel turned in between                                                                                                                                            | A `key` `Alt` with the time of the press and no modifier: the press acted by itself (on Windows the system hands the keyboard to a menu bar). It is written once the Alt is released. The extension writes it where the page is sent the release (ECP-12) |
| A press of Shift, Ctrl, Alt or AltGr                                                                                                                                                                                                                                     | Nothing: the actions made while it is held state it                                                                                                                                                                                                       |
| A press of the Meta key                                                                                                                                                                                                                                                  | A `key`, the system acting on that key by itself                                                                                                                                                                                                          |
| A key that enters a character, pressed with no shortcut modifier on a sensitive element                                                                                                                                                                                  | Never a `key`, on either platform: where it entered text, that field's `type`; where it entered none, the element's masked `type`                                                                                                                         |
| A character key pressed with a shortcut modifier                                                                                                                                                                                                                         | A `key`: it is a shortcut                                                                                                                                                                                                                                 |
| A key that enters a character, or a dead key, pressed with no shortcut modifier in a field that took a paste or a drop (for the rest of the recording, and longer where the platform's capture document says so; on the desktop also in a field it cannot tell from one) | A `key` (core CP-21)                                                                                                                                                                                                                                      |
| A dead key                                                                                                                                                                                                                                                               | Part of the field's `type` when the character key after it enters text, or the dead key pressed again does, and a `key` otherwise (the platform's capture document states each case)                                                                      |
| A key that enters a character, pressed with no shortcut modifier                                                                                                                                                                                                         | Part of the field's `type` where a field took it, and a `key` where none did (on a button, in a read-only field, on a page that cancels it and enters nothing)                                                                                            |
| A context menu asked for with a key (the Menu key, Shift+F10)                                                                                                                                                                                                            | That `key` alone, on both platforms                                                                                                                                                                                                                       |
| Any other press                                                                                                                                                                                                                                                          | A `key`                                                                                                                                                                                                                                                   |

Some presses are written differently on one platform:

- On the desktop, the keys typed into a field since the last value taken of it are `key` actions after its `type`, and the keys alone where no value was taken: a departure the desktop capture document lists ([DCP-18](../architecture/application/desktop/windows/capture-principles.md#a-value-read-after-later-keys) states when a value is taken).
- On the extension the character keys typed into a date or time field are text once the field has a value and `key` actions where they gave it none (ECP-13 states which keys count together), and a key the input method takes is not written (its text arrives as a composition the field's `type` records): the extension capture document's ECP-12 states which of these is a departure.
- On the desktop a key pressed where an input method was read as on is named `Unidentified`, where the extension names a key the input method did not take: a difference that comes from the platforms themselves (core CP-19), which `input_method_open` below states.

**`key`** names the press as [Key names](#key-names) states, the same on both platforms but for the differences and departures the desktop capture document lists (DCP-13).

**`modifiers`** is the modifier keys held, as [Modifiers](#modifiers) states.

**`repeat`** is true on a press the platform's key repeat generated while the key was held down and false on the press itself. Both platforms write it on every `key`; on the desktop a press of a key already down is a repeat.

**`code`** names the physical key that was pressed, by the W3C UI Events `code` values (`KeyA`, `Minus`, `NumpadEnter`): the key's place on the keyboard, the same whatever the active keyboard layout makes of it, so the two Enter keys differ in it and a key relabeled by a layout does not. Both platforms write it; the desktop writes the name a browser gives the same physical key. It is absent on a press with no physical key the platform could name: on the desktop a keystroke injected as a character and a key whose scan code has no such name (zero among them, which software sending a key by its virtual-key code alone can give), on the extension a press the browser names no key for. A character key recorded as an element's masked `type` carries no `code`.

**`input_method_open`** and **`input_method_conversion_mode`** state what the desktop read of the input method (the system's own entry of composed text, as for Japanese, Chinese or Korean) at the press, before the key took effect: whether an input method was on for the control that held the keyboard focus, and its conversion mode, the number Windows gave. In that number a set bit means:

| Bit    | Meaning                                                                                                                             |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `1`    | The language's own characters (clear for alphanumeric input)                                                                        |
| `2`    | Katakana                                                                                                                            |
| `8`    | Full-width characters                                                                                                               |
| `16`   | Romanized input                                                                                                                     |
| `32`   | Input by character code                                                                                                             |
| `64`   | Hanja conversion                                                                                                                    |
| `128`  | The soft keyboard or, in an input method that uses the bit so, symbols of the language's own set (Windows gives the bit both names) |
| `256`  | No conversion                                                                                                                       |
| `512`  | End-user-defined characters                                                                                                         |
| `1024` | Symbols                                                                                                                             |
| `2048` | A fixed conversion                                                                                                                  |

The five highest bits, the four Windows reserves among them, are not written.

An input method that is on can take a key press for a text it composes. Only code inside the program is told of every key whether it did, and the desktop runs none there (core CP-20; the desktop capture document's DCP-13 holds the measurements). So a press at which the desktop read an input method as on (`input_method_open` true) is written with `key` `Unidentified`, whatever the key, Enter, Tab, an arrow or a shortcut among them: nothing says whether the program got the key or the input method took it. Its `code` still names the physical key where the press has one; an injected character has none, and its action then says only that a key was pressed.

Where the state was not read the key keeps its name, and nothing says that no input method was on. The conversion mode is written only beside the open status. Both are absent:

- where the focused control had no input-method window;
- where that window gave no answer within `min(20 ms, hook timeout / 8)` (the system's low-level hook timeout, in whole ms; under 8 ms that is 0 and nothing is read; DCP-19), or refused the read (as Windows lets a program running with higher rights refuse a message);
- on a key attributed to no window;
- on a key recorded as a masked `type`.

The conversion mode alone is absent where the open status was read and the mode was not. The state read can be that of a moment before an earlier key took effect, on a program that runs behind the typing.

On every `key` of the extension both are absent, the browser giving no interface that reads the input method's state (the extension capture document, ECP-12, names what the extension reads): a difference that comes from the platforms themselves (core CP-19).

**`held_keys`** names the keys that were down at the press, other than the modifiers and the key itself: each a key whose own key-down is a `key` action of the recording, on the desktop of the step (its press, or the first key-down of it that was recorded when the press was not), by the name that action carries, in the order they went down; empty when none was. A key whose press was recorded as text (part of a `type`) or was not recorded is not named, so a key that is not among an action's `held_keys` is not thereby shown to have been up. On the extension a key is known to be down only while its release is sure to reach a recorded document of the same tab (the extension capture document states when that ends, ECP-18, and the departures that remain between a tab's frames, ECP-12); on the desktop every key held since the start of each step's capture is known, wherever the focus is: a difference that comes from the platforms themselves (core CP-19).

**`element`** where nothing is focused, or the focused element could not be described:

| Where                                                                                                                                                                                                                            | The `element`                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop, nothing focused or the focused element could not be described                                                                                                                                                           | A constructed stand-in (`tag` `Unknown`, empty `selector`, the window title as `name`, no locator candidates) written under `capture_mode: accessibility`: a departure (core CP-18) |
| Desktop, a key attributed to no window (a key the system acts on, such as the Windows key, Ctrl+Esc or Alt+Tab, while the self-capture exclusion excludes the window in front: the desktop capture document's DCP-14 lists them) | That stand-in with a null `name`, and a null `context_id` and `window_rect`                                                                                                         |
| Extension, nothing focused                                                                                                                                                                                                       | The body, described with the locators any element carries: a departure (core CP-18)                                                                                                 |

The stand-in carries no locator candidates because Windows gives a key without the element it went to, and that element can be gone by the time the desktop describes it, while the browser gives a key's element with the key. That is a departure (core CP-19; [docent#713](https://github.com/Arsarneq/docent/issues/713)): the platform lets the focused element be described at the press.

### Key names

`key` is what the press means on the active keyboard layout, named by the W3C
UI Events `key` values. `held_keys` names a key the same way.

| The press                                              | `key`                                             |
| ------------------------------------------------------ | ------------------------------------------------- |
| A key that gives one character with the modifiers held | The character: `a`, `A`, `?`, `æ`, `€` with AltGr |
| A space                                                | `Space`, so that a lone space is not lost         |
| A key with a name of its own                           | The W3C name: `Enter`, `ArrowLeft`, `F5`          |
| A dead key                                             | `Dead`                                            |
| The key pressed behind a dead key                      | The one character the two make: `é`, not `e`      |
| A key the rows above give no name                      | `Unidentified`                                    |

While an input method is on, what a press means is the input method's to decide and not the layout's, and the desktop cannot read what it decided ([The `key` action](#the-key-action) states why). What the layout gives the key is then not the press's meaning; [the `key` action](#the-key-action) states where the desktop does not write it.

A key that gives no character with the modifiers held (Ctrl with A) is named
by trying, in order:

1. the modifiers as held, AltGr counted as Ctrl and Alt together;
2. the Shift and Caps Lock state of the press, with no other modifier (`a`
   for Ctrl with A, `A` for Ctrl and Shift with A);
3. no modifier.

The first that gives one character or a dead key names the key. A key that
gives two or more characters at once is tried the same way.

A dead key's accent waits for the next key that gives something on the
layout, and that key takes it:

| The key behind the dead key                            | `key`                                     | The accent           |
| ------------------------------------------------------ | ----------------------------------------- | -------------------- |
| Gives a character the accent makes one character with  | That character: `é`, `Á`, `´` for a space | Used                 |
| Gives a character the accent makes nothing with        | Its own: `q`, `1`                         | Used                 |
| Gives a character the accent makes another accent with | Its own                                   | The new accent waits |
| Another dead key                                       | `Dead`, or what the two accents make      | Used                 |
| Gives a control character: Enter, Escape               | Its own: `Enter`, `Escape`                | Used                 |
| Ctrl with a letter key, no Alt held                    | Its own: `a`                              | Waits on             |
| Gives nothing: an arrow key, a function key, Shift     | Its own                                   | Waits on             |

On the desktop the key behind a dead key is named by what the two make only
where both were pressed in the same thread of a program, with no key that
gives something pressed in another thread between them, on any layout. The
thread is that of the foreground window at the key-down. Programs differ in
whether an accent begun in one window is used in another, and a program can
hold an accent from before the recording started; the desktop can read
neither. So where it does not know whether an accent waits for a key, a key
that some dead key of its layout makes one character or an accent with is
`Unidentified`, and every other key keeps its own name; where the key may
have made an accent, the key behind it is not known either. That is so for
the first key that gives something in each thread:

- after the recording started, and so for the key behind a dead key that was
  the first key in its thread;
- after the keys changed thread behind a dead key;
- after the other cases the desktop capture document lists among its
  departures (DCP-13).

A thread counts as new again once 32 other threads have had such a key. A
key-down in a window the recording leaves out (DCP-14) takes or sets a waiting
accent as any key does, and counts as down for `repeat` while it is held
(DCP-19); nothing else of it is written or logged.

A key held down is named in `held_keys` as its own `key` was.

The numeric keypad has no rule of its own. The system sends a keypad key as
a character key or as a navigation key, by Num Lock and Shift, and the key
is named as what was sent: `1`, the layout's decimal character, `End`,
`Clear`, `Delete`.

The extension writes the browser's value, a space as `Space`.

The desktop names a key from what Windows gives it:

- A key with a name of its own is named by its virtual-key code. A few codes
  are named by the language of the layout (the Korean and Japanese mode
  keys).
- Any other key, the space bar among them, is looked up in a table of what
  the keyboard layout of the foreground window's thread gives each key with
  each combination of Shift, Ctrl, Alt and Caps Lock, by its virtual-key code
  and the state of those four, layout and state both as read at the press.
- Where no layout was read for the press, where the layout's table could not
  be built yet because an accent was waiting, and on Windows before
  10.0.14393, which has no read that leaves the keyboard state alone, a key
  with no name of its own is `Unidentified`, and the space bar is `Space`.
  The extension writes the character there, so the platforms differ for
  such a press: a departure the desktop capture document lists (DCP-13;
  core CP-19).
- A keystroke injected as Unicode (`VK_PACKET`) is the character it carried,
  a space as `Space`, or `Unidentified` for a code unit that is no character
  on its own (half of a surrogate pair, or a control character). The
  input-method rule of [the `key` action](#the-key-action) holds for it as
  for every key.
- The key behind a dead key is named from the keys in the order pressed, by
  the layout's own list of what an accent and a character make together.
  Nothing is read from the program typed into. The layout's file is never
  loaded or run. The desktop capture document
  lists what is written where the list cannot be read, and where the name differs
  from the extension's (DCP-13).

### Modifiers

`modifiers` states the modifier keys held at the action, each `true` when its key was held: `ctrl`, `shift`, `alt`, `meta` and `alt_graph`. It is the same object on every action that carries it, and this rule holds on each of them.

`alt_graph` is `true` when the AltGr key was held and the system held it as AltGr. `ctrl` and `alt` state a Ctrl and an Alt held, as the system holds them, save the Ctrl and the Alt that Windows hands programs for AltGr itself: those are not written as `ctrl` and `alt`. So:

| The person holds                             | `ctrl`  | `alt`   | `alt_graph` |
| -------------------------------------------- | ------- | ------- | ----------- |
| AltGr                                        | `false` | `false` | `true`      |
| Ctrl and AltGr                               | `true`  | `false` | `true`      |
| Alt and AltGr                                | `false` | `true`  | `true`      |
| Ctrl and Alt                                 | `true`  | `true`  | `false`     |
| The right Alt key, on a layout with no AltGr | `false` | `true`  | `false`     |

Ctrl and Alt held without AltGr are written as Ctrl and Alt, also where the layout then enters the character AltGr would: Ctrl and Alt with E give `€` on the Danish layout, as AltGr with E does.

On Windows the right Alt key is AltGr only while the Ctrl that Windows holds for it is down. A key Windows took as AltGr when it was pressed stays AltGr while that holds, also where the layout changes under it. Where that Ctrl has gone up with the key still held (a left Ctrl pressed and let go within AltGr takes it along), the program is given the key as an Alt, and so it is written: `alt` `true`, `alt_graph` `false`. Where AltGr is let go with a Ctrl still held, `ctrl` is written as Windows then holds it.

Both platforms write the same for the same input, save where the browser gives the extension less with AltGr held, as Chrome on Windows does; the extension capture document states what it then writes, as a departure (ECP-12, [#862](https://github.com/Arsarneq/docent/issues/862)). The desktop capture document states the cases where the desktop cannot know AltGr, or a left Ctrl held with it (DCP-13).

A recording made before `alt_graph` existed states them otherwise ([Older recordings](#older-recordings)).

### Extension only

| Type          | Key fields         | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `navigate`    | `nav_type`, `url`  | Page navigation. `nav_type` is one of the schema's closed set: `link`, `typed`, `reload`, `back_forward`, `spa`, `auto_bookmark`, `generated`, `start_page`, `form_submit`, `keyword`; it is derived from the browser's transition type, a back/forward qualifier taking precedence over the type it rides on (core CP-18). Values of known-sensitive query parameters in `url` (authentication and session tokens, keys and secrets, passwords, one-time codes, signatures) are masked; the schema's `url` description enumerates the exact parameter names. The same names are masked where a pair stands in the fragment (`#access_token=…`, or a route's own `?token=…`), after a `;` or a second `?` (also when percent-encoded, as in a nested redirect address), or behind a percent-encoded `=`, and the password in the user information (`user:secret@host`) is masked. Masking replaces the value of each matching parameter with the encoded mask; every other byte of the URL is kept as captured, and a parameter name is matched after its escapes are decoded. A navigation the server or the page redirected is not written, a departure the extension capture document lists; a navigation to the address of the last recorded one within 5000 ms of it, reloads excepted, is not written in any tab, an exception that document lists with the departure it marks for a genuine repeat. |
| `file_upload` | `element`, `files` | File(s) selected via input. `files`: `[{name, size, mime}]`. On the extension a file change is written when the input took the person's click within the 10 s before the change (a click on the input or on a `label` element whose control is the input, or Enter or Space on the input). A change a script sends in that time is written too: a departure from core CP-1 ([docent#868](https://github.com/Arsarneq/docent/issues/868)). A file change is not written otherwise, a departure the extension capture document lists ([ECP-12](../architecture/application/extension/capture-principles.md#exceptions-within-the-surface)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `paste`       | `element`          | A paste the browser makes with no paste key, such as Paste chosen in its own menu (its context menu or its Edit menu): the stand-in for the click on Paste, which the browser does not deliver to the extension (core CP-7, CP-21). `element` is the element the browser pastes into. The action carries no text: what the paste put in the field is its effect and the clipboard's, not in the file. `timestamp` is the browser's report of the paste, which comes before the text enters the field; the field's `type` for the typing or the autofill before it stands ahead of it, holding what the field held before the paste. A paste made with a key is that `key`, and no `paste` is written for it. The desktop records the clicks on a menu's Paste themselves, so it writes no `paste` (the extension capture document's [ECP-12](../architecture/application/extension/capture-principles.md#exceptions-within-the-surface)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

### Desktop (Windows) only

| Type          | Key fields                           | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `file_dialog` | `dialog_type`, `file_path`, `source` | File dialog completed: written beside a left-button `click` on the dialog's Save or Open button, and beside the second `click` of a left double-click on a file in the dialog's item view, which the desktop capture document states with its caveat; there the fields are the dialog's as read at the double-click's first click, and `context_id` and `window_rect` are the dialog's window's. `dialog_type` is read from the dialog's lower-cased window title: `save_as` when it contains "save as", else `save` when it contains "save", else `open` when it contains "open"; a dialog whose title contains none of these records no `file_dialog`. `source` is the opening application's executable file name — the last segment of the path the `context_switch` read holds — or `pid:<n>` when the process cannot be read; `file_path` is, for an Open dialog, the path of the file on disk the text of the dialog's File name box names — that text lacks the file's extension where the shell hides it — when it names exactly one; else, and for every Save and Save As, the directory the dialog's address band shows, without the label the band puts before it, and that text, joined with a backslash, or that text alone when it is a full path or the directory could not be read (core CP-18), a departure the desktop capture document states with how the file is found (core CP-18); a dialog whose File name box is empty records no `file_dialog`. |

---

## Element

Describes the UI element an action targeted.

The per-platform JSON Schema is authoritative for field semantics; this table
summarizes it. Several fields carry different meanings per platform — the
extension reads the DOM, the desktop app reads the Windows UI Automation (UIA)
tree.

```json
{
  "tag": "BUTTON",
  "id": "submit-btn",
  "name": null,
  "role": "button",
  "type": "submit",
  "text": "Submit report",
  "selector": "#submit-btn"
}
```

| Field                  | Type            | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------- | --------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tag`                  | string          | yes      | HTML tag name (extension) / UIA ControlType, e.g. `Button`, `Edit` (desktop). In coordinate mode: the control type of the window or generic pane the point resolved to (`Window` or `Pane`), `"unknown"` when nothing did.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `id`                   | string \| null  | no       | DOM `id` attribute (extension) / UIA AutomationId, developer-assigned and session-stable (desktop).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `name`                 | string \| null  | no       | `name` attribute (extension) / UIA Name (desktop). Null on the desktop where the name is withheld ([Entered text](#entered-text)) and on an element flagged `redacted`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `role`                 | string \| null  | no       | ARIA role (extension) / localized UIA control type (desktop).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `type`                 | string \| null  | no       | Input type attribute (extension) / control subtype, e.g. `"password"` (desktop).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `autocomplete`         | string \| null  | no       | HTML `autocomplete` value, e.g. `"cc-number"` (extension), read as its list of tokens. Used to detect sensitive fields: a payment, password or one-time-code token. Null/absent on desktop.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `text`                 | string \| null  | no       | Visible text, cut at 100 characters, and never text a person entered: a field's entered value is the `type` or `select` action's `value`, not its element's text, on both platforms. The extension's `innerText` (a `select`'s is every option's text; the `value` fallback applies only to an element with no `innerText` property, so an input's empty rendered text yields null), trimmed and cut at 100 UTF-16 code units; null for a `textarea`, an editable region (`contenteditable`), an element that holds one and a part switched off inside one. The desktop's UIA Value where the provider reports it read-only, else its Name, cut at 100 characters (Unicode code points), and no character is added to the cut text. A cut text is marked by `text_truncated` and `text_original_length`. Null for sensitive fields (passwords, credit-card/SSN/secret), where it is also flagged `redacted`, and null where the element's name is withheld ([Entered text](#entered-text)).                                                                                                                                                                                                 |
| `selector`             | string          | yes      | CSS selector, derived as the `css` candidate states (extension) / accessibility tree path from the topmost ancestor reached to the element, in the Control view (the Raw view for the `element` of a `scroll`), each segment `Type:Name` (`Type` when the name is empty or withheld, [Entered text](#entered-text)), joined with `" > "`; the walk climbs at most 20 ancestors and can pass above the window, so the path can carry ancestors above the window root and, for a deeper element, starts at its 20th ancestor (desktop; core CP-18). In coordinate mode: the tree path of the window or generic pane the point resolved to, or `coord:x,y` when nothing did or what resolved is outside the recording's scope.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `redacted`             | boolean         | no       | `true` when the element is sensitive (core CP-11): a password field, an element whose `autocomplete` value carries a payment, password or one-time-code token, or an element whose name or id matches the shared financial, tax-id, SSN, password-name or secret pattern, or names a card's number, security code or expiry, or a one-time code. Its `text` is then null, and the action's `value`, where it has one, is masked. On the desktop its `name` is null as well, it carries no `role_name` candidate, and its `selector` and `tree_path` candidate carry no name but the top-level window's title. Absent otherwise.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `text_truncated`       | boolean         | no       | `true` when `text` is a cut of the text observed. Absent when nothing was cut, and where `text` is null.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `text_original_length` | integer         | no       | The length the text had before the cut (after the trim, on the extension), in the unit of the cut; written with `text_truncated`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `position_in_set`      | integer \| null | no       | One-based position within the element's logical set of peers (UIA PositionInSet, desktop). Provider-reported; the logical set can differ from what is rendered (virtualized lists). Null/absent on extension or when not reported.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `size_of_set`          | integer \| null | no       | Size of that logical set (UIA SizeOfSet, desktop). Null/absent on extension or when not reported.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `level`                | integer \| null | no       | One-based hierarchical depth (UIA Level, desktop — e.g. tree-item depth). Null/absent on extension or when not reported.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `framework_id`         | string \| null  | no       | Per-element UI-framework identity (UIA FrameworkId, desktop — e.g. `Win32`, `WPF`, `XAML`; apps can mix frameworks). Null/absent on extension or when not reported.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `language`             | string \| null  | no       | The language the application declares for the element, as the application states it. Extension: the value of the `lang` attribute, as written (an empty value included, which declares the language unknown), on the nearest element at or above this one that carries the attribute, passing from a shadow tree to its host and staying within the element's own document; null when no such element carries one. Desktop: the UIA Culture, as its Windows locale name (e.g. `da-DK`), of the nearest element at or above this one, up to its top-level window and within the 20-ancestor walk (the `selector` row's view), that reports one; an ancestor's culture is taken only when the walk confirmed the window root, and a culture that names no language of its own (the user, system and custom defaults, which stand for the machine's setting, and the invariant locale) counts as none. Null when none is reported, in coordinate mode, and on constructed stand-in and fallback elements. A recording made before the field was added carries none ([Older recordings](#older-recordings)). A declaration, not a measurement of the text shown; see [Shown text](#shown-text). |
| `locators`             | array           | no       | Locator candidates — observed facts about how the element could be addressed at capture time (core CP-18). See [Locator candidates](#locator-candidates-locators).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `described_after_ms`   | integer \| null | no       | Observed gap between the action's `timestamp` and the moment this element description (including any locator measurements) was captured. `0` = described at the input itself (desktop input-hook pre-capture; for a left click, at its press). On a desktop `key` recorded on an element described before its press (the desktop capture document's DCP-16), the gap to the moment the key was recorded on it. Null/absent on extension and in coordinate mode. On the desktop the stamp is also written on the constructed stand-in, where no description was observed — a departure (core CP-18).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

---

## Locator candidates (`locators`)

Each entry in `locators` is a **candidate**: an observed fact about how the acted-on element
could be addressed, recorded together with how ambiguous that candidate was at capture time (core CP-18).
Entries are per-strategy shapes discriminated on `strategy` (the same pattern actions use for
`type`); the set of valid strategies is platform-specific.

```json
{
  "strategy": "test_id",
  "attribute": "data-testid",
  "value": "add-to-cart",
  "match_count": 3,
  "match_index": 1
}
```

### Shared fields (every entry)

| Field         | Type            | Required | Description                                                                                                                                                                                                                                                                                                                |
| ------------- | --------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strategy`    | string          | yes      | Which entry shape applies (see the per-platform tables below).                                                                                                                                                                                                                                                             |
| `match_count` | integer ≥ 1     | no       | How many elements the candidate matched in its stated scope. Present only where cheap to measure; absent means not measured, never a guess. A candidate measured and matching nothing is written as `match_index: null` with no `match_count`.                                                                             |
| `match_index` | integer \| null | no       | Zero-based position of the acted-on element among the matches (`0 <= match_index < match_count`). `null`: the candidate did not match the acted-on element; with no `match_count` it means the candidate matched nothing. On the desktop the index is measured over at most 50 elements and absent past them (core CP-18). |
| `masked`      | boolean         | no       | `true` when the value derived from sensitive content and was masked in place. The entry is kept, never omitted; the pair was measured pre-masking.                                                                                                                                                                         |

Which strategies `masked` can apply to is stated by the contract itself: every strategy definition declares the **`x-value-derived`** annotation (boolean), which [Value-Derived Strategies](../technical/locator-resolution.md#value-derived-strategies) (LR-24) defines.

### Measurement semantics

**SF-11.** The pair is a snapshot — valid at the recorded `timestamp`, in the stated scope and
order, measured **at the moment the acted-on element is described for capture**. On the extension,
that is inside the capture handler (before the action's effects run) for immediately-captured
actions, and at capture-commit for deliberately debounced or deferred captures (scroll settle, the end of contenteditable typing — the extension's recorder decides which
captures it defers). On desktop, elements are described asynchronously on a worker after the input
that caused them, so the measurement reflects the tree as it stands when the description is built —
the action's effects may already be underway; desktop click actions whose element was described
directly at input time carry candidate values only, with the pair absent (not measured); a desktop `key` recorded on an element described before its press (the desktop capture document's DCP-16) carries the pair as measured at that earlier description. How long
after the input the description (and so the pair) was actually captured is exported per element as
`described_after_ms` — `0` for input-time describes, the real observed gap for worker describes, and for such a `key` the gap to the moment it was recorded on the element — so
a consumer can apply its own staleness judgement instead of trusting an implicit one:

| Platform  | Scope                                                                                | Order                                                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Extension | The capturing frame's document root (the same boundary selector derivation stops at) | Document order; standard non-piercing matching (shadow roots are not descended into)                                                                            |
| Desktop   | The acted-on element's top-level window (the window itself included)                 | Depth-first pre-order (tree order, as returned by the automation engine) over the UI Automation Control view; over the Raw view for the `element` of a `scroll` |

**SF-12.** The order of entries in `locators` is the fixed order the strategy definitions
are declared in the platform schema — a serialization convention that carries **no
preference or ranking** (core CP-18; the consumer-side rule is
[locator-resolution §LR-3](locator-resolution.md)).
Candidates whose value was empty are omitted rather than included empty; the whole array is
omitted when no candidates were observed (e.g. coordinate mode).

What "the recording's locators resolve correctly" means — and the conformance-vector scope —
is defined by the [reference resolution procedure](../technical/locator-resolution.md).

Note: the provider-reported set ordinals (`position_in_set`/`size_of_set`) and a measured
`match_count` can legitimately disagree — under UI virtualization only realized items exist in
the walked tree, while the provider reports the logical set. The disagreement is itself
signal that the container is virtualized.

### Extension strategies

| `strategy`    | Fields (beyond the shared ones)            | Derived from                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | `value`                                    | The `id` attribute                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `test_id`     | `attribute`, `value`                       | One entry for each of `data-testid`, `data-test`, `data-test-id`, `data-qa` and `data-cy` that has a non-empty value, in that order; `attribute` records which one (LR-6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `name`        | `value`                                    | The `name` attribute                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tag_name`    | `value`                                    | The tag name (lower-cased; case preserved for foreign elements)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `role_name`   | `role`, `name`, `role_source`, `name_from` | The element's role and its name, by the rules of [Role, name and label on the extension](#role-name-and-label-on-the-extension); `role_source` and `name_from` say where each came from. Omitted when the element has no role, when no rule gives a name, and when the name is longer than 100 characters. The pair counts the elements of the same role with an equal name, absent when more than 100 same-role elements would be compared (core CP-18)                                                                                                                                                                                                                               |
| `label`       | `mechanism`, `value`                       | The text of a label of the element, one entry per distinct text and `mechanism`: `for` (a `label` element naming the element in its `for` attribute), `wrapped` (a `label` element with no `for` attribute that holds the element), then `aria-labelledby` (an element the attribute names), each in the order the page gives them. An entry whose text is empty or longer than 100 characters is omitted. The pair counts the elements that have a label of the same `mechanism` with an equal text, absent when more than 100 labels, or more than 100 elements carrying `aria-labelledby`, would be compared (core CP-18)                                                           |
| `text`        | `value`                                    | Rendered text, whitespace-normalized; omitted when none or > 100 chars, and for a `textarea`, an editable region, an element that holds one and a part switched off inside one, whose text is or sits among what a person entered. The pair counts same-tag elements with equal normalized text, absent when more than 100 same-tag elements would be compared (core CP-18)                                                                                                                                                                                                                                                                                                            |
| `placeholder` | `value`                                    | The `placeholder` attribute                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `title`       | `value`                                    | The `title` attribute                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `alt_text`    | `value`                                    | The `alt` attribute                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `css`         | `value`                                    | A CSS selector derived from observed attributes and structure: per-level segments (`#id`, else `tag[test-attr="value"]` for the first test attribute with a non-empty value, else the tag) built upward from the element until the path matches it uniquely in the document, a unique id ending the walk; `:nth-of-type` positions only when no semantic path is unique, deepest level first, within 25 uniqueness probes in all; failing both, the fully positional path. The order prefers the path least tied to layout; the budget arm writes the positional path even where a unique semantic path lies beyond the 25 checks — a departure from the most-stable rule (core CP-18) |

### Role, name and label on the extension

A browser gives a content script neither the role nor the name its accessibility tree holds for an element, so the extension derives both from the markup by the rules of this section, which are the whole definition of the `role_name` and `label` candidates. They follow the W3C accessible-name computation and the HTML accessibility mappings as far as stated here and no further, and where those and the Chromium accessibility tree part, the tree: a `figure` takes no name from its `figcaption`, and a `th` takes its role from the cells beside it.

**Role.** The first token of the `role` attribute, lower-cased, that is in one of two lists decides. A token of this list is the role (`role_source: "explicit"`): `alert`, `alertdialog`, `application`, `article`, `banner`, `blockquote`, `button`, `cell`, `checkbox`, `columnheader`, `combobox`, `complementary`, `contentinfo`, `definition`, `dialog`, `directory`, `document`, `feed`, `figure`, `form`, `grid`, `gridcell`, `group`, `heading`, `img`, `link`, `list`, `listbox`, `listitem`, `log`, `main`, `marquee`, `math`, `menu`, `menubar`, `menuitem`, `menuitemcheckbox`, `menuitemradio`, `meter`, `navigation`, `note`, `option`, `progressbar`, `radio`, `radiogroup`, `region`, `row`, `rowgroup`, `rowheader`, `scrollbar`, `search`, `searchbox`, `separator`, `slider`, `spinbutton`, `status`, `switch`, `tab`, `table`, `tablist`, `tabpanel`, `term`, `textbox`, `time`, `timer`, `toolbar`, `tooltip`, `tree`, `treegrid`, `treeitem`. A token of the second list, roles that take no name, gives the element no role: `caption`, `code`, `deletion`, `emphasis`, `generic`, `insertion`, `none`, `paragraph`, `presentation`, `strong`, `subscript`, `superscript`. A token of neither list is passed over. With no token of either list, the role is the one this table gives the element (`role_source: "implicit"`), and an element the table does not hold has no role:

| Element                                                                                        | Role                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `a` and `area` with an `href` attribute                                                        | `link`                                                                                                                                                                                                                                                                                                                                                                                                              |
| `button`                                                                                       | `button`                                                                                                                                                                                                                                                                                                                                                                                                            |
| `input` of type `button`, `submit`, `reset`, `image` or `file`                                 | `button`                                                                                                                                                                                                                                                                                                                                                                                                            |
| `input` of type `checkbox`; of type `radio`                                                    | `checkbox`; `radio`                                                                                                                                                                                                                                                                                                                                                                                                 |
| `input` of type `range`; of type `number`                                                      | `slider`; `spinbutton`                                                                                                                                                                                                                                                                                                                                                                                              |
| `input` of type `text`, `email`, `tel` or `url`, of no type, or of a type HTML does not define | `textbox`, or `combobox` when its `list` attribute names a `datalist`                                                                                                                                                                                                                                                                                                                                               |
| `input` of type `search`                                                                       | `searchbox`, or `combobox` when its `list` attribute names a `datalist`                                                                                                                                                                                                                                                                                                                                             |
| `input` of type `password`                                                                     | `textbox`                                                                                                                                                                                                                                                                                                                                                                                                           |
| `input` of type `color`, `date`, `datetime-local`, `hidden`, `month`, `time` or `week`         | none                                                                                                                                                                                                                                                                                                                                                                                                                |
| `textarea`                                                                                     | `textbox`                                                                                                                                                                                                                                                                                                                                                                                                           |
| `select`                                                                                       | `combobox`, or `listbox` with a `multiple` attribute or a `size` above 1                                                                                                                                                                                                                                                                                                                                            |
| `option`; `optgroup`                                                                           | `option`; `group`                                                                                                                                                                                                                                                                                                                                                                                                   |
| `img`                                                                                          | `img`, or none when its `alt` attribute is empty                                                                                                                                                                                                                                                                                                                                                                    |
| `h1` to `h6`                                                                                   | `heading`                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ul`, `ol`, `menu`; `li`                                                                       | `list`; `listitem`                                                                                                                                                                                                                                                                                                                                                                                                  |
| `table`; `tr`                                                                                  | `table`; `row`                                                                                                                                                                                                                                                                                                                                                                                                      |
| `td`                                                                                           | `cell`, or `gridcell` when the nearest `table` above it has the role `grid` or `treegrid`                                                                                                                                                                                                                                                                                                                           |
| `th`                                                                                           | `rowheader` when its `scope` attribute is `row` or `rowgroup` and `columnheader` when it is `col` or `colgroup`. With neither: none when it is the only cell of the only row of its table; `columnheader` when it is the only cell of its row otherwise, and when the cells before and after it in its row are both `th`; `rowheader` when a `td` that holds anything is next to it in its row; else `columnheader` |
| `nav`; `main`; `aside`                                                                         | `navigation`; `main`; `complementary`                                                                                                                                                                                                                                                                                                                                                                               |
| `dialog`; `article`; `figure`; `hr`                                                            | `dialog`; `article`; `figure`; `separator`                                                                                                                                                                                                                                                                                                                                                                          |
| `fieldset`, `details`                                                                          | `group`                                                                                                                                                                                                                                                                                                                                                                                                             |
| `progress`; `meter`; `output`                                                                  | `progressbar`; `meter`; `status`                                                                                                                                                                                                                                                                                                                                                                                    |

**Name.** The first of these rules that gives a text which is not empty once normalized as the `text` candidate's is; `name_from` names the rule:

1. `aria-labelledby`: the label texts (below) of the elements the attribute's ids name within the element's own tree, in the attribute's order, joined by a space.
2. `aria-label`: the attribute.
3. The element's label in HTML:
   - `label`: the label texts (below) of the `label` elements HTML associates with a `button`, `input`, `meter`, `output`, `progress`, `select` or `textarea` (the element a `for` attribute names, else the first such element inside the label), in the page's order, joined by a space;
   - `value`: the `value` attribute of an `input` of type `button`, `submit` or `reset`;
   - `alt`: the `alt` attribute of an `img`, an `area` or an `input` of type `image`;
   - `legend`, `caption`: the text of the first such child of a `fieldset` or a `table`;
   - `svg-title`: the text of the first `title` child of an SVG element.
4. `content`: the element's own text, for the roles `button`, `cell`, `checkbox`, `columnheader`, `gridcell`, `heading`, `link`, `menuitem`, `menuitemcheckbox`, `menuitemradio`, `option`, `radio`, `row`, `rowheader`, `switch`, `tab`, `tooltip` and `treeitem`, and never for an element whose text is or sits among what a person entered (the `text` row lists those elements).
5. `title`: the attribute.
6. `placeholder`: the attribute, on an `input` or a `textarea`.

**The text of an element**, for the rules above and for a `label` candidate, is its text nodes in document order, its own tree only. Of its descendant elements:

- one with `aria-hidden="true"` or the `hidden` attribute, one whose computed `display` is `none` or whose computed `visibility` is `hidden` or `collapse`, and a `script`, `style`, `template` or `noscript` give nothing;
- **an entry control gives nothing**: an `input`, a `textarea`, a `select`, an editable region, and an element whose role by the rule above is `textbox`, `searchbox`, `combobox`, `listbox`, `slider` or `spinbutton`. What a control holds is thereby in no name and no label;
- an `img` gives its `alt` attribute;
- one with a non-empty `aria-label` gives that attribute in place of its content;
- one whose computed `display` does not begin with `inline`, an `img`, one that gives its `aria-label`, and a `br`, are set off from the text around them by a space.

**A label text** is what an element an `aria-labelledby` names, or a `label` element, gives the element it labels: its non-empty `aria-label` attribute, else its `alt` when it is an `img`, else its text by the rules above. It gives nothing when it is an entry control or sits in or holds an editable region.

**The element's own text is in no label text.** A labelling element that is the labelled element itself, or lies inside it, gives nothing, and one that holds the labelled element gives its text less that element. An element's own text thereby reaches a name only by the rules `value`, `legend`, `caption`, `svg-title` and `content`, and reaches no `label` candidate. The same holds for the ids a `label` candidate of the `aria-labelledby` mechanism reads: they are looked up in the element's own tree.

The 100-character bounds on a name and a label text count UTF-16 code units.

The desktop's `role_name` is another fact under the same name: the control type and the Name the application's accessibility provider reports, taken as given. UI Automation delivers that Name as one string with no statement of how the provider composed it, so the desktop entry has no `role_source` and no `name_from` (core CP-19).

The rules leave out, of what a browser's own computation takes in: the current value of an entry control inside the named element, text a style sheet generates (`::before`, `::after`), an `aria-labelledby` on an element inside a referenced one, the content of a shadow tree, and the names a browser supplies itself (a submit button with no `value` attribute), and the element's own text where `aria-labelledby` names the element itself, an element inside it or one that holds it. Where one of these would have given the name, the `name` written is the one the rules give, or the candidate is omitted.

### Desktop strategies

| `strategy`      | Fields (beyond the shared ones) | Derived from                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `automation_id` | `value`                         | UIA AutomationId (developer-assigned; never the session-scoped RuntimeId)                                                                                                                                                                                                                                                                                                                                                                   |
| `role_name`     | `role`, `name`                  | Non-localized UIA control type name + UIA Name (localized); omitted where the element's name is withheld ([Entered text](#entered-text)) and on an element flagged `redacted`                                                                                                                                                                                                                                                               |
| `class_name`    | `value`                         | UIA ClassName                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `labeled_by`    | `value`                         | UIA Name of the element referenced by the LabeledBy property; omitted where that element's name is withheld ([Entered text](#entered-text))                                                                                                                                                                                                                                                                                                 |
| `tree_path`     | `value`                         | Control types and names from the window root to the element, in the Control view (the Raw view for the `element` of a `scroll`), each `Type:Name` (`Type` when the name is empty or withheld, [Entered text](#entered-text)), joined with `" > "`; the walk climbs at most 20 ancestors, and the entry is omitted when it did not confirm the window root — an element deeper than that, or a root the walk could not identify (core CP-18) |

### Shown text

Some recorded facts are text the application shows, and so follow the application's language:

- **Extension:** the `text`, `placeholder`, `title` and `alt_text` candidates, the `name` of a `role_name` candidate, the `label` candidates and the element's `text`.
- **Desktop:** the `name` of a `role_name` candidate, the `labeled_by` and `tree_path` candidates, the element's `name`, `role`, `text` and `selector`, and a `file_dialog`'s `dialog_type`, which is read from the dialog's title.
- **Both platforms:** a `select`'s `value` and a `context_switch`'s `title`.

Reproduction assumes the application shows the language it showed at capture ([Replay Sufficiency — Scope Boundaries](../requirements/replay-sufficiency.md#scope-boundaries)). Two fields state what each platform observed about that language: the element's `language` ([Element](#element)) and the action's `preferred_languages` ([Actions](#actions)).

### Entered text

Entered text never appears in element text or locators, on either platform: what a person entered is the `type` or `select` action's `value`. Shown text that may hold what was entered is therefore left out, and an element's own label is kept.

- **Extension:** the element's `text` and its `text` candidate state where they are left out ([Element](#element), [Extension strategies](#extension-strategies)). The `name` attribute and the `selector` are the page author's, not shown text.
- **Desktop:** an element's name is shown text, and a provider can compute it from what an editable element holds. Where a name is withheld, the element's `name` and `text` are null, it carries no `role_name` candidate, and its segment is its control type alone in every `selector` and `tree_path` it is on. A `labeled_by` candidate is left out where the labelling element's name is withheld, where that element is an ancestor of the element, or where its name holds the element's known text or the value of another editable element the search found.

On the desktop an element is editable where its provider reports a password field, a text field (the Edit control type, whatever it reports of read-only: a field switched off after text was entered in it still holds that text), a value it does not report read-only, or a text range it does not report read-only; an element whose text range is reported editable in part holds an editable element. For a click described when it is made, what the elements of the clicked element's path report then and what they report when the click is written both count.

A name on an element's path is withheld where:

- the element sits inside an editable element, other than one whose value is the element's own value: that one is the element's own editable element (a combo box with its edit field), the element is not inside it, and its text is the element's;
- the name holds the value of another editable element the search of the window found (not the described element, not a password field, not a link, whose value is the address it points to), compared as below: a label that holds a field holds what was typed there. The values compared are those the elements report as their value, each to its first 4,096 characters;
- the element is editable or holds an editable element, and the text of that editable element is not known or the name holds it. The name and the text are compared as a provider may have made one of the other: every run of white space one space, no zero-width character, no space at either end, and no difference of case. The name holds the text where it holds it whole, where the text holds the name and the name has four characters or more (a document named by its first line), where the name ends in the text's first four characters or more (fewer where the text is shorter: a name cut short), or where the two share a run of eight characters. The text is known only for the described element itself, where it is editable, is no password field and its value was read, and where that value is a text field's or one a person can enter (a read-only value of an element editable only by its text range, such as an address, is not its text); an editable element found by the search of the window, one above the described element, and a password field have no known text. The search of the window counts every editable element in it but the described element itself, whose own text answers for it;
- the search of the window found an editable element and could not tell which elements of the path hold it: every element of the path is then taken to hold one. That is so where the top-level window was not found on the path, where the window or an element of it gave no identity or could not be read, and where an editable element lies 64 or more levels below the path. An editable element the search found holds none and is passed over where it and the element its way up stopped at are both no longer there, unless a read of either said it is a password field;
- for a click described when it is made, an element of the clicked element's path below the top-level window is renamed when the click is written, or gone, unless the click closed or covered its window: the window is no longer shown, or the point shows another top-level window (a dialog's Save button). Such a click leaves the names of its path to the rules above; that withholds no name of another element where the search of the window completed, and every name of the path where it did not. An element that is editable when the click is written and was not when it was made withholds every name of the path.

Every other name is written, among them an editable element's own name that holds none of its text (an editor named "Text Editor") and every name on the path of an element whose window was not searched or whose search did not complete, where nothing above says otherwise (more than 1,024 elements that report a value, a text range, the Edit control type or a password field, or more than 256 editable ones). In that last case a name a provider computes from an editable element beside the path is written; the search is what finds such an element. Where the window was not searched and the top-level window was not found, no name is written.

Two names are written whatever the rules above say of the elements they belong to: the title of the top-level window on the path, where the window itself reports neither that it is editable nor that part of its own text is; and the name of a labelling element that is an element of its own (not an ancestor of the labelled element, not editable, and holding no editable element).

An element above the top-level window on a path, the desktop's pane, is written as its control type alone in every `selector`, whatever the window holds; a `tree_path` starts at the window and holds no such element.

A segment that is a control type alone therefore states that the name is empty or withheld, and not which; what such a segment matches is stated with the `tree_path` query ([Locator Resolution](locator-resolution.md)).

---

## Older recordings

Some of what a recording made before a field or a rule of this document can hold or leave out. The list is not complete:

- Any optional field: a recording made before the field was added carries none.
- `docent_format`: what an extension release before 3.0.0 or a desktop release before 2.0.0 exported, dispatched or synced carries none, and the stamp rule refuses it ([Import acceptance](#import-acceptance)).
- `modifiers`: in a recording made before `alt_graph` existed, `ctrl` and `alt` are not by the rule in [Modifiers](#modifiers): for AltGr the desktop wrote both `true`, the same as for Ctrl and Alt held together, and the extension in Chrome on Windows wrote what the browser reported: with AltGr, no Ctrl and no Alt at a key press, and `ctrl` `true` at a pointer action, whatever the person held.
- `type`: a recording of extension schema 3.0.0 or earlier, or of desktop schema 2.0.0 or earlier, can hold a paste's or a drop's text in a `type`, and the typing in that field after it in the same `type`.
- `drop`: an extension recording can hold a `drop` on an element that was no drop target, the extension having made every element one while a drag lasted.
- `focus`: a recording can hold `focus` actions: on the extension, for a text field that took the focus right after a Tab press, also where a script sent the focus event; on the desktop, for a focus change right after a key, a turn of the wheel or a press of the right or middle button, also where the program made the change by itself, in the context of the window its element was in and behind a `context_switch` into that window where nothing had introduced it.

---

## JSON Schema files

The published schemas under `schemas/dist/` are **build output**, composed by
[`scripts/build-schemas.js`](../../scripts/build-schemas.js) from a layered chain: a
platform-agnostic base (`schemas/shared.schema.json`), an optional family layer
(`schemas/desktop.shared.schema.json`, shared by all desktop surfaces), and a
per-surface leaf (`schemas/<surface>.delta.json`). Edit a source layer — never a
file under `schemas/dist/` directly: the `dist/` copies are regenerated by the
release pipeline, while day-to-day tooling composes each schema from the source
layers in-memory. So the `dist/` copies are those of the latest release, and
between releases they can lack, or state otherwise, what this document and the
source layers state.

The layers compose base-first, and each may add to or replace what an earlier
layer set:

- **`$defs` are merged key-by-key.** A family or leaf may add a new `$def` or
  replace an earlier one outright — the replacement is whole-def, not a deep merge,
  so a layer that redefines a shared `$def` restates all of it.
- **The structural envelope comes from the base.** The top-level `type`,
  `required`, `additionalProperties`, and `properties` are the base's; family and
  leaf layers contribute `$defs`, not a new envelope.
- **Identity metadata comes from the leaf.** `$id`, `title`, `version`, and
  `description` are taken from the last layer that sets them, so a leaf is
  **identity-only by default** — carrying those four, the `platform` const the
  stamp is pinned from, and anything genuinely unique to that one surface (the extension leaf, having no family layer, also
  carries its browser-only defs). Versions are set by the release tooling (see
  [Versioning](#versioning)), never edited in a leaf by hand. The composer
  refuses a leaf whose `version` is not of the stamp rule's version form
  ([Import acceptance](#import-acceptance)), so every built platform's own
  stamp is one the rule can read.
- **The per-action context field is injected once.** Each chain names its
  per-action context property — `frame_src` on the extension, `window_rect` on
  desktop — a single time via `actionContextProperty`, and `build-schemas.js`
  injects it into every action `$def`; no layer repeats it on the individual
  action defs.

Machine-readable schemas for validation:

- [`schemas/dist/extension.schema.json`](../../schemas/dist/extension.schema.json) — Chrome extension
- [`schemas/dist/desktop-windows.schema.json`](../../schemas/dist/desktop-windows.schema.json) — Windows desktop
- [`schemas/shared.schema.json`](../../schemas/shared.schema.json) — Shared definitions (not used directly for validation)

### Adding a field

A new field is added in a source layer: the base when every platform records
it, a family or leaf layer when it belongs to one. Six things travel with it
in the same change:

- **Its version level.** A new optional field is a minor change and a new
  required field a major one; [Versioning](#versioning) states the levels, and
  the release tooling applies them.
- **Base wording names no platform.** The definitions under the base's `$defs`
  stay free of platform and technology words; the word list is held by
  [`schema-composition.test.js`](../../packages/shared/tests/unit/schema-composition.test.js),
  which fails the shared unit suite on a base definition that uses one.
  Platform-specific wording goes in the family or leaf layer.
- **Its place in the field taxonomy.** Whether the replay-sufficiency guarantee
  stands on the field is classified in
  [Replay Sufficiency — Field Taxonomy](../requirements/replay-sufficiency.md#field-taxonomy--normative-vs-informative);
  a new field enters as informative unless that taxonomy says otherwise.
- **Its row in this document's field tables.** `npm run lint:schema-echo`
  holds some of the `Field`-headed tables to the composed schemas, and
  [`check-schema-echo.js`](../../scripts/check-schema-echo.js) lists the
  others as `UNHELD_FIELD_TABLES`. Tables in another shape (the action-type
  and strategy tables) are held by review alone.
- **The corpus truths.** When a recorder starts writing the field, that
  platform's scripted-truth corpus check goes red until the affected truth
  files state it or, where a baseline entry quotes an affected action, until
  the baseline is regenerated:
  [when a capture change turns the check red](../verification/scripted-truth-corpus.md#when-a-capture-change-turns-the-check-red).
- **Every platform that holds the fact.** Once the format has a field for a
  fact, a platform that observes that fact about an action it records writes
  it, save in the classes core CP-18 lists. Each other platform
  follows core CP-19: it writes the field in the same change, or the field's
  documentation states a difference of a kind CP-19 lists.

---

## Import acceptance

**SF-13.** A `.docent.json` file is accepted for import only when its stamp
passes the stamp rule below and the file then validates against the importing
platform's schema in every part but the stamp's `schema_version` `const`, which
the stamp rule has already judged. A file that fails validation is refused
with the validation errors as its reason. A UTF-8 byte-order mark at the start
of the file is not part of its JSON, and an importer reads the file without it.

The stamp rule compares the file's stamp with the importing platform's own,
read off that platform's schema. A version is the whole string
`MAJOR.MINOR.PATCH`, each part `0|[1-9][0-9]{0,8}`, and nothing else.
Versions are compared by major, then minor, then patch. The rule's outcomes
are exactly these, and each refusal gives its row as the reason; where rows
overlap, the row for another platform wins:

| The file's stamp                                                   | Outcome                                                                                                                            |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| This platform, the same major, the same version or a lower one     | Passes                                                                                                                             |
| This platform, a higher version (of the same major or a later one) | Refused: update Docent                                                                                                             |
| This platform, a lower major                                       | Refused: open the file in a Docent release whose schema version has that major ([Schema version pinning](#schema-version-pinning)) |
| Another platform                                                   | Refused: open the file in the Docent app that made it                                                                              |
| No stamp, or a `schema_version` not of the form above              | Refused: the file is not a Docent export, or its stamp is damaged                                                                  |

Two bounds run before validation:
payloads whose compact serialization exceeds the 10 MiB bound — the extension
platform's local-storage quota, which the importer applies to the re-serialized
form's length counted in UTF-16 code units, as DI-9 counts its outbound bound —
and JSON
nested deeper than 64 levels are rejected
outright, measured on the file as given. Two declared exceptions, each logged:
when the packaged validator is unavailable, the stamp rule still runs and the
bounds and validation do not; when the platform's own stamp cannot be read off
its schema, or its version is not of the form above, the validator checks the
file with the stamp it carries, so only a file of the platform's own exact
version passes. When neither is available, the import
proceeds unchecked.
Pulled sync payloads run those same bounds, the same stamp rule and that same
schema validation, applied to each payload's known-field projection — the transport layer where
the [Sync Protocol](../api/sync-protocol.md)'s pull phase delivers its
forward-compatibility rule, so identical bytes can be accepted on pull and
refused on import.

---

## Field stability

**SF-14.** All fields documented above are **stable** — they will not be
removed or have their semantics changed without a major version bump. Fields
may be **added** in minor versions; consumers SHOULD ignore unknown fields
rather than failing on them. The schemas state where unknown keys validate:
**action objects accept unknown fields** (the additive evolution surface — new
action fields arrive without failing an old validator), and the user-defined
`metadata` maps accept arbitrary keys with typed values (a data surface, not
an evolution surface). Every other object is closed
(`additionalProperties: false`), so unknown keys there are validation errors,
not extensions. The `oneOf` hosts that discriminate the action and locator
shapes sit outside that split without widening it: each states no
`additionalProperties` of its own, because the member it selects carries the
posture — an instance is judged by its member's declaration.

Which fields the replay-sufficiency guarantee stands on — the normative subset
versus informative evidence and context — is classified in
[Replay Sufficiency — Field Taxonomy](../requirements/replay-sufficiency.md#field-taxonomy--normative-vs-informative).
