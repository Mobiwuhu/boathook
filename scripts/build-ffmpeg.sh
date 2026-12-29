#!/bin/bash
set -euo pipefail

# Build one redistributable FFmpeg for both Patchright recording and MP4 export.
# Keep the exact sources and this script beside the executable in the release.
output=${1:?usage: build-ffmpeg.sh OUTPUT_DIRECTORY}
source_dir=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$output"
output=$(cd "$output" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/boathook-ffmpeg.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/src" "$work/prefix" "$output/sources"

download() {
  local name=$1 url=$2 expected=$3 actual
  if [[ -f "$source_dir/$name" ]]; then
    cp "$source_dir/$name" "$output/sources/$name"
  else
    curl -fsSL --retry 2 --max-time 180 -o "$output/sources/$name" "$url"
  fi
  if command -v sha256sum >/dev/null; then
    actual=$(sha256sum "$output/sources/$name" | cut -d' ' -f1)
  else
    actual=$(shasum -a 256 "$output/sources/$name" | cut -d' ' -f1)
  fi
  [[ $actual == "$expected" ]] || { echo "SHA-256 mismatch: $name" >&2; exit 1; }
  tar -xzf "$output/sources/$name" -C "$work/src"
}
download ffmpeg-n9.1.tar.gz https://codeload.github.com/FFmpeg/FFmpeg/tar.gz/refs/tags/n9.1 0ac7c9b9806b58eda00a528dcba316a2f33d291d949438900efa811d04b051bd
download x264-31e19f9.tar.gz https://codeload.github.com/mirror/x264/tar.gz/31e19f92f00c7003fa115047ce50978bc98c3a0d d053c9d86988d6bc78237ca5205865c5ddf99c98ef4cd9927eec8f6d388f6dd9
download libvpx-v1.17.0.tar.gz https://codeload.github.com/webmproject/libvpx/tar.gz/refs/tags/v1.17.0 1020f184046187baa2985dbde38e0691f49c44088bca7a1842b0236c6081dc0a

export PKG_CONFIG_PATH="$work/prefix/lib/pkgconfig"
if [[ $(uname -s) == Darwin ]]; then
  export MACOSX_DEPLOYMENT_TARGET=12.0
fi
jobs=${BOATHOOK_FFMPEG_JOBS:-4}
(cd "$work/src/x264-31e19f92f00c7003fa115047ce50978bc98c3a0d"
 ./configure --prefix="$work/prefix" --enable-static --enable-pic --disable-cli --disable-opencl
 make -j"$jobs" && make install)
(cd "$work/src/libvpx-1.17.0"
 ./configure --prefix="$work/prefix" --enable-static --disable-shared --disable-examples --disable-tools --disable-docs --disable-unit-tests
 make -j"$jobs" && make install)
(cd "$work/src/FFmpeg-n9.1"
 args=(--prefix="$work/prefix" --pkg-config-flags=--static --disable-autodetect --disable-network --disable-debug --disable-doc --disable-ffplay --disable-ffprobe --enable-gpl --enable-libx264 --enable-libvpx)
 if [[ $(uname -s) == Linux ]]; then args+=(--extra-ldflags=-static); fi
 ./configure "${args[@]}"
 make -j"$jobs" && make install)
cp "$work/prefix/bin/ffmpeg" "$output/ffmpeg"
cp "$0" "$output/sources/build-ffmpeg.sh"
cp "$work/src/FFmpeg-n9.1/COPYING.GPLv2" "$output/sources/COPYING.GPLv2"
cp "$work/src/x264-31e19f92f00c7003fa115047ce50978bc98c3a0d/COPYING" "$output/sources/COPYING.x264"
cp "$work/src/libvpx-1.17.0/LICENSE" "$output/sources/LICENSE.libvpx"
