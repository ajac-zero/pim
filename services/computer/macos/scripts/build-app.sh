#!/usr/bin/env bash
# Builds an unsigned, ad-hoc-signed PimOutpost.app bundle for Apple Silicon macOS (macOS 13+, target macOS 26.6).
# Usage:
#   ./services/computer/macos/scripts/build-app.sh [--release] [--bundle-node /path/to/node-arm64] [--out dist/PimOutpost.app]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
MACOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
COMPUTER_DIR="$(cd "$MACOS_DIR/.." && pwd)"

CONFIG="debug"
BUNDLE_NODE=""
OUT_APP="$MACOS_DIR/.build/PimOutpost.app"

while [[ $# -gt 0 ]]; do
	case "$1" in
		--release) CONFIG="release"; shift ;;
		--bundle-node) BUNDLE_NODE="${2:-}"; shift 2 ;;
		--out) OUT_APP="${2:-}"; shift 2 ;;
		*) echo "Unknown option: $1" >&2; exit 2 ;;
	esac
done

echo "Building Swift executables ($CONFIG)..."
swift build --package-path "$MACOS_DIR" -c "$CONFIG"
BIN_DIR="$(swift build --package-path "$MACOS_DIR" -c "$CONFIG" --show-bin-path)"

rm -rf "$OUT_APP"
mkdir -p "$OUT_APP/Contents/MacOS" "$OUT_APP/Contents/Resources/engine/triggers-adapters"

cp "$BIN_DIR/PimOutpostApp" "$OUT_APP/Contents/MacOS/PimOutpostApp"
cp "$BIN_DIR/pim-outpost-helper" "$OUT_APP/Contents/MacOS/pim-outpost-helper"
chmod 755 "$OUT_APP/Contents/MacOS/PimOutpostApp" "$OUT_APP/Contents/MacOS/pim-outpost-helper"

# Copy the portable TypeScript Outpost engine alongside the app bundle.
for file in pim-computer.ts macos-outpost.ts outpost-control.ts guest-terminal.ts pty-helper.py triggers-host.ts triggers-runtime.ts; do
	cp "$COMPUTER_DIR/$file" "$OUT_APP/Contents/Resources/engine/$file"
done
cp "$COMPUTER_DIR"/triggers-adapters/*.ts "$OUT_APP/Contents/Resources/engine/triggers-adapters/"

if [[ -n "$BUNDLE_NODE" ]]; then
	mkdir -p "$OUT_APP/Contents/Resources/node/bin"
	cp "$BUNDLE_NODE" "$OUT_APP/Contents/Resources/node/bin/node"
	chmod 755 "$OUT_APP/Contents/Resources/node/bin/node"
	echo "Bundled Node.js binary into $OUT_APP/Contents/Resources/node/bin/node"
else
	echo "NOTE: No --bundle-node binary supplied; the app will look for Node.js 22.18+ at /opt/homebrew/bin/node or /usr/local/bin/node."
fi

cat > "$OUT_APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>CFBundleExecutable</key>
	<string>PimOutpostApp</string>
	<key>CFBundleIdentifier</key>
	<string>dev.pim.outpost</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>Pim Outpost</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>0.2.0</string>
	<key>CFBundleVersion</key>
	<string>1</string>
	<key>LSMinimumSystemVersion</key>
	<string>13.0</string>
	<key>LSUIElement</key>
	<true/>
	<key>NSScreenCaptureUsageDescription</key>
	<string>Pim Outpost captures your screen on demand when you view your desktop or authorize an agent to read it.</string>
	<key>NSAppleEventsUsageDescription</key>
	<string>Pim Outpost interacts with apps on your Mac only when you explicitly grant permission.</string>
</dict>
</plist>
PLIST

if command -v codesign >/dev/null 2>&1; then
	codesign --force --deep --sign - "$OUT_APP"
	echo "Ad-hoc signed $OUT_APP (unsigned development build; not notarized)."
fi

echo "Built $OUT_APP"
