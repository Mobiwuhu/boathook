#!/usr/bin/env bash
# The bootstrap installer also runs through bash before Bun is available.
installer_locale() {
  local config="${BOATHOOK_STATE_DIR:-$HOME/.boathook}/config.json"
  [[ -r $config ]] || return 0
  awk '
    {
      line = $0
      while (length(line)) {
        if (comment) {
          end = index(line, "*/")
          if (!end) break
          line = substr(line, end + 2)
          comment = 0
        } else if (sub(/^[[:space:]]+/, "", line)) continue
        else if (line ~ /^\/\//) break
        else if (sub(/^\/\*/, "", line)) comment = 1
        else {
          if (match(line, /^"([^"\\]|\\.)*"/)) token = substr(line, 1, RLENGTH)
          else token = substr(line, 1, 1)
          line = substr(line, length(token) + 1)
          if (depth == 1 && top == "{") {
            if (field == 2) {
              if (token == "\"zh-CN\"") language = "zh-CN"
              else language = "en"
              field = 0
            } else if (field == 1 && token == ":") field = 2
            else if ((previous == "{" || previous == ",") && token == "\"language\"") field = 1
          }
          if (token == "{" || token == "[") {
            if (depth == 0) top = token
            depth++
          } else if (token == "}" || token == "]") depth--
          previous = token
        }
      }
    }
    END { if (depth == 0 && !comment) print language }
  ' "$config"
}

installer_text() {
  case "${installer_language:-en}:$1" in
    # BEGIN GENERATED I18N
    en:absolutePaths) printf '%s' 'Use absolute paths for BOATHOOK_STATE_DIR and BOATHOOK_BIN_DIR.' ;;
    en:bundledBun) printf '%s' 'Bundled Bun %s' ;;
    en:chromeArchive) printf '%s' 'Chrome ZIP not found. Check BOATHOOK_CHROME_ARCHIVE.' ;;
    en:chromeDependencies) printf '%s' 'Could not read Chrome system dependencies. Check the Linux runtime.' ;;
    en:chromeDownload) printf '%s' 'Chrome download failed. Check your connection or provide a downloaded Chrome ZIP.' ;;
    en:chromeExecutable) printf '%s' 'Release Chrome is not executable. Check %s.' ;;
    en:chromeRelease) printf '%s' 'Chrome for Testing %s
%s
SHA-256 %s' ;;
    en:chromeSha) printf '%s' 'Chrome ZIP verification failed. Download it again.' ;;
    en:commandEntry) printf '%s' 'Command entry %s' ;;
    en:complete) printf '%s' 'Installation complete. Run %s --version to check the command entry.' ;;
    en:configCreated) printf '%s' 'Created %s. Regular sessions stop after one idle day and their data is permanently deleted after seven. Comment out deleteIfIdleFor to keep session data.' ;;
    en:coreVerification) printf '%s' 'Core file verification failed. Get the release archive again.' ;;
    en:entryChanged) printf '%s' 'The boathook command entry changed during the upgrade. Check the version and try again.' ;;
    en:entryOccupied) printf '%s' 'Another command already uses %s. Choose a different BOATHOOK_BIN_DIR.' ;;
    en:entryUpdateFailed) printf '%s' 'Could not switch the boathook command entry. Check the installation directory permissions.' ;;
    en:existingCore) printf '%s' 'A different build already exists at %s. Use a separate installation directory.' ;;
    en:existingVerification) printf '%s' 'Verification of the installed release failed. Check its installation directory.' ;;
    en:extractArchive) printf '%s' 'Extract the complete boathook release archive first.' ;;
    en:ffmpegDownload) printf '%s' 'FFmpeg download failed. Check your connection and try again.' ;;
    en:ffmpegExecutable) printf '%s' 'Release FFmpeg is not executable. Check %s.' ;;
    en:ffmpegRelease) printf '%s' 'FFmpeg %s
