#!/usr/bin/env bash
set -euo pipefail
umask 077

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
source "$repo/scripts/install-entry.sh"
resolve_install_paths
check_command_entry

cd -- "$repo"
bun_version=$(cat .bun-version)
command -v bun >/dev/null || installer_fail installBun "$bun_version"
[[ $(bun --version) == "$bun_version" ]] || installer_fail switchBun "$bun_version"
bun install --frozen-lockfile
if [[ -n ${BOATHOOK_CHROME_EXECUTABLE:-} ]]; then
  [[ -x $BOATHOOK_CHROME_EXECUTABLE ]] || installer_fail invalidChromeOverride
  bun ./node_modules/playwright/cli.js install ffmpeg
else
  chrome_args=(install chrome)
  if [[ $(uname -s) == Linux ]]; then chrome_args+=(--with-deps); fi
  bun ./node_modules/playwright/cli.js "${chrome_args[@]}"
fi
bun run build
if [[ $(uname -s) == Darwin ]]; then codesign -s - -f dist/boathook; fi

installer_language=$(BOATHOOK_STATE_DIR="$store" env -u BUN_BE_BUN ./dist/boathook --boathook-install language)
BOATHOOK_STATE_DIR="$store" env -u BUN_BE_BUN ./dist/boathook --boathook-install inspect
source_release="$store/releases/source/bin/boathook"
mkdir -p -- "$(dirname -- "$source_release")"
BOATHOOK_STATE_DIR="$store" env -u BUN_BE_BUN ./dist/boathook --boathook-install activate "$entry" "$source_release" "$repo/dist/boathook"
installer_print complete "$entry"
