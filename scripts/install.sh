#!/bin/sh
# One-step macOS/Linux installer for omsync (no git or Python pre-install required).
# Installs uv if missing, installs omsync from the latest GitHub Release wheels,
# initializes the ledger, mirrors the Chrome extension folder, and on macOS creates
# ~/Applications/omsync.app and ~/Applications/Update omsync.command.
set -eu

REPO="spinningyoyo/omsync"
NURSERY_REPO="spinningyoyo/omsync-nursery"
API_URL="https://api.github.com/repos/${REPO}/releases/latest"

say() {
    printf '\n==> %s\n' "$1"
}

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"

if ! command -v uv >/dev/null 2>&1; then
    say "Installing uv (Python package manager)"
    curl -LsSf https://astral.sh/uv/install.sh | sh
    export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
fi

TMP_DIR="$(mktemp -d)"
cleanup() {
    rm -rf "$TMP_DIR"
}
trap cleanup EXIT

say "Checking latest omsync release"
RELEASE_JSON="$TMP_DIR/release.json"
OMSYNC_WHL_URL=""
NURSERY_WHL_URL=""
SUMS_URL=""

if curl -fsSL -H "Accept: application/vnd.github+json" "$API_URL" -o "$RELEASE_JSON" 2>/dev/null; then
    OMSYNC_WHL_URL="$(grep -o '"browser_download_url":[[:space:]]*"[^"]*omsync-[^"]*\.whl"' "$RELEASE_JSON" | head -n 1 | sed 's/.*"\(https:[^"]*\)".*/\1/' || true)"
    NURSERY_WHL_URL="$(grep -o '"browser_download_url":[[:space:]]*"[^"]*omsync_nursery-[^"]*\.whl"' "$RELEASE_JSON" | head -n 1 | sed 's/.*"\(https:[^"]*\)".*/\1/' || true)"
    SUMS_URL="$(grep -o '"browser_download_url":[[:space:]]*"[^"]*sha256sums\.txt"' "$RELEASE_JSON" | head -n 1 | sed 's/.*"\(https:[^"]*\)".*/\1/' || true)"
fi

say "Installing omsync"
if [ -n "$OMSYNC_WHL_URL" ] && [ -n "$NURSERY_WHL_URL" ]; then
    OMSYNC_WHL="$TMP_DIR/$(basename "$OMSYNC_WHL_URL")"
    NURSERY_WHL="$TMP_DIR/$(basename "$NURSERY_WHL_URL")"
    curl -fsSL "$OMSYNC_WHL_URL" -o "$OMSYNC_WHL"
    curl -fsSL "$NURSERY_WHL_URL" -o "$NURSERY_WHL"
    if [ -n "$SUMS_URL" ]; then
        SUMS_FILE="$TMP_DIR/sha256sums.txt"
        curl -fsSL "$SUMS_URL" -o "$SUMS_FILE"
        (
            cd "$TMP_DIR"
            if command -v shasum >/dev/null 2>&1; then
                shasum -a 256 -c sha256sums.txt
            elif command -v sha256sum >/dev/null 2>&1; then
                sha256sum -c sha256sums.txt
            fi
        )
    fi
    uv tool install --python 3.12 --force --with "$NURSERY_WHL" "$OMSYNC_WHL"
else
    # Fallback when no wheel release is published yet: install from GitHub tarballs (no git needed).
    uv tool install --python 3.12 --force \
        --with "omsync-nursery @ https://github.com/${NURSERY_REPO}/archive/refs/heads/release.tar.gz" \
        "https://github.com/${REPO}/archive/refs/heads/main.tar.gz"
fi

OMSYNC_BIN="$(command -v omsync || printf '%s/.local/bin/omsync' "$HOME")"

say "Preparing your ledger"
"$OMSYNC_BIN" db upgrade

if [ "$(uname -s)" = "Darwin" ]; then
    say "Creating macOS app launcher in ~/Applications"
    APPS_DIR="$HOME/Applications"
    APP_DIR="$APPS_DIR/omsync.app"
    MACOS_DIR="$APP_DIR/Contents/MacOS"
    mkdir -p "$MACOS_DIR"

    cat > "$APP_DIR/Contents/Info.plist" << 'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key>
    <string>omsync</string>
    <key>CFBundleDisplayName</key>
    <string>omsync</string>
    <key>CFBundleIdentifier</key>
    <string>com.omsync.launcher</string>
    <key>CFBundleVersion</key>
    <string>1</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleExecutable</key>
    <string>omsync-launcher</string>
    <key>LSUIElement</key>
    <false/>
</dict>
</plist>
PLIST

    cat > "$MACOS_DIR/omsync-launcher" << 'LAUNCH'
#!/bin/sh
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
exec "$HOME/.local/bin/omsync" serve --open
LAUNCH
    chmod +x "$MACOS_DIR/omsync-launcher"

    UPDATER="$APPS_DIR/Update omsync.command"
    cat > "$UPDATER" << 'UPDATE'
#!/bin/sh
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
"$HOME/.local/bin/omsync" update
echo ""
read -r -p "Press Enter to close..." _
UPDATE
    chmod +x "$UPDATER"
fi

say "omsync is installed!"
if [ "$(uname -s)" = "Darwin" ]; then
    printf 'Open ~/Applications/omsync.app (or run `omsync serve --open`) to start.\n'
    printf 'To update later, quit omsync and double-click ~/Applications/Update omsync.command.\n'
else
    printf 'Run `omsync serve --open` to start, and `omsync update` to update later.\n'
fi
