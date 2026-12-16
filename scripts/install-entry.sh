#!/usr/bin/env bash

fail() { printf '%s\n' "$1" >&2; exit 1; }

resolve_install_paths() {
  store=${BOATHOOK_STATE_DIR:-"$HOME/.boathook"}
  entry_dir=${BOATHOOK_BIN_DIR:-"$HOME/.local/bin"}
  [[ $store = /* && $entry_dir = /* ]] || fail '请为 BOATHOOK_STATE_DIR 和 BOATHOOK_BIN_DIR 使用绝对路径。'
  entry="$entry_dir/boathook"
}

check_command_entry() {
  if [[ -n ${BOATHOOK_EXPECTED_ENTRY-} && $(readlink -- "$entry") != "$BOATHOOK_EXPECTED_ENTRY" ]]; then
    fail 'boathook 命令入口在升级期间已更改，请重新检查版本后重试。'
  fi
  if [[ -e $entry || -L $entry ]]; then
    [[ -L $entry && ! -d $entry && $(readlink "$entry") == "$store/releases/"*/bin/boathook ]] ||
      fail "已有其他命令占用 $entry，请指定其他 BOATHOOK_BIN_DIR。"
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
  printf '已创建 %s。普通会话闲置 1 天后停机，闲置满 7 天后永久删除会话资料。注释掉 deleteIfIdleFor 可保留资料。\n' "$config"
  printf '新会话默认关闭 Chrome 本地网络访问检查。\n'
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
    fail '切换 boathook 命令入口失败，请检查安装目录权限。'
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
