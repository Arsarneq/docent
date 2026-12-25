# Accessibility — Non-Functional Requirements

The accessibility posture of Docent's own user interface, stated as it is
today. Docent has two distinct relationships to accessibility — the
accessibility of its own panels (this document), and the capture layer's
consumption of accessibility APIs as a data source (owned by the capture
documents and distinguished below). The panel UI both platforms render is
the shared views fragment and its rendering functions
([Shared Core — one fragment, two shells](../../architecture/system/shared-core.md#shared-views--one-fragment-two-shells));
this document claims nothing beyond what is in that markup, its stylesheet,
those functions' output, the shells' own markup the paragraph after the
enumeration lists, and the two automated scans the conformance posture names.

## Conformance posture

Docent states no accessibility conformance target for its own UI. Each
platform's browser-driven suite — the extension's end-to-end suite and the
desktop's integration suite — runs an automated accessibility scan (axe, the
WCAG 2.1 A and AA rules) over the panel's views in CI, each view in the light theme and in the dark theme, the recording selector and the send confirmation and result views included — the extension's in
[`accessibility.spec.js`](../../../packages/extension/tests/e2e/specs/accessibility.spec.js),
the desktop's in
[`accessibility-desktop.spec.js`](../../../packages/desktop/tests/integration/accessibility-desktop.spec.js);
a passing scan is a floor, not a conformance claim. What the shared fragment
provides is exactly the enumeration below.

## What the shipped panel provides

From [`views.html`](../../../packages/shared/views/views.html) and
[`panel.css`](../../../packages/shared/views/panel.css):

- Most interactive controls are native HTML elements — `<button>`,
  `<input>`, `<textarea>`, `<label>`, `<details>`/`<summary>` — reachable
  and activatable through the browser's or webview's native keyboard
  semantics. What is done by clicking or dragging and also has a keyboard
  path, and where focus is, is one design for both panels: the
  [shared interaction model](../../design/ui_ux/shared-interaction-model.md#keyboard-and-focus).
- The four radio option groups (step type and expectation in the recording
  view; theme and recording mode in Settings) are native radio inputs
  grouped under `role="radiogroup"`, each group named by an `aria-label`.
- Decorative SVG icons carry `aria-hidden="true"`. In the fragment each icon
  sits beside a visible text label on its control; the icon-only row controls
  the rendering functions produce (re-record, history, and the delete
  controls) carry an `aria-label` and a `title` attribute with the same text
  ([`render.js`](../../../packages/shared/views/render.js)).
- The sync resolution renderer announces its wrong-interface redirect notice
  with `role="status"`
  ([sync-conflict-ui.js](../../../packages/shared/sync-conflict-ui.js)) — a
  renderer capability the shipped panels never reach
  ([sync resolution design](../../design/ui_ux/sync-resolution-ui.md)).
- The conflict view marks its notice naming the steps a keep would discard
  with `role="note"`, and the question before such a keep is the panel's
  confirm dialog, the fragment's own ([sync-conflict-ui.js](../../../packages/shared/sync-conflict-ui.js),
  [sync resolution design](../../design/ui_ux/sync-resolution-ui.md#the-conflict-view)).
- The fragment's own dialog for questions and messages
  ([`dialogs.js`](../../../packages/shared/views/dialogs.js)) is a native
  `<dialog>` opened as a modal: `alertdialog` for a question or a message,
  `dialog` when it asks for text, named by its message. Focus starts in the
  field, on Cancel for a destructive question, and otherwise on OK; Escape
  answers as Cancel does, and an Enter or Space still held from before it
  opened answers nothing. When it closes, focus is where the
  interaction model puts it. The notice beside it carries `role="status"` and takes no focus.
- Three more regions with `role="status"` say what the person may have missed:
  - above the projects list, what a sync left out;
  - in the recording view, the note about captured actions in no step;
  - under the step list, for assistive technology only, the new place of a step
    moved by a key.
- Focus indication: text, textarea, and password inputs replace the default
  outline with an accent border plus a shadow ring; every other control
  keeps the browser's default focus outline (the stylesheet leaves it
  untouched).
- The views the suites open at 280 px, the stylesheet's floor, and at 420 px,
  the desktop window's default width, with long names and a long endpoint
  address, do not scroll sideways: a long name or address wraps where it
  stands, so the whole of it stays readable. A long name is cut with an
  ellipsis in the project and recording lists, the recording selector and
  the step list, and read whole in the view it opens.
- A theme setting offers light, dark, and follow-browser (relabelled
  follow-system on the desktop — the one assembly transform
  [Shared Core](../../architecture/system/shared-core.md#shared-views--one-fragment-two-shells)
  owns); the text on a
  primary button is a colour of its own in each theme, so a primary button
  meets the 4.5 to 1 contrast the scan asks for in both. Text on the soft
  accent background, accent-coloured or red, has colours of its own in each
  theme for the same reason.

Outside the fragment each shell adds markup of its own, which the enumeration
above leaves to the shell. Both shells carry a header with the recording badge,
a Settings button named by `aria-label`, and the breadcrumb navigation. Beyond
those:

| Shell                                                               | What it adds                                                                    | How it is announced or named                                              |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [Extension](../../../packages/extension/sidepanel/index.shell.html) | The storage-pressure banner                                                     | `role="status"` with `aria-live="polite"`, so its appearance is announced |
| Extension                                                           | The Local control button in the header                                          | `aria-label`; `aria-expanded` says whether its group is open              |
| Extension                                                           | The Local control group                                                         | `aria-label`; the notice in it has `role="status"`                        |
| Extension                                                           | The indicator shown on every view while the local control channel is on         | `role="status"` with `aria-live="polite"`                                 |
| [Desktop](../../../packages/desktop/src/index.shell.html)           | The header logo                                                                 | `aria-hidden="true"`, beside the name                                     |
| Desktop                                                             | The target-application selector, its refresh button and the self-capture toggle | The refresh button by `aria-label`                                        |
| Desktop                                                             | The warning that the capture hooks went silent                                  | `role="alert"`                                                            |

## Distinct: accessibility APIs as a capture data source

The desktop capture layer reads the Windows UI Automation tree to describe
acted-on elements, and the extension records ARIA roles and accessible
names among its locator candidates
([Session Format — element and locators](../../technical/session-format.md#element)).
That concerns the accessibility of the **applications being recorded**: the
richness of a recording depends on the target application's accessibility
data, and a desktop element without it falls back to coordinate capture
([desktop guide](../../user/desktop-windows.md#record-a-workflow)). It is a
separate property from the conformance posture of Docent's own panels, which
is the enumeration above, the shell markup listed after it, and the scans the
conformance posture names.
