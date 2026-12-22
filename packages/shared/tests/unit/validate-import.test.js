/**
 * validate-import.test.js — Unit tests for the shared ingestion validator
 * wrapper.
 *
 * Exercises validatePayload's bounds checks and its delegation to an injected
 * (stub) Ajv-standalone-style validator. The generated validators themselves are
 * exercised against real fixtures in the per-platform schema-validation tests.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePayload,
  checkImportFile,
  importFailureMessage,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_DEPTH,
} from '../../lib/validate-import.js';

/** A stub validator that always passes. */
function passValidator() {
  return true;
}
passValidator.errors = [];

/** A stub validator that always fails with a fixed Ajv-style error. */
function failValidator() {
  return false;
}
failValidator.errors = [{ instancePath: '/project', message: 'must have required property name' }];

const VALID = {
  docent_format: { platform: 'x', schema_version: '1' },
  project: {},
  recordings: [],
};

describe('validatePayload — non-object input', () => {
  it('rejects null', () => {
    const r = validatePayload(passValidator, null);
    assert.equal(r.valid, false);
    assert.match(r.errors[0], /not an object/);
  });

  it('rejects a string', () => {
    const r = validatePayload(passValidator, 'nope');
    assert.equal(r.valid, false);
  });

  it('rejects a number', () => {
    const r = validatePayload(passValidator, 42);
    assert.equal(r.valid, false);
  });
});

describe('validatePayload — delegates to the schema validator', () => {
  it('returns valid when the validator passes', () => {
    const r = validatePayload(passValidator, VALID);
    assert.deepEqual(r, { valid: true, errors: [] });
  });

  it('returns the validator errors, formatted, when it fails', () => {
    const r = validatePayload(failValidator, VALID);
    assert.equal(r.valid, false);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /\/project must have required property name/);
  });

  it('handles a failing validator with no errors array', () => {
    const bare = () => false;
    const r = validatePayload(bare, VALID);
    assert.equal(r.valid, false);
    assert.ok(r.errors.length >= 1);
  });
});

describe('validatePayload — size bound', () => {
  it('rejects a payload over maxBytes before validating', () => {
    let called = false;
    const spy = () => {
      called = true;
      return true;
    };
    spy.errors = [];
    // A tiny maxBytes makes any object exceed it.
    const r = validatePayload(spy, VALID, { maxBytes: 4 });
    assert.equal(r.valid, false);
    assert.match(r.errors[0], /exceeds 4 bytes/);
    assert.equal(called, false, 'should short-circuit before running the validator');
  });

  it('accepts a payload within maxBytes', () => {
    const r = validatePayload(passValidator, VALID, { maxBytes: MAX_IMPORT_BYTES });
    assert.equal(r.valid, true);
  });

  it('rejects a non-serializable (circular) payload', () => {
    const circular = { project: {}, recordings: [] };
    circular.self = circular;
    const r = validatePayload(passValidator, circular);
    assert.equal(r.valid, false);
    assert.match(r.errors[0], /not serializable/);
  });
});

describe('validatePayload — depth bound', () => {
  it('rejects a payload nested deeper than maxDepth', () => {
    // Build an object nested well past a small limit.
    const nested = {};
    let cursor = nested;
    for (let i = 0; i < 20; i++) {
      cursor.child = {};
      cursor = cursor.child;
    }
    const r = validatePayload(passValidator, nested, { maxDepth: 5 });
    assert.equal(r.valid, false);
    assert.match(r.errors[0], /nesting exceeds depth 5/);
  });

  it('accepts a payload within maxDepth', () => {
    const shallow = { a: { b: { c: 1 } } };
    const r = validatePayload(passValidator, shallow, { maxDepth: MAX_IMPORT_DEPTH });
    assert.equal(r.valid, true);
  });
});

/** A validator that records every value it was handed, then passes. */
function recordingValidator() {
  const seen = [];
  const validate = (data) => {
    seen.push(data);
    return true;
  };
  validate.errors = [];
  validate.seen = seen;
  return validate;
}