%s
SHA-256 %s' ;;
    en:ffmpegSha) printf '%s' 'FFmpeg ZIP verification failed. Download it again.' ;;
    en:installBun) printf '%s' 'Install Bun %s and try again.' ;;
    en:installTool) printf '%s' 'Install %s and try again.' ;;
    en:invalidChromeOverride) printf '%s' 'BOATHOOK_CHROME_EXECUTABLE must point to an executable Chrome.' ;;
    en:invalidManifest) printf '%s' 'The release manifest is invalid. Get the release archive again.' ;;
    en:invalidPluginFile) printf '%s' 'The release archive contains an invalid plugin filename.' ;;
    en:latestUsage) printf '%s' 'Usage: bash install.sh --latest [--yes].' ;;
    en:missingChromeLibraries) printf '%s' 'Install the missing Chrome system libraries listed above and run the installer again.' ;;
    en:newSessionNetworkChecks) printf '%s' 'New sessions disable Chrome local network access checks by default.' ;;
    en:noPlugins) printf '%s' 'none' ;;
    en:pluginIds) printf '%s' 'Plugins available by ID: %s' ;;
    en:pluginInstallFailed) printf '%s' 'Plugin installation failed. Check the release archive and run the installer again.' ;;
    en:pluginListFailed) printf '%s' 'Could not read the installed plugin list.' ;;
    en:readManifest) printf '%s' 'Could not read the release manifest. Check the platform and architecture.' ;;
    en:releaseChecksumDownload) printf '%s' 'Could not download the latest release checksum. Check your connection and try again.' ;;
    en:releaseChecksumFormat) printf '%s' 'The latest release checksum file has an invalid format.' ;;
    en:releaseDownload) printf '%s' 'Could not download the release archive. Check your connection and try again.' ;;
    en:releasePath) printf '%s' 'boathook %s → %s' ;;
    en:releaseSha) printf '%s' 'The archive failed SHA-256 verification. Download it again.' ;;
    en:releaseVerification) printf '%s' 'Release verification failed. Get the release archive again.' ;;
    en:switchBun) printf '%s' 'Switch to Bun %s and try again.' ;;
    en:unsupportedPlatform) printf '%s' 'boathook releases support Linux x86-64 and macOS on Apple Silicon or Intel.' ;;
    en:usage) printf '%s' 'Usage: bash install.sh [--dry-run|--yes].' ;;
    en:wrongPlatform) printf '%s' 'The archive does not match this platform or architecture.' ;;
    zh-CN:absolutePaths) printf '%s' '请为 BOATHOOK_STATE_DIR 和 BOATHOOK_BIN_DIR 使用绝对路径。' ;;
    zh-CN:bundledBun) printf '%s' '内置 Bun %s' ;;
    zh-CN:chromeArchive) printf '%s' '找不到 Chrome ZIP，请检查 BOATHOOK_CHROME_ARCHIVE。' ;;
    zh-CN:chromeDependencies) printf '%s' '无法读取 Chrome 的系统依赖，请检查 Linux 运行环境。' ;;
    zh-CN:chromeDownload) printf '%s' 'Chrome 下载失败，请检查网络或提供已下载的 Chrome ZIP。' ;;
    zh-CN:chromeExecutable) printf '%s' '发行版 Chrome 不可执行，请检查 %s。' ;;
    zh-CN:chromeRelease) printf '%s' 'Chrome for Testing %s
