/**
 * setup-rust.test.js — the composite action that installs Rust in CI
 * (.github/actions/setup-rust), over stand-ins for rustup and rustc in a
 * scratch git repository. Holds what the CI guide states about the pinned
 * Rust version (docs/guides/ci.md §The Rust version is pinned): the step is
 * green only when the version rustc runs as is the one the root
 * rust-toolchain.toml names, and red when a second toolchain file is tracked.
 *
 * The script is tried on Linux alone, as its sibling's is; on Windows the
 * workflow's own jobs run it.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const SCRIPT = join(ROOT, '.github', 'actions', 'setup-rust', 'setup.sh');

const PINNED = '1.101.0';
const toolchainFile = (channel) =>
  `[toolchain]\nchannel = "${channel}"\nprofile = "minimal"\ncomponents = ["clippy", "rustfmt"]\n`;

/** rustup's stand-in: records each call, and answers the one question the script asks. */
const RUSTUP = [
  '#!/usr/bin/env bash',
  'echo "$*" >> "$CALLS"',
  'if [ "$1 $2" = "show active-toolchain" ]; then',
  '  echo "$RUSTC_VERSION-x86_64-unknown-linux-gnu (overridden by a toolchain file)"',
  'fi',
  '',
].join('\n');

/** rustc's stand-in: answers `--version` the way rustc words it. */
const RUSTC = [
  '#!/usr/bin/env bash',
  'echo "rustc $RUSTC_VERSION (4fe83d837 2026-12-22)"',
  '',
].join('\n');

