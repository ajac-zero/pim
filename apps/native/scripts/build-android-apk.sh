#!/usr/bin/env bash
# Builds a signed APK of Pim for Android into dist/, with Rune's Gradle-free packager (`rune android build`).
#
#   scripts/build-android-apk.sh                 debug build for arm64-v8a
#   scripts/build-android-apk.sh --release       optimised: what to put on a phone you use
#   scripts/build-android-apk.sh --abi x86_64    another ABI (an emulator's), repeatable or comma-separated
#
# Other options are passed to `rune android build`, such as `--keystore` to sign with your own key. Without one the APK
# is signed with a debug key kept in target/android, so a build from another checkout cannot be installed over it.
#
# Needs a JDK (keytool), kotlinc on PATH, and ANDROID_HOME (or ANDROID_SDK_ROOT) with a platform, build-tools 35 or
# newer, and an NDK. Builds Rune's CLI at the rev in Cargo.toml the first time.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

case " $* " in
*" --abi"*) ;;
*) set -- --abi arm64-v8a "$@" ;;
esac

previous=""
for arg in "$@"; do
  abis=""
  case "$previous:$arg" in
  --abi:*) abis="$arg" ;;
  *:--abi=*) abis="${arg#--abi=}" ;;
  esac
  for abi in ${abis//,/ }; do
    case "$abi" in
    arm64-v8a) rustup target add aarch64-linux-android ;;
    armeabi-v7a) rustup target add armv7-linux-androideabi ;;
    x86_64) rustup target add x86_64-linux-android ;;
    x86) rustup target add i686-linux-android ;;
    esac
  done
  previous="$arg"
done

rev="$(sed -n 's/^rune = { git = [^,]*, rev = "\([0-9a-f]*\)".*/\1/p' Cargo.toml)"
cli="$root/target/rune-cli/$rev"
if [ ! -x "$cli/bin/rune" ]; then
  cargo install --locked --git https://github.com/anomalyco/rune --rev "$rev" --root "$cli" rune-cli
fi

"$cli/bin/rune" android build \
  --manifest-path crates/pim-app/Cargo.toml \
  --android-manifest crates/pim-app/android/AndroidManifest.xml \
  --res crates/pim-app/android/res \
  --out-dir dist \
  "$@"
