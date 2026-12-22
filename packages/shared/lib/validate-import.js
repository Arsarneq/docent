/**
 * validate-import.js — Schema-validate untrusted ingested data before persist.
 *
 * The platform-agnostic half of untrusted-input schema validation. Imported `.docent.json`
 * files and pulled sync payloads are untrusted input; before any of it is
 * written into stored state it must validate against the published platform
 * schema. What each caller hands in differs by design: an import validates the
 * whole file, while the sync pull path validates each payload's
 * known-field projection — the transport layer where the sync protocol's
 * forward-compatibility rule is delivered (see packages/shared/sync-client.js).
 * The actual validator is generated (Ajv standalone, eval-free — see
 * scripts/build-validators.js) and injected here, so this module stays
 * platform-agnostic and testable with a stub validator.
 *
 * Design notes:
 *   - Reject-but-LOG: on failure we never persist, and we hand back the Ajv
 *     error list so the caller can surface it (console / SyncError) for
 *     traceability rather than failing silently.
 *   - Allowlist reconstruction: callers build the stored object from an explicit
 *     field allowlist rather than spreading `{...untrusted}`, so unknown/hostile
 *     top-level keys never reach storage even if a schema gap let them validate.
 *   - Bounds: a cheap size/− nesting guard runs before validation so a
 *     pathologically large or deep payload is rejected without doing the full
 *     (more expensive) schema walk — measured on the value the caller hands in,
 *     which is the raw file on import and the known-field projection on the
 *     sync pull.
 *
 * The stamp's version is judged by the stamp rule (lib/format-stamp.js), never
 * by the schema's version `const`: once the rule has passed a stamp, the
 * validator sees the client's own version in its place (session-format SF-13).
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { oneLine } from '../views/dialogs.js';
import { stampFromSchema, checkStampCompatibility, isSchemaVersion } from './format-stamp.js';

/** Max serialized size of a single ingested payload (10MB). */
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

/** Max nesting depth allowed in an ingested payload. */
export const MAX_IMPORT_DEPTH = 64;

/**
 * @typedef {Object} ValidationResult
 * @property {boolean} valid
 * @property {string[]} errors - human-readable error strings (empty when valid)
 */

/**
 * Compute the maximum nesting depth of a value. Bounded: stops descending once
 * `limit` is exceeded so a hostile deeply-nested payload can't make this
 * recursion itself the DoS. Returns `limit + 1` as soon as the limit is passed.
 *
 * @param {unknown} value
 * @param {number} limit
 * @returns {number}
 */
function depthOf(value, limit) {
  if (value === null || typeof value !== 'object') return 0;
  let max = 0;
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    const d = 1 + depthOf(child, limit);
    if (d > max) max = d;
    if (max > limit) return max; // short-circuit — no need to keep descending
  }
  return max;
}

/**
 * Format Ajv errors into short human-readable strings.
 * @param {Array<object>|null|undefined} ajvErrors
 * @returns {string[]}
 */
function formatAjvErrors(ajvErrors) {
  if (!Array.isArray(ajvErrors)) return ['unknown validation error'];
  return ajvErrors.map((e) => {
    const path = e.instancePath || '(root)';
    return `${path} ${e.message ?? 'is invalid'}`.trim();
  });
}

/**
 * Validate an ingested payload against a generated platform validator.
 *
 * Runs cheap bounds checks first (size, depth), then the schema validator.
 * Never throws on invalid input — returns a result the caller logs and acts on.
 *
 * @param {(data: unknown) => boolean & { errors?: object[] }} validator -
 *   a generated Ajv standalone validator (its `.errors` is read after a call)
 * @param {unknown} data - the untrusted parsed payload
 * @param {object} [opts]
 * @param {number} [opts.maxBytes=MAX_IMPORT_BYTES]
 * @param {number} [opts.maxDepth=MAX_IMPORT_DEPTH]
 * @param {{ platform: string, schema_version: string }} [opts.localStamp] - the
 *   client's own stamp: the stamp rule judges the payload's stamp against it
 *   first, and a stamp it passes is shown to the validator with this version
 *   in place of the payload's, every other field as sent. The bounds are
 *   measured on the payload as given.
 * @returns {ValidationResult}
 */
