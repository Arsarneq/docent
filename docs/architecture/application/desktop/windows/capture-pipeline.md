# Capture Pipeline — Desktop Application

How a Windows input event becomes a committed action: the delivery pipeline behind the desktop capture layer. The binding contracts are the clauses in [capture principles](capture-principles.md): the thread roles (DCP-1), ordered insertion and the commit flush barrier (DCP-2), and the worker delivery guarantees (DCP-12). This document orients (the stages) and holds:

- how the pre-capture budget is computed, what it buys and the cap on describers (DCP-1);
- why the commit's flush barrier waits as it does (DCP-2);
- what a recording holds where capture start is slow or fails.

[The capture seam](../capture-seam.md) documents the cross-platform boundary the pipeline sits behind.

---

## Stages

```text
hooks / WinEvents        bridge            worker pool               frontend
(Input_Thread)  ──►  (Bridge_Thread) ──► (3 describe workers) ──► ordered insertion
   raw event             dispatch           accessibility             pending list
   + sequence id         routing            queries → action          spliced by id
      │  ▲                                        │
 click│  │element, or none            one action channel
      ▼  │(within the budget)         (emitted in order sent)
pre-capture describers
(capped at 5)
```

1. **Input_Thread.** Takes each event from the system and gives it its place in the order. It makes no accessibility query (DCP-1).
2. **Bridge_Thread.** Hands each event to a worker, and runs the [flush barrier](#the-commit-flush-barrier) at a commit.
3. **Describe workers.** Describe the element and build the action (DCP-12).
4. **Emission.** Sends the actions to the frontend.
5. **Frontend.** Puts each action in its place in the pending list (DCP-2).

The pre-capture describers read what a press or its release needs read while the mouse hook still holds it ([pre-capture at a click](#pre-capture-at-a-click)). The value listener is a thread role of [DCP-1](capture-principles.md#architecture).

## Pre-capture at a click

The mouse hook asks a pre-capture describer for the pressed element and waits for the answer within a budget (DCP-1). The file dialog a left click on its Save or Open button confirms is read the same way at the release, with a budget of its own of the same length: the dialog gets the release only once the hook returns, so it is still open (DCP-6). The budget is set when the capture session starts (`src/capture/timing.rs`):

| The user's `LowLevelHooksTimeout` setting, as read at the session's start | Hook timeout used                                                                                          |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A `REG_DWORD`                                                             | The value, capped at `HOOK_TIMEOUT_CAP_MS` (1000 ms, the most Windows allows from Windows 10 version 1709) |
| A `REG_SZ`                                                                | The value, capped at `HOOK_TIMEOUT_DEFAULT_MS`                                                             |
| Absent, zero or not a number                                              | `HOOK_TIMEOUT_DEFAULT_MS` (300 ms)                                                                         |

```text
budget = hook timeout − HOOK_WORK_MARGIN_MS
```

`HOOK_WORK_MARGIN_MS` is 50 ms, kept for the hook's own work.

**What the describer reads in the budget.** The pressed element's own properties and the cached facts of each node on its way up to the window, then, for a node with a text pattern that no other fact shows editable, the read-only answer of its text range, three requests to the application per node. Those text-range reads are made only in the first half of the budget (`ExtraReads` in `src/capture/timing.rs`): past it, such a node is taken to be editable, which can withhold a name and never writes one ([Session Format: Entered text](../../../../technical/session-format.md#entered-text)), and the walk goes on without them. The worker that takes the click then searches the window and maps the description again; a node taken to be editable stays so, and its names stay withheld.

**The search of the window outside the hook.** A description made outside the hook searches the element's window for editable elements (Session Format: Entered text). A key or a value change is written on the field that held the focus when it happened, also where the focus moves while a large window is searched. While a person types in one field, a description of the same path in the same window can be made from a search up to one second old, or up to ten seconds old in a window whose fields report their value changes; a focus change, an element shown or created (not the caret or the cursor, which typing moves at every key), or a value change in that window starts a new search, save a value change of the typed field itself where that field is a window of its own, such as a Win32 edit control. The kept search is one for all workers, and a description of a path that another worker is already searching waits for that search, up to five seconds, and takes what it found, whatever changed in the window while it ran (`describe_in_view`, `SearchHandOff`): the focus moving into a field starts more than one description of it at once. The names on the path are read afresh at every description. They are compared with the values of the other editable elements, leaving out password fields and links, whose value is the address they point to. An editable element the search found holds nothing and is passed over where it and the element its way up stopped at are both no longer there (UI Automation says so, or the element's own window is destroyed, as when Notepad destroys its edit control and makes a new one on Word Wrap), unless a read of either said it is a password field. A read of the way up that fails is asked once more; a way up that still cannot be read takes every node above the element to hold an editable element, and their names are withheld; the element's own name is withheld too unless a search of its own subtree completes with no editable element in it and the window holds no password field. Where the element's own subtree, and its parent's where the parent is below the window, settle which node is the innermost to hold an editable element (`holder_without_walks`), no way up is walked.

**What the budget buys.** Microsoft documents what happens to a low-level hook that does not return within the system's hook timeout ([LowLevelKeyboardProc](https://learn.microsoft.com/en-us/windows/win32/winmsg/lowlevelkeyboardproc) and [LowLevelMouseProc](https://learn.microsoft.com/en-us/windows/win32/winmsg/lowlevelmouseproc)): "If the hook procedure times out, the system passes the message to the next hook. However, on Windows 7 and later, the hook is silently removed without being called. There is no way for the application to know whether the hook is removed." After a removal nothing the mouse or keyboard does would be recorded. With the budget the hook is never held past the system's hook timeout, so Windows neither passes the clicks after a slow one on unrecorded nor removes the hook. [Silent hooks](#silent-hooks) covers a removal that happens anyway.

**The cap on describers.** At most `MAX_DESCRIBERS` (5) describer threads are alive in the process at a time. A describer is held while the application it asked has not answered. One still held when a capture session stops counts against the cap of the next session until that application answers, and stop waits on no describer. DCP-13 states what a click gets where no describer could be started.

## Silent hooks

A hook Windows removed, or one that is never handed an input (an application of a higher integrity level, the secure desktop), gives no sign: nothing is recorded and nothing says so. [DCP-22](capture-principles.md#architecture) states when the person is warned and what the warning holds.

The warning says what was seen (Windows had input the hooks were not handed), not why. Input to an application the hooks are not handed gives the same warning as a removed hook. It is not an action: it never enters the pending list or the file. The warning is sent again only after the hooks were handed an input and then fell silent again.

## The commit flush barrier

DCP-2 holds what the barrier guarantees, its three bounds and what its report states, and DCP-12 what a worker holds, what the file holds of it after a commit or a stop, and what is lost. Two reasons behind them:

**Why the commit waits for the marker on the action stream.** The drain command's result and the action events travel different channels with no mutual ordering. Waiting for the command to return would not say that every action had arrived. The marker is on the action stream itself, behind every action of the step.

**Why the barrier does not wait on sequence numbers.** The ids delivered to the frontend are legitimately a subset of those the input thread assigned, because the workers drop or coalesce input. For example, presses of Shift, Ctrl or Alt are dropped, and the typing in a field and a scroll are each one action carrying only their last event's id. So "wait until the highest id assigned has arrived" is unsatisfiable in normal use, and it cannot tell a filtered id from a late one. Only the backend knows when each worker has finished, which is what the barrier, answered by every worker, establishes. The same subset is why the barrier's report counts rescued workers (DCP-2).

## Capture start

What a person who starts a recording gets where a part is slow or fails:

| What happens at start                                                                                                                                                              | What the recording holds                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| The input cannot be hooked: the input thread does not come up within 5 s, COM initialization or the registration of a hook fails, or the thread ends before its hooks are in place | Nothing. Start returns the error and no recording begins                                                    |
| The hooks are not in place after 30 s                                                                                                                                              | The recording begins with a warning, and what the person does before the hooks are in place is not recorded |
| No further worker finishes initializing its accessibility client for 30 s                                                                                                          | The recording begins with a warning, and its first events may be missing                                    |
| The click pre-capture is not ready, or could not be started                                                                                                                        | The recording begins with a warning. DCP-13 states what a click then gets                                   |
| The value listener could not be started, or cannot watch a field                                                                                                                   | The recording begins. That field's values are read, as for a field whose event carries no value (DCP-18)    |

## Where the code is

Timing constants live in `src/capture/timing.rs`: correlation windows, the click-redundancy window, debounce intervals, the worker tick. The flush and shutdown bounds live beside the pool in `src/capture/worker_pool.rs`, and start's bounds in `src/capture/windows.rs`. The registry rows of DCP-2 and DCP-12 name the tests.
