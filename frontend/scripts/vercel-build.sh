#!/usr/bin/env bash
# Vercel's build of the web app (frontend/vercel.json).
#
# The app needs cofi's script from blueprint/plutus.json, a build artifact the
# repository does not track, so this builds it first with the Aiken version
# on-chain/aiken.toml pins: the same compiler gives the same script, so its
# hash matches the one deployed on preprod. Then, unless the project sets a
# Demeter key, the app reads the chain through Koios, which needs no key; the
# /koios proxy is api/koios.ts.
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
root="$(cd "$here/.." && pwd)"

version="$(sed -n 's/^compiler *= *"\(v[0-9.]*\)".*/\1/p' "$root/on-chain/aiken.toml")"
if [ -z "$version" ]; then
  echo "No Aiken compiler version in on-chain/aiken.toml." >&2
  exit 1
fi
tools="$(mktemp -d)"
echo "Installing Aiken $version"
curl -sSfL "https://github.com/aiken-lang/aiken/releases/download/$version/aiken-x86_64-unknown-linux-musl.tar.gz" \
  | tar xz -C "$tools"
aiken="$tools/aiken-x86_64-unknown-linux-musl/aiken"

echo "Building the blueprint"
(cd "$root/on-chain" && "$aiken" build)
mkdir -p "$root/blueprint"
cp -f "$root/on-chain/plutus.json" "$root/blueprint/plutus.json"

if [ -z "${VITE_PROVIDER:-}" ] && [ -z "${VITE_DEMETER_KEY:-}" ]; then
  echo "No Demeter key set: the app reads the chain through Koios."
  export VITE_PROVIDER=koios
fi

cd "$here"
npm run build
