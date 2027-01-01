# Input driver (keys and mouse)

The desktop end-to-end suite gives the app real keyboard and mouse input, the way a person's keyboard and mouse do. This driver sends it on Windows with `SendInput`, from a small steps file, and checks before each input step that the input goes to the window the steps named, stopping if it does not. The app's hooks see this input as they see a person's, except the right Alt that a `layout` step presses to see whether it is AltGr yet, which the driver keeps to itself ([Steps file](#steps-file)).

## Files

- `plan.mjs` turns a steps file into a flat list of input events. It is pure, so it is tested anywhere: `node --test packages/desktop/tests/e2e/driver/plan.test.mjs`.
- `drive.ps1` is the Windows executor. It runs the planner, checks the guard's window before every input op, sends the events and writes a timestamped log.
- `drive.test.ps1` is the Windows integration test. It opens its own small text-box window, drives input into it and reads back exactly what arrived. It takes over the keyboard and the mouse for about a minute, so run it only on a machine nobody is using, such as a CI runner.

## Steps file

A JSON array, run in order:

<!-- prettier-ignore -->
| Step | What it does |
| --- | --- |
| `{ "window": { "process": "notepad.exe", "title": "<regex>" } }` | Guard: the window the next input steps go to must be this process (and title, a case-insensitive regex). For a key that is the foreground window, for a mouse step the window under the point. Either field may be left out, not both. |
| `{ "window": { "any": true } }` | Guard that accepts any foreground window, for keys only. Use it only for the Windows key itself. |
| `{ "key": "ctrl+shift+s", "repeat": 2 }` | Real key presses by virtual key. Names: `ctrl alt shift altgr win`, `enter tab esc space backspace delete home end pageup pagedown left up right down insert`, `f1`..`f12`, `a`..`z`, `0`..`9`, `numpad0`..`numpad9`, `capslock`, and the layout keys `oem_plus oem_minus oem_comma oem_period oem_1`..`oem_7 oem_102`. |
| `{ "down": "shift" }` and `{ "up": "shift" }` | One key pressed, or let go, as its own step, so it stays down across the steps between: a click, a second key, `text` typing. One key name each; names of the same key (`ctrl` and `control`) count as one, while `enter` and `numpad_enter` are two keys. Refused: an `up` for a key that is not down, a second `down` of a held key, a `key` step that names a held key, an `up` whose `scan` differs from its `down`, and `chars` while Shift, Ctrl, Alt or AltGr is held, since `chars` presses and lets go of those itself. A key still down when the steps end is let go after the last step, newest first. |
| `{ "chars": "keep" }` | Real key presses for each character, on the foreground window's own layout (Shift and AltGr included), as a person types. Repeats are kept exactly. |
| `{ "text": "hello" }` | Unicode injection, as an input method or a paste-like tool types. Use it for characters the layout has no key for. |
| `"scan": true` on a `key`, `chars`, `down` or `up` step | Sends each key with its scan code (from the window's layout) and the extended mark where a keyboard sets it, so the app's hook sees a physical key and can name it (`code`). Without it, keys go by virtual key only and carry no physical key. Extra key names for it: `rctrl`, `numlock`, `numpad_enter`, `numpad_divide`, `numpad_multiply`, `numpad_subtract`, `numpad_add`, `numpad_decimal`. |
| `{ "layout": "00000406" }` | The window the guard names takes this keyboard layout (an id of eight hex digits, as Windows names layouts: `00000406` is Danish, `00000409` US), as when a person switches the input language with it in front; the keys and `chars` after it go by that layout. The layout is loaded if the session does not have it, and the run stops with exit 4 if it cannot be loaded or the window does not take it within two seconds. However the run ends, the window, where it is still open, is asked back to the layout it had, and a layout the run loaded is unloaded. A `layout` step is refused while a key is held down. When an `altgr` key follows it, the step also waits until Windows makes the right Alt AltGr (below the table). Needs a guard that names a process or a title. |
| `{ "wait": 500 }` | Pause, in milliseconds (0 to 60000). |
| `{ "click": { "x": 448, "y": 259 } }` | A mouse click at a screen point, in physical pixels over all monitors (negative left of or above the main one). |
| `{ "click": { "id": "btn-commit-step" } }` | A click on the middle of a UI Automation element, by automation id, or by name: `{ "name": "Paste", "control": "MenuItem" }` (`control` is optional). `id` and `name` are strings, so a control id is `"15"`. The element is looked for in the windows the guard names, for up to two seconds. Exactly one must match, or `"index"` picks one (from 0). Where UI Automation finds nothing, the Win32 search below is tried. |
| `"button": "right"` and `"count": 2` on a `click` step | Right or middle button; a double click. The default is one left click. |
| `{ "move": { ... } }` | The pointer on the same kinds of target, with no button. |
| `"within": 3000` on a `window` step | Waits up to that long for the guard's window to be the foreground one and shown, then goes on (or stops with exit 3). Windows can put a window in front before it shows it, as it does with a dialog that is still setting itself up; until then a person cannot act on it, and a mouse step finds nothing in it. It replaces a fixed `wait` after anything that brings another window forward: a click that brings an app forward, a dialog. A guard with no `within` goes by the process and the title alone. A menu of the same process does not change which process is in front, so it is no reason to wait: the next click on one of its items finds the item, waiting up to two seconds for it. |

The Win32 search, for classic controls that UI Automation shows only as bare panes:

<!-- prettier-ignore -->
| Target | Found by Win32 as |
| --- | --- |
| `id` of digits, `control` `Edit`, `Button` or left out | The child window with that control id, of that window class when `control` names one. |
| `name` with `control` `MenuItem` | The menu item with that shown text (without the `&` of its access key or a shortcut after it), in the menu bar of a window the guard names or in an open pop-up menu of the same process. |

However a run ends, exit 0 included, the driver lets go of every key it holds down, and presses Caps Lock or Num Lock once more if the run pressed it an odd number of times, so the machine is left as the run found it. Caps Lock turned on in one run is therefore off again in the next. Beside the presses of a waiting `layout` step (below), these are the only inputs sent with no guard check before them: a key going up types nothing, a Caps Lock or Num Lock press only puts the toggle back, and a guard that stopped them would leave the machine changed. A recording still running then sees that last press.

Every input step needs a guard before it, and the guard is checked again before each input step. A mouse step is checked against the window under the point, since a person clicks a window to bring it forward, so it needs a guard that names a process or a title, never `any`. After the pointer moves the driver reads it back and stops with exit 4 if it is not there, and before each button press it checks the window under the pointer again. A step holds one op and only the fields this table gives it; anything else is refused before any input. Layout keys go by virtual key, so the layout decides the character: on a Danish layout `oem_plus` types `+`.

Windows makes a right Alt AltGr by holding a Ctrl for it ([Session Format: Modifiers](../../../../../docs/technical/session-format.md#modifiers)). It starts doing so only a moment after a window reports a new layout, later on a busy machine, and a right Alt pressed in between is a plain Alt. So a `layout` step that an `altgr` key follows (in a `key` or `down` step before the next `layout` step, whichever window that key goes to) waits for it:

1. It presses the right Alt itself. A keyboard hook of the driver's own, in place for that press only, keeps the press from the window and from the hooks installed before it, the app's among them.
2. If Windows held that Ctrl for the press, the step goes on.
3. If not, it presses again a moment later, and so on until the limit is reached. Then the run stops with exit 4 and says that the right Alt did not become AltGr.

The guard is checked before the step and not again between the presses, which the hook keeps from every window. Where the hook cannot be set, nothing is pressed; where it is not handed a press, that press may have reached the window. Either way the run stops with exit 4 and says which. The limit is ten seconds from when the window reported the layout, several times the one to three seconds Windows has been seen to take when its text input process (`ctfmon.exe`) did not answer. `-AltGrMs` sets another limit, in milliseconds.

The wait speaks only for the window that takes the layout, as its right Alt is at that step. On a layout that has no AltGr, such as US, the right Alt does not become AltGr, so the step stops the run when the limit is reached (the left-over state under [Limits](#limits) aside). An `altgr` key that goes to another window goes by that window's layout, which the step does not look at.

Example, starting Notepad from the Start menu:

```json
[
  { "window": { "any": true } },
  { "key": "win" },
  { "wait": 800 },
  { "window": { "process": "searchapp.exe" } },
  { "chars": "notepad" },
  { "wait": 800 },
  { "key": "enter" }
]
```

The process name of the Start search box differs between Windows versions: `searchapp.exe` on Windows 10, `searchhost.exe` on Windows 11. An `any` guard logs the foreground window it saw, so one run shows the name.

## Running it

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File packages/desktop/tests/e2e/driver/drive.ps1 -Steps steps.json -Log run.log
```

<!-- prettier-ignore -->
| Exit | Meaning |
| --- | --- |
| 0 | Done. |
| 2 | The planner refused the steps; nothing was sent. |
| 3 | A window did not match a guard, or a waiting guard's window was in front but not shown in time; nothing more was sent. |
| 4 | A character has no key on the layout, a `layout` step stopped the run (its layout was not taken, its right Alt did not become AltGr in time, or it could not look), or Windows refused or dropped the input. |
| 5 | A mouse step's element was not found, or several matched and no `index` picked one. |

Each call of `drive.ps1` costs about a second before the first input (PowerShell starts, compiles the input code and runs the planner), so put a whole sequence in one steps file, with `within` guards where the window changes, rather than one call per key.

The log has one line per event with a UTC timestamp. While `altgr` is held, a line after the right Alt goes down and after each key event (down and up) sent under it says whether the left Ctrl is down (the Ctrl that Windows holds for AltGr, [Steps file](#steps-file)), whether the steps hold a left Ctrl of their own (the `ctrl` key), in which case the left Ctrl says nothing about AltGr, and the foreground window and its layout. A `layout` step that waited for AltGr logs how long that took and how many times it pressed. Characters are logged as code points, so a password typed through the driver is in the log: type only throwaway values.

## Limits

- A dead key on the layout (on Danish, for example `´` and `¨`) is pressed once and types nothing on its own: `chars` cannot type such a character, so use a `text` step for it, or press the dead key with a `key` step (on Danish `oem_4` is `´`) and the letter after it.
- Where Windows keeps one input language for the whole session rather than one per window, a `layout` step changes it for every window, and asks it back as the run ends only through a window still open then: where the session already had the layout loaded, a steps file that closes its window leaves it on (a layout the run loaded is unloaded either way).
- A waiting `layout` step sees whether the right Alt is AltGr now, not why. After a window on a layout with AltGr was stopped by force, Windows has been seen to go on making the right Alt AltGr for a while, also for a window on a layout that has none. A wait right after that can end on the left-over state, on any layout.
- A `layout` step goes by what the window reports, and a waiting one by the right Alt as well. Neither shows that the first keys after the step are typed by the new layout: on a slow machine they can still be typed by the layout the window had before, and the run exits 0 all the same. Whoever runs a steps file with a `layout` step checks afterwards what the window holds.
- Windows does not let a program send input into a window running with higher rights than itself, such as an elevated app.
- .NET's UI Automation client reads classic Win32 controls only through its client-side providers, and on some machines (the windows-2022 runner among them) those fail to load: an edit box is then a bare `Pane` with no name, and a menu's items are missing. The Win32 search finds only the targets in its table. Names in a recording come from Windows' own UI Automation and can differ: Notepad's edit box is "Text Editor" in a recording, and the driver finds it by control id `"15"`.
- A window another window owns, such as a common file dialog, is searched as a window of its own: UI Automation shows it under its owner, so the driver adds the visible top-level windows Windows lists that the guard names. A click in an owned window needs a guard that names its title: under a guard that names the process only, an element of the dialog can be found through its owner too, and the run stops on two matches.
- A pop-up menu is a window of its own with no title, and the element search does not see it as a window of its own, so the guard for a click in it names the process only. That admits every window of the process under the point; put a guard that names the title back once the menu has closed.
- The driver asks for per-monitor DPI awareness and falls back to system awareness where Windows refuses it; the log's `start` line says which it got. Under system awareness, points on a monitor scaled differently from the main one are not physical pixels.
- No drag and no wheel yet.
- A pop-up of a WebView2 page (a context menu, a dropdown) is a window of `msedgewebview2.exe`, not of the app that hosts the page: name that process in the guard for the step that clicks in it.