// session-format SF-13: the stamp rule has judged the version, so the schema's
// version const is checked against the client's own; nothing else changes.
describe("validatePayload — the stamp's version read as the client's own", () => {
  const OWN = { platform: 'extension', schema_version: '3.4.2' };
  const LOWER = {
    docent_format: { platform: 'extension', schema_version: '3.1.0' },
    project: { name: 'P' },
    recordings: [{ name: 'R' }],
  };

  it("hands the validator the payload with the client's own version and every other field as sent", () => {
    const validate = recordingValidator();
    const r = validatePayload(validate, LOWER, { localStamp: OWN });
    assert.deepEqual(r, { valid: true, errors: [] });
    const [handed] = validate.seen;
    assert.deepEqual(handed.docent_format, OWN);
    assert.equal(handed.project, LOWER.project, 'the project is the one sent, not a copy');
    assert.equal(handed.recordings, LOWER.recordings, 'the recordings are the ones sent');
  });

  it('leaves the payload it was given unchanged', () => {
    const before = structuredClone(LOWER);
    validatePayload(recordingValidator(), LOWER, { localStamp: OWN });
    assert.deepEqual(LOWER, before);
  });

  it('keeps any other stamp field for the validator to judge', () => {
    const validate = recordingValidator();
    const extra = { ...LOWER, docent_format: { ...LOWER.docent_format, sneaky: true } };
    validatePayload(validate, extra, { localStamp: OWN });
    assert.equal(validate.seen[0].docent_format.sneaky, true);
  });

  it('measures the size bound on the payload as given, not on the re-stamped value', () => {
    // The given stamp is one character longer than the client's own, so the
    // given payload is one over the bound and the re-stamped one would fit.
    const given = { ...LOWER, docent_format: { platform: 'extension', schema_version: '3.10.10' } };
    const own = { platform: 'extension', schema_version: '3.11.0' };
    const maxBytes = JSON.stringify(given).length - 1;
    const validate = recordingValidator();
    const r = validatePayload(validate, given, { localStamp: own, maxBytes });
    assert.equal(r.valid, false);
    assert.match(r.errors[0], /exceeds/);
    assert.equal(validate.seen.length, 0);
  });

  for (const [label, stamp, reason] of [
    ['a higher version', { platform: 'extension', schema_version: '99.0.0' }, /newer than/],
    ['a lower major', { platform: 'extension', schema_version: '2.9.9' }, /older major/],
    [
      'another platform',
      { platform: 'desktop-windows', schema_version: '3.4.2' },
      /^It was made by the Docent desktop app for Windows/,
    ],
    [
      'a malformed version',
      { platform: 'extension', schema_version: '3.4' },
      /^It is not a Docent export/,
    ],
  ]) {
    it(`refuses ${label} by the stamp rule and never re-stamps it for the validator`, () => {
      const validate = recordingValidator();
      const r = validatePayload(validate, { ...LOWER, docent_format: stamp }, { localStamp: OWN });
      assert.equal(r.valid, false);
      assert.equal(r.errors.length, 1);
      assert.match(r.errors[0], reason);
      assert.equal(validate.seen.length, 0);
    });
  }

  it('hands the payload over as it stands when no client stamp is given', () => {
    const validate = recordingValidator();
    validatePayload(validate, LOWER);
    assert.equal(validate.seen[0], LOWER);
  });
});

/** The smallest schema stampFromSchema reads the client's own stamp off. */
const schemaAt = (platform, schema_version) => ({
  $defs: {
    docent_format: {
      properties: { platform: { const: platform }, schema_version: { const: schema_version } },
    },
  },
});

