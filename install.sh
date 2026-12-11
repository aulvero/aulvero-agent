#!/usr/bin/env bash
# Install Aulvero, the small AI assistant that runs on your computer.
#
#   curl -fsSL https://raw.githubusercontent.com/aulvero/aulvero-agent/main/install.sh | bash
#
# Options (after `bash -s --`):
#   --version <x.y.z>           install that release instead of the latest one
#   --ref <branch|tag|commit>   build from the source code instead (for development)
#   --uninstall                 remove Aulvero (keeps your settings and models in ~/.aulvero)
#
# What it does: downloads the latest release from GitHub (built and tested by CI, checked against
# its SHA-256) into ~/.local/share/aulvero, and puts an `aulvero` command in ~/.local/bin. It needs Node.js 22 or newer: if yours is missing or older, it
# downloads a private copy of Node (checked against nodejs.org's checksums) that only Aulvero uses.
# Nothing is installed system-wide and nothing needs sudo. Run it again to update.

set -euo pipefail

REPO="${AULVERO_REPO:-aulvero/aulvero-agent}"
REF="${AULVERO_REF:-}"
WANT_VERSION=""
DIR="${AULVERO_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/aulvero}"
BIN="${AULVERO_BIN_DIR:-$HOME/.local/bin}"
NODE_LINE="latest-v24.x"
NODE_MIN=22
QUIET=0

if [ -t 1 ]; then
  BOLD=$'\033[1m' DIM=$'\033[2m' RED=$'\033[31m' GREEN=$'\033[32m' YELLOW=$'\033[33m' RESET=$'\033[0m'
else
  BOLD="" DIM="" RED="" GREEN="" YELLOW="" RESET=""
fi

say() { [ "$QUIET" = 1 ] || printf '%s\n' "$*"; }
step() { [ "$QUIET" = 1 ] || printf '%s›%s %s\n' "$DIM" "$RESET" "$*"; }
warn() { printf '%s!%s %s\n' "$YELLOW" "$RESET" "$*" >&2; }
die() {
  printf '%s✗%s %s\n' "$RED" "$RESET" "$*" >&2
  exit 1
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

node_major() { "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

# Node.js 22+: the one on PATH if it is recent enough, otherwise a private copy in $DIR/node.
ensure_node() {
  if [ -x "$DIR/node/bin/node" ] && [ "$(node_major "$DIR/node/bin/node")" -ge "$NODE_MIN" ]; then
    NODE="$DIR/node/bin/node"
  elif command -v node >/dev/null 2>&1 && [ "$(node_major node)" -ge "$NODE_MIN" ]; then
    NODE="$(command -v node)"
  else
    local os arch
    case "$(uname -s)" in
      Darwin) os=darwin ;;
      Linux) os=linux ;;
      *) die "Aulvero's installer supports macOS and Linux. Elsewhere: install Node.js 22+ and run npm install -g aulvero" ;;
    esac
    case "$(uname -m)" in
      arm64 | aarch64) arch=arm64 ;;
      x86_64 | amd64) arch=x64 ;;
      *) die "no Node.js build for $(uname -m): install Node.js 22+ yourself and run this again" ;;
    esac
    step "Node.js 22+ not found: downloading a private copy for Aulvero ($os-$arch)"
    local base="https://nodejs.org/dist/$NODE_LINE" sums file want tmp
    sums="$(curl -fsSL "$base/SHASUMS256.txt")" || die "couldn't reach nodejs.org"
    file="$(printf '%s\n' "$sums" | awk -v p="-$os-$arch.tar.gz" '$2 ~ p"$" {print $2; exit}')"
    want="$(printf '%s\n' "$sums" | awk -v f="$file" '$2 == f {print $1}')"
    [ -n "$file" ] && [ -n "$want" ] || die "no Node.js build for $os-$arch"
    tmp="$(mktemp -d)"
    curl -fsSL "$base/$file" -o "$tmp/node.tar.gz" || die "couldn't download $file"
    [ "$(sha256 "$tmp/node.tar.gz")" = "$want" ] || die "the Node.js download doesn't match its checksum"
    mkdir -p "$tmp/x"
    tar -xzf "$tmp/node.tar.gz" -C "$tmp/x" --strip-components 1
    rm -rf "$DIR/node"
    mv "$tmp/x" "$DIR/node"
    rm -rf "$tmp"
    NODE="$DIR/node/bin/node"
  fi
  export PATH="$(dirname "$NODE"):$PATH"
  command -v npm >/dev/null 2>&1 || die "npm is missing next to $NODE"
}

