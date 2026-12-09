#!/bin/sh
set -eu

REPO="bin01/spoolgrid"
VERSION="${SPOOLGRID_VERSION:-v0.1.0}"

say() {
  printf '%s\n' "$*"
}

fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || fail "missing required command: $1"
}

choose_install_dir() {
  if [ -n "${SPOOLGRID_INSTALL_DIR:-}" ]; then
    printf '%s' "$SPOOLGRID_INSTALL_DIR"
    return
  fi
  case ":${PATH:-}:" in
    *":$HOME/.local/bin:"*)
      printf '%s' "$HOME/.local/bin"
      return
      ;;
    *":/opt/homebrew/bin:"*)
      if [ -w "/opt/homebrew/bin" ]; then
        printf '%s' "/opt/homebrew/bin"
        return
      fi
      ;;
    *":/usr/local/bin:"*)
      if [ -w "/usr/local/bin" ]; then
        printf '%s' "/usr/local/bin"
        return
      fi
      ;;
  esac
  printf '%s' "$HOME/.local/bin"
}

verify_sha256() {
  file="$1"
  expected="$2"
  if command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  elif command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  else
    fail "neither shasum nor sha256sum found to verify download"
  fi
  [ "$actual" = "$expected" ] || fail "SHA-256 mismatch for $file (expected $expected, got $actual)"
}

OS="$(uname -s)"
ARCH="$(uname -m)"
INSTALL_DIR="$(choose_install_dir)"
mkdir -p "$INSTALL_DIR"

TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

if [ "$OS" = "Darwin" ] && [ "$ARCH" = "arm64" ]; then
  need curl
  need tar
  ASSET="spoolgrid-agent-darwin-arm64.tar.gz"
  BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"

  say "Downloading spoolgrid-agent ${VERSION} (macOS Apple Silicon)..."
  curl -fsSL "${BASE_URL}/${ASSET}" -o "${TMPDIR}/${ASSET}"
  curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMPDIR}/SHA256SUMS.txt"

  EXPECTED="$(awk -v a="$ASSET" '$2 == a {print $1}' "${TMPDIR}/SHA256SUMS.txt")"
  [ -n "$EXPECTED" ] || fail "could not find checksum for ${ASSET}"
  verify_sha256 "${TMPDIR}/${ASSET}" "$EXPECTED"

  tar -C "$TMPDIR" -xzf "${TMPDIR}/${ASSET}"
  install -m 755 "${TMPDIR}/spoolgrid-agent" "${INSTALL_DIR}/spoolgrid-agent"
  xattr -d com.apple.quarantine "${INSTALL_DIR}/spoolgrid-agent" 2>/dev/null || true
else
  # Fallback for Linux / Intel Mac: clone via system git (supports SHA-256 repos) and build locally.
  need git
  need cargo
  say "No prebuilt binary for ${OS}/${ARCH} yet; building spoolgrid-agent from source..."
  git clone --depth 1 "https://github.com/${REPO}.git" "${TMPDIR}/src"
  cargo build --release --manifest-path "${TMPDIR}/src/agent/Cargo.toml" -p spoolgrid-agent
  install -m 755 "${TMPDIR}/src/agent/target/release/spoolgrid-agent" "${INSTALL_DIR}/spoolgrid-agent"
fi

VER="$("${INSTALL_DIR}/spoolgrid-agent" --version 2>/dev/null || printf 'spoolgrid-agent %s' "$VERSION")"
say "Installed ${VER} -> ${INSTALL_DIR}/spoolgrid-agent"

case ":${PATH:-}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    say ""
    say "Add it to your PATH first:"
    say "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac

say "Next: run the pair command from SpoolGrid -> Add printer."
