/**
 * platform-at-version.js — one platform's composed schema, and a validator
 * compiled from it, as a client at a chosen schema version would ship them.
 *
 * The stamp rule (session-format SF-13) only shows its rows when the client's
 * own version has lower and higher neighbours, which the version on `main` may
 * not (x.0.0 has no lower same-major version). This sets the version on a clone
 * of the composed schema, pins the stamp `const` to it as the composer does, and
 * compiles the validator with the options scripts/build-validators.js uses.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import Ajv2020 from 'ajv/dist/2020.js';
import { composePlatform } from '../../../../scripts/build-schemas.js';

/**
 * @param {string} key - a platform key of build-schemas' PLATFORMS
 * @param {string} version - the client's own schema version, `MAJOR.MINOR.PATCH`
 * @returns {{ schema: object, validate: Function }}
 */
export function platformAtVersion(key, version) {
  const schema = structuredClone(composePlatform(key));
  schema.version = version;
  schema.$defs.docent_format.properties.schema_version.const = version;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  return { schema, validate: ajv.compile(schema) };
}
