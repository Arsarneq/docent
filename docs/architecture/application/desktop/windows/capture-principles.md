# Capture Principles — Desktop Application

Platform-specific details for the desktop app (Windows). See [core rules](../../../../architecture/system/capture-principles.md).

Where to look:

| You want to know                                                                 | Read                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which threads capture runs on, and how a step commit waits for what is under way | [Architecture](#architecture)                                                                                                                                                                                        |
| When an action is captured in `accessibility` mode and when in `coordinate` mode | [Capture Modes](#capture-modes)                                                                                                                                                                                      |
| Which inputs and window events are captured                                      | [Capture Surface](#capture-surface)                                                                                                                                                                                  |
| Which programs' input is recorded, and which program an event counts as          | [Capture Surface](#capture-surface) and [Event Attribution and Foreground Scope](#event-attribution-and-foreground-scope)                                                                                            |
| How a change of window and a confirmed file dialog are recorded                  | [Window Switches and OS/Shell Proxies](#window-switches-and-osshell-proxies), [Input Correlation](#input-correlation) and [The switch ahead of a window's first action](#the-switch-ahead-of-a-windows-first-action) |
| How a change the person caused is told from one the program made                 | [Input Correlation](#input-correlation)                                                                                                                                                                              |
| What one typed entry is and when it is written, and when a key press is a `key`  | [Typing](#typing), [Dead keys](#dead-keys) and [A value read after later keys](#a-value-read-after-later-keys)                                                                                                       |
| What a `key` states, and which element it names                                  | [What a `key` action carries](#what-a-key-action-carries) and [The element of a keystroke](#the-element-of-a-keystroke)                                                                                              |
| When a press and its release are a click, and when a drag                        | [Pointer gesture classification](#pointer-gesture-classification)                                                                                                                                                    |
| Which values are masked                                                          | [Sensitive-value redaction](#sensitive-value-redaction)                                                                                                                                                              |
| What an element's description states                                             | [What an element description states](#what-an-element-description-states)                                                                                                                                            |
| What is kept when a worker hangs or dies                                         | [Worker delivery guarantees](#worker-delivery-guarantees)                                                                                                                                                            |
| When the person is warned that input was not recorded                            | [Architecture](#architecture) (DCP-22)                                                                                                                                                                               |
| What is left out inside the surface, or recorded differently                     | [Exceptions Within the Surface](#exceptions-within-the-surface)                                                                                                                                                      |

Each rule carries a stable identifier (**DCP-n**). [Reading a clause](../../../../guides/docs-governance.md#reading-a-clause) says how a rule binds, with or without a key word such as MUST, how far its clause runs, what the identifier promises, and where to see how the rule is verified.

---

## Architecture

**DCP-1.** Capture runs on six thread roles:

| Role                   | What it does                                                                                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Input Thread           | Runs the low-level hooks (WH_MOUSE_LL, WH_KEYBOARD_LL). It makes no accessibility call itself.                                                                    |
| Pre-capture Describers | Read for the mouse hook what a press or its release needs read before it takes effect, one ask at a time, each with its own accessibility client.                 |
| Worker Pool            | 3 threads. They make every other accessibility query and produce ActionEvents.                                                                                    |
| Bridge Thread          | Dispatches raw events from the input thread to the workers.                                                                                                       |
| Value Listener         | Watches the value of the field being typed into, one field at a time, and receives the value each change carries (DCP-18). It makes no other accessibility call.  |
| Hook Watcher           | Compares when Windows last saw input by the person with when either hook was last handed one, and sends the notice DCP-22 states. It makes no accessibility call. |

At left, right and middle button-down, the mouse hook asks a pre-capture describer for the element pressed, before the press takes effect. Its locator match statistics are not measured there (DCP-15). A left click is written on the element its press was made on, so a control that changes what is under the pointer at its press is the one the click names.

The hook is never held past the system's low-level hook timeout, whatever the clicked application does. It dispatches every click, in order, whether or not an element came. A click that got none is described by its worker (DCP-13 lists every way a click gets none, and what that costs).

An application that does not answer costs the pre-capture of its own clicks only, until held describers reach their cap. [The capture pipeline](capture-pipeline.md#pre-capture-at-a-click) states the cap, how long the hook waits, and what that buys.

The keyboard hook asks the focused control's input-method window two questions at each key press, each with a short time limit (DCP-19).

**DCP-22.** A recording does not lose input without saying so. Windows removes a low-level hook that times out and gives the application no sign, and a hook is never handed an input to an application it cannot see (one of a higher integrity level, or the secure desktop, for example). Where Windows saw input by the person more than 2 s after either low-level hook was last handed one, the person gets a warning on the recording view, and the action stream carries a `hook_silent` notice for it. The warning stays until the recording stops or is restarted. While the recording runs, the notice is sent again only after the hooks were handed an input and then fell silent again. It makes no call into another program (core [CP-20](../../../../architecture/system/capture-principles.md#observing-from-outside)). The notice is no action: it is never in the pending list or the file. It says that Windows had input the hooks were not handed, not why, and what the person did in that time is not recorded.

**DCP-2.** Events may arrive out-of-order from workers, and ordering is restored without delaying the user. These three rules hold:

- The frontend delivers each event immediately, splicing it into the pending list by `sequence_id` (ordered insertion, no lag waiting on slower workers).
- A scroll carries the id of the last wheel event it holds, so it stands ahead of every action made after it. An event that carries no id is appended at its arrival point.
- Neither internal ever reaches a stored or exported recording: the sequence id is stripped before the action is stored or exported, and the barrier completion marker below never enters the pending list.

Committing a step applies a **flush barrier**. The backend drains every worker's held buffers (DCP-12) into the action stream and emits a completion marker (the barrier _sentinel_ in the code and its tests) onto that same stream after them. The commit collects the step only once it has received that marker, so a commit never races a still-in-flight or still-buffered action.

The barrier is **bounded** at every tier, and an expired bound MUST be distinguishable from success. It has exactly these three bounds:

| Bound that expires                                                                                    | What happens                                                                                                          | How it is told from success                                                                    |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| A worker does not acknowledge in time (wedged in an unresponsive accessibility call)                  | That worker's buffered actions are drained in place, so its completed actions are never lost, and the commit proceeds | The report counts the workers rescued this way                                                 |
| The marker-ordered flush cannot report within its bound (a dead input thread, a stalled message pump) | The backend drains every worker's held buffers directly and emits the completion marker after them                    | The report states the barrier completed by **fallback drain** rather than marker-ordered       |
| The frontend's wait for the marker (5000 ms), so a marker lost in transit cannot hang a commit        | The commit proceeds with the actions delivered by then                                                                | The expired wait is surfaced through the shell's logging affordance before the commit proceeds |

A fallback drain preserves completeness and trades marker-exact ordering: delivered sequence ids still order the recovered actions where present.

A barrier run with no active capture reports that nothing was buffered and that no barrier ran, and the commit collects immediately.

[The capture pipeline](capture-pipeline.md#the-commit-flush-barrier) states why the commit waits for the marker and not for the drain command to return, and why the barrier waits on no sequence number.

---

## Capture Modes

**DCP-3.** An action is captured in one of two modes, and a single recording
can mix both:

| Mode            | When                                        | Element description                                                                                                                                     |
| --------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accessibility` | ElementFromPoint returns a specific control | Full: tag, id, name, role, text and tree path among its fields (the session format's element definition holds the set)                                  |
| `coordinate`    | ElementFromPoint returns Window/Pane only   | Fallback: the window-level description (window control type + tree path) when the window resolved; tag="unknown", selector="coord:x,y" when nothing did |

The mode is chosen this way for a click, a right-click and a `drop`. A point whose element is outside the recording's scope (DCP-14) is written as one where nothing resolved. A `drag_start` is written in `coordinate` mode only where nothing resolved at its point, a departure the session format's [`drag_start` row](../../../../technical/session-format.md#action-types) states. Every other action is written in `accessibility` mode; a `key` or a `select` whose element could not be described carries a stand-in, as the session format's `key` and `select` rows state.

---

## Capture Surface

**DCP-4.** This platform's capture surface applies
[core CP-14](../../../../architecture/system/capture-principles.md#capture-surface)'s
closed positive-enumeration principle: the two low-level input hooks
(`WH_MOUSE_LL`, `WH_KEYBOARD_LL`), the correlated WinEvent classes in the
[Input Correlation](#input-correlation) table, and the window switches and
OS/shell proxies in the table below. The value of the field being typed into can
also come from the accessibility interface's own value-change event (DCP-18),
which writes no action of its own. Interactions that would appear covered but
are not are kept as
[exceptions within the surface](#exceptions-within-the-surface) (core
[CP-15](../../../../architecture/system/capture-principles.md#capture-surface)).
Input another program injects through the operating system (an assistive
tool, a touchpad driver or an automation tool, for example) reaches the hooks as
the person's own does and is recorded as theirs, on both hooks alike: the mark
Windows puts on injected input says only that a program sent it, not whether the
person made it. A program's own scroll of its window comes through no hook, so
the desktop's `scroll` is always wheel input.

**DCP-5.** Within that surface, three scope filters decide whether an
in-surface event enters the recording (WinEvents additionally pass the
[foreground gate](#event-attribution-and-foreground-scope), DCP-14). Each
filter judges the process of the event's
[attributed window](#event-attribution-and-foreground-scope) (DCP-14); an
event attributed to no window is judged by the target filter alone:

- **Target application** — when the user selects a target application, only
  events attributed to its process are captured; with no target set, all
  applications are captured.
- **Self-capture exclusion** — events from Docent's own process are excluded by default, on three grounds:
  - processes in Docent's own process **tree** (a bounded walk up the parent chain; the bound lives in code);
  - processes recognized by executable name — the webview runtime's, or Docent's own binary name — which are excluded regardless of tree membership;
  - processes judged to have their window owned by an excluded process's window (the system dialogs Docent itself opens).

  The first event a process sends through these grounds decides for the whole process, all its windows included, until the capture stops. An event the target filter has already dropped never reaches them and decides nothing.

  The setting is a persisted toggle, default on, applied when the app starts and the moment it changes; the exclusion takes priority over the target filter, so selecting Docent itself as the target still excludes it while the exclusion is on.

- **Resolvable window** — an event whose window is already destroyed by the
  time it is examined (its process can no longer be resolved) is skipped. The
  one exception is the destroy of a window whose `context_open` was written:
  the filters judge it by the process read at that open (DCP-7).

---

## Event Attribution and Foreground Scope

**DCP-14.** The scope filters (DCP-5) act on an **attributed** process — each
event source of the DCP-4 surface names the window whose process is judged:

| Event source            | Attributed window                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| Low-level mouse hook    | The window under the cursor (the foreground window when no window resolves at the point) |
| Low-level keyboard hook | The foreground window, or no window for a key the system takes (below)                   |
| WinEvent callbacks      | The window the event names                                                               |

A key the system takes is one the system acts on, not the foreground window. It is one of these three, a closed list:

- the Windows key, or any key pressed while it is held;
- Escape with Ctrl held and Alt not (Ctrl+Esc opens Start);
- Tab or Escape with Alt held (Alt+Tab and Alt+Esc switch windows).

An Alt press alone is none of these.

Such a key is attributed to no window when the self-capture exclusion (DCP-5) excludes the foreground window, and that window stays out of the recording; under any other foreground window it is attributed to the foreground window, as every key is.

With a target set, a key attributed to no window is not the target's input and is dropped. With none, it is recorded as a `key` with these field values, also where the system then acts on the foreground window (Win+Arrow, for example):

| Field                              | Value                                                                                                                                                                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `context_id`, `window_rect`        | null                                                                                                                                                                                                                                  |
| `element`                          | The stand-in element of a key whose element is unknown (tag `Unknown`, empty selector), no name. The key went to no element of a recorded window, and the sufficiency lint fails it like every key that carries no locator candidates |
| `modifiers`, `repeat`, `held_keys` | As on every `key` (the session format's `key` row), the Windows key held at the press among its modifiers                                                                                                                             |

The press of a key attributed to no window counts as low-level input for the window changes it causes (DCP-7), the switch an Alt+Tab makes among them (DCP-6), with the excluded foreground window as the input's window (DCP-8); it counts as no keyboard input, so no value change correlates with it.

WinEvents are additionally **foreground-gated**: the Input_Thread tracks the
foreground process — seeded from the foreground window when capture starts,
updated by foreground-change events and by clicks landing in a different
top-level window, each only when it passes the scope filters — and a WinEvent other than a
foreground change MUST NOT be dispatched from any other process, save two:

- the destroy of a window whose `context_open` was written (DCP-7): Windows puts another window in front before it reports that destroy;
- the value change that commits an input method composition pending on its control (DCP-7, DCP-9): the input method can commit once the person has clicked into another program.

Low-level input is not foreground-gated: a key goes to the foreground window (or to no window, above), and a click into a background window is what brings that window in front.

The filters judge an event's attributed process, and with it an element that process provides. The element written for an action can be another process's: the focus moved on or the window at the point changed before the element was read, or the event's window holds a window of another process. Such an element is written only where the target filter and the self-capture exclusion (DCP-5) keep the process that provides it. An element whose provider names no process is not written. Where the element is not written:

| Action                                       | What is written                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `select`                                     | Nothing                                                                                          |
| `click`, `right_click`, `drag_start`, `drop` | The action, in `coordinate` mode, with the description of a point where nothing resolved (DCP-3) |
| `scroll`                                     | The action, naming no container                                                                  |

This holds for the element of each action the table names. The item a `select` takes its value from is held to the same rule: where the item is not written, the `select` is still written, with the value it has when no item is readable (the control's name). Whatever the filters say of the process, a `select` whose control is in another window of another process is not written, and an item there gives no value, and a scroll whose container is there names no container. A `key` and a `type` are written on the element focused while their window is in front (DCP-16), which this paragraph does not cover.

---

## Window Switches and OS/Shell Proxies

**DCP-6.** These rows record a click into a different window and an Alt+Tab,
each captured directly with its window's activation recorded beside it (core
CP-17), and actions outside the hooks' visibility, captured by proxy (core
CP-7):

| User action                                                                         | Captured as                                          |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Click a different window                                                            | `context_switch` beside the `click` or `right_click` |
| Alt+Tab                                                                             | `context_switch` beside the `key`                    |
| Click title bar close (X)                                                           | `context_close` beside the `click`                   |
| File dialog confirmed by its Save or Open button                                    | `file_dialog` beside the `click`                     |
| File dialog confirmed by a double-click on a file in its item view (DCP-10, DCP-13) | `file_dialog` beside the second `click`              |

---

## Input Correlation

**DCP-7.** The Input_Thread distinguishes user-caused state changes from
programmatic ones using **input correlation**: WinEvent callbacks MUST be
dispatched only when correlated with a preceding low-level input event.

| WinEvent                   | Correlation source  | Additional filter                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `EVENT_SYSTEM_FOREGROUND`  | Any low-level input | Writes a `context_switch`; within `FOREGROUND_CORRELATION_MS`; skipped when its root window is not on screen (below), and when its root window is the one the last switch into the window in front named (a left, right or middle press into a different window dispatches its switch at button-down, before the press; the switches that introduce a window count as DCP-20 states) |
| `EVENT_OBJECT_FOCUS`       | Not dispatched      | Writes nothing (DCP-13)                                                                                                                                                                                                                                                                                                                                                              |
| `EVENT_OBJECT_CREATE`      | Any low-level input | A top-level window with no parent and, for a popup window, no owner; within `WINDOW_LIFECYCLE_CORRELATION_MS` of an input that is no key the system takes (DCP-14: the task switcher an Alt+Tab shows is not a window the person opened); its open is written by the next row                                                                                                        |
| `EVENT_OBJECT_SHOW`        | Any low-level input | The first showing of a window whose creation passed the row above; within `WINDOW_LIFECYCLE_CORRELATION_MS`. It writes that window's `context_open`, behind the click or drag of a press it comes under; a window destroyed before that press's release writes neither open nor close                                                                                                |
| `EVENT_OBJECT_DESTROY`     | Any low-level input | A titled, unowned top-level window whose open was dispatched and whose root is not the foreground window; within `WINDOW_LIFECYCLE_CORRELATION_MS`. Where the window is gone by its destroy, its title, owner and process are those it had at its open                                                                                                                               |
| `EVENT_OBJECT_VALUECHANGE` | Keyboard input only | Same root window as keyboard; within `VALUE_CHANGE_CORRELATION_MS`; the commit of an input method composition pending on its control needs none of these, also from a program no longer in front (DCP-9)                                                                                                                                                                             |
| `EVENT_OBJECT_SELECTION`   | Any low-level input | Same root window as the input; within `SELECTION_CORRELATION_MS`; one a press made, by a click or a drag, is written after that press's action, and only in a list or combo box the focus is in (session format, `select`); one after a click elsewhere writes nothing (below)                                                                                                       |

An `EVENT_OBJECT_VALUECHANGE` with no keyboard input to correlate with writes
nothing, unless it commits an input method composition pending on its control
(DCP-9, text an input method commits). Where it comes from the control that holds the keyboard focus in the
window in front, it marks the field that has the focus there (DCP-9); any other
marks nothing.

An `EVENT_OBJECT_SELECTION` after a left click, with no input since, outside the control clicked and the controls that hold it below its top-level window, is the application's response to what the click started and writes nothing, however soon after the click it comes: a folder list that highlights the folder you came from after a click in the address bar opened its parent, for example. Where a program draws all its controls in one window, every selection in it counts as inside the control clicked, so such a selection there is written.

A window is on screen when it is visible and has an area. One that is not is no context the person can see or act in: its activation writes nothing, and the next activation is held against the window that was in front before that one. Measured on Windows 10: between Enter in Start search and the program it starts, Windows puts the shell's own hidden window in front for a moment. The two activations core [CP-17](../../../../architecture/system/capture-principles.md#context-establishment) calls cascades write nothing:

| The activation                                                                                                                                                                  | Why it is a cascade                                                                                                              | For example                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Of a window, within `FOREGROUND_CORRELATION_MS` after its `context_open` was written                                                                                            | The open is the window's establishment                                                                                           | The window a click opens comes in front                                                                    |
| Of a window the recording already introduced (DCP-20), given by the system once the window the input went to is closed or hidden; the input is no key the system takes (DCP-14) | The close is the chain's first change of context (core CP-8), written or not (DCP-13 lists where it is not), and this follows it | The window behind one closed by its title-bar close button (DCP-6), or behind a dialog answered with a key |

A window that is no longer shown counts as closed here, destroyed or not: a program can hide the window it closes and destroy it later, and the person sees the same. After a close, the activation of a window the recording has not introduced is that window's establishment and is written.

**DCP-8.** **Window-scoping:** Value changes and selections are only
correlated with input from the same root window — value changes against the keyboard input's
root, selections against the root of the most recent input of any kind. This
prevents dialog initialization noise (e.g. Ctrl+S in Notepad does not
correlate with the Save As dialog's filename field pre-fill or its pre-selected
filename ComboBox — the dialog's root received no input yet). "Any low-level
input" means the left, right and middle button presses, the left button's
release, key presses and wheel — each of which refreshes the correlation
state; a right or middle button's release, and an extra button's press (see
the exceptions), refresh none.

Timing constants and correlation windows live in `src/capture/timing.rs`.

### The switch ahead of a window's first action

**DCP-20.** Besides the switches DCP-6 and DCP-7 record, a top-level window the recording has not introduced in this run of the app takes, ahead of its first action, the `context_switch` core [CP-17](../../../../architecture/system/capture-principles.md#context-establishment) states. Such a window is, for example:

- one that came in front while the foreground row (DCP-7) classified its activation as programmatic: late after its input, or after input the scope filters dropped, as the exceptions list (DCP-13);
- an inactive window under a wheel or a drop.

Beyond the switch or open core CP-17 names, a window is introduced by one thing, and by nothing else: the recording's first action, where that action is in the window, precedes every such switch and open, and its capture started in a recording that held no entry (the recording's first context).

What a recording has introduced is kept while the app runs, as a window keeps its handle that long: the span of core CP-17's table, which states which windows count as introduced when a capture starts.

Three events take no switch and introduce no window:

- a close;
- a press of Shift, Ctrl or Alt that is not written (DCP-13);
- a key attributed to no window (DCP-14), which has no window to introduce.

An action in a window introduced earlier carries that window's `context_id` with no switch before it (after a wheel over an inactive window, a key in the window in front, for example).

Whether a switch written ahead of an action stands for the window's activation (DCP-7's foreground row) follows from where the window is:

| The switch is into  | It counts as that window's activation | So                                                            |
| ------------------- | ------------------------------------- | ------------------------------------------------------------- |
| The window in front | Yes                                   | A late activation of it is not written again                  |
| An inactive window  | No                                    | A later click into that window, or its activation, is written |

Three cases stay open:

- Windows hands a closed window's handle to a later one: within one run of the app, a window whose handle a window the recording introduced had counts as introduced.
- A switch dispatched before an event the worker then does not write (a value change that is no `type`, DCP-16, for example) is written all the same.
- The switch before an action in an inactive window records that window's context, not an activation the person made.

---

## Typing

**DCP-9.** Text typed into a field is one `type`, and a key that is not text is a `key`. The [session format](../../../../technical/session-format.md#shared-both-platforms)'s `type` and `key` rows state which presses are text, the shortcut modifiers, the value of an emptied field, what an element with no value gives, and that a pause between two keys ends nothing. The table is closed and gives what the file holds for a press, save a key DCP-11 has recorded as a masked `type` (below the table); where two rows fit, the upper one decides:

| The person presses                                                                                                                                            | What the file holds                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Shift, Ctrl or Alt, other than an Alt pressed alone (DCP-13)                                                                                                  | Nothing (DCP-13)                                                                                            |
| A key that enters text in a password field (DCP-11's signal; which keys, below)                                                                               | The field's masked `type`, whether or not the field reports a value change, and never a `key` for it        |
| A shortcut, a key that is no typing key, or a typing key on a control that takes no typed text (a letter on a button)                                         | The `key`. A value change on such a control (the field a button clears) is no `type`                        |
| A typing key in a field that took a paste or a drop, or that cannot be told from one (below)                                                                  | The `key`. A value change of the field is no `type`                                                         |
| A typing key, and no value change of its element comes within 500 ms of the last typing key pressed there (a control with no text, like Calculator's display) | The `key`                                                                                                   |
| Typing keys on an element that has no value (the session format's `type` row)                                                                                 | The `key` actions                                                                                           |
| Typing keys, and a value change of their element comes                                                                                                        | One `type`, holding the last value taken for the field before the typing ended, and no `key` for those keys |

Every `key` is written once per press, a repeated key too. DCP-11 states the masked `type` of a key that enters text on a field the panel finds sensitive, on no element, or that could have gone to a sensitive field before an unreported focus move.

**Text a key enters by itself.** Where Tab or Enter, pressed in a field that is no password field with no key before it still waiting for its value change, makes the field gain one tab character or one line break and nothing else before the next key, that text is the key's effect and no `type` (core CP-6). The field's text before the key is the value last taken for it, or else read at the key. Where the value read already ends in one tab character or one line break and the value that comes is the same, that run is the key's effect and no `type`; this holds also where the key replaced selected text, whose selection is the person's own action, written before the key. Where neither is known, and for any other change behind the key (text it replaced or took out), the change is the field's `type`. In a field the panel finds sensitive (DCP-11), which the worker does not tell from another field, the key's own text is no `type` either, where the extension writes its masked `type` (ECP-9).

A typing key pressed with no shortcut modifier is a printable keystroke. A key not yet in the file, because its value change or the end of the typing has not come, is called buffered below, and a value change that turns buffered keys into the `type` supersedes them. Three clauses hold where the value does not account for every key: DCP-16 (the element), DCP-17 (dead keys) and DCP-18 (a value read too late).

**A field that took a paste or a drop.** These mark a field that takes typed text, a closed list:

- a paste key (Ctrl+V, Ctrl+Shift+V or Shift+Insert) pressed in it, whether or not the program pasted anything. The key is its `key`;
- a `drop` whose element, described at its point, is a field that holds a value or a password field;
- a value change of it behind a key pressed while the system reported its program's menu open (DCP-13); such a key ends a pending composition (below), so its change is no commit;
- a value change behind a pointer press (a click, a right-click, a drag or a drop) made after the last key in its window: the press is the person's action and the change its effect (core CP-6, CP-21). It marks the field it comes from, where that is the last key's field or the field that holds the keyboard focus. The commit of a composition (below) is no such change;
- a value change with no key pressed in its window in the second before, where DCP-7 has it mark: the field that has the focus, where that holds a value or is a password field. A paste chosen from a menu with the mouse, a drop or a program's fill is such a change. Nothing open to the desktop names a value change's cause, so each of them marks the field. The commit of a composition (below) is no such change either.

**Text an input method commits.** A composition is pending on a field from a key that enters a character, pressed there with no shortcut modifier held (AltGr counts as none), no menu open and the input method read as on (DCP-13), until the field's own next value change, which is the composition's commit. Escape pressed there, a key pressed with the input method read as off, a shortcut, Alt or a key pressed with a menu open, a key pressed on another control of the field's program, a pointer press on the field itself, its window closing or the capture stopping (at a pause or a step commit too) ends the composition with no commit, so a later value change of the field is judged by the rules above. A program here is the windows that take their keys together with the field's window; windows a program runs apart from those count as another program's. A key pressed in another program ends nothing in this one, and a composition started there is that program's own: a program can commit after the person has clicked into another program and typed there (measured on Windows Server 2022: Notepad, at its first composition after the input method was added, answered nothing for 0.9 to 1.9 seconds from its first key, and committed after a click and typing elsewhere that came within that time). Compositions pending in four programs are kept; one started in a fifth ends the oldest with no commit. So a composition the program gives up when the person leaves stays pending until one of these ends it, and where the program sets that field's value by itself before then, the change is written as the field's `type`: nothing open to the desktop names a value change's cause. A key whose input method state was not read starts none, and ends one only where it is another of the ends above: a program busy composing can leave the read unanswered in time (measured on Windows Server 2022 with Notepad, keys in the middle of a composition unread). The commit is the field's `type`, as any value change behind its keys is, also where it comes after a pointer press or a focus move, or more than a second after the last key: the input method commits the text the person composed when the person clicks or moves away, so the text is the person's typing and the press is not its cause (core CP-21). Its keys are written as those of a composition confirmed with a key (DCP-13). The `type` carries the field's own window, and it follows the change of context the press wrote; no change of context back is written for it. In a marked field the commit is no `type`, as any value change there.

A field once marked keeps the mark until the recording ends, whatever focus moves, step commits or later values come, and longer: a pause, which stops the capture and starts it again, lifts no mark, and the capture layer is not told where a recording ends, so a mark lasts as long as the desktop app runs. The extension's side of the differences from these rules, among them a mark that lasts while the page stays open, is [ECP-12](../../extension/capture-principles.md#exceptions-within-the-surface); a paste made while the recording is paused is the desktop's limit (DCP-13). A value change of a marked field is no `type`, and the typing keys pressed in it are `key` actions (core CP-21 states why); so are a dead key and the key after it (DCP-17). In a password field the keys that enter text are its masked `type` as anywhere (the second row), also where only the field's value change reads a password field, and no masked `type` is written for a value change behind a key that enters no character. Text composed with an input method in a marked field is in no action (core CP-21).

In a window that holds a marked field, a field is taken for another field only where UI Automation said it is another element than the marked one (One field or two, below). Every other field of that window is taken for the marked one, and its typing is `key` actions: neither its place under the window nor its selector tells two fields apart for certain.

**The typing keys.** A closed table of the key codes that enter a character on some layout (the extension's character keys, ECP-13):

- the space bar;
- digits and letters;
- the numeric keypad (digits, operators, decimal and separator);
- the punctuation keys of every layout;
- a keystroke injected as Unicode.

**The controls that take no typed text.** A closed list of control types: `Button`, `CheckBox`, `Hyperlink`, `MenuItem`, `RadioButton`, `SplitButton`, `TabItem`. The panel's sensitive-field rule (DCP-11) leaves a key on such a control a `key` too, whatever the control is named.

**A password field.** Every keystroke enters text there except these two kinds, which are `key` actions as anywhere:

- a key that enters no character: the function keys, and every key with a name of its own other than `Process`, a closed list;
- a shortcut.

Every other key counts as text there: a character, `Space`, `Dead`, `Unidentified`, and `Process` (the name of a key an input method took, which stands for a typing key). A key of the numeric keypad pressed with Alt alone enters text there too: a run of such keys enters the character with that code.

**When the `type` is written.** When the typing in the field ends, ahead of the action that ended it. The typing ends at one of these, a closed list:

- a key that is no printable keystroke: a key that is no typing key, or a shortcut. A press of Shift, Ctrl or Alt that is not written ends nothing (DCP-13);
- a printable keystroke in another element;
- a pointer press (a click, a right-click or a drag);
- a `context_switch` written for an activation or ahead of an action (DCP-6, DCP-7, DCP-20), save the one ahead of a first action in an inactive window (below);
- a window the scope filters leave out coming to the front (DCP-5; Docent's own panel is one), for which nothing is written itself. So text typed last in a step is in the pending list when the person clicks the panel to complete the step;
- a value change taken for another element;
- a step commit or a stop;
- the typing worker being respawned (DCP-12).

Nothing else ends the typing. Six things that might seem to:

| What happens                                                                                                                                           | Why the typing goes on                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A pointer press on a left-out window that does not come to the front (an on-screen keyboard, the emoji panel)                                          | The person is still typing in the field                                                                                                                                     |
| A focus change a program reports                                                                                                                       | The key or press that moved the focus has ended the typing already, and a program that reports the focus again on the field being typed into leaves its text the one `type` |
| A change of a title (an editor that adds or drops its unsaved mark, a page that writes into its title), where One field or two (below) finds one field | A field is the same field whatever title its window or the elements above it show                                                                                           |
| A pause between two keys                                                                                                                               | The session format's `type` row holds this for both platforms                                                                                                               |
| A turn of the wheel                                                                                                                                    | The pointer is not pressed                                                                                                                                                  |
| A value change that is no `type` (DCP-16)                                                                                                              | The person is still typing in the field (DCP-18)                                                                                                                            |

**The buffered keys when the typing ends.** One of these two, a closed list:

| The typing ended at                                                                              | What the file holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A pointer press, a switch, a left-out window coming to the front, or a value change that ends it | The pending `type`, then the keys after its value (DCP-18), ahead of that action. The keys no value change has reached stay buffered. Behind a switch, a left-out window coming to the front or a value change that ended it, a value change taken for their element within the 500 ms starts the field's next `type`, behind the action, and without one they are `key` actions. Behind a pointer press they are `key` actions, in a password field its masked `type`, and a value change that comes then is no `type` and marks the field (above) |
| A key, a printable keystroke in another element, a step commit, a stop or a respawn              | The pending `type`, then every buffered key as a `key` at once. A value change that comes later still starts the field's next `type`                                                                                                                                                                                                                                                                                                                                                                                                                |

DCP-17 states what the file holds for a buffered dead key and for the key pressed behind one.

Three examples of a value change that comes after the action that ended the typing:

- a program is slow to take the last key;
- the click itself caused a value change within a second of the last key (a button that clears the field, a suggestion that fills it). It is no `type`, and it marks the field as a pointer press's change does (above);
- a key that enters no text, behind which the program set the field's value (Tab or Enter accepting a suggestion the program offered, a function key whose command fills the field). The value is the field's next `type` behind the key (the table above; DCP-16 lists where a value change writes no `type`), holding the program's text, where by core CP-21 the file holds the key alone, as the extension does for a value the page set: a departure (core CP-19; [docent#1055](https://github.com/Arsarneq/docent/issues/1055)). Taken as no `type`, such a value would lose a key that only it holds (DCP-18's first open case).

**A wheel or a drop over an inactive window.** The switch DCP-20 writes ahead of it ends nothing, the window not having come to the front. A person who types "ab", turns the wheel over a second recorded window and types "c" in the same field leaves the `context_switch`, the `scroll` and the one `type` "abc", as the extension does. A DCP-20 switch into the window in front does end the typing. A recorded window that comes to the front with no input that correlates writes no `context_switch` and ends nothing.

**One field or two.** The selector holds the window's title, so the selector alone cannot tell. A field's place under the window's root is the path of control types from the root down to it, with no name ([Session Format: Entered text](../../../../technical/session-format.md#entered-text)). A closed list; the upper row that fits decides:

| What UI Automation says of the element typed into before, and what changed     | What the file holds                                                                                                                                                                           |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The same element                                                               | One field: the typing goes on                                                                                                                                                                 |
| Another element                                                                | Two fields: the typing ends                                                                                                                                                                   |
| No answer; another name or automation id reported by the element's provider    | Two fields, whatever their place: a value read at the other is not the `type` of the keys before it, which stay `key` actions                                                                 |
| No answer; the field's place under the window's root being known, and the same | One field: the typing goes on, whatever title the window or an element above the field shows                                                                                                  |
| No answer; that place being known, and another                                 | Two fields: a value read at the other place is not the `type` of the keys before it, which stay `key` actions                                                                                 |
| No answer; that place not being known                                          | Two fields where the top-level window's title changed, since the selector holds the title: a value read under the new title is not the `type` of the keys before it, which stay `key` actions |

The panel joins the masked typing of a sensitive field where its provider reports the same name and automation id at the same place, read from the `tree_path` locator, where a root title that itself holds the path separator leaves the fields apart.

---

## Dead keys

**DCP-17.** A dead key enters nothing by itself. A dead key is a key the keyboard layout of the foreground window says is one as pressed: with the modifiers and the Caps Lock state of the press where the key's name was read from the layout's table, so the name and the dead key agree, and otherwise with Shift or AltGr where held, Caps Lock playing no part. Asking the layout does not touch an accent pending in the application, and what a key is does not depend on how far the application has got with the keys before it. In a field DCP-9 marks, a dead key is a `key`, and so is the key pressed after it, save in a password field, where a key that enters text is the field's masked `type` (DCP-9). A dead key that names no element (DCP-16) is the masked `type` on no element (DCP-11). In any other field the file holds one of these, and no other; where two rows fit, the upper one decides:

| After the dead key                                                                                     | What the file holds                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A typing key that enters text                                                                          | The text, in the field's `type`, and no `key` for the dead key                                                                                                                                          |
| Shift, Ctrl or Alt                                                                                     | Nothing for the dead key at that press: the press after it decides. An Alt pressed alone is written all the same (DCP-13)                                                                               |
| The dead key again, where the program enters the bare accent and the field gained it (the count below) | The accent in the field's `type`, and no `key` for the dead key                                                                                                                                         |
| A key that is no typing key (Enter, Tab, an arrow)                                                     | The dead key as a `key`, behind the keys pressed before it that are still buffered, then that key as the `key` it was. What the program enters because of the two is no `type` (stated below the table) |
| Anything else, the end of the typing included                                                          | The dead key as a `key`, behind the keys pressed before it that are still buffered                                                                                                                      |

While the last key buffered in the field is a dead key, DCP-9's 500 ms writes nothing, and a value change that comes is the text of the keys before it.

**Behind a dead key and a key that is no typing key.** Where that key was pressed in the dead key's field with no other key buffered, the file is the same whether or not the program enters the bare accent with it. The two keys are what the person pressed, and what the program enters because of them is their effect (core CP-6). From that press until the text of a character key is taken, a closed list; where two rows fit, the upper one decides:

| A value change of that field                                                                                                                                                                                                                                                                                                             | What the file holds                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| With no key pressed since that key, where the field gained one run of text made only of the dead keys' accents and that key's own text (Tab's tab character, Enter's line break)                                                                                                                                                         | No `type`                                                                                                 |
| At a dead key pressed since, the only key buffered, where the field gained one run of text made only of those accents and its own (the program enters the accent that waited and the key's own)                                                                                                                                          | That dead key as a `key`, and no `type`. A dead key pressed after it is as in any field (the first table) |
| At a dead key pressed since and a character key pressed behind it, the only keys buffered, where the field gained that dead key's accent more often than the accents that waited account for, counted from before the first of the dead keys written (the program entered the accent that waited and the key's own before the character) | That dead key as a `key`, then the field's `type` with its whole value                                    |
| Any other: text taken out (Backspace behind the dead key), other text entered, the text of a key pressed later (a second Enter), an accent the layout does not name, two dead keys buffered together, or a field whose text before is not known                                                                                          | As anywhere: DCP-9 for a value change behind a key that enters no text, the first table for the dead keys |

Text typed there afterwards is the field's `type` as anywhere, holding the field's whole value. In a password field nothing of this applies: what is recorded there is as DCP-9 and DCP-11 state. Where the key was pressed in another field, or with another key buffered, all of them are written at once as keys, and a value change behind them is as DCP-9 states.

A `key` named `Dead` does not say which accent the key gives, on the desktop as in the extension (extension capture principles, ECP-14, states why).

**The bare accent.** The accent is the character the layout names for the dead key. The buffered dead keys with an accent are text as often as the value taken for the field holds that accent more than the field did before:

```text
dead keys with accent c that are text = c in the value taken − c in the field before the first buffered dead key
```

Where that number is above zero, that many of the buffered dead keys with that accent, counted from the first, are text. What the field held before is the value read at the press of the first buffered dead key, or else the value last taken for the field.

The count is made only while all three hold:

- the value was taken for the dead keys' own field;
- every buffered key is a dead key;
- what the field held before is known.

Otherwise the dead keys are written as keys beside the text. So are dead keys in a field read only after the program applied later keys: the value read then holds their accents already, so none counts as gained.

**The extension.** The extension writes the same (extension capture principles, ECP-14). It is told what text the browser enters and at which key; the desktop has no such event, so it counts the accent in the value and compares what the field gained.

**Where the layout is not known.** A key pressed with Shift or AltGr is then taken for an ordinary key, and one that is dead with them is written as a `key` after DCP-9's 500 ms; a departure (core CP-18). That holds in these four cases, a closed list:

- on a Windows before version 10.0.14393, which has no read that leaves the keyboard state as it is;
- for the first press of a key with that Shift and AltGr state while an accent is pending, where the layout's table could not be built yet (session format, Key names), in the recording or since the foreground window's layout last changed;
- where the foreground window has no thread to read a layout from;
- where that thread reports no layout.

---

## A value read after later keys

**DCP-18.** A field's value is the `type` only where no later key of its window had been dispatched when the value was read, or, for a value the field's UI Automation value-change event carried, when the desktop received that event: the program had then received no later key, so the value holds nothing a later key did. Two presses are no later key: one in another window, which cannot reach the field, and a Shift, Ctrl or Alt press, which changes no text. Nor is a value taken whose window is not among the last 16 typed into, since nothing then tells whether a later key came.

A value the event carried is taken in place of a read, on the field the keys were recorded on (DCP-16); a field whose event carries no value, such as Notepad's classic edit field (measured below), is read. The field watched for that value is the one the latest key typed or pasted into, described as no password field (DCP-11). The watch ends at any other key, at the end of the typing at a pointer press, a switch or a left-out window coming to the front (DCP-9), and when the recording stops. A value read in time for a key is not replaced by a value an event carried for that key afterwards.

| The typing                                                        | What the file holds                                                                                                      |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Every value was taken                                             | The one `type`, holding the last value                                                                                   |
| Some value changes behind the last value taken were read too late | The `type` holding the last value taken, then the field's keys buffered since it, as `key` actions, when the typing ends |
| No value was taken                                                | The keys alone                                                                                                           |

A value taken later in the same typing supersedes those keys and is the value of the same `type`. A value change in the middle of a typing that wrote no `type` (DCP-16) leaves the typing one `type`: a value taken after it is the value of the `type` whose value was taken before it, and with no value taken after it the file holds that `type`, then the keys typed since its value as `key` actions, when the typing ends. At a step commit or a stop the file holds the pending `type`, then every key buffered since it, each once.

For example, the person types `a`, `a` and Backspace, and the value of the second `a` is read after the Backspace was dispatched: the file holds `type` "a", then `key` `a` and `key` Backspace.

A value taken after the key that ended the typing is a `type` of its own, after that key (DCP-9): the file then holds two `type` actions for the one typing, the second holding the field's value as taken then. The table below shows it in Notepad after Enter and after Tab, and in two Chrome runs after Enter.

**The departure.** The extension writes the field's one `type` whatever its timing, so these `key` actions are a departure (core CP-19; [docent#762](https://github.com/Arsarneq/docent/issues/762) tracks its removal). Where it reads the value, the desktop does not read it at the earliest moment open to it (DCP-12, DCP-16), and a value the layer could have read earlier is a departure (core CP-19). A late value taken would make the same typing a `type` holding what a later key did, a value the person never had. A second `type` after the key that ended the typing, where that key changed nothing in the field, is a departure too: the extension writes the field's one `type` ahead of that key.

**When it shows.** Measured through the built app (a debug build; a release build is not measured), Notepad one run each and Chrome ten to fifteen runs a row, typing `the quick brown fox` with key presses sent by an input driver. A gap is the mean time in ms from one key-down to the next over the text's 19 keys; a trailing key's is from the `x`'s key-down. Not shown: one `type` holding every letter, ahead of any trailing key.

| The typing, gaps in ms                           | Notepad, on Windows 10 build 19045                                                                     | Chrome's single-line text input, standing in for an Electron program                                                                                                                                                                                                                                                                   |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Letters alone                                    | 152.8, 63.7, 35.6 and 19.5 apart: not shown                                                            | 62.2 to 80.3 apart, ten runs: not shown                                                                                                                                                                                                                                                                                                |
| Letters, then Enter                              | 67.6 apart, Enter 15 after: not shown; then Enter as a `key` and a second `type` adding the line break | 63.3 to 78.1 apart, Enter 16 to 44 after, fifteen runs: not shown in fourteen; shown in one: the `type` without the last letter, then that letter and Enter as `key` actions                                                                                                                                                           |
| Letters at the driver's smallest gap, then Enter | 18.3 apart, Enter 17 after: not shown; then the same two actions                                       | 16.1 to 18.6 apart, Enter 14 to 24 after, fifteen runs: not shown in thirteen; in one, the `type` without the last letter, then Enter as a `key`, then a second `type` holding every letter; in one, shown: the `type` without the last letter, then that letter and Enter as `key` actions, then a second `type` holding every letter |
| Letters at the driver's smallest gap, then Tab   | 19.4 apart, Tab 21 after: not shown; then Tab as a `key` and a second `type` adding the tab it inserts | 16.3 to 21.1 apart, Tab 15 to 21 after, ten runs: not shown in nine; shown in one: the `type` without the last letter, then that letter and Tab as `key` actions. The Tab leaves the field                                                                                                                                             |

**Where the event carries no value.** For a field whose UI Automation value-change event never carries the value, as in a classic Windows edit field (Notepad's), only code inside the program could have the value as of a change, and the capture layer runs none there (core CP-20): that value is a difference that comes from the platforms themselves (core CP-19). The interface that is missing is that value carried with the event, or any outside read of the value as of the change. Measured with the desktop's own UI Automation client on Windows 10 build 19045:

| Measured in                                                  | The UI Automation value-change event                                                                                                                                                                                                                                             |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Notepad                                                      | Came with no text every time, 2 to 7 ms after its WinEvent, one for one, so it gives no earlier moment to read. A read made at once is exact only while the program is not ahead of the reader: of twelve letters sent as one batch, the first read already showed ten or twelve |
| Chrome 158 and Edge 158, standing in for an Electron program | Carries the value as of the change                                                                                                                                                                                                                                               |

Not measured, for either table: an Electron program itself, a WebView2 host, a textarea or an editable page region (contenteditable) in a browser engine, other frameworks (WPF, WinUI, Qt), and Windows 11.

**What the issue tracks**, two things:

- reading the value at the earliest moment open to the desktop;
- for what then remains in a field whose event carries no value, closing it or having the recording say what is not known.

**Missing data.** Where in the field those `key` actions went is not recorded. The file holds no caret position, so it says which keys were pressed after the value, not the text they made (core CP-18).

**Open cases.** Exactly two cases stay open. Each is a held fact left unwritten, and nothing in the recording says it is not known: a departure (core CP-18, CP-19, CP-20), which the same issue tracks.

| The case                                                                                                                                                                                                                          | What the file lacks                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A value taken lacks what the last key before its value change did. The program raised that change for an earlier key and had not applied the last key when it answered the read or raised the event                               | That key is in neither the `type` nor a `key`, and only a value taken behind the key that ended the typing can hold it (DCP-9, docent#1055). Nothing the worker holds tells such a value from one that holds the key |
| A value change whose text no buffered key carries (an accepted suggestion, a composed character), whose event carried no value the desktop received before a later key was dispatched, is read only after that key was dispatched | The value is not taken, and its text is in no action. The value read then could hold what later keys did, which the person did not have                                                                              |

---

## What a `key` action carries

**DCP-19.** The [session format](../../../../technical/session-format.md#the-key-action)'s `key` row is the home of what a `key` action's `repeat`, `code`, input-method fields and `held_keys` state, on both platforms, and its [Key names](../../../../technical/session-format.md#key-names) section the home of how a key is named. This clause holds only what they do not: five rules of this platform's own.

- **Injected keys and punctuation keys are typing keys (DCP-9).** A keystroke injected as Unicode (`VK_PACKET`, the path of IME results, remote-desktop stacks, software keyboards and automation) is printable input whatever it carries. Since it is named by its character and buffered as a typing key, the same text is never recorded twice. A punctuation key is a typing key whether or not a character was read for its name.
- **A release the hook was never handed.** A key whose release the hook was never handed is a press again at its next key-down, not a repeat. The hook is handed key-downs and key-ups in an excluded window and outside an active capture too, so a key pressed there and still held counts as down for `repeat`.
- **Two keys with one virtual-key code.** Two keys that share a virtual-key code and differ in the hook's extended mark are two keys, as the browser tells them apart by their `code`: Enter and the numeric keypad's Enter, an arrow key and the keypad key that moves the same way with Num Lock off. Where one of such a pair is down when the hook is installed, the first of them to send a key-down is taken as the one held.
- **The order of the input-method asks.** The hook asks for the open status first and the conversion mode second, and does not send the second where the first got no answer or was refused. It asks the control that held the keyboard focus, and the foreground window where none was read. The open status written alone is a fact that was read being written (core CP-18).
- **When the panel settles `held_keys`.** The panel settles each action's `held_keys` once the step's actions are complete.

---

## Pointer gesture classification

**DCP-10.** A left press-move-release is classified at release, by where the button went down and by the movement between button-down and button-up: more than 5 px on either axis is a drag, 5 px or less is none.

| The press went to          | A drag records                                                                                                                                    | No drag records |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| A window the scope keeps   | A `drag_start`/`drop` pair: the `drag_start` in the window pressed in, its source described from the button-down point; the `drop` where released | A `click`       |
| A window outside the scope | A `drop` alone, with a null `source_element`                                                                                                      | Nothing         |
| No press seen (DCP-13)     | Nothing                                                                                                                                           | Nothing         |

A release the scope filters drop records nothing (DCP-13).

A middle-button press records a `click` (the format has no separate middle-click type); a right-button press records a `right_click`.

Each of these actions carries `modifiers`, the modifier keys held, and `held_keys`, the other keys that were down, as they stood at the input the action stands for. The [session format](../../../../technical/session-format.md#shared-both-platforms)'s rows for `click`, `right_click`, `drag_start` and `drop` hold which input that is, on both platforms. This clause adds one case: where no pointer position before the release passed the threshold, the drag started at the release itself, and the `drag_start` carries what was held then. On the extension the browser takes the gesture for a drag by a threshold of its own.

A left click whose press is the second press of a double-click is marked as
completing one. The test is the system's own: the press lands in the same
window as the press of the left click before it, within the system's
double-click time after that press and inside the system's double-click
rectangle around it. A press that completes a double-click starts no new pair,
and a right or middle press, a drag, a left release outside the scope, or a
left release in the scope after a press outside it, between two left clicks
breaks the pair. The mark changes no action: a double-click is recorded as its two
`click` actions
([docent#236](https://github.com/Arsarneq/docent/issues/236)). The file-dialog
proxy reads it (DCP-6, DCP-13). A middle-button press's `click` is marked as
the middle button's, and the proxy reads only left clicks.

---

## Sensitive-value redaction

**DCP-11.** The desktop masks sensitive values as [core CP-11](../../../../architecture/system/capture-principles.md#sensitive-values) rules. That clause holds which elements are masked and how, and the session format's [`redacted`](../../../../technical/session-format.md#element) field lists the signals the shared detection reads. This clause states what is this platform's own. Tokened-URL redaction is extension-only, since the desktop app has no captured URLs.

The native capture layer masks password fields directly from the UIA `IsPassword` property, read by the type of its answer. The property has exactly these three readings:

| The answer                                | Reads as                                                                                                 |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `VT_BOOL`, the property's documented type | itself                                                                                                   |
| Empty (`VT_EMPTY`), or the read failed    | no password                                                                                              |
| Any other type                            | a password, so a provider answering outside the documented type has its field masked rather than exposed |

A password field's own value-change event can carry a value: measured in Chrome 158, standing in for an Electron program, on Windows 10 build 19045, a password input's event carried a string at each of three letters typed (its content was not read). The value such an event carries is never taken (DCP-18). The event's own `IsPassword` answer is read by a rule of its own, in which only a `VT_BOOL` answer is an answer:

| The event's answer                                            | The value change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VT_BOOL` false                                               | Takes the value the event carried, where the field's description at the latest key also reads no password field (DCP-18)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `VT_BOOL` true                                                | Is a password field's, also where the field's description reads no password field: the masked `type` (DCP-9), on an element written as a password field's, with no text. So is each value change of the field the desktop handles after that event, until the field's watch ends (DCP-18 states when), and in every later watch of that field until the capture stops, its keys included where the typing ends before a value change arrives. The desktop knows the field again by its control's window handle or its UI Automation RuntimeId: a field watched once by the one and once by the other counts as two fields, a field it cannot watch is not marked, and a handle or RuntimeId the system gives again to another field masks that field too |
| None: the read failed, the answer is empty or of another type | Takes no value from the event: the field's value is read as without it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

An edit control (the system's edit control of class `Edit`, a Windows Forms text box, a rich edit control of a `RichEdit` class) that a program turns into a password field after it was described is a password field from the first keystroke into it after the change. The field's keys still waiting then for a value change, and the keystroke itself where it enters text, are the field's masked `type`; a key typed into it before the change that was already written stays as it was written, a key typed into a field that was no password field yet. Any field a program turns into a password field after it was described has its value never read once it answers that it is one, at a value change that no event carried and at a dead key alike. The first such value change that finds it one is the field's masked `type`, and a key typed into the field after it joins that `type`.

A key whose description reads as a password field, or one that types no text into the field, ends the field's watch (DCP-18), so no value an event carries after it is taken. The person types `abc` into a password field, and the file holds the field's masked `type`, and no action and no log holds `abc`.

Every other element the shared detection flags, read from its accessibility name or automation id, is masked at the **adapter chokepoint**, a `drop`'s dragged element as well as the element acted on, as core CP-11 states. The detection reads the name the provider reports, also where the recording withholds it ([Session Format: Entered text](../../../../technical/session-format.md#entered-text)).

No key name carries a character typed into a sensitive field, save the one case after the list. Exactly these four rules hold it:

- **Password field.** A keystroke that enters text into a password field is recorded as part of the field's masked `type`, never as a `key` (DCP-9).
- **Field the chokepoint finds sensitive.** A `key` action that enters text there (DCP-9's test for a password field, on the same closed list of key names) is stored as the field's masked `type`. When the step is committed it joins the field's masked `type` it sits beside; a field with an empty selector joins none.
- **No element.** A keystroke that names no element (DCP-16) and enters text, counted as in a password field (DCP-9), so a dead key is one, is recorded as a masked `type` on no element, never as a `key` carrying its character, since nothing shows its field was not a password field.
- **A field before an unreported focus move.** A keystroke that enters text and could have gone to a sensitive field typed into before a program moved the focus unreported (DCP-16) is stored as a masked `type` on the element it names, whatever that element is. A field that gave a sensitive name or id, or answered that it is a password field, at any point while a keystroke or a value change of it was described is masked.

The one case they leave open: a control of any other class (a text box of a class of its own built on the edit control among them), which a program turns into a password field after it was described, takes a key typed into it before its first value change that no event carried as a `key` naming its character (DCP-16's open case for a control a program changes in place).

Outside the fourth rule, the chokepoint leaves exactly these three a `key`:

- a key that enters no character, and a shortcut;
- a key whose element could not be described: the `Unknown` element with an empty selector, which has no field name and whose name is the window's title (none for a key attributed to no window, DCP-14);
- a key on a control that takes no typed text (DCP-9's list of control types), such as the Space that ticks a checkbox whose name holds "password".

What an element the chokepoint flags is stored without is stated by the `redacted` row of [Session Format: Element](../../../../technical/session-format.md#element); no locator candidate is masked in place ([LR-24](../../../../technical/locator-resolution.md)). The typed value lives in `value` and is masked as above.

---

## What an element description states

**DCP-15.** An accessibility-described element states how long after the input it was described and the language its provider reports. A coordinate-mode element carries no describe latency and states its language as null. These five rules hold:

- **Describe latency.** Every accessibility-described element carries `described_after_ms`, the measured gap between the input and the moment its description was captured: `0` for a click described on the hook, the real gap for a worker's describe, and for a keystroke recorded on an element described earlier (DCP-16) the gap to the moment it was recorded on that element. That gap can grow under queue backlog, and the number says so.
- **Locator match statistics.** They are measured on the worker at the moment the element is described, never inside the low-level input hook. A click element described on the hook carries candidate values only, with the `match_count` and `match_index` pair absent.
- **Names.** Which names an element description writes is stated in [Session Format: Entered text](../../../../technical/session-format.md#entered-text), for a click element described on the hook as for any other. The file-dialog rows of DCP-6 read the provider's names, withheld or not.
- **Coordinate mode.** A coordinate-mode element describes the container the point fell in, not a specific control. It is the window-level description DCP-3 states (the window or generic pane the point resolved to, its `name` that container's name) or, when nothing resolved or what resolved is outside the recording's scope, a description whose `name` is the text of the action's attributed window (DCP-14). Coordinate mode records where the user acted and in which window, not which element the accessibility layer resolved (core CP-18).
- **What coordinate mode leaves out.** Of the fields an accessibility-described desktop element can carry, a coordinate-mode element never carries exactly these: the locators, the provider facts (`position_in_set`, `size_of_set`, `level`, `framework_id`, and `language`, which it states as null) and the describe latency.

The language facts are read from Windows as it reports them ([Session Format: Shown text](../../../../technical/session-format.md#shown-text)). There are exactly these two, and the three rules after the table bound how a culture is read:

| Fact                  | Read from                                                                                                                                                                   | Null when                                 |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `language`            | The UIA Culture of the nearest element that reports one: the element, then each ancestor up to its top-level window. Written as the locale name Windows gives that culture. | No element on that path reports a culture |
| `preferred_languages` | The user's preferred UI languages as Windows lists them, read when the action is built.                                                                                     | Windows could not be read                 |

- An ancestor's culture is taken only when the walk that builds the tree path confirmed the window root, since until then nothing shows the ancestor is inside the window.
- A culture that names no language of its own counts as none: the user, system and custom defaults, which stand for the machine's setting, and the invariant locale.
- The culture is the provider's answer at the moment the element is described, and a provider can report an element's culture later than the rest of its description. So within one recording the same element can state null and then its language. Chromium content has been seen to describe one field three times within a tenth of a second, same path each time, with no culture the first time and `en` the next two.

---

## The element of a keystroke

**DCP-16.** A keystroke and a value change belong to the element that had focus when they happened. A worker describes them later, by which time focus can have moved on. Where nothing the worker reads says which element a keystroke went to, the action names no element (tag `Unknown`, empty selector, no locator candidates) instead of whatever has focus by then.

That the element is described after the press, and not at it, is a departure (core CP-19): the extension reads a key's element from the key's own event, and the platform lets the element be read at the press. The element is lost where the focus or the window has moved on before it is described and nothing described earlier names it (a known control, the element described for a keystroke before it, the element described at its focus change), and for a keystroke that enters text where only the last of these names it. Such an action does not say where its key went, and the sufficiency lint fails it for carrying no locator candidates ([docent#713](https://github.com/Arsarneq/docent/issues/713)).

Five terms hold below:

- **The person moves the focus** by pressing a mouse button, or a key that is no printable keystroke (DCP-9) other than these, and no other: Shift, Control, Caps Lock, Num Lock, Scroll Lock, and Alt pressed with Control (the Alt of AltGr).
- **A focus change** is the person moving the focus, or a focus or foreground change a program reports. A key that moves the focus does so after its own press: for that key a focus change took place since the press, and the person has not moved the focus since it.
- A keystroke's **control** is what holds the keyboard focus at the press, by the window system's own record, where it has a window handle of its own and holds nothing else that can take the focus (an edit field, not a browser's page). A key attributed to no window (DCP-14) has none.
- A control is **known** from a keystroke recorded on it, or from its description ahead of any key, until the person next moves the focus.
- A control has **closed** where its window is gone, and it has closed before it is described where its window is gone by the time the description is read to the end: what is read from a control after that describes nothing.

**Described ahead of any key.** The control that holds the keyboard focus when a capture starts, and when a window comes to the front, is described then, so that a first keystroke pressed after that description has come, and the read of its first value (DCP-18), are not recorded late for it (a key pressed before it has come: the last open case below). Nothing is written for it. Not described ahead, these three and no other:

- a control described earlier in the capture, which is known again only from its next keystroke recorded on it;
- a control of Docent's own process;
- a control whose window does not answer within 50 ms (a busy or hung program), so that a change into such a window does not hold up the keys typed after it.

**Described at its focus change.** When a program reports that an element of the foreground program took the focus, that element is described then. A keystroke that the second table below would leave with no element is recorded on it, outside the cases listed next. So a key that closes its own window (Escape in a dialog) and a key described after the person pressed on still name the element they went to. The second table's third row gives it also to a keystroke described after a program reported a focus change since its press (a Tab described after the focus arrived at the next field names the field it was pressed on). Nothing is written for the description. Where the report names a control with a window of its own that holds nothing else that can take the focus, the element is that control. For any other report (one that names a part of a window, or a window that holds other elements), and where the control gives no description, it is the focused element, read while the window is in front and no focus change took place since the report. Its `described_after_ms` is the gap from the press to the moment the keystroke was recorded on it; the description itself can have been made before the press.

In exactly these cases a keystroke takes no such element, and the second table's later rows decide:

- the keystroke enters text as DCP-11's No element counts it, a dead key included: where the later rows give it no element, it stays the masked `type` on no element (DCP-11), since the element was not read for the keystroke;
- the last focus change before the press was no such report: the person moved the focus, a window came to the front with no element reported, or a program that is not in front reported it;
- the element is in another top-level window than the keystroke's (a menu or a drop-down list in a window of its own);
- the element is of a window the scope filters leave out (DCP-5), Docent's own among them;
- the focused element is the desktop itself (as while a menu is open): it names no control and takes no key, so nothing is described for it;
- its window does not answer within 50 ms, the accessibility interfaces give no description of the element, or the element is a control that closed before it is described;
- the focused element was to be read, and the focus or the window in front changed before it was;
- the description had not come half a second after the first keystroke that needed it, or sixteen later such reports came before the keystroke was recorded (a program slow to answer, a burst of focus changes).

**A control that changed.** A field that became a password field is masked (DCP-11), and a control that came to hold other focusable elements is no control, from its first keystroke after one of these three, and no other, save the two ways DCP-11 states for a field that became a password field:

- the person moves the focus;
- a program reports a focus change that names a part of the control, which is any but one that names the control as a whole;
- its description ahead of any key.

A new title of the control's window is in its description from the first keystroke after the person moves the focus.

**A keystroke that has a control.** A closed list; the first row that fits decides:

| The keystroke                                                                                                                                                                                                                                               | Is recorded on                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Its control is known. When the keystroke is described its window is in front, no focus change took place since the press, and its control no longer holds the focus (a program moved the focus by itself)                                                   | What the next table gives                                                                                                                                                          |
| Its control is known, it was found changed when it was looked at again (A control that changed, above), and it closed before it is described again                                                                                                          | What the next table gives                                                                                                                                                          |
| Its control is known. The keystroke was pressed after a program reported a focus change that names a part of the control, or after the control's description ahead of any key, and the control closed before any keystroke pressed since then was described | The control, where the keystroke enters no text (Enter after a file name), since what the control had become cannot put a character on record. Otherwise what the next table gives |
| Its control is known, in any other case                                                                                                                                                                                                                     | The control, however late the keystroke is described, after its window closed as well                                                                                              |
| Its control is not known. When the keystroke is described the person has not moved the focus since the press, and the control has not closed before it is described and still holds the focus                                                               | The control. It has to hold the focus still, since the control read at a press can be the one the focus was leaving (Tab, then a character at once)                                |
| Its control is not known, in any other case                                                                                                                                                                                                                 | What the next table gives                                                                                                                                                          |

**A keystroke that has no control, or that the table above sends here.** A closed list; the first row that fits decides:

| The keystroke                                                                                                                                                                                                                                                                                                                | Is recorded on                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No focus change took place since the focused element was last described for a keystroke or a value change of its window, itself described before any focus change. When this keystroke is described its window is in front, still no focus change took place, and the platform does not say that element still has the focus | A keystroke that enters text, where the focused element is another field (DCP-9): where the platform cannot tell, no element; where it says another element has the focus, the focused element, the keystroke masked where a field before is a sensitive one (DCP-11). So for every keystroke that enters text pressed before that element was described. Otherwise the focused element |
| No focus change took place since such a description, in any other case                                                                                                                                                                                                                                                       | The element then described, however late this keystroke is described                                                                                                                                                                                                                                                                                                                    |
| A program reported a focus change since the press. The element of the keystroke's own focus change, the last before its press, was described by the time the keystroke is described, none of the cases listed there holds (Described at its focus change, above), and it is not the element that has the focus then          | The element described at that focus change                                                                                                                                                                                                                                                                                                                                              |
| When it is described its window is in front and gives a focused element, and the person has not moved the focus since the press                                                                                                                                                                                              | The focused element                                                                                                                                                                                                                                                                                                                                                                     |
| The element of its focus change was described, and none of the cases listed there holds (Described at its focus change, above)                                                                                                                                                                                               | The element described at that focus change                                                                                                                                                                                                                                                                                                                                              |
| Any other keystroke                                                                                                                                                                                                                                                                                                          | No element                                                                                                                                                                                                                                                                                                                                                                              |

**A value change** is the `type` of the element its keystrokes were recorded on (DCP-9; DCP-18 for which value is taken).

Where the second table gave the element of the window's last keystroke, a value change writes no `type` and supersedes no buffered key in exactly these four element cases:

- its window is no longer the foreground window, and DCP-18 takes no value its event carried;
- the window's last keystroke named no element;
- the window's last keystroke was recorded on the element described at its focus change (the table's third and fifth rows): the keys typed there stay `key` actions on that element;
- the focused element is not the element that keystroke was recorded on, and DCP-18 takes no value its event carried.

A `type` already pending stays pending (DCP-18). What such a value change would have recorded beyond the keys (a composed character) is not recorded. A value its event carried, where DCP-18 takes it, is the `type` of the element that keystroke was recorded on.

Where the first table recorded the window's last keystroke on its control, a value change is that control's `type` when the control reported it about itself, and the `type` holds the control's value, whatever has the focus by then. Exactly these three element rules go with it:

- A value change from anywhere else in the window (another control, an element inside the control, the control's scroll bar) is passed over.
- A control that is gone leaves the keystrokes as `key` actions on it, as DCP-9 holds for an element that has no value.
- The `type` of a control that was a password field at its last keystroke holds the mask (DCP-11).

Exactly these seven cases stay open. In each, a keystroke can be recorded on an element other than the one it went to, or late:

| When                                                                                                                                                                                                                       | What is recorded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A program moves the focus by itself and reports it late or not at all                                                                                                                                                      | A keystroke pressed before the report arrives, and described after a later focus change (the report, or the person moving the focus) or after its window was left, takes the element of the keystrokes before it. Where no keystroke before it gives one, the second table's third, fourth and fifth rows hold. A report by any program counts, so a move the program in front never reports has the same outcome once another program reports a focus change. The first keystroke after a focus change is recorded on the focused element of its window as the worker finds it. |
| The person moves the focus, and the next keystroke is described before the program has acted on it (Tab, a character, and a worker faster than the program)                                                                | The keystroke is recorded on the element that still had focus. Where that is a control not known, so are the keystrokes after it in that control, until the person moves the focus again.                                                                                                                                                                                                                                                                                                                                                                                        |
| A key moves the focus itself (Tab)                                                                                                                                                                                         | It is recorded on the element it was pressed in where its control is known, or where the second table gives it an element described earlier (the element of its own focus change among them, the third row). Otherwise it is recorded on the focused element as the worker finds it, which can be the element the key moved the focus to.                                                                                                                                                                                                                                        |
| A program changes what a control is without the person doing anything, and reports no focus change that names a part of the control (a field turned into a password field in place)                                        | The change is found out at the control's first value change that no event carried (DCP-11), or at the first keystroke after the person next moves the focus, whichever comes first; DCP-11 states how an edit control turned into a password field is found out sooner. Reading the control again for its keystrokes at every focus change a program reports would make them wait on the program, and a keystroke that waits while the person presses Enter finds its dialog gone.                                                                                               |
| A program moves the focus by itself after a key is pressed and before the program takes the key, and the keystroke is described before the move, or after the move was reported where the second table's third row holds   | The keystroke is recorded on the element that had the focus at its press (its control, the focused element, or the element described at its focus change), though the key went to the element the focus moved to.                                                                                                                                                                                                                                                                                                                                                                |
| A first keystroke goes to a control not described yet                                                                                                                                                                      | It and the keystrokes after it, up to the next step commit, are recorded as late as the program takes to answer, or not at all where it does not, their values by DCP-18. The commit is as DCP-12 states for a worker that does not answer. A first keystroke described only after the person moved the focus again, because it came behind such a description, names no element or, where it enters no text and the second table's fifth row holds, the element described at its focus change.                                                                                  |
| The window of a control answers within 50 ms, and its description ahead of any key comes late (2.9 s measured once for Notepad's text field, [docent#826](https://github.com/Arsarneq/docent/issues/826)) or does not come | Where it comes late, every keystroke pressed before it came is recorded after it, its value by DCP-18. Where it does not come: every keystroke and value change after it, in any window, up to the next step commit, is recorded late or not at all: a value read late leaves its keys as keys (DCP-18). The commit and what follows it are as DCP-12 states for a worker that does not answer.                                                                                                                                                                                  |

---

## Worker delivery guarantees

**DCP-12.** Every completed action a worker holds survives any commit or stop: it is in the file once, whatever happens to the worker. That is the completeness invariant of DCP-2 in its strongest form. A worker holds three things, a closed list:

- the scroll being accumulated (core CP-16);
- the `type` of the field being typed into (DCP-9);
- the buffered keys (DCP-9).

| What happens                                                                                  | What the file holds                                             |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| The person commits a step, or stops                                                           | Every action held at that moment, in that step, once            |
| A worker does not answer at a commit or a stop (wedged in an unresponsive accessibility call) | The same, and the barrier's report counts the worker (DCP-2)    |
| The barrier cannot complete in order (DCP-2's fallback drain)                                 | The same, in the order DCP-2 states for it                      |
| A worker dies                                                                                 | The same: what it held is written, and a replacement takes over |

What is lost is input that never became a held action, in exactly these four cases:

- an event inside a hook callback that never returned, which was never dispatched;
- the events dispatched to a worker that then dies, or hangs and never returns, and the one action such a worker was building. Only the event whose send found the worker dead is sent again, to its replacement;
- the one event whose processing panics on a healthy worker. It is dropped by design and never retried, and the worker lives on;
- an event no worker can take after every worker was replaced, which is reported on stderr.

One worker at a time, the typing worker, takes every keyboard, value-change and wheel event, in the order dispatched, and so holds the scroll still settling that a press ends (core CP-16). Another worker takes over in two cases only:

- The typing worker died. Its replacement starts with none of the state its predecessor compared with, so what a clause compares with the last thing written starts anew (the repeated value in DCP-13).
- The typing worker did not answer a commit's flush barrier in time. Where another worker did answer, typing after that commit does not wait behind the wedged accessibility call. What was dispatched to the first worker before stays with it: lost if it never returns (the second of the four losses above), and processed there if it does, where a keystroke whose value change was dispatched after the hand-over is written as a `key` beside the `type`.

---

## Exceptions Within the Surface

**DCP-13.** This platform's exceptions within the surface (core [CP-15](../../../../architecture/system/capture-principles.md#capture-surface)):

**The keyboard.**

- A press of Shift, Ctrl or Alt is not written, as [the `key` action](../../../../technical/session-format.md#the-key-action) states, but for an Alt pressed alone, which the first row of that table states: it is a `key` `Alt` on the element that had the focus at the press (where the input method is read as on, its entry below holds for it as for every key). A press of Win is recorded, as `Meta` (the same holds for it).
- A key the system takes before the hooks are handed it is not written. Win+D (show desktop), Win+L (lock screen) and Ctrl+Shift+Esc (Task Manager) are three such keys; Windows decides the set, and the three do not close it.
- A key press whose keyboard layout could not be asked is written with `key`
  `Unidentified` where the key has no name of its own (a letter, a digit, a
  punctuation key), where the extension writes the character; a departure
  (core CP-19; [docent#829](https://github.com/Arsarneq/docent/issues/829)). The
  [session format](../../../../technical/session-format.md#key-names) lists
  the cases under Key names. The key is named from nothing else, since a
  name taken from its key code would guess the character and its case.
- The key pressed behind a dead key in the same thread of a program is named
  by what Windows' own translation of the keys makes of the two
  ([session format](../../../../technical/session-format.md#key-names), Key
  names), where the extension writes what the browser entered. The two differ
  in these cases; each is a departure (core CP-19; [docent#829](https://github.com/Arsarneq/docent/issues/829)):
  - a program that does not use Windows' translation (it enters the two
    apart, or composes by a rule of its own): the `key` states a character
    the program did not enter;
  - where the desktop does not know which accent waits, the next key that
    gives something in each thread is `Unidentified` where a dead key of the
    layout would rename it. That is so:
    - in each thread from the start of the recording: a program can hold an
      accent from before it. The cost is carried by every recording on a
      layout with dead keys: on the Danish layout the first key that gives
      something in each thread is `Unidentified` where it is a vowel, a
      space or another key an accent takes, and a dead key pressed first
      leaves the key behind it `Unidentified`. Not touched: a layout with no dead key, text typed
      into a field (written as `type`), a letter key pressed with Ctrl, and
      every key no dead key of the layout makes anything with. A key pressed
      with Alt is touched like the key alone, since Windows lets an accent
      take it;
    - after a key that went down while its layout could not be asked (its entry
      says what is written): in its own thread, and in each thread where the next
      key goes to another thread, as behind a dead key;
    - after a key-down the typing worker lost (its processing failed), and
      for a worker that takes the typing over from one that stopped
      answering or ended;
    - where the keys change thread behind a dead key (the session format
      states for which keys). Measured on a Windows PC: Notepad used an
      accent begun in another program's window, and Calculator neither used
      one nor handed its own on;
    - after a key the system can act on itself, pressed behind an accent
      (a key with the Windows key held, Ctrl with Escape, Alt with Tab or
      Escape): the system takes it or hands it to the program, the desktop
      cannot tell which, and that key is `Unidentified` too where the accent
      would rename it;
  - a layout whose list could not be read (among them a layout file not in the x64
    form, as on Windows on ARM, one over 8 MiB, or one in another form than the one read):
    the key behind a dead key is `Unidentified`, and where the desktop does
    not know which accent waits so is every key that gives a character,
    until a key that gives something that is no character (Enter, Tab) was
    pressed in the thread;
  - a key named among the `held_keys` of a pointer action before its own
    key-down was named: the action waits for the names of its held keys for
    at most 5 s in all, and names a key `Unidentified` where none came.

  Windows' own translation of the keys, asked on six layouts (Danish,
  German, French, Spanish, Czech and United States-International), showed
  that Ctrl with a letter key leaves the accent waiting; the rule takes that
  for every layout. Two things were read from how Windows behaves and not
  measured against a browser: a keystroke injected as Unicode (`VK_PACKET`)
  leaves a waiting accent as it is (the layout's translation does when asked
  about that key code; what a program's message loop does with the
  character was not measured), and a key whose character makes another
  accent with the waiting one keeps its own name.

- A press of the key with virtual-key code `0xE1` (`VK_OEM_AX`) is written
  as any typing key is: a `key` named from the keyboard layout, or part of
  its field's `type`, and it is named among the held keys. The extension
  writes nothing for the press where the browser names the key `AltGraph`,
  which is what the browser's published source does on Windows; that side
  was read from the source and not measured. A departure (core CP-19;
  [docent#829](https://github.com/Arsarneq/docent/issues/829)).
- A left Ctrl held with AltGr when capture starts is not written until the left Ctrl is next pressed or let go, or AltGr is let go or next pressed: an action before that is written `ctrl` false, `alt_graph` true (on a layout whose AltGr could not be read, as its entry states). Windows holds a left Ctrl down for AltGr itself, and nothing at the start of capture says whether the person holds one too. A departure (core CP-18; [docent#865](https://github.com/Arsarneq/docent/issues/865)).
- On a layout where the desktop could not read from the layout file whether the right Alt key is AltGr (a file not found, or in another form than the one read, among them), AltGr is known only from the Ctrl that Windows sends in front of it. AltGr already held when capture starts, and AltGr pressed with a left Ctrl already held, before which Windows sends none, are written `ctrl` true, `alt` true, `alt_graph` false, as Ctrl and Alt held together are. A departure (core CP-18; [docent#866](https://github.com/Arsarneq/docent/issues/866)).
- A key pressed where the input method was read as on (`input_method_open` true) is written as a `key` named `Unidentified`: every key, the letters of a romanized reading, Space, Enter, Escape, an arrow, Backspace and the shortcuts among them. Its `code` names the physical key where the press has one. Which presses are text in a password field (DCP-9) is decided by the name the key has without this entry. A typing key for which the field reports a value change is in the field's `type` instead, as where a field reports the composing text as its value. The composed text is the field's `type` when it is confirmed, by a key or by the commit the input method makes when the person clicks or moves away with the composition pending (DCP-9, text an input method commits). A composition given up leaves its keys, and no `type` where the field reported no value for it.

  What is not read is whether the input method took a key or the program got it. The keyboard hook is handed each key ahead of the input method, and nothing readable from outside the program says it for every key. Measured with the Japanese Microsoft IME:

  | Program                     | From outside, while composing                                                                                                          | From outside, at the Enter that confirms                                                           | In the program's own messages                                                     |
  | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
  | Notepad, Windows 11         | No input-method accessibility event, no text-edit pattern; layout, open status and conversion mode as before the keys                  | Not measured                                                                                       | Not measured                                                                      |
  | WebView2 field, Windows 11  | The same                                                                                                                               | Not measured                                                                                       | Not measured                                                                      |
  | Notepad, Windows 10         | No event and no change of value                                                                                                        | A plain Enter at the hook, then the value changes to the composed text                             | Each key the input method took arrives under the number Windows gives a taken key |
  | Edge and Chrome, Windows 10 | The value changes with each letter and stays as it was at the Space that converts; a text-edit event marks each of them as composition | A plain Enter at the hook, no text-edit event, and a value change that carries the value as it was | No key-down arrives for a key the input method took, only its key-up              |

  Measured on Windows Server 2022 with Notepad: a composition left pending is committed when the person clicks into another window; after the press the field's value changes to the composed text, with no key behind it.

  The Escape that gives a composition up is marked in neither browser by a text-edit event; the value loses the composing text. So in a browser field the keys that change the composing text can be told from outside, and the keys that end it cannot: neither the confirming Enter nor the Escape is marked, and naming a key from what the field reports after it is a conclusion drawn, not a fact read.

  The program itself is told, of every key, though not in the same way in each program. Only code inside the program reads its messages, and the desktop runs none there (core CP-20): that is the reason behind this entry.

  Where the read of the input method gave no state (the session-format document lists where), the key keeps its name, and an input method that was on there can have taken it.

  The extension, which the browser tells, writes no typing key of a composition as a `key`, its text being in the `type`, and names the keys the input method leaves to the page (ECP-12); the differences come from the platforms themselves (core CP-19). That it writes none of the keys of a composition that enter no text is the extension's departure (ECP-12).

**Typing, and the value of a field.**

- A value change that repeats the value last written for the field typed into last is written in one case: a value the person types is written each time it is typed, also where it equals the one written before (the same text typed over itself, a value undone and typed again).

  Two cases are not written, a closed list. The first follows core CP-6 and CP-21; the second is a difference that comes from the platform (core CP-19):

  | Case                                                                                                                                  | Missing from the platform                                                                                                                                                                                                   | Measured                                                                                                                                                                                                      |
  | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Any other such repeat (a program that reports one change twice, or the same text set again with no typing key before it)              | Nothing. No action of the person's is behind the change but what the file already holds (a click on a menu item, which is written; the entry on a paste chosen with the mouse): the change is an effect (core CP-6, CP-21). | In Notepad (a classic Windows edit field), the same text pasted over itself by a paste key gave two value-change events that carry no text and name no cause; the field read at each held the unchanged text. |
  | A password field's change to text of the same length, with no typing key, after the first value written for the field typed into last | The field's text read from outside. It reads as one bullet per character, so a change to text of the same length reads as no change.                                                                                        | In the stand-in's single-line password field, `xyz` typed over `abc` gave value-change events ending on the same three bullets.                                                                               |

  Listened for: the WinEvent value change the desktop listens to (DCP-7) and the UI Automation value-change event; in the Chromium-engine program also the UI Automation text-changed, text-edit and text-selection events and every WinEvent of its process. Measured from outside, with a program that creates the same UI Automation client the desktop does, on Windows 10 build 19045, in Notepad and in Chrome 158 and Edge 158 standing in for an Electron program. Not measured, for any case: an Electron program itself, a multi-line field or an editable page region, a drop, Windows 11, other frameworks (WPF, WinUI, Qt), and a password field other than the stand-in's single-line one.

- A key pressed while its program has a menu open (Alt+E, then P, to paste in Notepad's Edit menu) is its `key`, and the field's change behind it is the menu command's effect: it is no `type` and marks the field (DCP-9). In a password field a key that enters text is the masked `type` all the same. Where the system does not report the menu open at the key, the key would be taken for a typing key in the field, and the field's change for that key's `type`, which would then hold the pasted text (core CP-2, CP-21): a limit that comes from the platform where it holds (core CP-19), the key and the change being all the desktop is told; not measured. Measured, through the built app in Notepad on Windows 10 build 19045: the P press is handed to the field's control. Measured from outside, reading what the desktop reads at a key: Notepad reports its menu open at that P press, from its menu bar (Alt+E, then P) and from its text area's context menu (Shift+F10, then P), on Windows 10 build 19045 with Notepad 10.0.19041 and on Windows Server 2022 build 20348. Chrome's own context menu reports no menu open at the P that picks its Paste item, while the paste goes through (Chrome 159 on Windows Server 2022), so in Chrome the limit holds where that key is taken for a typing key; what the file holds for it is not measured through the built app. Not measured: Notepad on Windows 11, and other programs.
- A paste chosen from a menu with the mouse writes the clicks and no `type`, with or without a key pressed in its window in the second before it, also where the field's text changed. The extension writes a `paste` action for a paste chosen in the browser's own menu, standing in for the click the browser does not deliver ([ECP-12](../../extension/capture-principles.md#exceptions-within-the-surface)): a difference that comes from the platform (core CP-19). The field's change marks the field (DCP-9). Where it comes from a control that is neither the last key's nor the one that holds the keyboard focus, the field would hold no mark, and typing in it later would be its `type`, which would then hold the pasted text (core CP-2, CP-21): a limit that comes from the platform where it holds (core CP-19), nothing naming the field the change belongs to. Measured from outside: Notepad reports a paste's change from the edit control that holds the keyboard focus, for a Paste picked from its menus by keys and with the mouse (Windows 10 build 19045, Windows Server 2022 build 20348); Chrome reports it from its page's window while the control holding the keyboard focus is another, for a Paste picked from its context menu with P (Chrome 159 on Windows Server 2022), so in Chrome the limit holds. Not measured: a Paste picked with the mouse in Chrome, and other programs. In Chrome's context menu a key pressed while the menu is open goes to the menu, not to the field: the file holds the clicks, the key as a `key` on a menu item, and no `type` (measured with End). Measured through the built app, before the field's change marked the field: on Windows 10 build 19045, from Edit in Notepad's menu bar, over the same text and over other text; in a later run whose Windows build and program versions were not read, from the context menu of Notepad's text area and of a text and a password input in Chrome standing in for an Electron program, the Chrome inputs also with End pressed about 95 ms before the click on Paste. Not measured on a machine: a mouse paste after a key in the field's own window, and the mark a mouse paste leaves.
- A value a program sets in a field, with no key pressed in the field's window in the second before it (DCP-7), is not written, whichever program set it (the field's own, or another that fills fields in for the person): it is an effect of what the person did, not an action of theirs (core CP-6). A program that fills a field by sending keys is typing (DCP-19). Where the person did it in a program the recording covers, the file holds that action. Where they did it in a program the scope filters leave out (DCP-5), the file holds neither the action nor the value; a recording that covers every program acted in is the person's to arrange. The change marks a field as DCP-9 states, which need not be the field set; a value set in a field of another window marks nothing. The extension writes a `type` for an autofill, standing in for the person's pick in the browser's own interface, and marks no field for a value a page sets ([ECP-12](../../extension/capture-principles.md#exceptions-within-the-surface)): differences that come from the platform (core CP-19).
- Typing in an unmarked field is its `type`, holding the field's value, also where the value holds text that a paste or a drop brought in while the recording was paused, while it was off or before it began. A limit (core CP-21): the desktop observes nothing while the recording is paused, so a paste made during a pause is not seen and marks no field. The extension marks a field at a paste or a drop made while the recording is paused ([ECP-12](../../extension/capture-principles.md#exceptions-within-the-surface)): a difference that comes from the platform (core CP-19).
- A password field's change to text of another length, with no typing key behind it, after the first value written for the field typed into last, is not written. It is the effect of what the person did, which the file holds as its own action (a paste key's `key`, the clicks of a paste chosen from a menu), or a program's own change (core CP-6, CP-21). The file lacks nothing by it, since the field's value reads as the same mask at every length.
- Departures [DCP-18](#a-value-read-after-later-keys) states: keys typed into a field whose value was not taken are `key` actions, and where they went in the field is missing; a second `type` can stand after an ending key that left the field as it was; and a key, or text no key carries, that a value read leaves in no action is not written (its two open cases).
- A value change on an element the accessibility layer cannot describe is not written. The keys typed for it that enter text are a masked `type` on no element ([DCP-11](#sensitive-value-redaction), No element), and the others are `key` actions that name no element (DCP-16). A departure (core CP-18; [docent#856](https://github.com/Arsarneq/docent/issues/856)).

**Clicks, drags, selections and the focus.**

- A click whose element the pre-capture did not describe (DCP-1; a left, right or middle press, or either click of a double-click) is described after it has taken effect, from the element then at the click's point: a different element, or none, where the click changed what is there (a dialog's Save, OK or Open button that closes the dialog, a menu item that closes its menu). Where another top-level window holds the point by then (the window clicked closed or moved away), nothing there is described: the click is written in coordinate mode, in the window clicked, named by that window's title as read at the click. A click gets no element in three cases, a closed list: no answer came within [the budget](capture-pipeline.md#pre-capture-at-a-click) (the clicked application is slow to answer, or earlier clicks are still being described, for example); the answer described nothing; no pre-capture was running, which start reports. Two things follow for the file-dialog proxy (DCP-6):
  - a left click on a file dialog's Save or Open button described so, or whose dialog the pre-capture did not read at the release within the budget, has the dialog read after the release; where the release closed it, no `file_dialog` is written;
  - a double-click on a file in its item view records none when the dialog has closed before its first click is described.

  The extension records the element the click event names as its target, whatever the page does after the click. A departure (core CP-18, CP-19; [docent#745](https://github.com/Arsarneq/docent/issues/745)).

- A left button pressed before capture started and released after it writes nothing (DCP-10): the low-level mouse hook is handed no press made before it was set, and nothing read when capture starts says where the button went down, so the release cannot be told a click from a drop. The extension writes the `click` the browser hands it at such a release, or the `drop` of a drag begun before recording that ends on a drop target; the two platforms differ there by what each is given (core CP-19).
- A drag that starts inside the captured scope and is released outside it writes nothing: a release outside the scope is filtered (DCP-10). A departure (core CP-18; [docent#859](https://github.com/Arsarneq/docent/issues/859)).
- An extra mouse button press (the back and forward buttons) is not written, the format having no action type for it; the extension writes none either (ECP-12).
- A selection the application changes within 1000 ms (`SELECTION_CORRELATION_MS` in `src/capture/timing.rs`) of an input, in the control the focus is in, is recorded as a `select`: UI Automation carries no per-event trust flag, so a correlated application-fired selection cannot be told from the user's (the inverse of the limit the entry on assistive technologies states). One the application makes in another list, combo box, tree or data grid (a list refilled for the choice made in another) is not recorded.
- No `focus` is written for a focus change, whatever moved the focus (core CP-21). None stands in (core CP-7) for an input the desktop was not given, an assistive technology that moves the focus, for example: a focus change with no low-level input behind it reads the same as one the program made itself, the limit of input correlation the entry on assistive technologies states.

**Scrolling.**

- A scroll follows [core CP-16](../../../../architecture/system/capture-principles.md#capture-surface). The quantity here is the sum of the native wheel deltas the input layer feeds (120 per detent), and the floor is 200 (`SCROLL_MIN_DISTANCE_PX` in `src/capture/timing.rs`).
- A scroll that settles with no later input is read through UI Automation (core CP-20). Its `element` is the element under its last wheel event where that scrolls on at least one axis, otherwise the nearest ancestor of it that does. It is found and described in UI Automation's Raw view, which holds containers the Control view leaves out (a scroll box of a web page in Chromium is one) and in which its locators are resolved ([locator resolution](../../../../technical/locator-resolution.md), desktop). Its `scroll_top` and `scroll_left` are that container's position in percent, as the [session format](../../../../technical/session-format.md#action-types) states it: UI Automation gives a container's position as a percent of its range (`ScrollPattern`), the interface that was tried, and none in pixels, the extension's quantity (core CP-19, a fact no interface gives). Where the container read is at the end of its range and the wheel moved one around it, the inner one is named. A scroll ended by a press or written before it settled is not read, as its container can still be moving, nor is one whose read fails or finds no such container: its `element` is null and both positions are 0. For a scroll ended by a press the container could be named, but the format has no value for a position not read beside a named container: a departure (core CP-18; [docent#208](https://github.com/Arsarneq/docent/issues/208)).

**File dialogs.**

- A file dialog confirmed from the keyboard (Enter on the filename field) produces no `file_dialog`: one is written only at a left click of the dialog's Save/Open button and at a left double-click on a file in its item view (DCP-6), and a middle press on either confirms nothing (DCP-10). The extension records its `file_upload` whatever confirmed the chooser. A departure (core CP-19; [docent#710](https://github.com/Arsarneq/docent/issues/710)).
- A file dialog whose confirm button is named other than "Save" or "Open", or whose window title names no dialog type (the `file_dialog` row of the [session format](../../../../technical/session-format.md#desktop-windows-only)), produces no `file_dialog`: both tests are English-only, so a localized dialog records none. The title test applies to the double-click as well, the button-name test to the button only. A departure (core CP-19; [docent#710](https://github.com/Arsarneq/docent/issues/710)).
- A file confirmed by a double-click in a file dialog's item view is written as a `file_dialog` beside the second click only where the first click landed on a list item and, after it, the dialog's File name equals the item's name, which selecting a file puts there: the second press closes the dialog, so the dialog is read at the first. So, for example:
  - A double-click on a folder, whose selection leaves the File name as it was, navigates the dialog and records none, save in the next case.
  - Where the File name already held that folder's name (typed there earlier, for example), a `file_dialog` naming the folder is written though the dialog navigated. A departure (core CP-18; [docent#855](https://github.com/Arsarneq/docent/issues/855)).
  - None is recorded when the read fails as the dialog closes, or finds the File name not yet filled.
- A left click on a file dialog's Save or Open button whose dialog was read at the release writes the `file_dialog` the dialog showed then, also where the dialog stays open after it: a folder's path in File name, which the dialog opens, and a question about replacing a file, answered No, are two such cases. A departure (core CP-18; [docent#855](https://github.com/Arsarneq/docent/issues/855)).
- A `file_dialog`'s `file_path` is the File name text as the dialog shows it, joined to the dialog's folder, or alone where no folder was read, rather than a file on disk (the `file_dialog` row of the [session format](../../../../technical/session-format.md#desktop-windows-only) states the field). The dialog's folder is the path its address bar shows, or, where the bar names a known folder such as the Desktop by its display name, that folder's path, or a folder below it by the names the bar shows where that is a folder on disk, where the known folders on disk with that name share one path; a known folder moved after the list of known folders was read is not followed. For any other folder shown with no path (a library, This PC), none is read. A departure (core CP-18; [docent#855](https://github.com/Arsarneq/docent/issues/855)). The shell hides a file's extension in that text for known file types where the system hides extensions, and for some types, such as shortcuts, whatever the setting. What `file_path` holds, a closed list:
  - For an Open dialog, `file_path` names the file the text names when exactly one file is either of these two: among the files in the dialog's folder named as the text followed by an extension, the one whose name as the shell displays it is the text (case aside); or the text's own path, where that is a file. The lookup is made when the click is processed and lists at most 64 of the folder's entries.
  - For an Open dialog in every other case, the text as shown is recorded: where the text names no file or several, where more than 64 entries are listed, and where the path is not a full one (no folder was read, or the text is relative).
  - The text as shown is recorded for every Save and Save As too. Their text names the file to be written, which need not exist yet and need not be a file already displayed under the same text (report.pdf, displayed as "report" where extensions are hidden, while a report is saved as a .docx). So the extension the dialog adds for the chosen file type is not recorded.
- A file chosen in a picker the application draws itself rather than the system's common file dialog produces no `file_dialog`.

**Windows.** The file can hold less than what the person did when they open or close a window, or bring one in front. Each row but the last is a departure (core CP-18; [docent#857](https://github.com/Arsarneq/docent/issues/857)):

| The window, or its change                                                                                                                                                                                                                                                                                                                                  | What the file holds                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| A window the recording did not see open (open before the recording started, the target window itself, introduced by a `context_switch`, among them)                                                                                                                                                                                                        | No `context_close`, however it is closed                                                                                       |
| A window its program hides rather than destroys                                                                                                                                                                                                                                                                                                            | No `context_close`                                                                                                             |
| An owned popup window (a dialog such as Find, for example)                                                                                                                                                                                                                                                                                                 | No `context_open` at its creation, and no `context_close`, however it is closed                                                |
| An owned top-level window without the popup style                                                                                                                                                                                                                                                                                                          | A `context_open`, where DCP-7's create test passes, and no `context_close`: an owned window does not pass DCP-7's destroy test |
| A window whose title is empty when it closes                                                                                                                                                                                                                                                                                                               | A `context_open`, where DCP-7's create test passes, and no `context_close`: the destroy test requires a title                  |
| A window its program created with no input in the `WINDOW_LIFECYCLE_CORRELATION_MS` before its creation (before the recording started, for example) and shows later in response to an input                                                                                                                                                                | No `context_open`: DCP-7's show test passes only for a window whose creation passed its create test                            |
| An activation, opening or close that follows its causing input by more than its correlation window, 100 ms for an activation (`FOREGROUND_CORRELATION_MS`) and 200 ms for an opening or a close (`WINDOW_LIFECYCLE_CORRELATION_MS`): an Alt+Tab whose Alt is released late, a slow-starting application, a window closed late after its click, for example | The `key` or `click`, and no `context_switch`, `context_open` or `context_close`: the change is classified as programmatic     |
| An activation, opening or close whose causing input fell outside the scope filters (a taskbar or Start-menu switch into a selected target, for example)                                                                                                                                                                                                    | No `context_switch`, `context_open` or `context_close`: the change is classified as programmatic                               |

How a window whose opening the file does not hold is introduced, DCP-20 states. Measured on Windows Server 2022 build 20348: a window created hidden before the recording started, then shown and brought in front just after a click in another window, gives the click, a `context_switch` into it, and no `context_open`.

Where the input behind a close the file does not hold went to the window it closed, the activation the system then gives a window the recording introduced writes nothing either (DCP-7's cascades). So the file holds no change of context for that close, and the next action carries its own window's `context_id`.

**What another program does or draws.**

- An action an assistive technology makes by calling UI Automation patterns directly (voice control, a screen reader invoking `SelectionItem.Select`) is not written: it comes with no low-level input, so its effects are classified as programmatic. A known limit of input correlation, the same for every correlated event class.
- Typing and selection in the web content of a WebView2-based application other than Docent: no `type` or `select` is written in any filter setting, since the content windows belong to the webview runtime's process and not to the host's (DCP-14). The key presses, attributed to the host's foreground window, are written as `key` actions one by one, with no `type`. A departure (core CP-18; [docent#858](https://github.com/Arsarneq/docent/issues/858)).
- Clicks, wheel and drags over that web content are not written while the self-capture exclusion is on (its default, DCP-5) or the application is the selected target: the content window under the pointer belongs to the webview runtime's process, though the content lies within the default or the selected scope. A departure (core CP-18; [docent#858](https://github.com/Arsarneq/docent/issues/858)).
