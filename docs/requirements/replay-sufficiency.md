# Replay Sufficiency

What a recording must be sufficient _for_. The companion principle to
[Capture Principles](../architecture/system/capture-principles.md): that document governs what may
enter a recording; this one governs what the recording, taken alone, must
enable.

---

## The Principle

**Assuming the application unchanged, a consumer holding only the recording can
reproduce the session from a different machine — including on async and
lazy-loaded UIs.**

Every capture decision is measured against this test. A recording that is
honest but not sufficient — every absence documented, every measurement true,
and still missing the one fact a consumer needs — fails it. Honesty governs the
_form_ of what Docent records (observed facts, never inventions); sufficiency
governs the _coverage_.

"Holding only the recording" is literal: the consumer may be unable to reach
the application while interpreting the recording, so everything needed to
decide _what_ to do must be in the file. Executing the reproduction naturally
requires the application itself.

---

## Scope Boundaries

The principle is a guarantee with a defined scope. Outside it, reproduction is
the consumer's preparation, not the recording's burden:

- **Backend data state is assumed unchanged.** Docent cannot predict or
  restore server-side changes. Recording and replay are assumed to run against
  the same application _and_ the same backend data state.
- **Masked values are consumer-supplied replay parameters.** Sign-in and other
  sensitive flows are recordable: the actions stay in the stream, and redaction
  masks the values ([Capture Principles — Sensitive Values](../architecture/system/capture-principles.md#sensitive-values)).
  The recording states _where_ a value goes — the element's identity and its
  `redacted`/`masked` flags — and the consumer supplies _what_. A replay
  halting at a masked password is missing a parameter, not a recording defect.
- **The text a paste or a drop brings into a field is a consumer-prepared
  precondition.** A paste is recorded as the person's paste key or clicks (on
  the extension, where the click cannot be captured, the `paste` action), and
  a drop as the drag; the text they bring into a field is not in the recording
  ([Capture Principles CP-21](../architecture/system/capture-principles.md#distinguishing-action-from-effect)).
  A paste key is recorded as a plain `key`, which does not say that it pasted.
  Where the text was selected and copied, or dragged, inside the recording,
  those actions bring it in again; otherwise the consumer supplies it.
- **Client-profile state is a consumer-prepared precondition.** Consent
  banners, first-run tours, and other UI that never appeared during capture
  (because the recording profile had already dismissed them) cannot be stated
  by the recording — Docent cannot observe UI that never rendered. The replay
  environment's client profile must be equivalent to capture-time. Practice
  note: recording from a fresh profile makes the dismissals part of the
  recording, and the recording self-contained in this respect.
- **The application's language is part of the application.** Shown labels and names differ between languages, and several locator candidates and element description fields carry them ([Session Format — Shown text](../technical/session-format.md#shown-text)). Reproduction assumes the application shows the language it showed at capture. The recording states the language facts each platform observed: the element's declared `language` and the action's `preferred_languages`. Both are declarations, not measurements of the text shown: an application can declare no language, or one other than the one it shows.
- **Recorded geometry is reproduced by the consumer.** Window rectangles,
  where the format records them (the desktop's `window_rect`), are recorded
  facts whose reproduction is the consumer's obligation before
  geometry-dependent actions are replayed; a viewport size is not recorded
  today (docent#135): window-relative
  coordinates do not survive a differently-sized window's reflow, and
  responsive layouts change structurally with the viewport.

---

## The Machine-Variance Envelope

"A different machine" is bounded. Replay must survive the differences in the
left column; the right column lists preconditions the consumer reproduces from
recorded facts (recorded where available — the schemas grow toward covering
every entry):

| Replay must survive                   | Consumer reproduces (from recorded facts) |
| ------------------------------------- | ----------------------------------------- |
| Machine speed (CPU, rendering)        | Application identity and version          |
| Network latency                       | Backend data state (assumed, see above)   |
| Window and monitor placement          | Authentication/session state (parameters) |
| Monitor count and arrangement         | Client-profile state (see above)          |
| Pointer/keyboard hardware differences | Viewport / window size                    |
| Background system activity            | DPI scaling and zoom                      |
|                                       | Application language (see above)          |
|                                       | Regional format and keyboard layout       |
|                                       | Timezone-sensitive rendering context      |
|                                       | Text a paste or a drop brings in (above)  |

A replay failure caused by a right-column difference the consumer did not
reproduce is an environment problem, not a recording problem (see
[Failure Attribution](#failure-attribution)).

---

## Time

Recorded timestamps are **informative** wall-clock facts — never replay
instructions. Literal timing cannot transfer across machine speeds, so a
consumer derives nothing normative from timestamp spacing.

Readiness is expressed as **observable facts**, never as durations to wait.
`described_after_ms` is the model: an observed gap, exported where a platform observes it, so the consumer
can apply its own judgement instead of inheriting an implicit one (core CP-18). The consumer
owns its timeouts — a recording cannot encode "how long is too long" on a
slower machine, and a slow success is not a failed replay.

---

## Deliberate Insufficiencies

Known, documented places where the recording alone is not enough — learned
here, not from a failed replay:

- **What [Scope Boundaries](#scope-boundaries) leaves to the consumer** —
  masked values, the text a paste or a drop brings in, and the language the
  application shows among them.
- **Coordinate-mode actions** — when no accessibility description was
  available, an action carries a screen point and window geometry instead of
  element identity; reproduction depends on reproducing that geometry, and no
  element-level claims are made (core CP-18).
- **Interactions outside the capture surface** — each platform enumerates the
  surface its capture layer observes and treats it as closed: an interaction
  that reaches none of it is not captured, with no per-case listing to go
  stale. The short exception lists carry the corners where the surface
  description alone would mislead, which is the test for belonging on one:
  an interaction intercepted before the surface or bypassing it (OS-level
  hotkeys, assistive technologies that drive accessibility APIs directly),
  one captured with a caveat (a gesture debounced and coalesced, with a
  sub-threshold discard), and one the surface declines within itself (a
  key the input method takes, or a proxy that triggers on one
  confirmation route): [extension](../architecture/application/extension/capture-principles.md),
  [desktop](../architecture/application/desktop/windows/capture-principles.md).

---

## Failure Attribution

Every failed reproduction has exactly one of four verdicts. The definitions
exist so a failure is a diagnosis, not a dispute:

| Verdict                      | Meaning                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `recording-insufficient`     | The recording lacks a fact this principle obligates it to carry. The guarantee's burden.   |
| `environment-not-reproduced` | A right-column precondition (envelope above) was not established before replay.            |
| `application-changed`        | The application differs from capture time — outside the guarantee by definition.           |
| `consumer-defect`            | The recording carried what was needed; the consuming implementation misused or ignored it. |

---

## Falsifiability

"Sufficient" is a testable property, not an aspiration. A recording is
sufficient when all three hold:

1. **Static predicates** — in the format stamp, each step and each action, the
   fields the [taxonomy](#field-taxonomy--normative-vs-informative) marks
   normative are present or legally absent, and their cross-field invariants
   hold. A pure function of the file, checkable by machine: the
   [static sufficiency lint](../verification/sufficiency-lint.md) says how far it
   is checked.
2. **Resolution conformance** — the recording's locators resolve to the
   acted-on elements under the documented
   [reference resolution procedure](../technical/locator-resolution.md), verified against
   ground-truth [conformance vectors](../verification/scripted-truth-corpus.md#conformance-vectors)
   emitted by the capture harnesses (the harness drives
   the action, so it knows the acted-on element and exports the expected answer
   alongside the candidates). The procedure consults informative measurement facts only
   as conservative gates — the guarantee never stands on them.
3. **Capture completeness** — the capture pipeline reproduces known truth on
   [scripted sessions](../verification/scripted-truth-corpus.md): controlled applications where the input sequence is
   scripted, so the produced recording can be compared against it exactly.
   This is what catches missing-action gaps, which no locator machinery can
   see.

None of these artifacts is executable replay or resolution code. Docent ships
principles, specifications, and data — never a consumer, not even as a test
harness. The reference procedure defines what conformance _means_; consumers
remain free to resolve however they like, and the guarantee reads "the
reference procedure would have succeeded."

---

## Field Taxonomy — Normative vs Informative

The sufficiency guarantee stands on a defined subset of the format. Field
semantics are defined by the per-platform schemas and oriented in
[Session Format](../technical/session-format.md); this taxonomy only
classifies, by group:

**Normative** — the guarantee stands on these:

- **Element identity:** in an action's `element` and a `drop`'s `source_element`, `locators[]`, the element description fields and `selector`, save what the informative list names; and the action's `capture_mode`.
- **Interaction parameters:** each action's `type`; `value`, `key`, `code`, `modifiers`, `repeat`, `held_keys`, `input_method_open` and `input_method_conversion_mode`; a `navigate`'s `nav_type` and `url`; a `file_upload`'s `files`; a `file_dialog`'s `dialog_type`, `file_path` and `source`; a `scroll`'s `scroll_top`, `scroll_left`, `delta_y` and `delta_x`; the coordinates `x` and `y`; and the recorded geometry context, `window_rect` (a viewport size is not recorded today, docent#135).
- **Ordering and targeting:** the action array order, `context_id`, `frame_src`, and the context lifecycle actions (`context_open`, `context_switch`, `context_close`) with their `source`, `title`, `opener_context_id` and `window_closing`.
- **Steps:** `uuid`, `logical_id`, `step_number` and `deleted`, from which the active view is resolved ([SF-8](../technical/session-format.md#steps)); and a simple-mode step's `step_type` and `expect`, which say whether the step acts or checks, and whether what it checks is to be present or absent (what a validation step checks is not specified today, docent#655).
- **The format stamp:** `docent_format`, which names the platform and the schema version the other fields are read by.

**Informative** — evidence and context; a consumer may exploit them, the
guarantee does not stand on them:

- Timestamps: an action's `timestamp` and every `created_at` (see [Time](#time)).
- Measurement and provenance facts: a locator's `match_count`, `match_index`, `role_source` and `name_from`, and the element's `text_original_length` and `described_after_ms`.
- Language facts: the element's `language` and the action's `preferred_languages`. They state the language precondition ([Scope Boundaries](#scope-boundaries)); the guarantee does not stand on their being present.
- Project and recording ids, names and `metadata`, and a step's `narration` and `narration_source`.
- Step version history: what superseded and soft-deleted step versions hold beside the fields the active view is resolved from. The
  resolved active view is the replayable sequence.

Consumers should ignore unknown fields (see
[Field stability](../technical/session-format.md#field-stability)); new fields enter as
informative unless this taxonomy says otherwise.