%s
SHA-256 %s' ;;
    zh-CN:chromeSha) printf '%s' 'Chrome ZIP 校验失败，请重新下载。' ;;
    zh-CN:commandEntry) printf '%s' '命令入口 %s' ;;
    zh-CN:complete) printf '%s' '安装完成。运行 %s --version 检查命令入口。' ;;
    zh-CN:configCreated) printf '%s' '已创建 %s。普通会话闲置 1 天后停机，闲置满 7 天后永久删除会话资料。注释掉 deleteIfIdleFor 可保留资料。' ;;
    zh-CN:coreVerification) printf '%s' '核心文件校验失败，请重新获取发行包。' ;;
    zh-CN:entryChanged) printf '%s' 'boathook 命令入口在升级期间已更改，请重新检查版本后重试。' ;;
    zh-CN:entryOccupied) printf '%s' '已有其他命令占用 %s，请指定其他 BOATHOOK_BIN_DIR。' ;;
    zh-CN:entryUpdateFailed) printf '%s' '切换 boathook 命令入口失败，请检查安装目录权限。' ;;
    zh-CN:existingCore) printf '%s' '已有不同内容的同版本核心 %s，请使用独立安装目录。' ;;
    zh-CN:existingVerification) printf '%s' '已有发行版本校验失败，请检查对应的安装目录。' ;;
    zh-CN:extractArchive) printf '%s' '请先解压完整的 boathook 发行包。' ;;
    zh-CN:ffmpegDownload) printf '%s' 'FFmpeg 下载失败，请检查网络后重试。' ;;
    zh-CN:ffmpegExecutable) printf '%s' '发行版 FFmpeg 不可执行，请检查 %s。' ;;
    zh-CN:ffmpegRelease) printf '%s' 'FFmpeg %s
%s
SHA-256 %s' ;;
    zh-CN:ffmpegSha) printf '%s' 'FFmpeg ZIP 校验失败，请重新下载。' ;;
    zh-CN:installBun) printf '%s' '请安装 Bun %s 后重试。' ;;
    zh-CN:installTool) printf '%s' '请安装 %s 后重试。' ;;
    zh-CN:invalidChromeOverride) printf '%s' 'BOATHOOK_CHROME_EXECUTABLE 必须指向可执行的 Chrome。' ;;
    zh-CN:invalidManifest) printf '%s' '发行清单无效，请重新获取发行包。' ;;
    zh-CN:invalidPluginFile) printf '%s' '发行包包含无效的插件文件名。' ;;
    zh-CN:latestUsage) printf '%s' '用法为 bash install.sh --latest [--yes]。' ;;
    zh-CN:missingChromeLibraries) printf '%s' 'Chrome 缺少上述系统库，请安装后重新运行。' ;;
    zh-CN:newSessionNetworkChecks) printf '%s' '新会话默认关闭 Chrome 本地网络访问检查。' ;;
    zh-CN:noPlugins) printf '%s' '无' ;;
    zh-CN:pluginIds) printf '%s' '可按 ID 启用的插件 %s' ;;
    zh-CN:pluginInstallFailed) printf '%s' '插件安装失败，请检查发行包后重新执行安装脚本。' ;;
    zh-CN:pluginListFailed) printf '%s' '无法读取已安装的插件清单。' ;;
    zh-CN:readManifest) printf '%s' '无法读取发行清单，请检查平台和架构。' ;;
    zh-CN:releaseChecksumDownload) printf '%s' '无法下载最新发行版的校验文件，请检查网络后重试。' ;;
    zh-CN:releaseChecksumFormat) printf '%s' '最新发行版的校验文件格式无效。' ;;
    zh-CN:releaseDownload) printf '%s' '无法下载发行包，请检查网络后重试。' ;;
    zh-CN:releasePath) printf '%s' 'boathook %s → %s' ;;
    zh-CN:releaseSha) printf '%s' '发行包的 SHA-256 校验失败，请重新下载。' ;;
    zh-CN:releaseVerification) printf '%s' '发行包校验失败，请重新获取发行包。' ;;
    zh-CN:switchBun) printf '%s' '请切换到 Bun %s 后重试。' ;;
    zh-CN:unsupportedPlatform) printf '%s' 'boathook 发行包适用于 Linux x86-64 和 macOS（Apple Silicon 或 Intel）。' ;;
    zh-CN:usage) printf '%s' '用法为 bash install.sh [--dry-run|--yes]。' ;;
    zh-CN:wrongPlatform) printf '%s' '发行包与此机器的平台或架构不匹配。' ;;
    # END GENERATED I18N
    *) return 1 ;;
  esac
}

