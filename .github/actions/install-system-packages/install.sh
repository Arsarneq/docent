#!/usr/bin/env bash
# Runs a command that installs Ubuntu packages so that a slow package mirror
# does not end the step. Called as root by action.yml beside it, with the
# command as its one argument.
#
# apt moves on to the next mirror of the runner's list only when a mirror gives
# an error or falls silent. One that sends a few kilobytes a second does
# neither, so the download gets a time limit here. The command runs first with
# apt set to download only, in several attempts, and then once for real. That
# last run refreshes the index again and finds its packages on the disk, but for
# one that changed in between. It has only the step's own bound, so no limit of
# this script can stop dpkg half way. apt keeps what an attempt has finished and resumes what it has begun, and
# it checks every package against Ubuntu's signed index, whichever mirror sent
# it.
set -euo pipefail

command=$1

# Above the slowest green install step seen on main (107 s; most take 7 to 40 s,
# the install itself included). Where a healthy download grows past it, the
# attempt ends and the next goes on from what is on the disk, so the step turns
# red only when all attempts together are too short. Then this number is to be
# raised, and with it the bound of each step that uses the action;
# install-system-packages.test.js holds the two together.
attempt_seconds=${ATTEMPT_SECONDS:-120}
kill_after=10
attempts=3

# The runner image's own list, one mirror a line with its priority.
mirrors=${APT_MIRRORS:-/etc/apt/apt-mirrors.txt}

download_only=$(mktemp)
trap 'rm -f "$download_only"' EXIT
echo 'APT::Get::Download-Only "true";' > "$download_only"

for ((attempt = 1; ; attempt++)); do
  # Temporary, taken out in the next commit: the first attempt ends in the
  # middle of the download, to show the change of mirror on a real runner.
  if [ -z "${ATTEMPT_SECONDS:-}" ]; then attempt_seconds=$((attempt == 1 ? 5 : 120)); fi
  echo "Downloading the packages (attempt $attempt of $attempts, at most $attempt_seconds s)"
  status=0
  # timeout signals the whole group it started, so apt ends with the command.
  APT_CONFIG=$download_only timeout --kill-after="$kill_after" "$attempt_seconds" \
    bash -e -c "$command" || status=$?
  if [ "$status" -eq 0 ]; then break; fi

  echo "The download did not finish (exit code $status; 124 or 137 is the time limit)"
  if [ "$attempt" -eq "$attempts" ]; then
    echo "::error::the packages could not be downloaded in $attempts attempts"
    exit 1
  fi
  if [ "$attempt" -eq 1 ] && [ -f "$mirrors" ] && grep -qv 'priority:1$' "$mirrors"; then
    sed -i '/priority:1$/d' "$mirrors"
    echo "Going on without the first mirror. Left on the list:"
    cat "$mirrors"
  fi
done

echo "Installing the packages"
bash -e -c "$command"
