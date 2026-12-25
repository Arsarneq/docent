/**
 * Local control channel through the Reference MCP Server — end to end.
 *
 * Drives the side panel in a real browser from the Reference MCP Server
 * (`reference-implementations/mcp-server/`), run as a child process and spoken
 * to over its standard input and output as an MCP client speaks to it. Where
 * `control-channel.spec.js` plays the local process itself, frame by frame,
 * this spec runs the repository's own local process against the real panel:
 * the pairing from the displayed code, each command as a tool call with the
 * panel following it, the export written to a file with and without the
 * person's grant, the indicator's trace of it, a step recorded on a real page
 * and its export file taken back by the panel's Import, two panels with a
 * server each, a large project in one frame, a server that accepts another
 * extension, and pairing again after Turn off. On a served page, recorded
 * through the tools: a commit while paused and the clicks a pause leaves out,
 * a validation step's `expect`, the export file through the sufficiency lint,
 * and a password typed with spaces that enters neither the file nor the
 * server's output.
 */

import { test as base, expect, chromium } from '../helpers/guarded-test.js';
import path from 'path';
import fs from 'fs';
import os from 'os';
import http from 'http';
import { fileURLToPath } from 'url';
import { freePort, startMcpServer } from '../helpers/mcp-stdio.js';
import { installReadyProbe, waitForFrameReady } from '../helpers/frame-ready.js';
import { waitForPanelStart, waitForWorkerStart } from '../helpers/extension-started.js';
import { validatePayload } from '../../../../shared/lib/validate-import.js';
import { lintFile } from '../../../../../scripts/sufficiency-lint.js';
import validateExtension from '../../../../shared/generated/validate-extension.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '../../..');

/** A value planted in a captured action, so a test can look for it. */
const CAPTURED = 'captured-value';

/**
 * How long a server waits in `pair`. The panel dials every 2 seconds, so a
 * pairing that works completes well inside it, and one that does not is
 * answered by the server while the test still has time to report it.
 */
const PAIR_TIMEOUT_MS = 10_000;

/** The text of the one button on the page a test records on. */
const SITE_BUTTON = 'Add to cart';

/** Put one captured action in the pending buffer, as the recorder would. */
async function captureOne(serviceWorker) {
  await serviceWorker.evaluate(async (value) => {
    await chrome.storage.local.set({
      pendingActions: [{ type: 'click', timestamp: 1, element: { text: 'Cart' }, value }],
      pendingCount: 1,
    });
  }, CAPTURED);
}

/** The panel's own Export button: click it and read the file it writes, as text. */
async function exportByButton(panelPage) {
  const [download] = await Promise.all([
    panelPage.waitForEvent('download'),
    panelPage.click('#btn-export-project'),
  ]);
  return fs.readFileSync(await download.path(), 'utf-8');
}

/** Open a panel page on the projects view. */
async function openPanel(context, extensionId) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
  await waitForPanelStart(page);
  return page;
}

/**
 * Open the page, create a project and a recording through the tools, wait for
 * the recorder the recording injects to report itself ready, and click the
 * button once, so exactly one action is pending when this returns.
 */
async function startRecording({ context, serviceWorker, server, url, project }) {
  await installReadyProbe(serviceWorker);
  const page = await context.newPage();
  await page.goto(url);
  expect((await call(server, 'project_create', { name: project })).ok).toBe(true);
  expect((await call(server, 'recording_create', { name: 'Flow' })).ok).toBe(true);
  await waitForFrameReady(serviceWorker, url);
  await page.click('#add');
  await expect.poll(async () => (await call(server, 'status')).pending_actions).toBe(1);
  return page;
}

