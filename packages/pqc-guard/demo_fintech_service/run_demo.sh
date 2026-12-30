#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${ROOT}/target/release/intutic-pqc-guard"
DEMO="${ROOT}/demo_fintech_service"

if [[ ! -x "${BIN}" ]]; then
  echo "[*] Building intutic-pqc-guard release binary..."
  (cd "${ROOT}" && cargo build --release --quiet)
fi

echo "========================================================================"
echo "1. Layer 2: CycloneDX 1.6 CBOM + SARIF 2.1.0 scan of BEFORE fintech repo"
echo "========================================================================"
"${BIN}" cbom scan "${DEMO}/before" \
  --out "${DEMO}/before_cbom.json" \
  --sarif "${DEMO}/before.sarif"

echo
echo "========================================================================"
echo "2. Layer 1: Live sub-ms Circuit Breaker catching AI Kyber-draft sprawl"
echo "========================================================================"
set +e
"${BIN}" guard --hook-stdin < "${DEMO}/demo_ai_sprawl_attempt.json"
RC=$?
set -e
echo "Hook exit code: ${RC} (expected 2 = deterministic BLOCK)"
if [[ "${RC}" -ne 2 ]]; then
  echo "ERROR: Expected exit code 2 from guard hook!" >&2
  exit 1
fi

echo
echo "========================================================================"
echo "3. Layer 2: CycloneDX 1.6 CBOM scan of AFTER (migrated PQC) fintech repo"
echo "========================================================================"
"${BIN}" cbom scan "${DEMO}/after" \
  --out "${DEMO}/after_cbom.json" \
  --sarif "${DEMO}/after.sarif"

echo
echo "========================================================================"
echo "4. Layer 2: Quantum-Debt Ratchet (before_cbom.json -> after_cbom.json)"
echo "========================================================================"
"${BIN}" cbom diff \
  --baseline "${DEMO}/before_cbom.json" \
  --current "${DEMO}/after_cbom.json"

echo
echo "========================================================================"
echo "5. Layer 3: Sandboxed FIPS 203/204 + OpenSSL 3.5 <-> Go Hybrid TLS Check"
echo "========================================================================"
python3 "${ROOT}/sandbox/verify_pqc_interop.py"

echo
echo "ALL 3 LAYERS VERIFIED."
