#!/usr/bin/env bash
# Builds dist/Pim.app: the release binary in a macOS application bundle, ad-hoc signed (not notarized).
#
#   scripts/build-macos-app.sh                  build for this Mac and sign
#   scripts/build-macos-app.sh --no-sign        leave the bundle unsigned
#   scripts/build-macos-app.sh --binary PATH    use a binary already built, instead of running cargo
#   scripts/build-macos-app.sh --out DIR        put Pim.app in DIR (default: dist)
#
# The icon is assets/pim-icon.png (drawn from assets/pim-icon.svg). On a Mac it becomes Pim.icns with sips and iconutil; where
# those are missing (any other machine) the bundle is built with no icon and the script says so.
#
# Open the result with `open dist/Pim.app`. An ad-hoc signature lets it run on the Mac that built it; Gatekeeper asks
# first on another Mac (right-click, Open). Signing with a Developer ID and notarizing are separate steps.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$root/dist"
binary=""
sign=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-sign) sign=0 ;;
    --binary) binary="${2:?--binary needs a path}"; shift ;;
    --out) out="${2:?--out needs a folder}"; shift ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

if [[ -z "$binary" ]]; then
  if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "This builds a macOS app: run it on a Mac, or pass --binary with a binary built for macOS." >&2
    exit 1
  fi
  (cd "$root" && cargo build --release --locked -p pim-app)
  binary="$root/target/release/pim"
fi
[[ -f "$binary" ]] || { echo "no binary at $binary" >&2; exit 1; }

# The app's version is the workspace's; the build number counts commits, so each build of a checkout orders after the last.
version="$(sed -n 's/^version = "\(.*\)"/\1/p' "$root/Cargo.toml" | head -1)"
build="$(git -C "$root" rev-list --count HEAD 2>/dev/null || echo 1)"

app="$out/Pim.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$binary" "$app/Contents/MacOS/pim"
chmod 755 "$app/Contents/MacOS/pim"
printf 'APPL????' > "$app/Contents/PkgInfo"

# Pim.icns: every size macOS asks for, scaled from the 1024-point picture with sips, packed by iconutil.
icon_key=""
make_icon() {
  local source="$root/assets/pim-icon.png" set
  [[ -f "$source" ]] || { echo "no icon: $source is missing" >&2; return 0; }
  if ! command -v sips >/dev/null || ! command -v iconutil >/dev/null; then
    echo "skipping the icon: sips and iconutil exist only on macOS" >&2
    return 0
  fi
  set="$(mktemp -d)/Pim.iconset"
  mkdir -p "$set"
  local size
  for size in 16 32 128 256 512; do
    sips -z "$size" "$size" "$source" --out "$set/icon_${size}x${size}.png" >/dev/null
    sips -z "$((size * 2))" "$((size * 2))" "$source" --out "$set/icon_${size}x${size}@2x.png" >/dev/null
  done
  iconutil -c icns "$set" -o "$app/Contents/Resources/Pim.icns"
  rm -rf "$(dirname "$set")"
  icon_key="  <key>CFBundleIconFile</key><string>Pim</string>"
}
make_icon

cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>pim</string>
${icon_key}
  <key>CFBundleIdentifier</key><string>dev.pim.native</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Pim</string>
  <key>CFBundleDisplayName</key><string>Pim</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${build}</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><false/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>Pim listens to your microphone only when you ask an agent to use it, such as for dictation.</string>
  <key>NSScreenCaptureUsageDescription</key><string>Pim captures your screen only when you ask an agent to look at it or work on your computer.</string>
  <key>NSAccessibilityUsageDescription</key><string>Pim uses accessibility to click and type for an agent that is working on your computer, only while you let it.</string>
  <key>NSAppleEventsUsageDescription</key><string>Pim sends commands to other apps only when an agent working on your computer asks to, and you allow it.</string>
</dict>
</plist>
PLIST

if [[ "$sign" == 1 ]]; then
  if ! command -v codesign >/dev/null; then
    echo "codesign is not installed; pass --no-sign to build without it." >&2
    exit 1
  fi
  codesign --force --deep --sign - --timestamp=none "$app"
  codesign --verify --deep --strict "$app"
fi
command -v plutil >/dev/null && plutil -lint "$app/Contents/Info.plist" >/dev/null

echo "Built $app (version $version, build $build$([[ -n "$icon_key" ]] && echo ', with its icon')$([[ "$sign" == 1 ]] && echo ', ad-hoc signed'))"
