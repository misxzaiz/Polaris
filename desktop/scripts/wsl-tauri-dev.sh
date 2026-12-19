#!/bin/bash
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
[ -s "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
nvm use 24
cd /home/qusc/Polaris/desktop
node --version
rustc --version
echo "Building MCP binary..."
cargo build --manifest-path src-tauri/Cargo.toml --release --bin polaris-mcp
echo "Starting tauri dev..."
pnpm run tauri:dev
