#!/usr/bin/env bash
# Installs the Rust version the repository pins and makes sure it is the one in
# use. Called by action.yml beside it, in a checkout of the repository.
#
# rustup reads rust-toolchain.toml at the repository root for every cargo
# command run inside the checkout, and installs what that file names when it is
# asked to install without a name. Nothing here names a version: the file is
# its one home.
set -euo pipefail

# Each answer from git is taken on a line of its own, so that a git that cannot
# answer ends the step here, before anything is installed.
root=$(git rev-parse --show-toplevel)
cd "$root"

file=rust-toolchain.toml

# rustup takes the toolchain file nearest to where a command runs, and a file
# named rust-toolchain wins over the one beside it. A second file would
# therefore decide for a part of the tree, or for all of it, without a word in
# the log. Read from git, so that only what is committed counts, with -z, so
# that git writes every path as it is. The case of letters is ignored, because
# a file system that ignores it opens such a file for rustup too. grep gets
# -a, so that it reads a path that is not valid UTF-8 as text too. It ends
# with 1 when it finds nothing, and only that passes.
tracked=$(git ls-files -z | tr '\0' '\n')
others=$(printf '%s\n' "$tracked" | { grep -aiE '(^|/)rust-toolchain(\.toml)?$' || [ $? -eq 1 ]; } | { grep -avxF "$file" || [ $? -eq 1 ]; })
if [ -n "$others" ]; then
  echo "::error::A second toolchain file is tracked: $(echo "$others" | tr '\n' ' '). $file at the root is the only one the repository keeps."
  exit 1
fi

if [ ! -f "$file" ]; then
  echo "::error::$file is missing at the repository root, so no Rust version is pinned."
  exit 1
fi
pinned=$(sed -n 's/^channel[[:space:]]*=[[:space:]]*"\(.*\)"[[:space:]]*$/\1/p' "$file")

rustup toolchain install --no-self-update

rustup show active-toolchain
rustc --version
# A version is what rustc prints of itself. A channel that moves, such as
# stable, is no version, and neither is a version that an environment variable
# or an override put in the file's place, so both end here.
active=$(rustc --version | cut -d ' ' -f 2)
if [ "$active" != "$pinned" ]; then
  echo "::error::rustc runs as $active, and $file names \"$pinned\". The file's channel must be one full version, and nothing may put another in its place."
  exit 1
fi

# For the rest of the job, unless the job has set them itself: no incremental
# builds, which a run that starts from a clean or cached tree only pays for,
# and colors in cargo's output.
if [ -n "${GITHUB_ENV:-}" ]; then
  if [ -z "${CARGO_INCREMENTAL+set}" ]; then echo CARGO_INCREMENTAL=0 >> "$GITHUB_ENV"; fi
  if [ -z "${CARGO_TERM_COLOR+set}" ]; then echo CARGO_TERM_COLOR=always >> "$GITHUB_ENV"; fi
fi
