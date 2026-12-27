#!/usr/bin/env bash

if ! declare -F installer_print >/dev/null; then
  source "$(dirname -- "${BASH_SOURCE[0]}")/../install.sh"
fi

resolve_install_paths() {
  store=${BOATHOOK_STATE_DIR:-"$HOME/.boathook"}
  entry_dir=${BOATHOOK_BIN_DIR:-"$HOME/.local/bin"}
  [[ $store = /* && $entry_dir = /* ]] || installer_fail absolutePaths
  entry="$entry_dir/boathook"
}

check_command_entry() {
  if [[ -n ${BOATHOOK_EXPECTED_ENTRY-} && $(readlink -- "$entry") != "$BOATHOOK_EXPECTED_ENTRY" ]]; then
    installer_fail entryChanged
  fi
  if [[ -e $entry || -L $entry ]]; then
    [[ -L $entry && ! -d $entry && $(readlink "$entry") == "$store/releases/"*/bin/boathook ]] ||
      installer_fail entryOccupied "$entry"
  fi
}

link_command_entry() {
  check_command_entry
  mkdir -p -- "$entry_dir"
  if [[ ! -L $entry ]]; then
    ln -s -- "$1" "$entry"
    return
  fi
  local stage
  stage=$(mktemp -d "$entry_dir/.boathook-link.XXXXXX")
  if ! ln -s -- "$1" "$stage/boathook" || ! mv -f -- "$stage/boathook" "$entry"; then
    rm -f -- "$stage/boathook"
    rmdir -- "$stage"
    installer_fail entryUpdateFailed
  fi
  rmdir -- "$stage"
}

# Called by the installer while registration and cleanup are suspended.
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  set -euo pipefail
  umask 077
  resolve_install_paths
  check_command_entry
  if [[ -n ${2-} ]]; then ln -sfn -- "$2" "$1"; fi
  link_command_entry "$1"
fi
