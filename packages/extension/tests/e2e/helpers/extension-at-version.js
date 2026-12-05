/**
 * extension-at-version.js — a copy of the extension as a release at another
 * schema version would ship it.
 *
 * The stamp rule (session-format SF-13) accepts a file of a lower version of
 * the client's major, which a client at x.0.0 has none of. A release that
 * changes only the version carries it in two places: the packaged schema
 * (`version` and the `docent_format.schema_version` const) and the generated
 * validator's const. This copies the extension to a fresh temporary folder
 * and sets the version in both, so the copy's panel and worker read their own
 * stamp, and judge a file, exactly as such a release would.
 */

import os from 'os';
import path from 'path';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '../../..');
const SCHEMA = 'shared/session.schema.json';
const VALIDATOR = 'shared/generated/validate-extension.js';

/** The schema version the extension in the tree ships. */
export function ownVersion() {
  return JSON.parse(readFileSync(path.join(extensionPath, SCHEMA), 'utf8')).version;
}

/**
 * @param {string} version - the copy's schema version, `MAJOR.MINOR.PATCH`
 * @returns {{ path: string, remove: () => void }}
 */
export function extensionAtVersion(version) {
  const from = ownVersion();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'docent-ext-at-version-'));
  cpSync(extensionPath, dir, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(extensionPath, src).split(path.sep)[0];
      return rel !== 'tests' && rel !== 'node_modules' && rel !== 'coverage';
    },
  });

  const schemaFile = path.join(dir, SCHEMA);
  const schema = JSON.parse(readFileSync(schemaFile, 'utf8'));
  schema.version = version;
  schema.$defs.docent_format.properties.schema_version.const = version;
  writeFileSync(schemaFile, JSON.stringify(schema, null, 2));

  // The generated validator holds the version only as the stamp's const: in
  // the comparison and in the error it reports. Any other count means the
  // generator changed shape, and the copy would not be the release it stands for.
  const validatorFile = path.join(dir, VALIDATOR);
  const source = readFileSync(validatorFile, 'utf8');
  const quoted = JSON.stringify(from);
  const count = source.split(quoted).length - 1;
  if (count !== 2) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`expected the validator to hold ${quoted} twice, found ${count}`);
  }
  writeFileSync(validatorFile, source.split(quoted).join(JSON.stringify(version)));

  return { path: dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
