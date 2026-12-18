# Desktop Application (Windows) — user guide

How to record and send workflows with the Docent Windows desktop application. To install a released build, see [Install](#install). To build and run from source, see [Contributing → Development Setup](../../.github/CONTRIBUTING.md#desktop-application-windows).

## Install

Download an installer from the newest desktop release on the [GitHub releases page](https://github.com/Arsarneq/docent/releases). Desktop releases are tagged `desktop-vX.Y.Z`. Every desktop release attaches two installers. Both install the same application, so pick either:

- `Docent.Desktop_X.Y.Z_x64-setup.exe`: the standard setup executable
- `Docent.Desktop_X.Y.Z_x64_en-US.msi`: the MSI package

Do not download the "Source code" archives. GitHub generates them for every release, and they contain the source repository, not the application.

Releases tagged `-rc.N` are beta builds for testing. Install a release without an `-rc` suffix unless you are testing a candidate.

### The SmartScreen warning

The installer is not yet code-signed ([docent#72](https://github.com/Arsarneq/docent/issues/72) tracks signing). When you run it, Windows SmartScreen warns that the app comes from an unknown publisher. To proceed:

1. Expand the warning's details (the **More info** link on most Windows versions).
2. Choose **Run anyway**. The installer then runs normally.

### Updates

The app has no auto-updater by design, so you control which version you run. To update, download the installer from a newer release and install it over the existing installation.

Installing over an existing installation, running the same installer again, installing an older version over a newer one, and uninstalling with the box below left unticked all keep your data: your projects, recordings and settings, and the API keys in Windows Credential Manager. Either installer works for this, the setup executable or the MSI.

The setup executable's uninstaller offers a box to delete the application data. From desktop-v2.2.0, ticked, it deletes the two data folders' contents: your projects, recordings and settings, and any session file the app set aside. With desktop-v2.0.0 and desktop-v2.1.0 the box deletes nothing. It does not delete your API keys: they stay in Windows Credential Manager after any uninstall, with or without the box.

To remove the API keys, open Credential Manager, choose Windows Credentials, and remove the two entries `apiKey.com.docent.desktop` and `syncApiKey.com.docent.desktop`. To remove the rest of the data yourself after an uninstall without the box, also delete the folders `%APPDATA%\com.docent.desktop` and `%LOCALAPPDATA%\com.docent.desktop`.

## Record a workflow

The desktop app has the same workflow as the Chrome extension:

1. Create a project and a recording.
2. Select a target application from the list of running windows.
3. Perform actions in native applications. Interactions are captured automatically.
4. Give context for each step and click **Done this step**.
5. Export as `.docent.json` or dispatch directly to an endpoint.

Pending actions follow the extension guide's [Pending actions](extension.md#pending-actions) table and its re-record rules, except that quitting the app discards them. The **Captured actions** list shows them in the order the step will hold them: an action that reaches the list late takes its place among the others.

Desktop capture uses the Windows UI Automation accessibility API for rich element descriptions. When an element lacks accessibility data, capture falls back to coordinates for that one action. A single recording can mix both modes. For the full capture rules, see [Desktop capture (Windows)](../architecture/application/desktop/windows/capture-principles.md). If an action you took is missing from the recording, the [troubleshooting index](troubleshooting.md#capture) lists the usual causes.

Steps are edited and reordered, and projects and recordings renamed, as in the extension guide's [Edit steps](extension.md#edit-steps), including with the keyboard alone.

By default, Docent excludes its own process from capture. A recording then stays about the application you are demonstrating, instead of filling up with the clicks and typing you do in the Docent window. The **Exclude Docent from capture** checkbox below the target-application selector controls this, and a change takes effect immediately and is kept when you restart the app. The same [capture rules](../architecture/application/desktop/windows/capture-principles.md) say which windows the exclusion covers (the file dialogs and other windows Docent itself puts on screen).

Docent records what you do, not what a program does as a result. A value that a program sets in a field for you (a form that fills itself in, a tool that sets a user name) is not recorded as text you typed, with two exceptions. A tool that enters the value by sending key presses is recorded as typing, since its keys arrive as yours do. And a value set within a second of a key pressed in that window is recorded as text entered in the field, save after a paste key, after a click made since that key, and in a field recorded key by key (below). A password field's value is masked in every case. What you did to make the program act is recorded when you did it in an application the recording covers. If you did it in an application outside the recording, the file holds neither your action nor the value, so select **All applications** as the target when you act in more than one. The Chrome extension records a value the browser fills in (an autofill) as text in the field.

A paste is recorded as the key you pasted with (Ctrl+V, Ctrl+Shift+V or Shift+Insert) or as your clicks on Paste, and a drop as the drag. The text they put in the field is not recorded. Typing in a field that took a paste or a drop is then recorded key by key, and not as the field's text, until you close Docent, a pause included; in a password field it is still one masked entry. The Chrome extension records it key by key while its page stays open. Docent cannot tell from outside why a field's value changed, so a value set in the field you are in with no key pressed in the second before, or after a click made since your last key, has the same effect. Docent sees nothing while the recording is paused: a paste made during a pause is not seen, so typing in that field afterwards is recorded as text that holds the pasted text. The Chrome extension does see a paste made during a pause. Where Docent cannot be sure that a field of the same window is another field than one recorded key by key, typing in it is recorded key by key too. The [capture rules](../architecture/application/desktop/windows/capture-principles.md#typing) (DCP-9) give the details.

Docent watches the applications it records from outside and never runs its own code inside them. One thing cannot be read that way: with an input method on (the way Japanese, Chinese and Korean text is typed), Windows does not say from outside which key presses the input method took to compose text and which reached the application. Docent does not guess. While Docent reads an input method as on, each key press is recorded as `Unidentified`, with the physical key it was on; the text you typed is still recorded where the field reports it. The Chrome extension is not affected, because the browser tells it which keys the input method took.

## Import

Import works as in the extension: click **Import** on the projects list and choose a `.docent.json` file, which must pass the checks the extension guide's [Import section](extension.md#import) lists, against the desktop app's schema.

## Send

Dispatch works exactly as in the extension: configure an endpoint in Settings, then click **Send** on a project. The extension guide's [Send section](extension.md#send) has the step-by-step flow.

## Sync

Sync keeps projects in step with a sync server. The desktop app shares the extension's controls, and Settings has the same fields. Configuring the server, testing the connection, Auto-sync, the reconciliation toggles, manual sync, what a sync does with deletions, attention badges, and resolving reviews and conflicts all work as the extension guide's [Sync section](extension.md#sync) describes, with one difference: in the desktop app, uncommitted actions do not hold a recording you have left, so a sync does not wait for them.

One behavior is desktop-specific. While Auto-sync is on, closing the window hides it to the system tray instead of quitting, so automatic syncs keep running in the background. The tray icon's menu has **Show Docent**, which brings the window back, and **Quit**, which exits the app. With Auto-sync off, closing the window quits the app normally.

## Your data

The app keeps its data on your machine:

- **Projects, recordings, and settings** persist in `%APPDATA%/com.docent.desktop/session.json`. If that file is missing, the app starts with no projects. The app never writes over a session file it cannot read. It moves such a file aside, beside the original as `session.unreadable-<time>.json`, starts with no projects, and tells you where the file was kept, so nothing in it is lost. If the file cannot be moved either, the app leaves it where it is, tells you, and saves nothing until you restart it. If a change cannot be written to the file, the app says "Save failed:" with the reason. The change still shows in the app, but it is not in the file until a later save succeeds; if none does before you quit, it is lost.
- **API keys** (the dispatch and sync keys entered in Settings) are stored in Windows Credential Manager, never in the session file. An uninstall leaves them there; [Updates](#updates) says how to remove them.
- **Uncommitted captured actions** live only in the running app. Quitting discards them; committed steps are already saved in the session file.
