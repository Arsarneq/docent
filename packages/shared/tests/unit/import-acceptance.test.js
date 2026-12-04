/**
 * import-acceptance.test.js — import acceptance (session-format SF-13) on each
 * platform's real composed schema: every row of the stamp rule's outcome
 * table, and a lower same-major file that the schema then refuses.
 *
 * Both panels import through the shared checkImportFile, so these cases run it
 * with each platform's schema and a validator compiled from that schema at a
 * client version with neighbours on every side (fixtures/platform-at-version.js).
 * The file under import is the platform's frozen export from an earlier
 * version of the same major (fixtures/<platform>/v<version>.docent.json).
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkImportFile } from '../../lib/validate-import.js';
import { buildImportedProject } from '../../lib/import-project.js';
import { buildExport } from '../../lib/export-project.js';
import { platformAtVersion } from '../fixtures/platform-at-version.js';

const FIXTURES_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../fixtures');

const PLATFORMS = [
  { key: 'extension', other: 'desktop-windows', fixture: 'extension/v3.0.0.docent.json' },
  { key: 'desktop-windows', other: 'extension', fixture: 'desktop-windows/v2.0.0.docent.json' },
];

for (const { key, other, fixture } of PLATFORMS) {
  describe(`import acceptance on ${key} (session-format SF-13)`, () => {
    const frozen = JSON.parse(readFileSync(resolve(FIXTURES_DIR, fixture), 'utf8'));
    const [major] = frozen.docent_format.schema_version.split('.').map(Number);
    const own = `${major}.4.2`;
    const { schema, validate } = platformAtVersion(key, own);
    const check = (data) => checkImportFile(data, { validator: validate, schema });
    const stamped = (schema_version, platform = key) => ({
      ...structuredClone(frozen),
      docent_format: { platform, schema_version },
    });

    it('imports a file of the same version', () => {
      assert.deepEqual(check(stamped(own)), { accepted: true, reasons: [], warnings: [] });
    });

    it('imports the frozen export of a lower version of the same major, as it stands', () => {
      assert.deepEqual(check(structuredClone(frozen)), {
        accepted: true,
        reasons: [],
        warnings: [],
      });
    });

    it("exports an imported lower same-major file under the client's own stamp (session-format SF-7)", () => {
      assert.equal(check(structuredClone(frozen)).accepted, true);
      const exported = buildExport(buildImportedProject([], structuredClone(frozen)), schema);
      assert.deepEqual(exported.docent_format, { platform: key, schema_version: own });
      assert.equal(validate(exported), true, JSON.stringify(validate.errors));
    });

    it('refuses a higher patch of the same major with the update reason', () => {
      const r = check(stamped(`${major}.4.3`));
      assert.equal(r.accepted, false);
      assert.deepEqual(r.reasons, [
        `schema version ${major}.4.3 is newer than this client's ${own} — update Docent`,
      ]);
    });

    it('refuses a higher major', () => {
      assert.match(check(stamped(`${major + 1}.0.0`)).reasons[0], /is newer than/);
    });

    it('refuses a lower major with the pinning reason', () => {
      const r = check(stamped(`${major - 1}.9.9`));
      assert.equal(r.accepted, false);
      assert.match(r.reasons[0], new RegExp(`open it in a Docent version of major ${major - 1}$`));
    });

    it('refuses a file of the other platform', () => {
      assert.match(check(stamped(own, other)).reasons[0], /different Docent platform/);
    });

    it('refuses a file with no stamp', () => {
      const { docent_format: _omit, ...stampless } = structuredClone(frozen);
      assert.deepEqual(check(stampless).reasons, ['missing or malformed docent_format stamp']);
    });

    it('refuses a schema_version not of the version form', () => {
      assert.deepEqual(check(stamped(`${major}.4`)).reasons, [
        'missing or malformed docent_format stamp',
      ]);
    });

    it('refuses a lower same-major file the schema refuses, with the validation errors as the reason', () => {
      // A key the earlier version left open on an action and the later one
      // types: the stamp passes, the value does not.
      const file = structuredClone(frozen);
      const action = file.recordings
        .flatMap((r) => r.steps)
        .flatMap((s) => s.actions ?? [])
        .find((a) => schema.$defs[`action_${a.type}`]?.properties?.held_keys);
      assert.ok(action, 'the frozen export holds an action that can carry held_keys');
      action.held_keys = 'not-an-array';
      const r = check(file);
      assert.equal(r.accepted, false);
      assert.ok(
        r.reasons.some((reason) => /held_keys must be array/.test(reason)),
        r.reasons.join('\n'),
      );
      assert.ok(!r.reasons.some((reason) => /schema version|stamp/.test(reason)));
    });
  });
}