describe(
  'setup-rust: the step is green only under the pinned Rust version',
  { skip: process.platform !== 'linux' && 'the script is tried on Linux alone' },
  () => {
    let dir;
    let repo;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'setup-rust-'));
      repo = join(dir, 'repo');
      mkdirSync(join(dir, 'bin'));
      mkdirSync(repo);
      for (const [name, text] of [
        ['rustup', RUSTUP],
        ['rustc', RUSTC],
      ]) {
        writeFileSync(join(dir, 'bin', name), text);
        chmodSync(join(dir, 'bin', name), 0o755);
      }
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    /** Writes the files into the scratch repository and has git track them. */
    function track(files) {
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(dirname(join(repo, rel)), { recursive: true });
        writeFileSync(join(repo, rel), text);
      }
      execFileSync('git', ['add', '.'], { cwd: repo });
    }

    const calls = () =>
      existsSync(join(dir, 'calls'))
        ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n')
        : [];
    const jobEnv = () => readFileSync(join(dir, 'github-env'), 'utf8');

    /** Runs the script in the repository, at its root unless `cwd` says where, with rustc answering `rustc`. */
    function run({ rustc = PINNED, env = {}, cwd = repo } = {}) {
      writeFileSync(join(dir, 'github-env'), '');
      return spawnSync('bash', [SCRIPT], {
        cwd,
        encoding: 'utf8',
        env: {
          PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
          CALLS: join(dir, 'calls'),
          RUSTC_VERSION: rustc,
          GITHUB_ENV: join(dir, 'github-env'),
          // git looks no further up than the scratch folder for a repository.
          GIT_CEILING_DIRECTORIES: dir,
          ...env,
        },
      });
    }

    it('installs what the file names, prints the version, and sets cargo up for the job', () => {
      track({ 'rust-toolchain.toml': toolchainFile(PINNED) });
      const result = run();
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.deepEqual(calls(), ['toolchain install --no-self-update', 'show active-toolchain']);
      assert.match(result.stdout, /^1\.101\.0-x86_64-unknown-linux-gnu /m);
      assert.match(result.stdout, /^rustc 1\.101\.0 /m);
      assert.equal(jobEnv(), 'CARGO_INCREMENTAL=0\nCARGO_TERM_COLOR=always\n');
    });

    it('leaves a cargo setting the job has made itself', () => {
      track({ 'rust-toolchain.toml': toolchainFile(PINNED) });
      const result = run({ env: { CARGO_INCREMENTAL: '1', CARGO_TERM_COLOR: 'never' } });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(jobEnv(), '');
    });

    it('fails when rustc runs as another version than the file names', () => {
      track({ 'rust-toolchain.toml': toolchainFile(PINNED) });
      const result = run({ rustc: '1.100.0' });
      assert.equal(result.status, 1);
      assert.match(result.stdout, /^::error::.*1\.100\.0.*1\.101\.0/m);
      assert.equal(jobEnv(), '');
    });

    it('fails when the file is missing, before anything is installed', () => {
      track({ 'README.md': 'no toolchain file\n' });
      const result = run();
      assert.equal(result.status, 1);
      assert.match(result.stdout, /^::error::.*rust-toolchain\.toml/m);
      assert.deepEqual(calls(), []);
    });

    it('fails when the channel is a moving name and not a version', () => {
      track({ 'rust-toolchain.toml': toolchainFile('stable') });
      const result = run();
      assert.equal(result.status, 1);
      assert.match(result.stdout, /^::error::.*stable/m);
    });

    it('reads the file at the root when the step runs in a folder below it', () => {
      track({ 'rust-toolchain.toml': toolchainFile(PINNED), 'packages/desktop/README.md': 'x\n' });
      const result = run({ cwd: join(repo, 'packages', 'desktop') });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    });

    it('leaves a file of that name alone when git does not track it', () => {
      // An installed package can carry one, and a fresh checkout holds only what is tracked.
      track({ 'rust-toolchain.toml': toolchainFile(PINNED) });
      mkdirSync(join(repo, 'node_modules', 'some-package'), { recursive: true });
      writeFileSync(
        join(repo, 'node_modules', 'some-package', 'rust-toolchain.toml'),
        toolchainFile('stable'),
      );
      const result = run();
      assert.equal(result.status, 0, result.stdout + result.stderr);
    });

    it('fails when git cannot read the checkout, before anything is installed', () => {
      track({
        'rust-toolchain.toml': toolchainFile(PINNED),
        'sub/rust-toolchain.toml': toolchainFile('stable'),
      });
      rmSync(join(repo, '.git'), { recursive: true, force: true });
      const result = run();
      assert.notEqual(result.status, 0);
      assert.deepEqual(calls(), []);
    });

    it('fails when git cannot list the files, before anything is installed', () => {
      track({
        'rust-toolchain.toml': toolchainFile(PINNED),
        'sub/rust-toolchain.toml': toolchainFile('stable'),
      });
      writeFileSync(join(repo, '.git', 'index'), 'not an index');
      const result = run();
      assert.notEqual(result.status, 0);
      assert.deepEqual(calls(), []);
    });

    it('fails for a second file on a path that is not valid UTF-8, in a UTF-8 locale', () => {
      // grep reads such a line as binary in a UTF-8 locale unless it is told the input is text.
      track({ 'rust-toolchain.toml': toolchainFile(PINNED) });
      const folder = Buffer.concat([Buffer.from(join(repo, 'a')), Buffer.from([0xff])]);
      mkdirSync(folder);
      writeFileSync(Buffer.concat([folder, Buffer.from('/rust-toolchain')]), 'stable\n');
      execFileSync('git', ['add', '-A'], { cwd: repo });
      const result = run({ env: { LC_ALL: 'C.UTF-8' } });
      assert.notEqual(result.status, 0);
      assert.deepEqual(calls(), []);
    });

    for (const second of [
      'rust-toolchain',
      'packages/desktop/src-tauri/rust-toolchain.toml',
      'packages/desktop/src-tauri/tools/bindgen/rust-toolchain',
      // A file system that ignores the case of letters, as Windows' does, opens these for rustup too.
      'packages/desktop/src-tauri/Rust-Toolchain.toml',
      'packages/desktop/RUST-TOOLCHAIN',
      // git writes a path with such a letter in quotes unless it is asked not to.
      'sub/æ/rust-toolchain.toml',
    ]) {
      it(`fails when a second toolchain file is tracked: ${second}`, () => {
        track({ 'rust-toolchain.toml': toolchainFile(PINNED), [second]: toolchainFile(PINNED) });
        const result = run();
        assert.equal(result.status, 1);
        assert.ok(
          result.stdout.includes(`::error::`) && result.stdout.includes(second),
          result.stdout,
        );
        assert.deepEqual(calls(), []);
      });
    }
  },
);