installer_print() {
  local format
  format=$(installer_text "$1") || return
  shift
  printf "$format\n" "$@"
}

installer_fail() { installer_print "$@" >&2; exit 1; }
installer_language=$(installer_locale)

if [[ ${BASH_SOURCE[0]-$0} != "$0" ]]; then return 0; fi
set -euo pipefail
umask 077

machine=$(uname -m)
installer_command=(bash)
case "$(uname -s):$machine" in
  Linux:x86_64)
    platform=linux-x64
    checksum_command=(sha256sum)
    lock_command=(flock -x)
    ;;
  Darwin:arm64|Darwin:x86_64)
    platform=darwin-x64
    # A shell running under Rosetta reports x86_64 on Apple Silicon.
    if [[ $machine == arm64 || $(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null) == 1 ]]; then
      platform=darwin-arm64
      installer_command=(/usr/bin/arch -arm64 /bin/bash)
    fi
    checksum_command=(shasum -a 256)
    lock_command=(lockf)
    ;;
  *)
    installer_fail unsupportedPlatform
    ;;
esac

install_latest_release() (
  [[ $# -eq 0 || ( $# -eq 1 && $1 == --yes ) ]] || installer_fail latestUsage
  for tool in curl tar "${checksum_command[0]}"; do
    command -v "$tool" >/dev/null || installer_fail installTool "$tool"
  done

  releases=https://github.com/Mobiwuhu/boathook/releases
  release_info=$(curl -fsSL --retry 2 --max-time 30 "$releases/latest/download/boathook-$platform.sha256") ||
    installer_fail releaseChecksumDownload
  read -r checksum archive <<< "$release_info"
  archive_pattern="^boathook-$platform-([0-9]+\.[0-9]+\.[0-9]+)\.tar\.gz$"
  [[ $checksum =~ ^[0-9a-f]{64}$ && $archive =~ $archive_pattern ]] ||
    installer_fail releaseChecksumFormat
  tag="v${BASH_REMATCH[1]}"

  download_dir=$(mktemp -d)
  trap 'rm -rf -- "$download_dir"' EXIT
  curl -fsSL --retry 2 --max-time 180 --output "$download_dir/$archive" "$releases/download/$tag/$archive" ||
    installer_fail releaseDownload
  if ! (cd -- "$download_dir" &&
    printf '%s  %s\n' "$checksum" "$archive" | "${checksum_command[@]}" --check --status); then
    installer_fail releaseSha
  fi
  tar -xzf "$download_dir/$archive" -C "$download_dir"
  "${installer_command[@]}" "$download_dir/boathook-$platform/install.sh" "$@"
)

if [[ ${1-} == --latest ]]; then
  shift
  install_latest_release "$@"
  exit 0
fi

package_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
source "$package_dir/scripts/install-entry.sh"

case "${1-}" in
  ""|--dry-run|--yes) [[ $# -le 1 ]] || installer_fail usage ;;
  *) installer_fail usage ;;
esac
cd -- "$package_dir"
[[ -f manifest.json && -x bin/boathook ]] || installer_fail extractArchive
run_bun() { BUN_BE_BUN=1 ./bin/boathook "$@"; }
verify_release_runtime() {
  [[ -x "$1/chrome/chrome" ]] || installer_fail chromeExecutable "$1/chrome/chrome"
  [[ -x "$1/browsers/$ffmpeg_dir/$ffmpeg_exe" ]] || installer_fail ffmpegExecutable "$1/browsers/$ffmpeg_dir/$ffmpeg_exe"
  env -u BOATHOOK_CHROME_EXECUTABLE -u BUN_BE_BUN "$1/bin/boathook" --json doctor
}
tools=(curl unzip "${checksum_command[0]}" "${lock_command[0]}")
if [[ $platform == linux-x64 ]]; then tools+=(ldd); fi
for tool in "${tools[@]}"; do
  command -v "$tool" >/dev/null || installer_fail installTool "$tool"
done
"${checksum_command[@]}" --check --quiet checksums.txt || installer_fail releaseVerification
"${checksum_command[@]}" --check --quiet core-checksums.txt || installer_fail coreVerification

manifest_text=$(run_bun -e '
  const m = await Bun.file("manifest.json").json();
  console.log(m.version);
  console.log(m.platform);
  console.log(m.chrome.version);
  console.log(m.chrome.url);
  console.log(m.chrome.sha256);
  console.log(m.chrome.directory);
  console.log(m.bun);
  console.log(m.plugins.map(({ id }) => id).join(", ") || process.argv[1]);
  console.log(m.ffmpeg.url);
  console.log(m.ffmpeg.sha256);
  console.log(m.ffmpeg.directory);
  console.log(m.ffmpeg.executable);
' "$(installer_text noPlugins)") || installer_fail readManifest
manifest=()
while IFS= read -r line; do manifest+=("$line"); done <<< "$manifest_text"
[[ ${#manifest[@]} -eq 12 && ${manifest[0]} =~ ^[0-9]+\.[0-9]+\.[0-9]+$ &&
  ${manifest[4]} =~ ^[0-9a-f]{64}$ && ${manifest[5]} =~ ^chrome-(linux64|mac-arm64|mac-x64)$ &&
  ${manifest[9]} =~ ^[0-9a-f]{64}$ && ${manifest[10]} =~ ^ffmpeg-[0-9]+$ &&
  ${manifest[11]} =~ ^ffmpeg-(linux|mac)$ ]] ||
  installer_fail invalidManifest
[[ ${manifest[1]} == "$platform" ]] || installer_fail wrongPlatform

version=${manifest[0]}
ffmpeg_dir=${manifest[10]}
ffmpeg_exe=${manifest[11]}
resolve_install_paths
release="$store/releases/$version"
installer_print releasePath "$version" "$release"
installer_print commandEntry "$entry"
installer_print bundledBun "${manifest[6]}"
installer_print chromeRelease "${manifest[2]}" "${manifest[3]}" "${manifest[4]}"
installer_print ffmpegRelease "${ffmpeg_dir#ffmpeg-}" "${manifest[8]}" "${manifest[9]}"
installer_print pluginIds "${manifest[7]}"
if [[ ${1-} == --dry-run ]]; then
  BOATHOOK_STATE_DIR="$store" run_bun scripts/install-upgrade.js "" --inspect
  exit 0
fi

mkdir -p -- "$store/releases"
exec 9>"$store/releases/.install.lock"
"${lock_command[@]}" 9
check_command_entry
if [[ -d $release ]]; then
  cmp -s core-checksums.txt "$release/core-checksums.txt" || installer_fail existingCore "$release"
  (cd -- "$release" && "${checksum_command[@]}" --check --quiet core-checksums.txt) || installer_fail existingVerification
  verify_release_runtime "$release"
else
  stage=$(mktemp -d "$store/releases/.install-$version.XXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  archive=${BOATHOOK_CHROME_ARCHIVE:-"$stage/chrome.zip"}
  if [[ -z ${BOATHOOK_CHROME_ARCHIVE-} ]]; then
    curl -fsSL --retry 2 --max-time 180 --output "$archive" "${manifest[3]}" || installer_fail chromeDownload
  fi
  [[ -f $archive ]] || installer_fail chromeArchive
  read -r actual _ < <("${checksum_command[@]}" -- "$archive")
  [[ $actual == "${manifest[4]}" ]] || installer_fail chromeSha
  unzip -q "$archive" -d "$stage"
  mv -- "$stage/${manifest[5]}" "$stage/chrome"
  if [[ $archive == "$stage/chrome.zip" ]]; then rm -- "$archive"; fi
  curl -fsSL --retry 2 --max-time 45 --output "$stage/ffmpeg.zip" "${manifest[8]}" || installer_fail ffmpegDownload
  read -r actual _ < <("${checksum_command[@]}" -- "$stage/ffmpeg.zip")
  [[ $actual == "${manifest[9]}" ]] || installer_fail ffmpegSha
  mkdir -p -- "$stage/browsers/$ffmpeg_dir"
  unzip -q "$stage/ffmpeg.zip" -d "$stage/browsers/$ffmpeg_dir"
  rm -- "$stage/ffmpeg.zip"
  if [[ $platform == linux-x64 ]]; then
    ldd "$stage/chrome/chrome" > "$stage/libs.txt" || installer_fail chromeDependencies
    if grep -F 'not found' "$stage/libs.txt" >&2; then installer_fail missingChromeLibraries; fi
    rm -- "$stage/libs.txt"
  else
    # Chrome locates its frameworks relative to the executable inside the app.
    cat > "$stage/chrome/chrome" <<'MAC_CHROME_LAUNCHER'
#!/bin/bash
chrome_dir=$(dirname -- "$0")
exec "$chrome_dir/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" "$@"
MAC_CHROME_LAUNCHER
    chmod 755 "$stage/chrome/chrome"
  fi
  cp -R -- bin licenses scripts install.sh core-checksums.txt manifest.json "$stage/"
  verify_release_runtime "$stage"
  run_bun -e 'import { renameSync } from "node:fs"; renameSync(process.argv[1], process.argv[2]);' "$stage" "$release"
  trap - EXIT
fi
previous=""
if [[ -L $entry ]]; then
  current=$(readlink -- "$entry")
  if [[ "$current" != "$release/bin/boathook" ]]; then
    previous=$current
    upgrade_mode=${1-}
    if [[ ! -x $previous ]]; then
      previous="$release/bin/boathook"
      upgrade_mode=--check-stopped
    fi
    BOATHOOK_STATE_DIR="$store" run_bun scripts/install-upgrade.js "$previous" "$upgrade_mode"
  fi
fi
if [[ -z $previous ]]; then
  BOATHOOK_STATE_DIR="$store" run_bun scripts/install-upgrade.js "" --inspect
fi
BOATHOOK_STATE_DIR="$store" run_bun -e '
  const { plugins } = await Bun.file("manifest.json").json();
  const env = { ...process.env, BOATHOOK_SESSION: "" };
  delete env.BUN_BE_BUN;
  const binary = process.argv[1];
  for (const { id, version, file } of plugins) {
    if (!/^plugins\/[a-zA-Z0-9_.%+-]+\.tgz$/.test(file)) {
      throw new Error(process.argv[2]);
    }
    const existing = Bun.spawnSync([binary, "--json", "plugin", "list"], { env });
    if (existing.exitCode !== 0) throw new Error(process.argv[3]);
    if (JSON.parse(existing.stdout.toString()).data.some(
      (plugin) => plugin.id === id && plugin.version === version
    )) continue;
    const child = Bun.spawn([binary, "plugin", "install", process.cwd() + "/" + file], {
      env, stdout: "inherit", stderr: "inherit",
    });
    if (await child.exited !== 0) throw new Error(process.argv[4]);
  }
' "$release/bin/boathook" \
  "$(installer_text invalidPluginFile)" "$(installer_text pluginListFailed)" "$(installer_text pluginInstallFailed)"
if [[ -n $previous ]]; then
  BOATHOOK_STATE_DIR="$store" run_bun scripts/install-upgrade.js "$previous" --check-stopped
fi
BOATHOOK_STATE_DIR="$store" run_bun scripts/install-upgrade.js "$entry" --activate "$release/bin/boathook"
installer_print complete "$entry"
