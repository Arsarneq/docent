# Capture Principles

The core rules for how Docent captures user interactions. Applies to both
the Chrome extension and the desktop application. This document governs what
may enter a recording; its companion,
[Replay Sufficiency](../../requirements/replay-sufficiency.md), governs what the recording must
be sufficient for.

Each rule carries a stable identifier (**CP-n**). [Reading a clause](../../guides/docs-governance.md#reading-a-clause) says how a rule binds, with or without a key word such as MUST, how far its clause runs, what the identifier promises, and where to see how the rule is verified.

The two platforms divide the work between them. The extension is for what a
person does in the browser, and the desktop application for what they do in
programs outside it. The desktop application records a browser as it records
any other program, but that is not its task.

Platform-specific details:

- [Extension](../../architecture/application/extension/capture-principles.md)
- [Desktop](../../architecture/application/desktop/windows/capture-principles.md)

---

## Core Rule

**CP-1.** Capture what the user did — not what the code did.

**CP-2.** The core rule is an inclusion filter on the action stream: CP-5's
definition decides what enters it, and two kinds of observed effect enter in a
defined role — a proxy standing in for a user action (CP-7) and
the entries of a context's establishment (CP-17). Any other effect, any other
code-driven event, and guessed intent MUST NOT enter it; CP-6's named kinds
illustrate what it keeps out,
save the establishment entries of a context code opens (CP-17).

**CP-3.** A small amount of observed context MAY be recorded _alongside_ the
actions to describe them faithfully — ambient facts such as the window
rectangle.

**CP-4.** Recorded context MUST be kept distinct from the actions themselves;
it MUST NOT be invented and MUST NOT be treated as something the user did.
Distinct means distinct in meaning, not merely in placement — a field kept
outside the actions that functions as an action entry violates this rule.

---

## Recorded Facts

**CP-18.** A recording carries the facts the capture layer observed, as it observed them. For every field the format has, the layer writes the fact it holds and makes no choice on behalf of whoever reads the recording or of the user whose work it records: it does not prune, rank or prefer among the facts it holds, save as the admission test below admits. Where a kind of fact has an unbounded solution space — a CSS selector, an accessibility tree path — one candidate is unavoidable; the layer then records the technically most stable candidate within that type, and the field's documentation discloses the selection.

The field's documentation is the field's row in the session-format document, or the platform capture document that states a bound of its own.

The admission test: a fact the layer observed about an action it records, for which the format has a field, MUST be written, save in exactly these classes:

- a fact a scope clause of this document leaves outside the recording. The scope clauses are these four groups:
  - what a user action is and is not: CP-5, CP-6, the scroll floor of CP-16, and each platform's surface enumeration with its exceptions under CP-14 and CP-15, less an exception the list marks as a departure;
  - what a proxy stands in for and records, at most one and never its cascades: CP-7 through CP-10;
  - which contexts take an establishment entry: CP-17;
  - the ambient context the format records: CP-3;
- a fact a masking clause masks, a marker keeping its place (CP-11, CP-12);
- a fact a limit the field's documentation discloses trims;
- one slot filled from several observed candidates by a rule the field's documentation discloses, where the format has no field for the unchosen candidates;
- a field set a platform's capture document conditions on a capture mode.

The classes are closed: a held fact left unwritten outside them is a defect.

---

## One Recording Across Platforms

**CP-19.** The same input is recorded the same way on every platform: the same action type, the same fields, the same values.

A key press that activates a control is a `key` on both platforms, and text typed into a field is that field's `type` on both.

The desktop departs from the second half where it read the field's value after later keys were pressed, as DCP-18 states ([docent#762](https://github.com/Arsarneq/docent/issues/762)).

A difference between platforms is one of two kinds. One comes from the platforms themselves and is part of the format; the field's documentation states it. It is one of three, a closed list:

- an input the platform's own events never deliver to its capture layer,
  whatever the layer listens for;
- a fact about an input that the platform's events do not carry and that no
  interface open to the capture layer under CP-20 lets it read at any moment from
  the input until its action is written; the field's documentation also
  names the interface that is missing and what the layer tried. A fact the
  layer could have read at an earlier moment than the one it reads at is not
  of this kind, and leaving it out is a departure;
- a quantity that is each platform's own (CP-16's scroll deltas).

