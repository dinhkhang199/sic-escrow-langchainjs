#!/usr/bin/env bash
# One-command LangChain.js SIC demo.
#   ./demo/run.sh             dry-run (default, sends nothing)
#   ./demo/run.sh --execute   local Anvil + MockUSDC/SICEscrow deploy + full lifecycle
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SIC_DIR="${SIC_DIR:-$HERE/../sic}"
cd "$HERE"

if [[ -d "${HOME}/.foundry/bin" ]]; then
  export PATH="${HOME}/.foundry/bin:${PATH}"
fi

MODE="dry-run"
case "${1:-}" in
  ""|--dry-run) MODE="dry-run" ;;
  --execute) MODE="execute" ;;
  -h|--help) echo "Usage: ./demo/run.sh [--dry-run | --execute]"; exit 0 ;;
  *) echo "Unknown argument: $1" >&2; exit 1 ;;
esac

if [[ ! -d node_modules ]]; then
  echo "Installing dependencies"
  npm install --no-fund --no-audit
fi

if [[ "${MODE}" == "dry-run" ]]; then
  exec npx --no-install tsx demo/demo.ts --dry-run
fi

if [[ -n "${SIC_ESCROW_ADDRESS:-}" && -n "${SIC_USDC_ADDRESS:-}" ]]; then
  exec npx --no-install tsx demo/demo.ts --execute
fi

for cmd in forge anvil cast; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Missing ${cmd}. Install Foundry: https://book.getfoundry.sh/getting-started/installation" >&2
    exit 1
  fi
done

PORT="${SIC_DEMO_PORT:-18545}"
RPC="http://127.0.0.1:${PORT}"
ANVIL_DEPLOYER_KEY="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"

if timeout 1 bash -c "echo >/dev/tcp/127.0.0.1/${PORT}" 2>/dev/null; then
  echo "Port ${PORT} in use. Set SIC_DEMO_PORT." >&2
  exit 1
fi

cd "$SIC_DIR"
if [[ ! -d lib/forge-std || ! -d lib/openzeppelin-contracts ]]; then
  echo "Installing pinned Foundry dependencies"
  forge install --no-git foundry-rs/forge-std@v1.11.0 OpenZeppelin/openzeppelin-contracts@v5.3.0
fi

ANVIL_PID=""
cleanup() {
  if [[ -n "${ANVIL_PID}" ]] && kill -0 "${ANVIL_PID}" 2>/dev/null; then
    kill "${ANVIL_PID}" 2>/dev/null || true
    wait "${ANVIL_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "Starting Anvil on ${RPC}"
anvil --host 127.0.0.1 --port "${PORT}" --chain-id 31337 --silent > /tmp/sic-langchainjs-anvil.log 2>&1 &
ANVIL_PID=$!

ready=0
for _ in $(seq 1 50); do
  if cast chain-id --rpc-url "${RPC}" >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.1
done
if [[ "${ready}" -ne 1 ]]; then
  echo "Anvil did not become ready." >&2; cat /tmp/sic-langchainjs-anvil.log >&2 || true; exit 1
fi

echo "Deploying MockUSDC and SICEscrow (script/DeployLocal.s.sol)"
PRIVATE_KEY="${ANVIL_DEPLOYER_KEY}" forge script script/DeployLocal.s.sol:DeployLocal \
  --rpc-url "${RPC}" --broadcast --non-interactive

BROADCAST="$SIC_DIR/broadcast/DeployLocal.s.sol/31337/run-latest.json"
USDC=$(node -e "const d=require(require('path').resolve(process.argv[1]));console.log(d.transactions.find(t=>t.contractName==='MockUSDC').contractAddress)" "$BROADCAST")
POSTER="0x90F79bf6EB2c4f870365E785982E1f101E93b906"

echo "Minting 100 MockUSDC to the poster"
cast send "$USDC" "mint(address,uint256)" "$POSTER" 100000000 \
  --rpc-url "${RPC}" --private-key "${ANVIL_DEPLOYER_KEY}" > /dev/null

cd "$HERE"
SIC_RPC_URL="${RPC}" SIC_BROADCAST_FILE="${BROADCAST}" \
  npx --no-install tsx demo/demo.ts --execute
