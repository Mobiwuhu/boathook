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

initialize_local_config() (
  local config="$store/config.json" tmp
  # Re-linking an existing state directory must not opt its sessions into removal.
  if [[ -e $config || -L $config || -d $store/sessions ]]; then return; fi
  tmp=$(mktemp "$store/.config.json.XXXXXX")
  trap 'rm -- "$tmp"' EXIT
  cat > "$tmp" <<'JSONC'
{
  "language": "en",
  "browser": {
    // Use [] to keep Chrome's local network access checks enabled.
    "chrome": { "args": ["--disable-features=LocalNetworkAccessChecks"] }
  },
  "session": {
    // Both times count from last use. Comment out either rule to disable it.
    // Stop Chrome after one idle day and keep the session data.
    "stopIfIdleFor": "1d",

    // After seven idle days, close Chrome if needed and delete the session.
    "deleteIfIdleFor": "7d"
  }
}
JSONC
  ln -- "$tmp" "$config"
  installer_print configCreated "$config"
  installer_print newSessionNetworkChecks
)

link_command_entry() {
  check_command_entry
  mkdir -p -- "$entry_dir"
  if [[ ! -L $entry ]]; then
    initialize_local_config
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