const test = base.extend({
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      headless: false,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--no-first-run',
        '--disable-default-apps',
      ],
      acceptDownloads: true,
    });
    await use(context);
    await context.close();
  },

  serviceWorker: async ({ context }, use) => {
    const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await waitForWorkerStart(sw);
    await use(sw);
  },

  extensionId: async ({ serviceWorker }, use) => {
    await use(serviceWorker.url().match(/chrome-extension:\/\/([^/]+)/)?.[1]);
  },

  panelPage: async ({ context, extensionId }, use) => {
    const page = await openPanel(context, extensionId);
    await use(page);
    if (!page.isClosed()) await page.close();
  },

  /** A served page with one button, for a test that records on a real page. */
  site: async ({}, use) => {
    const web = http.createServer((request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<html><body><button id="add">${SITE_BUTTON}</button></body></html>`);
    });
    await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
    await use(`http://127.0.0.1:${web.address().port}/`);
    web.closeAllConnections();
    await new Promise((resolve) => web.close(resolve));
  },

  /** An empty folder of this test's own for export files. */
  exportDir: async ({}, use) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docent-mcp-e2e-'));
    await use(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  },

  /**
   * Start a Reference MCP Server for this browser's extension on a free port,
   * with this test's export folder unless `exportDir` is `null`. Every server
   * started is stopped when the test ends.
   */
  startServer: async ({ extensionId, exportDir }, use) => {
    const started = [];
    await use(async (options = {}) => {
      const port = await freePort();
      const dir = options.exportDir === undefined ? exportDir : options.exportDir;
      const server = await startMcpServer([
        '--port',
        String(port),
        '--extension-id',
        options.extensionId ?? extensionId,
        ...(dir === null ? [] : ['--export-dir', dir]),
        '--pair-timeout-ms',
        String(options.pairTimeoutMs ?? PAIR_TIMEOUT_MS),
      ]);
      started.push(server);
      return { ...server, port };
    });
    await Promise.all(started.map((server) => server.close()));
  },

  server: async ({ startServer }, use) => {
    await use(await startServer());
  },
});

/**
 * Turn the channel on from the panel and return the displayed pairing code;
 * `allowExport` ticks the export grant first.
 */
async function turnOn(panelPage, port, { allowExport = false } = {}) {
  await panelPage.click('#btn-control-channel');
  await panelPage.fill('#control-channel-port', String(port));
  if (allowExport) await panelPage.check('#control-channel-allow-export');
  await panelPage.click('#btn-control-channel-on');
  await expect(panelPage.locator('#control-channel-indicator')).toBeVisible();
  return panelPage.locator('#control-channel-code').innerText();
}

/** Turn the channel on and give the displayed code to the server's `pair`. */
async function pair(panelPage, server, options) {
  const code = await turnOn(panelPage, server.port, options);
  const paired = await server.callTool('pair', { code });
  expect(paired.structuredContent).toEqual({ ok: true });
  await expect(panelPage.locator('#control-channel-indicator-text')).toContainText(
    'A local program is connected',
  );
  return code;
}

/**
 * The server wrote the pairing code nowhere: neither as the panel displays
 * it, in groups, nor as the 16 characters it is read as.
 */
function expectCodeNotWritten(server, code) {
  for (const form of [code, code.replaceAll('-', '')]) {
    expect(server.stdout().includes(form)).toBe(false);
    expect(server.stderr().includes(form)).toBe(false);
  }
}

/** Call a tool and return the one object its result carries. */
async function call(server, name, args) {
  const result = await server.callTool(name, args);
  // The object is carried twice, and a failed call is marked exactly then.
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  expect(result.isError === true).toBe(result.structuredContent.ok === false);
  return result.structuredContent;
}

/** Create a project and a recording, and commit one step with a captured action. */
async function recordOneStep(server, serviceWorker, projectName, narration = 'Open it') {
  expect((await call(server, 'project_create', { name: projectName })).ok).toBe(true);
  expect((await call(server, 'recording_create', { name: 'Flow' })).ok).toBe(true);
  await captureOne(serviceWorker);
  await expect.poll(async () => (await call(server, 'status')).pending_actions).toBe(1);
  expect((await call(server, 'step_commit', { narration })).ok).toBe(true);
}

/** The files in an export folder. */
function filesIn(dir) {
  return fs.readdirSync(dir);
}

