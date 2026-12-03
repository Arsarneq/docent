/**
 * check-tauri-versions.test.js — Unit tests for the Tauri version-pair check:
 * the lockfile readers, the pairing of each `@tauri-apps/*` npm package with its
 * crate, the major.minor verdict, and the check run over the repository's own
 * lockfiles.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  crateFor,
  judge,
  main,
  readCargoVersions,
  readNpmVersions,
} from '../../../../scripts/check-tauri-versions.js';

const npmLock = (pkgs) => ({
  lockfileVersion: 3,
  packages: Object.fromEntries(
    Object.entries(pkgs).map(([name, version]) => [`node_modules/${name}`, { version }]),
  ),
});

const cargoLock = (crates) =>
  [
    'version = 4',
    '',
    ...Object.entries(crates).flatMap(([name, version]) => [
      '[[package]]',
      `name = "${name}"`,
      `version = "${version}"`,
      '',
    ]),
  ].join('\n');

describe('crateFor', () => {
  it('pairs @tauri-apps/api with the tauri crate', () => {
    assert.equal(crateFor('@tauri-apps/api'), 'tauri');
  });
  it('pairs a plugin package with its plugin crate', () => {
    assert.equal(crateFor('@tauri-apps/plugin-dialog'), 'tauri-plugin-dialog');
  });
  it('pairs nothing for a package with no crate (the CLI)', () => {
    assert.equal(crateFor('@tauri-apps/cli'), null);
  });
});

describe('readNpmVersions', () => {
  it('reads the top-level @tauri-apps packages and nothing else', () => {
    const lock = npmLock({ '@tauri-apps/api': '2.13.0', 'left-pad': '1.3.0' });
    lock.packages['node_modules/x/node_modules/@tauri-apps/api'] = { version: '1.0.0' };
    assert.deepEqual(readNpmVersions(lock), new Map([['@tauri-apps/api', '2.13.0']]));
  });
});

describe('readCargoVersions', () => {
  it('reads every package name and version', () => {
    const text = cargoLock({ tauri: '2.12.7', 'tauri-plugin-fs': '2.8.0' });
    assert.deepEqual(
      readCargoVersions(text),
      new Map([
        ['tauri', ['2.12.7']],
        ['tauri-plugin-fs', ['2.8.0']],
      ]),
    );
  });
});

describe('judge', () => {
  it('passes when major and minor match and only the patch differs', () => {
    const npm = new Map([['@tauri-apps/api', '2.13.0']]);
    const cargo = new Map([['tauri', ['2.13.4']]]);
    assert.deepEqual(judge(npm, cargo), []);
  });

  it('reds a minor mismatch, naming both versions', () => {
    const npm = new Map([['@tauri-apps/api', '2.13.0']]);
    const cargo = new Map([['tauri', ['2.12.7']]]);
    const findings = judge(npm, cargo);
    assert.equal(findings.length, 1);
    assert.match(findings[0], /@tauri-apps\/api 2\.13\.0/);
    assert.match(findings[0], /tauri 2\.12\.7/);
  });

  it('reds a major mismatch', () => {
    const npm = new Map([
      ['@tauri-apps/api', '2.13.0'],
      ['@tauri-apps/plugin-fs', '3.0.0'],
    ]);
    const cargo = new Map([
      ['tauri', ['2.13.0']],
      ['tauri-plugin-fs', ['2.8.0']],
    ]);
    assert.equal(judge(npm, cargo).length, 1);
  });

  it('reds an npm package whose crate is not in Cargo.lock', () => {
    const npm = new Map([
      ['@tauri-apps/api', '2.13.0'],
      ['@tauri-apps/plugin-shell', '2.3.0'],
    ]);
    const findings = judge(npm, new Map([['tauri', ['2.13.0']]]));
    assert.equal(findings.length, 1);
    assert.match(findings[0], /tauri-plugin-shell/);
  });

  it('reds when no @tauri-apps/api is found, so a moved lockfile cannot pass silently', () => {
    assert.match(judge(new Map(), new Map([['tauri', ['2.13.0']]]))[0], /@tauri-apps\/api/);
  });

  it('ignores a package with no crate', () => {
    const npm = new Map([
      ['@tauri-apps/api', '2.13.0'],
      ['@tauri-apps/cli', '9.9.9'],
    ]);
    assert.deepEqual(judge(npm, new Map([['tauri', ['2.13.0']]])), []);
  });
});

describe('main', () => {
  it('passes over the repository lockfiles', () => {
    const out = [];
    assert.equal(main({ log: (l) => out.push(l), error: (l) => out.push(l) }), 0, out.join('\n'));
  });
});
