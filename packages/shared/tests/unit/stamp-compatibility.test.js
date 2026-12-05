/**
 * stamp-compatibility.test.js — Unit tests for checkStampCompatibility
 * (sync schema-mismatch handling).
 *
 * The helper compares an incoming payload's docent_format stamp against the
 * local client's expected stamp and classifies any mismatch with an actionable
 * reason.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkStampCompatibility } from '../../lib/format-stamp.js';

const LOCAL = { platform: 'extension', schema_version: '2.0.0' };

describe('checkStampCompatibility', () => {
  it('accepts a matching stamp', () => {
    const r = checkStampCompatibility(
      { docent_format: { platform: 'extension', schema_version: '2.0.0' } },
      LOCAL,
    );
    assert.deepEqual(r, { compatible: true, reason: 'ok', message: null });
  });

  it('rejects a missing stamp', () => {
    const r = checkStampCompatibility({ project: {}, recordings: [] }, LOCAL);
    assert.equal(r.compatible, false);
    assert.equal(r.reason, 'missing');
    assert.equal(r.message, 'It is not a Docent export, or its format stamp is damaged.');
  });

  it('rejects a malformed stamp (non-string fields)', () => {
    const r = checkStampCompatibility(
      { docent_format: { platform: 42, schema_version: null } },
      LOCAL,
    );
    assert.equal(r.compatible, false);
    assert.equal(r.reason, 'missing');
  });

  it('rejects a different platform with an actionable message', () => {
    const r = checkStampCompatibility(
      { docent_format: { platform: 'desktop-windows', schema_version: '2.0.0' } },
      LOCAL,
    );
    assert.equal(r.compatible, false);
    assert.equal(r.reason, 'platform');
    assert.equal(
      r.message,
      'It was made by the Docent desktop app for Windows, not the Docent Chrome extension; open it there.',
    );
  });

  it('handles a null payload', () => {
    const r = checkStampCompatibility(null, LOCAL);
    assert.equal(r.compatible, false);
    assert.equal(r.reason, 'missing');
  });
});

// session-format SF-13: the stamp rule's outcome table, one case per row (and
// per edge of the version form). The local stamp is a mid-range version so a
// lower and a higher value exists in every position.
describe('checkStampCompatibility — the stamp rule (session-format SF-13)', () => {
  const HERE = { platform: 'extension', schema_version: '3.4.2' };
  const check = (schema_version) =>
    checkStampCompatibility({ docent_format: { platform: 'extension', schema_version } }, HERE);

  it('passes the same version', () => {
    assert.deepEqual(check('3.4.2'), { compatible: true, reason: 'ok', message: null });
  });

  it('passes a lower patch of the same major and minor', () => {
    assert.equal(check('3.4.0').compatible, true);
  });

  it('passes a lower minor of the same major', () => {
    assert.equal(check('3.0.0').compatible, true);
  });

  it('passes a lower minor with a higher patch (versions compare by major, then minor, then patch)', () => {
    assert.equal(check('3.3.9').compatible, true);
  });

  it('refuses a higher patch of the same major and minor, with an update reason', () => {
    const r = check('3.4.3');
    assert.equal(r.compatible, false);
    assert.equal(r.reason, 'higher');
    assert.equal(
      r.message,
      "It uses schema version 3.4.3, newer than this Docent's 3.4.2; update Docent.",
    );
  });

  it('refuses a higher minor of the same major', () => {
    const r = check('3.5.0');
    assert.equal(r.reason, 'higher');
  });

  it('refuses a higher major', () => {
    const r = check('4.0.0');
    assert.equal(r.compatible, false);
    assert.equal(r.reason, 'higher');
  });

  it('refuses a lower major, naming the major to open it in', () => {
    const r = check('2.9.9');
    assert.equal(r.compatible, false);
    assert.equal(r.reason, 'lower-major');
    assert.equal(
      r.message,
      "It uses schema version 2.9.9, an older major version than this Docent's 3.4.2; open it in a Docent release whose schema version is 2.x.",
    );
  });

  it('compares numerically, never as text (3.10.0 is higher than 3.4.2)', () => {
    assert.equal(check('3.10.0').reason, 'higher');
    assert.equal(
      checkStampCompatibility(
        { docent_format: { platform: 'extension', schema_version: '3.9.0' } },
        { platform: 'extension', schema_version: '3.10.0' },
      ).compatible,
      true,
    );
  });

  it('accepts the largest version the form allows', () => {
    const big = { platform: 'extension', schema_version: '999999999.999999999.999999999' };
    assert.equal(checkStampCompatibility({ docent_format: big }, big).compatible, true);
  });

  for (const malformed of [
    '3.4',
    '3.4.2.0',
    '3.4.2-rc.1',
    '3.4.2+build',
    'v3.4.2',
    ' 3.4.2',
    '3.4.2 ',
    '3.4.2\n',
    '03.4.2',
    '3.04.2',
    '3.4.02',
    '-3.4.2',
    '+3.4.2',
    '3..2',
    '3.4.',
    '3e0.4.2',
    '0x3.4.2',
    '3.4.2.',
    '1000000000.0.0',
    '3.4.1000000000',
    '３.4.2',
    '',
  ]) {
    it(`refuses a malformed schema_version ${JSON.stringify(malformed)}`, () => {
      const r = check(malformed);
      assert.equal(r.compatible, false);
      assert.equal(r.reason, 'missing');
      assert.equal(r.message, 'It is not a Docent export, or its format stamp is damaged.');
    });
  }

  it('refuses a non-string schema_version, a number included', () => {
    assert.equal(check(3).reason, 'missing');
    assert.equal(check(['3.4.2']).reason, 'missing');
  });

  it("reads only the stamp object's own fields (a prototype-borne stamp is no stamp)", () => {
    const inherited = Object.create({ platform: 'extension', schema_version: '3.4.2' });
    assert.equal(checkStampCompatibility({ docent_format: inherited }, HERE).reason, 'missing');
  });

  it('refuses another platform before judging the version', () => {
    const r = checkStampCompatibility(
      { docent_format: { platform: 'desktop-windows', schema_version: '2.9.9' } },
      HERE,
    );
    assert.equal(r.reason, 'platform');
  });

  it('names another platform even when its version is not of the form', () => {
    const r = checkStampCompatibility(
      { docent_format: { platform: 'desktop-windows', schema_version: '2.0' } },
      HERE,
    );
    assert.equal(r.reason, 'platform');
    assert.match(r.message, /^It was made by the Docent desktop app for Windows/);
  });

  it('names another platform even when its stamp has no version', () => {
    const r = checkStampCompatibility({ docent_format: { platform: 'desktop-windows' } }, HERE);
    assert.equal(r.reason, 'platform');
  });

  it('calls a stamp malformed when its platform is not a string, whatever its version', () => {
    const r = checkStampCompatibility(
      { docent_format: { platform: 7, schema_version: '3.4.2' } },
      HERE,
    );
    assert.equal(r.reason, 'missing');
  });

  it("throws when the client's own version is not of the form (the composer refuses one)", () => {
    assert.throws(
      () =>
        checkStampCompatibility(
          { docent_format: { platform: 'extension', schema_version: '3.4.2' } },
          { platform: 'extension', schema_version: '0.0.0-stub' },
        ),
      /own schema_version/,
    );
  });

  it('names an app it does not know without its internal key', () => {
    const r = checkStampCompatibility(
      { docent_format: { platform: 'desktop-linux', schema_version: '3.4.2' } },
      HERE,
    );
    assert.equal(
      r.message,
      'It was made by another Docent app, not the Docent Chrome extension; open it there.',
    );
  });
});