test.describe('Local control channel through the Reference MCP Server', () => {
  test('offers the tool list and pairs with the code the panel displays', async ({
    panelPage,
    server,
  }) => {
    expect((await server.listTools()).map((tool) => tool.name)).toEqual([
      'pair',
      'status',
      'project_create',
      'recording_create',
      'recording_pause',
      'recording_resume',
      'step_commit',
      'project_export',
    ]);

    // Nothing is paired yet: the command is answered without a panel.
    expect((await call(server, 'status')).code).toBe('not-paired');

    const code = await pair(panelPage, server);
    // The spent code is no longer shown.
    await expect(panelPage.locator('#control-channel-code')).toBeHidden();

    expect(await call(server, 'status')).toEqual({
      ok: true,
      project: null,
      recording: null,
      capturing: false,
      pending_actions: 0,
      steps: 0,
      export_allowed: false,
      notices: [],
    });

    // One panel at a time: a second pairing is refused by the server itself.
    expect((await call(server, 'pair', { code })).code).toBe('already-paired');
    // The code crossed standard input only; the server wrote it nowhere.
    expectCodeNotWritten(server, code);
    expect(server.stderr()).toBe('');
  });

  test('structures a recording through the tools, and the panel follows each one', async ({
    panelPage,
    server,
    serviceWorker,
  }) => {
    await pair(panelPage, server);

    // The panel's own refusal comes back as the panel worded it.
    expect(await call(server, 'recording_create', { name: 'Early' })).toEqual({
      ok: false,
      error: 'No open project',
    });

    const created = await call(server, 'project_create', { name: 'Checkout' });
    expect(created.project.name).toBe('Checkout');
    await expect(panelPage.locator('#view-project')).toBeVisible();
    await expect(panelPage.locator('#project-title')).toHaveText('Checkout');

    const recording = await call(server, 'recording_create', { name: 'Happy path' });
    expect(recording.recording.name).toBe('Happy path');
    await expect(panelPage.locator('#view-recording')).toBeVisible();
    await expect(panelPage.locator('#recording-badge')).toContainText('Recording');

    await captureOne(serviceWorker);
    await expect.poll(async () => (await call(server, 'status')).pending_actions).toBe(1);

    const committed = await call(server, 'step_commit', { narration: 'Open the cart' });
    expect(committed).toEqual({
      ok: true,
      step: { logical_id: committed.step.logical_id, step_number: 1, actions: 1 },
      steps: 1,
    });
    await expect(panelPage.locator('.step-item')).toHaveCount(1);
    await expect(panelPage.locator('.step-narration')).toContainText('Open the cart');

    expect(await call(server, 'recording_pause')).toEqual({ ok: true, capturing: false });
    await expect(panelPage.locator('#recording-badge')).toContainText('Paused');
    expect((await call(server, 'recording_resume')).capturing).toBe(true);
    await expect(panelPage.locator('#recording-badge')).toContainText('Recording');

    const status = await call(server, 'status');
    expect(status.project.name).toBe('Checkout');
    expect(status.recording.name).toBe('Happy path');
    expect(status.steps).toBe(1);
    // Captured data crossed in no tool result.
    expect(server.stdout().includes(CAPTURED)).toBe(false);
  });

  test('without the grant, the panel refuses the export and no file is written', async ({
    panelPage,
    server,
    serviceWorker,
    exportDir,
  }) => {
    await pair(panelPage, server);
    await expect(panelPage.locator('#control-channel-export')).toBeHidden();
    await recordOneStep(server, serviceWorker, 'Private');

    expect(await call(server, 'project_export')).toEqual({
      ok: false,
      error: 'Export was not allowed when local control was turned on',
    });
    expect(filesIn(exportDir)).toEqual([]);
    expect(server.stdout().includes(CAPTURED)).toBe(false);
    await expect(panelPage.locator('#control-channel-export')).toBeHidden();
  });

  test('a server started without an export folder asks the panel for no export', async ({
    panelPage,
    startServer,
    serviceWorker,
  }) => {
    const server = await startServer({ exportDir: null });
    await pair(panelPage, server, { allowExport: true });
    await recordOneStep(server, serviceWorker, 'Checkout');

    expect((await call(server, 'project_export')).code).toBe('no-export-folder');
    // The panel counted no export: it was never asked for one.
    await expect(panelPage.locator('#control-channel-export')).toContainText('Export is allowed');
    await expect(panelPage.locator('#control-channel-export')).not.toContainText('1 export');
  });

  test('with the grant, writes the document of the Export button to the folder, and the panel imports it', async ({
    context,
    serviceWorker,
    panelPage,
    server,
    site,
    exportDir,
  }) => {
    await pair(panelPage, server, { allowExport: true });
    await expect(panelPage.locator('#control-channel-export')).toContainText('Export is allowed');
    expect((await call(server, 'status')).export_allowed).toBe(true);

    // Record for real: a page open before the recording starts, and one click
    // on it once the recorder the recording injects has reported itself ready.
    const sitePage = await startRecording({
      context,
      serviceWorker,
      server,
      url: site,
      project: 'Checkout: happy/path',
    });
    expect((await call(server, 'step_commit', { narration: 'Add it' })).ok).toBe(true);

    const exported = await call(server, 'project_export');
    expect(exported).toEqual({
      ok: true,
      project: exported.project,
      path: exported.path,
      bytes: exported.bytes,
    });
    expect(exported.project.name).toBe('Checkout: happy/path');
    await expect(panelPage.locator('#control-channel-export')).toContainText(
      '"Checkout: happy/path"',
    );
    await expect(panelPage.locator('#control-channel-export')).toContainText('1 export');

    // One file, in the folder itself, named from the project without the
    // characters that separate folders.
    expect(filesIn(exportDir)).toEqual([path.basename(exported.path)]);
    expect(path.dirname(exported.path)).toBe(fs.realpathSync(exportDir));
    expect(path.basename(exported.path)).toMatch(/^Checkout__happy_path_\d+\.docent\.json$/);
    const text = fs.readFileSync(exported.path, 'utf-8');
    expect(Buffer.byteLength(text)).toBe(exported.bytes);

    // The same document the panel's own Export button writes, in its form.
    await panelPage.click('#bc-project');
    await expect(panelPage.locator('#view-project')).toBeVisible();
    expect(text).toBe(await exportByButton(panelPage));
    const document = JSON.parse(text);
    // The file holds the format: the validator the panel's Import loads
    // accepts it.
    expect(validatePayload(validateExtension, document)).toEqual({ valid: true, errors: [] });
    const clicks = document.recordings[0].steps[0].actions.filter(
      (action) => action.type === 'click',
    );
    expect(clicks.map((click) => click.element.text)).toEqual([SITE_BUTTON]);
    // The document went to the file and stayed out of the tool results.
    expect(server.stdout().includes(SITE_BUTTON)).toBe(false);

    // The panel's Import takes the file back: beside the project it came from, it arrives as a copy.
    await panelPage.click('#bc-projects');
    await expect(panelPage.locator('#view-projects')).toBeVisible();
    const [fileChooser] = await Promise.all([
      panelPage.waitForEvent('filechooser'),
      panelPage.click('#btn-import-project'),
    ]);
    await fileChooser.setFiles(exported.path);
    await expect(
      panelPage.locator('#view-projects .card-item-name', {
        hasText: 'Checkout: happy/path (copy)',
      }),
    ).toHaveCount(1);
    await sitePage.close();
  });

  test('two panels with a server each export their own projects', async ({
    context,
    extensionId,
    panelPage,
    startServer,
    serviceWorker,
    exportDir,
  }) => {
    const otherPanel = await openPanel(context, extensionId);
    const first = await startServer();
    const second = await startServer();
    await pair(panelPage, first, { allowExport: true });
    await pair(otherPanel, second, { allowExport: true });

    await recordOneStep(first, serviceWorker, 'First');
    await recordOneStep(second, serviceWorker, 'Second');

    const fromFirst = await call(first, 'project_export');
    const fromSecond = await call(second, 'project_export');
    expect(fromFirst.project.name).toBe('First');
    expect(fromSecond.project.name).toBe('Second');
    expect(JSON.parse(fs.readFileSync(fromFirst.path, 'utf-8')).project.name).toBe('First');
    expect(JSON.parse(fs.readFileSync(fromSecond.path, 'utf-8')).project.name).toBe('Second');
    expect(filesIn(exportDir)).toHaveLength(2);
    await expect(panelPage.locator('#control-channel-export')).toContainText('"First"');
    await expect(otherPanel.locator('#control-channel-export')).toContainText('"Second"');
    await otherPanel.close();
  });

  test('a project larger than the inbound frame cap of the panel is written whole', async ({
    panelPage,
    server,
    serviceWorker,
  }) => {
    await pair(panelPage, server, { allowExport: true });
    expect((await call(server, 'project_create', { name: 'Large' })).ok).toBe(true);
    expect((await call(server, 'recording_create', { name: 'Flow' })).ok).toBe(true);
    const narration = 'n'.repeat(9000);
    for (let step = 1; step <= 3; step++) {
      await captureOne(serviceWorker);
      await expect.poll(async () => (await call(server, 'status')).pending_actions).toBe(1);
      expect((await call(server, 'step_commit', { narration })).ok).toBe(true);
    }

    const exported = await call(server, 'project_export');
    expect(exported.ok).toBe(true);
    expect(exported.bytes).toBeGreaterThan(16384 * 1.5);
    const document = JSON.parse(fs.readFileSync(exported.path, 'utf-8'));
    expect(document.recordings[0].steps).toHaveLength(3);
    // The channel is still in step: the next call gets its own answer.
    expect((await call(server, 'status')).steps).toBe(3);
  });

  test('a server that accepts another extension never pairs with this one', async ({
    panelPage,
    startServer,
  }) => {
    const server = await startServer({
      extensionId: 'abcdefghijklmnopabcdefghijklmnop',
      pairTimeoutMs: 5000,
    });
    const code = await turnOn(panelPage, server.port);
    // The panel dials every 2 seconds; the browser states its origin, and the
    // server answers none of those connections.
    expect((await call(server, 'pair', { code })).code).toBe('pairing-timeout');
    await expect(panelPage.locator('#control-channel-indicator-text')).not.toContainText(
      'A local program is connected',
    );
    expectCodeNotWritten(server, code);
  });

  test('after Turn off, a command names how the channel ended and a new code pairs again', async ({
    panelPage,
    server,
  }) => {
    const firstCode = await pair(panelPage, server);
    await panelPage.click('#btn-control-channel-off');
    await expect(panelPage.locator('#control-channel-indicator')).toBeHidden();

    await expect.poll(async () => (await call(server, 'status')).code).toBe('disconnected');

    // A command after the channel ended reaches no panel.
    expect((await call(server, 'project_create', { name: 'Too late' })).code).toBe('disconnected');

    // Turning on again shows a new code, and the same server pairs with it.
    expect(await pair(panelPage, server)).not.toBe(firstCode);
    expect((await call(server, 'project_create', { name: 'Again' })).project.name).toBe('Again');
    await expect(panelPage.locator('#project-title')).toHaveText('Again');
  });
});

