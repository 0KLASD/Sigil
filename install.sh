#!/usr/bin/env sh
# Sigil installer: downloads the compiled binary for this platform and installs it as `sigil`.
#
#   curl -fsSL https://raw.githubusercontent.com/0KLASD/Sigil/main/install.sh | sh
#
# Binaries are attached to the repository's releases. Platforms without a compiled binary fall
# back to the source install, which needs Bun.
set -eu

REPO="0KLASD/Sigil"
BIN_DIR="${SIGIL_BIN_DIR:-$HOME/.local/bin}"
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$OS" in
  linux*) OS="linux" ;;
  darwin*) OS="darwin" ;;
  *) OS="$OS" ;;
esac
case "$ARCH" in
  aarch64|arm64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="x64" ;;
  armv7l|armhf) ARCH="arm64" ;;
  *) : ;;
esac
ASSET="sigil-${OS}-${ARCH}"

echo "looking for a Sigil release binary for ${OS}-${ARCH}…"
URL="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" \
  | grep -E '"browser_download_url": *"[^"]*'"${ASSET}"'"' \
  | head -1 \
  | sed -E 's/.*"(https[^"]+)".*/\1/')" || true

if [ -n "$URL" ]; then
  echo "downloading ${URL}…"
  mkdir -p "$BIN_DIR"
  curl -fsSL "$URL" -o "${BIN_DIR}/sigil.new"
  chmod +x "${BIN_DIR}/sigil.new"
  mv "${BIN_DIR}/sigil.new" "${BIN_DIR}/sigil"
  echo "installed: ${BIN_DIR}/sigil"
  case ":$PATH:" in
    *":${BIN_DIR}:"*) ;;
    *) echo "note: add ${BIN_DIR} to your PATH" ;;
  esac
  "${BIN_DIR}/sigil" --version
  exit 0
fi

# No compiled binary for this platform: run from source.
echo "no prebuilt binary for ${OS}-${ARCH}; running the source install (needs bun)."
if ! command -v bun >/dev/null 2>&1; then
  echo "bun not found. Install it first: https://bun.sh" >&2
  exit 1
fi
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git clone --depth 1 "https://github.com/${REPO}.git" "$TMP/Sigil"
cd "$TMP/Sigil"
sh script/install-sigil.sh