Every other difference — an
input both platforms' events deliver, which one records and the other does
not, or which they record differently — is a departure: a defect, stated as a
departure in the field's documentation or on the platform's exception list
(CP-15), beside the issue that tracks its removal. A change MUST NOT add a
departure: a change to what one platform records for an input the other
platform's events also deliver MUST change the other with it.

---

## Observing From Outside

**CP-20.** The capture layer observes a program and takes no part in it. What it does to a program it records is a closed list: it reads the events the platform delivers to a program that watches from outside, and it asks the questions the platform defines for such a watcher (the accessibility interface, a window message that reads a state). It MUST NOT do anything else to another program: loading code into one, starting a thread in one, writing into its memory, sending it input and sending it a message that changes it are all outside the list. On the desktop it therefore runs in Docent's own process alone. On the extension it runs where the browser places an extension's scripts, and there it MUST NOT change what the page does. Where a platform does more than the list today, that is a defect, stated on the platform's exception list with its tracking issue. A change MUST NOT add another.

A fact that only code inside the program is told is therefore not read. The recording says it is not known, in the value the format has for that (a key whose meaning is not known is `Unidentified`), and the field's documentation states both what is not read and this clause as the reason.

Two reasons hold the rule. What a program tells code inside it differs with how the program is built, so reading there is work that grows with every kind of program. And a tool that puts its code into other programs can break them and is what security software is set to stop, which costs the trust of the people and organizations that would install it.

---

## What IS a User Action

**CP-5.** A user action is a physical input the user deliberately performed:

- Mouse: left-click, right-click, middle-click, double-click, drag, scroll
- Keyboard: control keys, F-keys, modifier combos, typing text
- Interactions: selecting from a dropdown, confirming a dialog, choosing a file

The definition is the rule; the listed classes illustrate it and do not close
it. A novel input class is judged against the definition, not the list.

---

## What is NOT a User Action

**CP-6.** Things that happen as a consequence of a user action or from
application code are not user actions and MUST NOT be captured as actions,
save what CP-2 admits in a defined role (CP-7, CP-17):

- Focus/value/selection changes triggered by code
- Windows/tabs opening or closing from code
- Navigations triggered by code (redirects, pushState and window.location, for example)
- Scrolls triggered by code
- Synthetic/generated events from the platform
- Timer-driven UI updates
- Notifications appearing

The enumerated classes illustrate the category; they do not close it. A novel
consequence is judged against the category definition above.

---

## Proxy Capture

**CP-7.** Some user actions happen outside the capture layer's visibility
(browser chrome, the OS shell or a window title bar, for example). These are
captured by proxy:
the **immediate effect** stands in for the user action and enters the action
stream in its place (CP-2). A proxy that opens or switches into a
context records that context's establishment as CP-17 states it.

Every proxy is bound by three rules:

**CP-8.** A proxy MUST record only the **immediate** effect — never cascading
effects. Immediacy is causal, not temporal: the immediate effect is the first
link in the user action's causal chain; a cascading effect is any later link,
whenever it arrives.

**CP-9.** A user action MUST produce at most **one** proxy — no duplicates.

**CP-10.** A proxy MUST **identify** what the user did. Identity is at the
level of the action's effect, not its gesture: the proxy records the action's
kind and the parameters that define its effect, such as the context it acts on
or a navigation's destination. The activation recorded beside a click into
another window and beside an Alt+Tab `key`, which each switch the window in
focus, share one entry shape (CP-17); a typed address
and a bookmark to the same page share the navigation's shape, told apart by one
of its fields: a classification derived from the browser's transition type.

---

## Context Establishment

**CP-17.** A context opened, or an existing context switched into, in a user action's causal chain is either the context's establishment or a cascade. Its place among the chain's changes of context decides which (a close counts as a change of context, CP-8):