describe('checkImportFile — the stamp rule, then validation (session-format SF-13)', () => {
  const SCHEMA = schemaAt('extension', '3.4.2');
  const file = (schema_version, platform = 'extension') => ({
    docent_format: { platform, schema_version },
    project: { name: 'P' },
    recordings: [],
  });

  it("imports a lower same-major file after validating it as the client's own version", () => {
    const validate = recordingValidator();
    const r = checkImportFile(file('3.1.0'), { validator: validate, schema: SCHEMA });
    assert.deepEqual(r, { accepted: true, reasons: [], warnings: [] });
    assert.equal(validate.seen[0].docent_format.schema_version, '3.4.2');
  });

  it('refuses a higher version with the stamp reason and never runs the validator', () => {
    const validate = recordingValidator();
    const r = checkImportFile(file('3.4.3'), { validator: validate, schema: SCHEMA });
    assert.equal(r.accepted, false);
    assert.deepEqual(r.reasons, [
      "It uses schema version 3.4.3, newer than this Docent's 3.4.2; update Docent.",
    ]);
    assert.equal(validate.seen.length, 0);
  });

  it('refuses a lower same-major file that fails validation with the validation errors, not a stamp reason', () => {
    const r = checkImportFile(file('3.1.0'), { validator: failValidator, schema: SCHEMA });
    assert.equal(r.accepted, false);
    assert.deepEqual(r.reasons, ['/project must have required property name']);
  });

  it('refuses a file over the bounds with the bound as its reason', () => {
    const r = checkImportFile(file('3.1.0'), {
      validator: passValidator,
      schema: SCHEMA,
      maxBytes: 4,
    });
    assert.equal(r.accepted, false);
    assert.match(r.reasons[0], /exceeds 4 bytes/);
  });

  it('still runs the stamp rule when the validator is unavailable, and says the rest was skipped', () => {
    const refused = checkImportFile(file('4.0.0'), { validator: null, schema: SCHEMA });
    assert.equal(refused.accepted, false);
    assert.match(refused.reasons[0], /newer/);

    const passed = checkImportFile(file('3.1.0'), { validator: null, schema: SCHEMA });
    assert.equal(passed.accepted, true);
    assert.equal(passed.warnings.length, 1);
    assert.match(passed.warnings[0], /validator unavailable/);
  });

  it("validates the file as it stands when the client's own stamp cannot be read off its schema", () => {
    const validate = recordingValidator();
    const given = file('3.1.0');
    const r = checkImportFile(given, { validator: validate, schema: {} });
    assert.equal(r.accepted, true);
    assert.equal(validate.seen[0], given, 'the validator judges the stamp it was sent');
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /own stamp/);
  });

  it("treats a client's own version not of the form as an unreadable own stamp", () => {
    const validate = recordingValidator();
    const given = file('3.1.0');
    const r = checkImportFile(given, { validator: validate, schema: schemaAt('extension', '3.4') });
    assert.equal(r.accepted, true);
    assert.equal(validate.seen[0], given, 'the validator judges the stamp it was sent');
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /own stamp/);
  });

  it('refuses a file that is not an object as no Docent export', () => {
    for (const data of [null, 42, 'text', [file('3.4.2')]]) {
      const r = checkImportFile(data, { validator: passValidator, schema: SCHEMA });
      assert.equal(r.accepted, false);
      assert.deepEqual(r.reasons, ['It is not a Docent export, or its format stamp is damaged.']);
    }
  });

  it('imports unchecked, saying so twice, when neither the validator nor the stamp is available', () => {
    const r = checkImportFile(file('9.9.9'), { validator: null, schema: null });
    assert.equal(r.accepted, true);
    assert.equal(r.warnings.length, 2);
  });
});

describe('importFailureMessage — the import refusal both panels show', () => {
  it('puts the reasons under one headline, the first five only', () => {
    const reasons = ['one', 'two', 'three', 'four', 'five', 'six'];
    assert.equal(
      importFailureMessage(reasons),
      'Import failed: file does not match the Docent format.\n\none\ntwo\nthree\nfour\nfive',
    );
  });
});

describe('importFailureMessage with a reason holding line breaks', () => {
  it('keeps each reason on one line', () => {
    assert.ok(
      importFailureMessage(['/a\n\nb must be string', 'c']).endsWith('\n\n/a b must be string\nc'),
    );
  });
});
