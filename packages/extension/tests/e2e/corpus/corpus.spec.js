/**
 * corpus.spec.js — table-driven runner for the extension leg of the
 * scripted-truth capture corpus (corpus/ at the repo root; doctrine in
 * docs/verification/scripted-truth-corpus.md).
 *
 * One test per active extension session in corpus/manifest.json. Each test:
 *   1. launches a fresh persistent context at the FIXED corpus viewport,
 *   2. navigates to the session's start page on the fixed-port corpus server,
 *   3. flips recording on (extension capture-principles ECP-2, ECP-3) and
 *      waits for FRAME_READY newer than the navigation (scripted-truth-corpus
 *      STC-6),
 *   4. runs the session's committed input driver (extension capture-principles
 *      ECP-8, scripted-truth-corpus STC-7),
 *   5. assembles the export envelope through
 *      createProject/createRecording/createStep/addStepRecord → buildExport
 *      (scripted-truth-corpus STC-13),
 *   6. writes corpus/out/extension/<id>.docent.json, and
 *   7. asserts the comparator's findings for the session equal its committed
 *      known-diffs baseline entries — the truth-diff gate (retries:
 *      playwright.corpus.config.js; the CI re-check without retries:
 *      scripted-truth-corpus §Run surface).
 *
 * While a session's truth file does not exist yet (authoring), the truth-diff
 * gate is skipped with a loud warning; the corpus hygiene test in
 * packages/shared fails if an active manifest session lacks a truth file, so
 * nothing can ship half-authored.
 */

import { test as base, expect, chromium } from '../helpers/guarded-test.js';
import path from 'path';
import fs from 'fs';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'url';
import { waitForWorkerStart } from '../helpers/extension-started.js';
import {
  installReadyProbe,
  waitForFrameReady,
  waitForFrameReadySince,
} from '../helpers/frame-ready.js';
import { getPendingActions, waitForActionsToSettle } from '../helpers/extension-fixture.js';
import { createVectorCollector, buildVectors } from '../helpers/vector-snapshot.js';
import {
  createProject,
  createRecording,
  createStep,
  addStepRecord,
} from '../../../shared/lib/session.js';
import { buildExport } from '../../../shared/lib/export-project.js';
import { composePlatform } from '../../../../../scripts/build-schemas.js';
import {
  discoverSessions,
  compareSession,
  serializeFinding,
} from '../../../../../scripts/corpus-compare.js';
import { CORPUS_ORIGIN } from '../../../../../corpus/serve.js';
import {
  metaSchemaErrors,
  elementCheckErrors,
  formatMetaSchemaErrors,
} from '../../../../../corpus/lib/vector-meta-schema.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../../..');
const extensionPath = path.resolve(__dirname, '../../..');
const manifestPath = path.join(repoRoot, 'corpus', 'manifest.json');
const outDir = path.join(repoRoot, 'corpus', 'out');
const baselinePath = path.join(repoRoot, 'corpus', 'known-diffs.extension.json');

const sessions = discoverSessions(manifestPath, 'extension');
const schema = composePlatform('extension');

// Conformance-vector production is a superset mode of the corpus run, gated so
// truth production is byte-for-byte unaffected: only when CORPUS_VECTORS is set
// does the driver receive a live snapshot collector and the run emit + check
// vectors. Committed vectors live under corpus/sessions/<id>/vectors/; produced
// ones under the gitignored corpus/out/extension-vectors/.
const vectorsMode = !!process.env.CORPUS_VECTORS;
const vectorsOutDir = path.join(outDir, 'extension-vectors');

const test = base.extend({
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      headless: false, // extensions don't load headless
      viewport: { width: 1280, height: 720 }, // the corpus's fixed geometry
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--no-first-run',
        '--disable-default-apps',
        '--disable-popup-blocking',
      ],
    });
    await use(context);
    await context.close();
  },
  serviceWorker: async ({ context }, use) => {
    const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await installReadyProbe(sw);
    await waitForWorkerStart(sw);
    await use(sw);
  },
});

/** Navigate and wait until the recorder in the new document is live. */
async function gotoReady(page, serviceWorker, url) {
  const before = Date.now();
  await page.goto(url);
  await waitForFrameReadySince(serviceWorker, url, before);
}