| The change of context                                                                                                      | What it is    |
| -------------------------------------------------------------------------------------------------------------------------- | ------------- |
| The first in the chain                                                                                                     | Establishment |
| A later one, into a context first appearing in the chain (session-format SF-10)                                            | Establishment |
| Any other later one, into a context the recording already introduced (such as the tab the browser activates after a close) | Cascade       |

An establishment's entries are its `context_open` or `context_switch` and, for a context opened at a destination the opening action names (a link's target, for example), the navigation that loads it; for the first change in the chain, together they are the action's immediate effect (CP-8). They enter beside the action when it is captured directly, and as its one proxy (CP-9) otherwise; the entries of a context first appearing later in the chain enter in the same role beside them, never as a further proxy (CP-8).

Whether the platform or the application's code opened the context does not change the entries: they record the context's existence for the actions that follow, never a second record of the action, and they are entries of the action stream in their own role under CP-2, not the recorded context CP-3 and CP-4 govern.

A context that materializes with no user action behind it (a notification window, or one a page's own interval opens, for example) is an effect under CP-6 until a user action is taken in it, and that action establishes it (SF-10); a timer a user action armed does not cut the chain (CP-8).

Ahead of an action in a context the recording has not introduced, a `context_switch` into it is written, with the action's timestamp, so that the action follows its context's establishment (SF-10). Whether a `context_close` takes such a switch, each platform's clause states (DCP-20, ECP-19).

A context counts as introduced once a `context_switch` or a `context_open` into it is written into the recording. The recording's first context needs neither; each platform's clause states which context that is (DCP-20, ECP-19).

What a recording has introduced is kept for each recording apart. It outlives a capture's stop, for a span each platform's clause states. The two rows cover every capture start:

| The capture starts                                                                                                                                   | A context counts as introduced                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Again in a recording captured in within that span (after a step commit, after a pause, for a re-record or on a return to the recording, for example) | Where a capture in that recording introduced it and the recording still has an entry in it, over every version of its steps (SF-10) and the step's pending actions; in a re-record the actions waiting for the next step do not count, since a later Clear can throw them away. A context only the discarded actions were in (the step's Clear, a cancelled re-record) takes a switch ahead of its next action |
| In a recording not captured in within that span                                                                                                      | Nowhere yet: the first action in each context takes its switch, save the recording's first context in a recording that holds no entry                                                                                                                                                                                                                                                                          |

---

## Sensitive Values