export function validatePayload(validator, data, opts = {}) {
  const { maxBytes = MAX_IMPORT_BYTES, maxDepth = MAX_IMPORT_DEPTH, localStamp } = opts;

  // The stamp rule judges the version before the validator sees the client's
  // own in its place (session-format SF-13), so no stamp it refuses is
  // re-stamped. It runs first, so a value that is not an object is refused
  // with its plain reason.
  if (localStamp) {
    const stamp = checkStampCompatibility(data, localStamp);
    if (!stamp.compatible) return { valid: false, errors: [stamp.message] };
  }

  if (data === null || typeof data !== 'object') {
    return { valid: false, errors: ['payload is not an object'] };
  }

  // Cheap bounds before the full schema walk.
  let serialized;
  try {
    serialized = JSON.stringify(data);
  } catch {
    return { valid: false, errors: ['payload is not serializable (circular?)'] };
  }
  if (serialized.length > maxBytes) {
    return {
      valid: false,
      errors: [`payload exceeds ${maxBytes} bytes (${serialized.length})`],
    };
  }
  if (depthOf(data, maxDepth) > maxDepth) {
    return { valid: false, errors: [`payload nesting exceeds depth ${maxDepth}`] };
  }

  const ok = validator(localStamp ? withOwnVersion(data, localStamp) : data);
  if (!ok) {
    return { valid: false, errors: formatAjvErrors(validator.errors) };
  }
  return { valid: true, errors: [] };
}

/**
 * A shallow copy of the payload whose stamp carries the client's own version:
 * the stamp's other fields and every other top-level field are the ones sent.
 *
 * @param {object} data
 * @param {{ schema_version: string }} localStamp
 * @returns {object}
 */
function withOwnVersion(data, localStamp) {
  const stamp = data.docent_format;
  if (stamp === null || typeof stamp !== 'object' || Array.isArray(stamp)) return data;
  return { ...data, docent_format: { ...stamp, schema_version: localStamp.schema_version } };
}

/**
 * @typedef {Object} ImportCheck
 * @property {boolean} accepted - true when the file may be imported
 * @property {string[]} reasons - why it is refused (the stamp rule's reason, a
 *   bound, or the validation errors); empty when accepted
 * @property {string[]} warnings - the checks that could not run, for the log
 */

/**
 * Import acceptance (session-format SF-13), the one implementation both
 * panels run: validatePayload with the client's own stamp read off its schema,
 * which runs the stamp rule, then the bounds and the schema validation. Its
 * two declared exceptions, each a warning: without the validator only the
 * stamp rule runs; without a readable own stamp (none on the schema, or a
 * version not of the version form) the validator judges the file with the
 * stamp it carries, so only the platform's exact version passes.
 *
 * @param {unknown} data - the parsed file (untrusted)
 * @param {object} deps
 * @param {((data: unknown) => boolean) & { errors?: object[] } | null} deps.validator - the generated platform validator, or null when it did not load
 * @param {object|null} deps.schema - the composed platform schema, or null/{} when it did not load
 * @param {number} [deps.maxBytes] - the size bound (tests)
 * @returns {ImportCheck}
 */
export function checkImportFile(data, { validator, schema, maxBytes }) {
  const warnings = [];
  const localStamp = readOwnStamp(schema);
  if (!localStamp) {
    warnings.push(
      'own stamp unavailable — the validator judges the file with the stamp it carries',
    );
  }
  if (!validator) {
    warnings.push('validator unavailable — the bounds and schema validation did not run');
    const stamp = localStamp ? checkStampCompatibility(data, localStamp) : { compatible: true };
    return stamp.compatible
      ? { accepted: true, reasons: [], warnings }
      : { accepted: false, reasons: [stamp.message], warnings };
  }
  const opts = { ...(localStamp && { localStamp }), ...(maxBytes !== undefined && { maxBytes }) };
  const { valid, errors } = validatePayload(validator, data, opts);
  return { accepted: valid, reasons: valid ? [] : errors, warnings };
}

/**
 * The client's own stamp read off its schema, or null when the schema carries
 * none or its version is not of the version form.
 *
 * @param {object|null} schema
 * @returns {{ platform: string, schema_version: string } | null}
 */
function readOwnStamp(schema) {
  try {
    const stamp = stampFromSchema(schema);
    return isSchemaVersion(stamp.schema_version) ? stamp : null;
  } catch {
    return null;
  }
}

/** How many refusal reasons the import message lists. */
const SHOWN_REASONS = 5;

/**
 * The message both panels show when checkImportFile refuses a file: one
 * headline, then the first reasons, one per line.
 *
 * @param {string[]} reasons - ImportCheck.reasons
 * @returns {string}
 */
export function importFailureMessage(reasons) {
  return `Import failed: file does not match the Docent format.\n\n${reasons.slice(0, SHOWN_REASONS).map(oneLine).join('\n')}`;
}
