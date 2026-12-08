#!/usr/bin/env bash
# Installs Zerogravity into the local VSCodium / VS Code build (Linux).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if ! command -v node >/dev/null; then
  if command -v nix >/dev/null; then
    exec nix develop "$root" -c "$0" "$@"
  fi
  echo "node not found. Run this inside 'nix develop'." >&2
  exit 1
fi

cli="${ZG_EDITOR_CLI:-}"
if [ -z "$cli" ]; then
  for c in codium code; do
    if command -v "$c" >/dev/null; then
      cli="$c"
      break
    fi
  done
fi
if [ -z "$cli" ]; then
  echo "VSCodium / VS Code CLI not found (codium or code)." >&2
  exit 1
fi

extdir="${ZG_EXT_DIR:-}"
if [ -z "$extdir" ]; then
  case "$(basename "$cli")" in
    code) extdir="$HOME/.vscode/extensions" ;;
    *) extdir="$HOME/.vscode-oss/extensions" ;;
  esac
fi

cd "$root"
npm run typecheck

vsix="$root/.zerogravity/zerogravity.vsix"
mkdir -p "$(dirname "$vsix")"
(cd "$root/packages/vscode-extension" &&
  npx --yes @vscode/vsce package --no-dependencies --allow-missing-repository -o "$vsix" >/dev/null)
"$cli" --install-extension "$vsix" --force

ext="$(ls -d "$extdir"/zerogravity.zerogravity-vscode-* 2>/dev/null | sort -V | tail -1)"
if [ -z "$ext" ]; then
  echo "Extension install not found in $extdir." >&2
  exit 1
fi

# The extension spawns the daemon from here. A symlink to the repo is enough
# because the daemon resolves its own real path before deciding to listen.
rm -rf "$ext/daemon-runtime"
ln -s "$root" "$ext/daemon-runtime"

# Same baked skills the Windows installer drops into the user profile.
mkdir -p "$HOME/.zerogravity/skills"
cp -r "$root/vscodium/baked-skills/." "$HOME/.zerogravity/skills/"

echo "Zerogravity installed. Open $cli and pick the Zerogravity icon in the Activity Bar."