**CP-11.** Capture the action — mask the sensitive value. An element is
sensitive when the platform's password signal or the shared sensitivity
detection flags it (one named as a card number, a social-security or tax id,
or a secret, for example). An action on a sensitive element stays in the
stream, but its value MUST NOT enter it: a `value` the action has is masked at
capture time. The sensitive element MUST have its `text` null, the `redacted`
flag, and its value-derived locator candidates
([locator-resolution §LR-24](../../technical/locator-resolution.md#value-derived-strategies))
masked in place. A `drop`'s dragged element (`source_element`) is judged on
its own, and a sensitive one is masked the same way.

Detection is a **single shared implementation** used by both platforms, applied
to the element descriptions each platform captures, so each platform masks the
elements its own descriptions reveal. ECP-9 and DCP-11 state each platform's
inputs and password signal, and what a key typed into a sensitive field is
recorded as.

Text the application shows ([Session Format: Shown text](../../technical/session-format.md#shown-text)) is recorded as shown, even where it repeats a value typed into a masked field. Exactly two exceptions hold: what the masking above covers on a sensitive element, and entered text, which element text and locators never hold ([Session Format: Entered text](../../technical/session-format.md#entered-text)). Beyond the signals that make an element sensitive nothing open to the capture layer marks shown text as a secret, and masking by what a text says would mask text that is no secret (CP-12).

**CP-12.** Detection MUST be conservative — over-masking a legitimate field
would degrade the captured workflow — so only strong signals trigger masking.

Platform specifics (and tokened-URL redaction, which is browser-only) are in the
[extension](../../architecture/application/extension/capture-principles.md) and [desktop](../../architecture/application/desktop/windows/capture-principles.md)
docs.

---

## Distinguishing Action from Effect

**CP-13.** Whether something was a user action or an effect is read from
observable signals:

| Signal                                           | User action | Effect                 |
| ------------------------------------------------ | ----------- | ---------------------- |
| Low-level input hook fired                       | ✅          | —                      |
| `event.isTrusted === false`                      | —           | ✅                     |
| No preceding user input                          | —           | ✅ Likely programmatic |
| Platform identifies cause (transitionType, etc.) | Depends     | Depends                |

The signals are diagnostic guidance, not a decision procedure; a mixed case
(the table's Depends rows) or a signal the table does not list is a design
judgment.

**CP-21.** Whether an input is the person's action or a program's effect is decided by CP-5 and CP-6 for every program that acts, however closely the effect follows; an effect enters the file only in a role CP-2 admits. What the file holds for each worked case below, which illustrate the rule and do not close it.

| The person                                                                                           | The actions in the file                                                                                                                                     | The effect                                      | Why                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Selects text and copies it                                                                           | The selecting (a drag, a double-click or keys) and the copy (its `key`, or the clicks on a Copy item)                                                       | What lands on the clipboard, not in the file    | Selecting and copying are two actions. The copied text is in the file only as far as the elements those actions name show it (CP-11's shown text), and nothing tells the capture layer it is a password (one kept in a text file, say), so it is not masked: a stated limit.                                                            |
| Clicks a program's own copy button (a password manager's, for example)                               | The click                                                                                                                                                   | What lands on the clipboard, not in the file    | The program put it there. The capture layer does not read the clipboard and needs nothing from it.                                                                                                                                                                                                                                      |
| Pastes with a paste key (Ctrl+V, for example)                                                        | The key                                                                                                                                                     | The text that enters the field, not in the file | The text comes from the clipboard, so it is the key's effect, and a password copied earlier does not reach the file through the paste.                                                                                                                                                                                                  |
| Pastes from a menu: a right-click in the field, then Paste                                           | The right-click, and the click on Paste or, where that click cannot be captured (the browser's own menu), the extension's `paste` action standing in for it | The text that enters the field, not in the file | As for a paste key. The stand-in identifies the action as a paste (CP-10).                                                                                                                                                                                                                                                              |
| Drops text into a field                                                                              | The drag, as each platform records a drag                                                                                                                   | The text that enters the field, not in the file | As for a paste: the text is the drag source's or the clipboard's, and the drag is the action.                                                                                                                                                                                                                                           |
| Types into a field that took a paste or a drop earlier                                               | Each key, as its `key`, and no `type`, at least for the rest of the recording; in a sensitive field the masked `type` (CP-11)                               | The pasted or dropped text, not in the file     | A `type` holds the field's whole value, so it would write the pasted or dropped text back. Text composed with an input method there enters no `key`, so it is in no action: a stated limit. Where a platform cannot tell that a field took a paste, or cannot tell one field from another, its capture document states what it records. |
| Picks a value the browser offers to fill in (autofill), in the browser's own interface               | A `type` with the picked value, standing in for the pick                                                                                                    | The value, written as the stand-in              | The browser does not deliver a pick in its own interface to the extension (CP-7). The value is the parameter the person chose, as a `select` records its option (CP-10), and a password is masked as a typed one is (CP-11).                                                                                                            |
| Clicks, and the program fills in or changes a field (a page's own code, a program that fills a form) | The click                                                                                                                                                   | The value, not in the file                      | The value is the program's (CP-6; on the desktop, [DCP-7](../application/desktop/windows/capture-principles.md#input-correlation)).                                                                                                                                                                                                     |
| Presses a key that moves the focus (Tab, for example), or clicks an element that takes it            | The key, or the click                                                                                                                                       | Where the focus goes, not in the file           | The program moved the focus because of the input (CP-6), and the file holds the input. A `focus` action is a stand-in (CP-7) for an input that moved the focus and that the platform did not deliver; each platform's capture document states where it writes one.                                                                      |
| Acts in a program the recording leaves out                                                           | Nothing                                                                                                                                                     | Nothing                                         | Which programs are recorded is the person's choice, and an action outside them is outside the file with its effects: a stated limit, not a defect.                                                                                                                                                                                      |

---

## Capture Surface

**CP-14.** Each platform's capture surface is enumerated **positively** and
treated as **closed**: it lists a fixed set of trusted inputs and the proxies
that platform captures (the enumerations live in the
[extension](../../architecture/application/extension/capture-principles.md) and
[desktop](../../architecture/application/desktop/windows/capture-principles.md)
docs). An interaction that reaches none of the enumerated surface is **not
captured** — no per-case listing of what is ignored is needed, and nothing new
a platform grows is captured implicitly.

**CP-15.** The only negative entries a platform keeps are **exceptions within
the surface**: interactions that would appear to be covered by the surface
description but are not captured (or are captured with a caveat). An entry
belongs on a platform's exception list only when the surface description alone
would mislead — the closed positive enumeration otherwise answers whether an
interaction is captured. Each platform's exception list is complete against
this test: an interaction the test admits that the list omits is a
documentation defect. What a platform's capture document or the session format
calls a **departure**, on such a list or elsewhere, is a known break of a rule
of this document or of the platform's: a defect to remove, not a limit the rules
accept.

**CP-16.** Scroll gestures are debounced (300 ms) and coalesced into one
`scroll` action per settled sequence; a sequence whose net displacement stays
within the floor on both axes is discarded. A press of a key (its repeat is no
new press) or of a mouse button ends the sequence, and the `scroll` is written
ahead of that press's action; a scroll input made with other modifier keys
held than the sequence's ends it too, so each `scroll` states the keys held at
all of its input; a stop and a step commit end it too, and it is written into
that recording and that step
([docent#232](https://github.com/Arsarneq/docent/issues/232) tracks revising
the floor). The rule is the same on both platforms; the quantity it measures
is each platform's own — the extension's change in the scrolled container's
offset in layout pixels, the desktop's summed native wheel deltas — and each
platform's capture doc states it with its floor's home. The exported
`delta_x`/`delta_y` carry that quantity, as their schema descriptions state.

---

## The Two Exception Lists by Subject

Each platform's exception list (CP-15) is grouped by subject under bold names. The table pairs the groups of the two lists and names the session format's actions for each pair. An entry that touches two subjects stands under one of them, so search both lists for the input and the action's name too. The table states no rule and no difference between the platforms itself.

| Subject                                               | [Session format](../../technical/session-format.md#action-types)                                                                  | [Extension's list, ECP-12](../application/extension/capture-principles.md#exceptions-within-the-surface) | [Desktop's list, DCP-13](../application/desktop/windows/capture-principles.md#exceptions-within-the-surface) |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Keys                                                  | `key`, with [Key names](../../technical/session-format.md#key-names) and [Modifiers](../../technical/session-format.md#modifiers) | Keys                                                                                                     | The keyboard                                                                                                 |
| Typed text and the value of a field                   | `type`, `paste`                                                                                                                   | Typing, fields and files                                                                                 | Typing, and the value of a field                                                                             |
| A choice in a list                                    | `select`                                                                                                                          | Typing, fields and files                                                                                 | Clicks, drags, selections and the focus                                                                      |
| Clicks and drags                                      | `click`, `right_click`, `drag_start`, `drop`                                                                                      | Clicks and drags                                                                                         | Clicks, drags, selections and the focus                                                                      |
| Scrolling                                             | `scroll`                                                                                                                          | Which scrolls are written, and what departs from it                                                      | Scrolling                                                                                                    |
| Focus                                                 | `focus`                                                                                                                           | Focus                                                                                                    | Clicks, drags, selections and the focus                                                                      |
| Windows, tabs and navigation                          | `context_open`, `context_switch`, `context_close`, `navigate`                                                                     | Navigation, tabs and windows                                                                             | Windows                                                                                                      |
| Files                                                 | `file_upload`, `file_dialog`                                                                                                      | Typing, fields and files                                                                                 | File dialogs                                                                                                 |
| Where capture does not reach, or reaches only in part | Any                                                                                                                               | Where nothing is recorded                                                                                | What another program does or draws                                                                           |