for (const session of sessions) {
  const testFn = session.status === 'active' ? test : test.skip;
  testFn(session.id, async ({ context, serviceWorker }) => {
    const page = context.pages()[0] ?? (await context.newPage());
    const startUrl = `${CORPUS_ORIGIN}/${session.id}/${session.page}`;

    // Land on the start page first, then flip recording (extension
    // capture-principles ECP-2, ECP-3); readiness is then observed via
    // FRAME_READY.
    const beforeInject = Date.now();
    await page.goto(startUrl);
    await serviceWorker.evaluate(async () => {
      await chrome.storage.local.set({ recording: true, pendingActions: [], pendingCount: 0 });
    });
    await waitForFrameReadySince(serviceWorker, startUrl, beforeInject);

    const driver = await import(
      `file://${path.join(repoRoot, 'corpus', 'sessions', session.id, session.script)}`
    );
    // In vectors mode the driver marks its non-mutating vector-carrying actions;
    // in truth mode `vector` is null and every `vector?.mark(...)` is a no-op.
    const collector = vectorsMode ? createVectorCollector(page) : null;
    await driver.default({
      page,
      context,
      serviceWorker,
      origin: CORPUS_ORIGIN,
      sessionUrl: (file) => `${CORPUS_ORIGIN}/${session.id}/${file}`,
      gotoReady: (p, url) => gotoReady(p, serviceWorker, url),
      frameReady: (url) => waitForFrameReady(serviceWorker, url),
      frameReadySince: (url, since) => waitForFrameReadySince(serviceWorker, url, since),
      vector: collector,
    });

    await waitForActionsToSettle(serviceWorker, page);
    const actions = await getPendingActions(serviceWorker);
    await serviceWorker.evaluate(async () => {
      await chrome.storage.local.set({ recording: false });
    });

    if (vectorsMode && collector && collector.marks.length > 0) {
      const produced = buildVectors(session.id, collector.marks, actions);
      const producedDir = path.join(vectorsOutDir, session.id);
      fs.mkdirSync(producedDir, { recursive: true });
      const committedDir = path.join(repoRoot, 'corpus', 'sessions', session.id, 'vectors');
      for (const vector of produced) {
        const key = vector.vector_id.slice(session.id.length + 1);
        const serialized = JSON.stringify(vector, null, 2) + '\n';
        fs.writeFileSync(path.join(producedDir, `${key}.vector.json`), serialized);
        // Produce-stage meta-schema gate over the bytes just written, ahead of the
        // committed comparison. Soft, so a produced vector with no committed file
        // does not stop the session's remaining vectors or its truth envelope;
        // where a committed file exists, the comparison below still stops the loop.
        const schemaErrors = metaSchemaErrors(JSON.parse(serialized));
        expect
          .soft(
            schemaErrors.length === 0,
            `produced vector ${key} violates the vector meta-schema:\n${formatMetaSchemaErrors(schemaErrors)}`,
          )
          .toBe(true);
        // Where the meta-schema holds, the element check: the vector's
        // element_facts + locators against the platform's element definition
        // and the locator pair rule (scripted-truth-corpus STC-10).
        if (schemaErrors.length === 0) {
          const errors = elementCheckErrors(JSON.parse(serialized));
          expect
            .soft(
              errors.length === 0,
              `produced vector ${key} fails the element check:\n${formatMetaSchemaErrors(errors)}`,
            )
            .toBe(true);
        }
        const committedPath = path.join(committedDir, `${key}.vector.json`);
        if (fs.existsSync(committedPath)) {
          const committed = JSON.parse(fs.readFileSync(committedPath, 'utf8'));
          expect(
            isDeepStrictEqual(committed, vector),
            `produced vector ${key} does not match its committed file`,
          ).toBe(true);
        } else {
          console.warn(`corpus vectors: no committed ${session.id}/${key} yet — produced only`);
        }
      }
    }

    // Assemble through the real shared production path; fixture-style naming
    // so a bootstrap-copied truth needs only review, not renaming.
    const project = createProject(`corpus ${session.id}`);
    const recording = createRecording(project, session.id);
    addStepRecord(recording, createStep({ narration: session.id, step_number: 1, actions }));
    const envelope = buildExport(project, schema);

    fs.mkdirSync(path.join(outDir, 'extension'), { recursive: true });
    fs.writeFileSync(
      path.join(outDir, 'extension', `${session.id}.docent.json`),
      JSON.stringify(envelope, null, 2),
    );

    // Truth-diff gate: the comparator itself, against the committed
    // known-diffs baseline (retries: playwright.corpus.config.js).
    const truthPath = path.join(repoRoot, 'corpus', 'sessions', session.id, session.truth ?? 'truth.docent.json'); // prettier-ignore
    if (!fs.existsSync(truthPath)) {
      console.warn(`corpus: no truth for ${session.id} yet — produced only (authoring mode)`);
      return;
    }
    const { findings } = compareSession(
      { ...session, truthPath, overridesPath: session.overridesPath },
      outDir,
    );
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    expect(findings.map(serializeFinding).sort()).toEqual(baseline[session.id] ?? []);
  });
}
