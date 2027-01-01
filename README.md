<img align="left" width="110" src="packages/shared/assets/icons/icon.svg" alt="Docent icon" />

[![Tests](https://github.com/Arsarneq/docent/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/Arsarneq/docent/actions/workflows/test.yml)
[![codecov](https://codecov.io/gh/Arsarneq/docent/graph/badge.svg?branch=main)](https://codecov.io/gh/Arsarneq/docent)
[![JS coverage](<https://img.shields.io/codecov/c/github/Arsarneq/docent/main?flag=javascript&logo=javascript&logoColor=white&label=coverage%20(js)>)](https://app.codecov.io/gh/Arsarneq/docent?flags%5B0%5D=javascript)
[![Rust coverage](<https://img.shields.io/codecov/c/github/Arsarneq/docent/main?flag=rust&logo=rust&logoColor=white&label=coverage%20(rust)>)](https://app.codecov.io/gh/Arsarneq/docent?flags%5B0%5D=rust)
[![Mutation Testing](https://github.com/Arsarneq/docent/actions/workflows/mutation.yml/badge.svg)](https://github.com/Arsarneq/docent/actions/workflows/mutation.yml)
[![CodeQL](https://img.shields.io/badge/CodeQL-enabled-2088FF?logo=github&logoColor=white)](https://github.com/Arsarneq/docent/security/code-scanning)
[![Extension v3.0.0](https://img.shields.io/chrome-web-store/v/odhpdgpoknpaakjdkdbjdgpljmpblijh?logo=googlechrome&logoColor=white&label=Chrome%20Web%20Store)](https://chromewebstore.google.com/detail/docent/odhpdgpoknpaakjdkdbjdgpljmpblijh)
[![Desktop v2.0.0](https://img.shields.io/badge/Desktop_Release-v2.0.0-181717?logo=github&logoColor=white)](https://github.com/Arsarneq/docent/releases/tag/desktop-v2.0.0)
[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Built with Tauri](https://img.shields.io/badge/Built%20with-Tauri-FFC131?logo=tauri&logoColor=white)](https://tauri.app/)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](.github/CONTRIBUTING.md)
[![License: GPL-3.0-only](https://img.shields.io/badge/License-GPL--3.0--only-blue.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Desktop-Windows-0078D4?logo=windows&logoColor=white)](packages/desktop)

<h1>Docent</h1>

> Captures demonstrated workflows as structured data — not code.

<!-- This tagline is mirrored in the repo's GitHub About description —
     if you change it, update the About to match. -->

Docent captures user interactions alongside step-by-step context and exports the result as structured JSON. It runs as a Chrome extension for browser workflows and as a native desktop application (Windows) for native application workflows. Both platforms produce `.docent.json` files with the same core structure; they differ in platform-specific action types and fields.

---

## What it does

Each `.docent.json` file describes what happened, in order, with full context.

- **Chrome extension.** Captures user actions in the browser: clicks, typing, keyboard, drag, scroll, file uploads. It captures browser chrome actions (address bar, back/forward, tabs) through their immediate effects.
- **Desktop application.** Captures user actions in native Windows applications through low-level input hooks and the UI Automation accessibility API, with a per-action coordinate-based fallback for elements that lack accessibility data.

Both platforms follow the same principle: every captured action is a real user action, never programmatic, synthetic, or inferred. Docent filters out programmatic side-effects (value changes from code, focus moves from scripts). A context the captured application opens during a user action belongs in the recording as its lifecycle entry. The entry marks that the context exists; it does not stand for a user action. A small amount of observed context is recorded alongside the actions to describe them faithfully, always kept distinct from the actions.

Both platforms redact sensitive values at capture time. They mask passwords, credit-card / SSN / secret field values, and auth tokens in captured URLs before anything is stored. [Sensitive Values](docs/architecture/system/capture-principles.md#sensitive-values) says what the masking covers and where it ends.

Either platform can dispatch a recording directly to a configured HTTP endpoint, with no terminal or Node.js required.

A server you host can keep projects in sync across machines. Either platform talks to any server that implements the [Sync Protocol](docs/api/sync-protocol.md).

See [Capture Principles](docs/architecture/system/capture-principles.md) for the full rules. Platform-specific details are in [Extension](docs/architecture/application/extension/capture-principles.md) and [Desktop](docs/architecture/application/desktop/windows/capture-principles.md).

---

## How this differs

Most browser recording tools produce code (replay scripts bound to a specific automation framework) and assume you want to replay what was recorded. Docent produces data, not code. Each step pairs context (a free-text narration or a structured action/validation classification) with the exact interactions captured. The output makes no assumption about what receives it or what it does with it. The same neutrality holds at every surface Docent exposes: recordings, dispatch payloads, and the sync servers' [REST protocol](docs/api/sync-protocol.md) are each defined by data, never shipped code. Its affirmative half is a promise about the data itself, [replay sufficiency](docs/requirements/replay-sufficiency.md): assuming the application is unchanged, a consumer holding only the recording can reproduce the session from a different machine.

See [Product Positioning](docs/requirements/business/positioning.md) for the example consumer flows and the two step-context modes this rests on.

---

## Schema versions

The current `.docent.json` schema version for each platform. Exported files are self-describing: each carries a `docent_format` stamp with its platform and schema version, so you never need to match versions by hand.

<!-- VERSION_TABLE_START -->

| Platform          | Schema version |
| ----------------- | -------------- |
| Chrome Extension  | 3.0.0          |
| Desktop (Windows) | 2.0.0          |

<!-- VERSION_TABLE_END -->

See [docs/technical/session-format.md](docs/technical/session-format.md#versioning) for the full versioning strategy.

---

## Chrome Extension

### Installation (development)

Build and load the unpacked extension from source. See [Contributing → Development Setup](.github/CONTRIBUTING.md#chrome-extension).

### Using the extension

Quickstart:

1. Click the Docent icon to open the side panel.
2. Create a project and start a recording.
3. Perform your actions, add each step's context (narration, or an action/validation classification), then **Done this step**.
4. **Export** a `.docent.json` file or **Send** it to a configured endpoint.

For the full walkthrough (editing and re-recording steps, history, import, dispatch setup, and [sync](docs/user/extension.md#sync)), see the [extension user guide](docs/user/extension.md).

---

## Desktop Application (Windows)

### Installation (development — desktop)

Build and run the Tauri desktop app from source. See [Contributing → Development Setup](.github/CONTRIBUTING.md#desktop-application-windows).

### Using the desktop app

Quickstart:

1. Create a project and a recording.
2. Pick a target application from the running windows.
3. Perform actions (captured automatically), add each step's context, then **Done this step**.
4. **Export** a `.docent.json` file or **Send** it to a configured endpoint.

For the full walkthrough, including [sync](docs/user/desktop-windows.md#sync), see the [desktop user guide](docs/user/desktop-windows.md).

When something looks wrong on either platform, the [troubleshooting index](docs/user/troubleshooting.md) lists the symptoms and where each is explained.

---

## Session format

The `.docent.json` format is defined by per-platform JSON Schemas — the single source of truth for each Docent platform:

- [Extension schema](schemas/dist/extension.schema.json): Chrome extension
- [Desktop Windows schema](schemas/dist/desktop-windows.schema.json): Windows desktop

Each schema is composed from source layers in [`schemas/`](schemas/), which is where a change is made. The copies linked here follow the latest release.

See [docs/technical/session-format.md](docs/technical/session-format.md) for annotated orientation prose on both schemas.

---

## Contributing

Contributions are welcome. Start with the **[contributing guide](.github/CONTRIBUTING.md)**. By participating you agree to the [Code of Conduct](.github/CODE_OF_CONDUCT.md). All contributors sign the [CLA](.github/CLA.md); the CLA Assistant bot prompts you automatically on pull requests.

Project references:

- [Architecture overview](docs/architecture/system/overview.md): the parts of each platform, the state and the flows, with a reading order for a developer new to Docent
- [Documentation index](docs/README.md): the docs map by area (requirements, architecture, technical specs, the sync API, verification, tests, the end-user guides, and contributor guides)
- [Contributing guide](.github/CONTRIBUTING.md): setup, structure, conventions, testing, PRs
- [Code of Conduct](.github/CODE_OF_CONDUCT.md): the Contributor Covenant we follow
- [Security policy](.github/SECURITY.md): reporting a vulnerability
- [Publishing](.github/PUBLISHING.md): the per-platform release process
- [Contributor License Agreement](.github/CLA.md)

---

## Licence

Docent's code is under the [GNU General Public License v3.0 only](LICENSES/GPL-3.0-only.txt) (`GPL-3.0-only`).

Free to use privately or within your organisation without obligation.
Modified versions of the code distributed publicly must be released under GPL-3.0-only.

The session format, its specification ([docs/technical/session-format.md](docs/technical/session-format.md)) and its JSON Schemas ([schemas/](schemas/)), is under the [Apache License 2.0](LICENSES/Apache-2.0.txt) (`Apache-2.0`), so a reader or validator of the format can use the schemas without taking on the GPL.

[REUSE.toml](REUSE.toml) states which licence applies to which file, in the [REUSE](https://reuse.software) format, and CI checks it.
