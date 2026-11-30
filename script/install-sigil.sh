#!/usr/bin/env sh
# Install the `sigil` command: a launcher that runs the fork's CLI on a runtime its native
# pieces can live in.
#
# On glibc Linux this is just `bun`. On Android/Termux the packaged Bun is bionic and cannot
# dlopen the OpenTUI render library (glibc .so); this script installs the official glibc Bun
# build under ~/.local/share/sigil-bun and points the launcher at it. The proot glibc loader
# (/lib/ld-linux-aarch64.so.1) runs it fine.
set -eu

REPO="$(cd "$(dirname "$0")/.." && pwd)"
BUN_VERSION="1.4.4"
LOCAL_BUN="$HOME/.local/share/sigil-bun/bun-linux-aarch64/bun"

if command -v bun >/dev/null 2>&1 && bun -e 'process.exit(process.platform === "linux" && process.arch === "arm64" && /ld-linux/.test(require("fs").readFileSync("/proc/self/exe").toString("latin1").slice(0, 4096)) ? 0 : 1)' 2>/dev/null; then
  BUN="bun"
elif [ -x "$LOCAL_BUN" ]; then
  BUN="$LOCAL_BUN"
else
  echo "installing glibc Bun $BUN_VERSION (linux-aarch64) under ~/.local/share/sigil-bun…"
  mkdir -p "$(dirname "$LOCAL_BUN")"
  case "$(uname -m)" in
    arm64|aarch64) BUN_ASSET="bun-linux-aarch64" ;;
    x86_64) BUN_ASSET="bun-linux-x64" ;;
    *) echo "unsupported arch: $(uname -m)" >&2; exit 1 ;;
  esac
  curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/$BUN_ASSET.zip" -o "$HOME/.local/share/sigil-bun/bun.zip"
  unzip -o -q "$HOME/.local/share/sigil-bun/bun.zip" -d "$HOME/.local/share/sigil-bun"
  BUN="$LOCAL_BUN"
fi

# Dependencies and the platform-filtered native packages (OpenTUI's renderer) install under the
# glibc runtime, which reports `linux` and therefore keeps them.
(cd "$REPO" && "$BUN" install)

mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/sigil" <<LAUNCHER
#!/usr/bin/env sh
exec "$BUN" run --cwd "$REPO/packages/cli" src/index.ts "\$@"
LAUNCHER
chmod +x "$HOME/.local/bin/sigil"
echo "installed: $(command -v sigil || echo "$HOME/.local/bin/sigil") ($($BUN --version) runtime)"
