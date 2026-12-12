#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
pnpm build
cargo build --locked --release --manifest-path desktop/Cargo.toml
out="desktop/target/release/Codex Monitor.app"
contents="$out/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources"
cp desktop/target/release/codex-monitor "$contents/MacOS/"
cp -R dist monitor package.json "$contents/Resources/"
cp desktop/Info.plist "$contents/Info.plist"
codesign --force --sign - "$out"
codesign --verify --strict "$out"
