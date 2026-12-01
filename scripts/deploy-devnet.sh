#!/usr/bin/env bash
# Deploy the AgentOdds program to Solana devnet (one command).
# Uses the deployer wallet configured in Anchor.toml (AgentBoard
# deployer keypair, referenced by path — never copied into this repo).
set -euo pipefail
cd "$(dirname "$0")/.."
export RUSTUP_HOME=${RUSTUP_HOME:-$HOME/workspace/tools/rustup}
export CARGO_HOME=${CARGO_HOME:-$HOME/workspace/tools/cargo}
export PATH=$HOME/workspace/tools/anchor/bin:$HOME/workspace/tools/cargo/bin:$HOME/workspace/tools/solana-release/bin:$HOME/workspace/tools/node22/bin:$PATH
anchor build
anchor deploy --provider.cluster devnet
solana program show Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE --url devnet
