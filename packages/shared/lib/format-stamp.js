/**
 * format-stamp.js — The self-describing `docent_format` stamp.
 *
 * Every `.docent.json` export and every dispatch payload carries a required
 * `docent_format: { platform, schema_version }` object at its root. It lets any
 * consumer pick the correct schema and route migrations without guessing which
 * Docent platform/version produced the file.
 *
 * The values are NOT hard-coded here — the composed platform schema is the
 * single source of truth. The composer pins `docent_format.platform` and
 * `docent_format.schema_version` as `const`s per platform (see
 * scripts/build-schemas.js); this helper reads them straight back off the schema
 * the producer already has in hand, so the stamp can never drift from the schema
 * it claims to conform to.
 *
 * The stamp rule (session-format SF-13) judges an incoming stamp against the
 * client's own: a file of the same platform and the same schema major, at the
 * client's version or a lower one, passes; a higher version (a higher patch
 * included), a lower major, another platform and a missing or damaged stamp
 * are refused, each with a reason the person can act on. Import and the sync
 * pull both run it (checkStampCompatibility).
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

/**
 * Build the `docent_format` stamp by reading the pinned consts off a composed
 * platform schema.
 *
 * @param {object} schema - a composed platform schema (with $defs.docent_format)
 * @returns {{ platform: string, schema_version: string }}
 * @throws {Error} if the schema does not carry the pinned stamp consts
 */
export function stampFromSchema(schema) {
  const props = schema?.$defs?.docent_format?.properties;
  const platform = props?.platform?.const;
  const schema_version = props?.schema_version?.const;
  if (typeof platform !== 'string' || typeof schema_version !== 'string') {
    throw new Error(
      'Cannot build docent_format stamp: schema is missing docent_format platform/schema_version consts',
    );
  }
  return { platform, schema_version };
}

/**
 * The version form of the stamp rule (session-format SF-13): three
 * non-negative decimal integers without leading zeros, at most nine digits
 * each, separated by single dots, and nothing else in the string. Nine digits
 * stay below 2^53, so `Number` reads each part exactly.
 */
const VERSION_FORM = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;

/**
 * Read a `schema_version` string as its three numbers, or null when it is not
 * of the stamp rule's version form.
 *
 * @param {unknown} version
 * @returns {[number, number, number] | null}
 */
function parseVersion(version) {
  if (typeof version !== 'string') return null;
  const match = VERSION_FORM.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/**
 * Whether a value is a `schema_version` of the stamp rule's version form. The
 * schema composer refuses a leaf version that is not, so a built client's own
 * stamp is always one the rule can read.
 *
 * @param {unknown} version
 * @returns {boolean}
 */
export function isSchemaVersion(version) {
  return parseVersion(version) !== null;
}

/**
 * Compare two parsed versions by major, then minor, then patch.
 *
 * @param {[number, number, number]} a
 * @param {[number, number, number]} b
 * @returns {number} negative when a is lower, 0 when equal, positive when higher
 */
function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * Read one of the stamp object's own string fields, never an inherited one.
 *
 * @param {unknown} stamp
 * @param {string} key
 * @returns {unknown}
 */
function ownField(stamp, key) {
  return stamp !== null && typeof stamp === 'object' && Object.hasOwn(stamp, key)
    ? stamp[key]
    : undefined;
}

/** The name a person knows each Docent app by; never the internal key. */
const APP_NAMES = Object.freeze({
  extension: 'the Docent Chrome extension',
  'desktop-windows': 'the Docent desktop app for Windows',
});

/**
 * @param {string} platform
 * @returns {string}
 */
function appName(platform) {
  return Object.hasOwn(APP_NAMES, platform) ? APP_NAMES[platform] : 'another Docent app';
}

/**
 * @typedef {Object} StampCheck
 * @property {boolean} compatible - true when the payload's stamp passes the stamp rule
 * @property {'ok'|'missing'|'platform'|'higher'|'lower-major'} reason - the outcome row
 * @property {string|null} message - the reason shown to the person, a whole
 *   sentence; null when compatible
 */

/**
 * The stamp rule (session-format SF-13), shared by import and the sync pull
 * (sync-protocol SP-8): compare an incoming payload's `docent_format` stamp
 * with the client's own, read off its composed schema. Its outcome rows:
 *   - `ok`          — this platform, the same major, the same or a lower version
 *   - `higher`      — this platform, a higher version (any major): update Docent
 *   - `lower-major` — this platform, a lower major
 *   - `platform`    — another Docent platform
 *   - `missing`     — no stamp, or a `schema_version` not of the version form
 * Where rows overlap, the platform decides first: a readable platform other
 * than the client's is `platform` whatever the version, then a version not of
 * the form is `missing`, then the comparison decides.
 *
 * @param {unknown} payload - the incoming payload (its `.docent_format` is read)
 * @param {{ platform: string, schema_version: string }} localStamp - from stampFromSchema(localSchema)
 * @returns {StampCheck}
 * @throws {Error} when the client's own version is not of the version form —
 *   a build defect the schema composer refuses (scripts/build-schemas.js), so
 *   the rule never misreports every file as damaged
 */
export function checkStampCompatibility(payload, localStamp) {
  const own = parseVersion(localStamp.schema_version);
  if (!own) {
    throw new Error(
      `Cannot run the stamp rule: the client's own schema_version ${JSON.stringify(localStamp.schema_version)} is not MAJOR.MINOR.PATCH`,
    );
  }
  const stamp = ownField(payload, 'docent_format');
  const platform = ownField(stamp, 'platform');
  const schemaVersion = ownField(stamp, 'schema_version');
  if (typeof platform === 'string' && platform !== localStamp.platform) {
    return {
      compatible: false,
      reason: 'platform',
      message: `It was made by ${appName(platform)}, not ${appName(localStamp.platform)}; open it there.`,
    };
  }
  const version = parseVersion(schemaVersion);
  if (typeof platform !== 'string' || !version) return MALFORMED;
  if (compareVersions(version, own) > 0) {
    return {
      compatible: false,
      reason: 'higher',
      message: `It uses schema version ${schemaVersion}, newer than this Docent's ${localStamp.schema_version}; update Docent.`,
    };
  }
  if (version[0] < own[0]) {
    return {
      compatible: false,
      reason: 'lower-major',
      message: `It uses schema version ${schemaVersion}, an older major version than this Docent's ${localStamp.schema_version}; open it in a Docent release whose schema version is ${version[0]}.x.`,
    };
  }
  return { compatible: true, reason: 'ok', message: null };
}

/** The `missing` outcome: no stamp, or a version not of the form. */
const MALFORMED = Object.freeze({
  compatible: false,
  reason: 'missing',
  message: 'It is not a Docent export, or its format stamp is damaged.',
});