// A recording made through the tools, on a page served for it: pausing and
// committing from the local process, a validation step, and what the export
// file holds once it is written.
test.describe('A recording made through the tools on a served page', () => {
  /** A secret typed with spaces in it, and the words it is made of. */
  const SECRET = 'Qz7vw Kx9pd Wv4mt';
  const SECRET_PARTS = ['Qz7vw', 'Kx9pd', 'Wv4mt', 'Qz7vw Kx9pd', 'Kx9pd Wv4mt'];

  /** The served page's markup: a button, a password field and a second button. */
  const PAGE =
    `<html><body><button id="add">${SITE_BUTTON}</button>` +
    '<label for="pw">Password</label><input id="pw" type="password">' +
    '<button id="sign-in">Sign in</button></body></html>';

  /** Serve PAGE on a port of this test's own, closed when the test ends. */
  const served = test.extend({
    servedUrl: async ({}, use) => {
      const web = http.createServer((request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(PAGE);
      });
      await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
      await use(`http://127.0.0.1:${web.address().port}/`);
      web.closeAllConnections();
      await new Promise((resolve) => web.close(resolve));
    },
  });

  /** Export through the tools and return the file's path and text. */
  async function exportFile(server) {
    const exported = await call(server, 'project_export');
    expect(exported.ok).toBe(true);
    return { path: exported.path, text: fs.readFileSync(exported.path, 'utf-8') };
  }

  served(
    'a commit while paused takes what was captured before, and a click while paused leaves nothing pending',
    async ({ context, serviceWorker, panelPage, server, servedUrl }) => {
      await pair(panelPage, server, { allowExport: true });
      const page = await startRecording({
        context,
        serviceWorker,
        server,
        url: servedUrl,
        project: 'Through the tools',
      });
      // A commit is refused only with no recording open or nothing captured
      // since the last step (control channel LC-8): while paused it commits the
      // actions captured before the pause, and leaves nothing pending.
      expect(await call(server, 'recording_pause')).toEqual({ ok: true, capturing: false });
      const committed = await call(server, 'step_commit', { narration: 'Add it' });
      expect(committed.ok).toBe(true);
      expect(committed.steps).toBe(1);
      const after = await call(server, 'status');
      expect([after.pending_actions, after.capturing]).toEqual([0, false]);

      // A pause stops capture (LC-7, `recording.pause`): the clicks made while
      // paused are not captured, so a commit has nothing to take and is refused.
      // After the resume a click on the other button is the only action pending
      // once it arrives, and the step it makes holds that click alone, so no
      // paused click arrived late either.
      await page.click('#add');
      await page.click('#add');
      expect((await call(server, 'step_commit', { narration: 'Paused' })).ok).toBe(false);
      expect(await call(server, 'recording_resume')).toEqual({ ok: true, capturing: true });
      await page.click('#sign-in');
      await expect.poll(async () => (await call(server, 'status')).pending_actions).toBe(1);
      expect((await call(server, 'step_commit', { narration: 'Again' })).ok).toBe(true);

      const steps = JSON.parse((await exportFile(server)).text).recordings[0].steps;
      expect(steps.map((s) => s.actions.map((a) => [a.type, a.element.text]))).toEqual([
        [['click', SITE_BUTTON]],
        [['click', 'Sign in']],
      ]);
      await page.close();
    },
  );

  served(
    'a validation step commits with the expect it is given, present when none is',
    async ({ context, serviceWorker, panelPage, server, servedUrl }) => {
      await pair(panelPage, server, { allowExport: true });
      const page = await startRecording({
        context,
        serviceWorker,
        server,
        url: servedUrl,
        project: 'Through the tools',
      });

      // LC-7, `step.commit`: a `validation` takes `expect`, `present` when omitted.
      const absent = await call(server, 'step_commit', {
        step_type: 'validation',
        expect: 'absent',
      });
      expect(absent.ok).toBe(true);
      await page.click('#add');
      await expect.poll(async () => (await call(server, 'status')).pending_actions).toBe(1);
      expect((await call(server, 'step_commit', { step_type: 'validation' })).ok).toBe(true);
      await page.click('#add');
      await expect.poll(async () => (await call(server, 'status')).pending_actions).toBe(1);
      expect((await call(server, 'step_commit', { step_type: 'action' })).ok).toBe(true);

      // Session format, step fields: `step_type`, and `expect` for a validation.
      const { path: file, text } = await exportFile(server);
      const steps = JSON.parse(text).recordings[0].steps;
      expect(steps.map((s) => [s.step_number, s.step_type, s.expect])).toEqual([
        [1, 'validation', 'absent'],
        [2, 'validation', 'present'],
        [3, 'action', undefined],
      ]);
      expect(steps.every((s) => s.narration === undefined)).toBe(true);
      expect(lintFile(file).findings.filter((f) => f.class === 'fail')).toEqual([]);
      await page.close();
    },
  );

  served(
    'the export file the server writes passes the sufficiency lint with no fail',
    async ({ context, serviceWorker, panelPage, server, servedUrl }) => {
      await pair(panelPage, server, { allowExport: true });
      const page = await startRecording({
        context,
        serviceWorker,
        server,
        url: servedUrl,
        project: 'Through the tools',
      });
      expect((await call(server, 'step_commit', { narration: 'Add it' })).ok).toBe(true);

      // The file is validated and linted as the lint's own command reads a file.
      const { path: file } = await exportFile(server);
      const { platform, findings } = lintFile(file);
      expect(platform).toBe('extension');
      expect(findings.filter((f) => f.class === 'fail')).toEqual([]);
      await page.close();
    },
  );

  served(
    'a password typed with spaces is nowhere in the export file, in whole or in part',
    async ({ context, serviceWorker, panelPage, server, servedUrl }) => {
      await pair(panelPage, server, { allowExport: true });
      const page = await startRecording({
        context,
        serviceWorker,
        server,
        url: servedUrl,
        project: 'Through the tools',
      });
      expect((await call(server, 'step_commit', { narration: 'Add it' })).ok).toBe(true);

      // Typed with the keys, spaces included, then a click elsewhere ends it.
      await page.click('#pw');
      await page.keyboard.type(SECRET);
      await page.click('#sign-in');
      await expect.poll(async () => (await call(server, 'status')).pending_actions).toBe(3);
      expect((await call(server, 'step_commit', { narration: 'Sign in' })).ok).toBe(true);

      const { path: file, text } = await exportFile(server);
      // Core CP-11: the action stays, the value is masked at capture time, and
      // the secret enters the file nowhere: not whole, not one of its words, not
      // two of them together. A key typed into a sensitive field is never a
      // `key` (ECP-6, `keydown`; ECP-9), so no space or letter of it is either.
      for (const part of [SECRET, ...SECRET_PARTS]) expect(text.includes(part)).toBe(false);
      const step = JSON.parse(text).recordings[0].steps[1];
      expect(step.actions.map((a) => [a.type, a.element?.id ?? null])).toEqual([
        ['click', 'pw'],
        ['type', 'pw'],
        ['click', 'sign-in'],
      ]);
      expect(step.actions[1].value).toBe('••••••••');
      expect(step.actions[1].element.redacted).toBe(true);
      expect(step.actions[1].element.text).toBeNull();
      expect(lintFile(file).findings.filter((f) => f.class === 'fail')).toEqual([]);
      // Nor did it pass through the server's own output.
      for (const part of [SECRET, ...SECRET_PARTS]) {
        expect(server.stdout().includes(part)).toBe(false);
        expect(server.stderr().includes(part)).toBe(false);
      }
      await page.close();
    },
  );
});