shell_rc() {
  case "$(basename "${SHELL:-}")" in
    zsh) echo "${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash) if [ "$(uname -s)" = Darwin ]; then echo "$HOME/.bash_profile"; else echo "$HOME/.bashrc"; fi ;;
    fish) echo "$HOME/.config/fish/config.fish" ;;
    *) echo "" ;;
  esac
}

# Make sure `aulvero` can be found: add ~/.local/bin to PATH in the shell's startup file.
ensure_path() {
  case ":$PATH:" in *":$BIN:"*) return 0 ;; esac
  local rc line shown="$BIN"
  rc="$(shell_rc)"
  case "$BIN" in "$HOME"/*) shown="\$HOME${BIN#"$HOME"}" ;; esac
  if [ -z "$rc" ] || [ "${AULVERO_NO_MODIFY_PATH:-0}" = 1 ]; then
    warn "$BIN isn't in your PATH: add it to your shell's startup file."
    return 0
  fi
  if [ "${rc##*.}" = fish ]; then line="fish_add_path $shown"; else line="export PATH=\"$shown:\$PATH\""; fi
  if ! grep -qsF "$line" "$rc"; then
    mkdir -p "$(dirname "$rc")"
    printf '\n# Aulvero\n%s\n' "$line" >>"$rc"
    step "added $BIN to your PATH in $rc"
  fi
  NEW_SHELL=1
}

uninstall() {
  rm -rf "$DIR/app" "$DIR/app.old" "$DIR/node" "$DIR/staging" "$DIR/install.json" "$DIR/install.log"
  rmdir "$DIR" 2>/dev/null || true
  if [ -f "$BIN/aulvero" ] && grep -qs "aulvero-installer" "$BIN/aulvero"; then rm -f "$BIN/aulvero"; fi
  say "${GREEN}✓${RESET} Aulvero is uninstalled."
  say "  Your settings, conversations and downloaded models are still in ~/.aulvero: delete that folder to remove them too."
}

# Build from the source code of a branch, tag or commit (for development).
fetch_source() {
  say "${BOLD}Installing Aulvero${RESET} ${DIM}(source: $REPO@$REF)${RESET}"
  # Which commit is that? (Download exactly that one, and remember it to notice updates.)
  commit="$(curl -fsSL -H "Accept: application/vnd.github.sha" "https://api.github.com/repos/$REPO/commits/$REF" 2>/dev/null || true)"
  case "$commit" in [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) ;; *) commit="" ;; esac
  if [ -z "$commit" ]; then
    curl -fsSI "https://codeload.github.com/$REPO/tar.gz/$REF" >/dev/null 2>&1 || die "$REPO has no branch, tag or commit named $REF"
  fi

  step "downloading the code${commit:+ (${commit:0:7})}"
  curl -fsSL "https://codeload.github.com/$REPO/tar.gz/${commit:-$REF}" | tar -xz -C "$staging" --strip-components 1 ||
    die "couldn't download $REPO@$REF"

  step "installing dependencies (a few minutes the first time)"
  (cd "$staging" && npm ci --no-fund --no-audit --loglevel=error </dev/null >"$DIR/install.log" 2>&1) ||
    die "npm ci failed: see $DIR/install.log"
  step "building"
  (cd "$staging" && npm run build </dev/null >>"$DIR/install.log" 2>&1 && npm prune --omit=dev --no-fund --no-audit --loglevel=error </dev/null >>"$DIR/install.log" 2>&1) ||
    die "the build failed: see $DIR/install.log"
}

# The release asset: built and tested by CI, with its SHA-256 next to it. No build step.
fetch_release() {
  local tag
  if [ -n "$WANT_VERSION" ]; then
    tag="v$WANT_VERSION"
  else
    tag="$(curl -fsSI -o /dev/null -w '%{redirect_url}' "https://github.com/$REPO/releases/latest" 2>/dev/null || true)"
    tag="${tag##*/releases/tag/}"
    case "$tag" in v[0-9]*) ;; *) die "no release of $REPO yet (to build from the code instead: --ref main)" ;; esac
  fi
  case "$tag" in *[!A-Za-z0-9.-]*) die "unexpected release name: $tag" ;; esac
  say "${BOLD}Installing Aulvero ${tag#v}${RESET} ${DIM}($REPO)${RESET}"
  local base="https://github.com/$REPO/releases/download/$tag" file="aulvero-${tag#v}.tgz" want
  step "downloading the release"
  curl -fsSL "$base/$file" -o "$staging/$file" || die "couldn't download $file from release $tag"
  want="$(curl -fsSL "$base/$file.sha256" | cut -d' ' -f1)" || die "couldn't download the checksum of $file"
  [ "$(sha256 "$staging/$file")" = "$want" ] || die "$file doesn't match its checksum: not installed"
  tar -xzf "$staging/$file" -C "$staging" --strip-components 1
  rm -f "$staging/$file"
  step "installing dependencies (a minute or two the first time)"
  (cd "$staging" && npm ci --omit=dev --no-fund --no-audit --loglevel=error </dev/null >"$DIR/install.log" 2>&1) ||
    die "npm ci failed: see $DIR/install.log"
  REF="$tag"
}

main() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --ref) REF="${2:?--ref needs a branch, tag or commit}"; shift 2 ;;
      --ref=*) REF="${1#--ref=}"; shift ;;
      --version) WANT_VERSION="${2:?--version needs a version, like 0.1.3}"; shift 2 ;;
      --version=*) WANT_VERSION="${1#--version=}"; shift ;;
      --uninstall) uninstall; return 0 ;;
      --quiet) QUIET=1; shift ;;
      -h | --help)
        say "Install Aulvero: curl -fsSL https://raw.githubusercontent.com/$REPO/main/install.sh | bash"
        say "  --version <x.y.z>           install that release instead of the latest one"
        say "  --ref <branch|tag|commit>   build from the source code instead (for development)"
        say "  --uninstall                 remove Aulvero (keeps ~/.aulvero: settings, conversations, models)"
        return 0 ;;
      *) die "unknown option: $1 (try --help)" ;;
    esac
  done
  case "$REF" in *[!A-Za-z0-9._/-]*) die "not a valid ref: $REF" ;; esac
  WANT_VERSION="${WANT_VERSION#v}"
  case "$WANT_VERSION" in *[!A-Za-z0-9.-]*) die "not a valid version: $WANT_VERSION" ;; esac
  [ -n "$REF" ] && [ -n "$WANT_VERSION" ] && die "use --version or --ref, not both"

  command -v curl >/dev/null 2>&1 || die "curl is needed"
  command -v tar >/dev/null 2>&1 || die "tar is needed"
  mkdir -p "$DIR" "$BIN"

  ensure_node

  local staging="$DIR/staging" commit="" channel version
  rm -rf "$staging"
  mkdir -p "$staging"
  trap 'rm -rf "$DIR/staging"' EXIT
  if [ -n "$REF" ]; then
    channel=source
    fetch_source
  else
    channel=release
    fetch_release
  fi
  version="$(cd "$staging" && "$NODE" -p 'require("./package.json").version')"

  # Swap the new copy in.
  rm -rf "$DIR/app.old"
  [ -d "$DIR/app" ] && mv "$DIR/app" "$DIR/app.old"
  mv "$staging" "$DIR/app"
  rm -rf "$DIR/app.old"
  trap - EXIT

  cat >"$DIR/install.json" <<EOF
{
  "repo": "$REPO",
  "channel": "$channel",
  "ref": "$REF",
  "commit": "$commit",
  "version": "$version",
  "bin": "$BIN",
  "installedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF

  # The command: a small launcher that uses Aulvero's private Node if there is one.
  cat >"$BIN/aulvero" <<EOF
#!/bin/sh
# aulvero-installer: launcher written by Aulvero's install.sh
if [ -x "$DIR/node/bin/node" ]; then exec "$DIR/node/bin/node" "$DIR/app/dist/cli.js" "\$@"; fi
exec node "$DIR/app/dist/cli.js" "\$@"
EOF
  chmod +x "$BIN/aulvero"

  NEW_SHELL=0
  ensure_path

  local other
  other="$(PATH="$(printf '%s' "$PATH" | tr ':' '\n' | grep -vxF "$BIN" | paste -sd: -)" command -v aulvero 2>/dev/null || true)"
  [ -n "$other" ] && warn "another aulvero is at $other: remove it (npm uninstall -g aulvero) so this one is used"

  say ""
  if [ "$channel" = release ]; then
    say "${GREEN}✓${RESET} ${BOLD}Aulvero $version${RESET} is installed"
  else
    say "${GREEN}✓${RESET} ${BOLD}Aulvero $version${RESET} is installed ${DIM}(source: ${commit:0:7}${commit:+, }$REF)${RESET}"
  fi
  if [ "$NEW_SHELL" = 1 ]; then
    say "  Open a new terminal (or run: source $(shell_rc)), then type: ${BOLD}aulvero${RESET}"
  else
    say "  Type: ${BOLD}aulvero${RESET}"
  fi
}

# Everything runs from main, so a download cut short never runs half a script.
main "$@"
