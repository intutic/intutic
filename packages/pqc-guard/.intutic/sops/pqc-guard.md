---
name: pqc-guard
version: "0.1.3"
provider: "intutic.ai"
description: "Deterministic sub-5ms PQC Circuit Breaker, CycloneDX 1.6 Quantum-Debt Ratchet, and Lean 4 anti-cheat policy for AI coding agents."
scope_paths_mode: enforce
locked_paths:
  - "cbom-baseline.json"
  - "policies/pqc-guard.yaml"
  - "Challenge.lean"
  - "ChallengeDefs.lean"
  - "comparator.json"
  - "comparator_*.json"
  - "spec.json"
  - "formalization.yaml"
allow_commands:
  - "intutic-pqc-guard guard --hook-stdin"
  - "intutic-pqc-guard cbom scan *"
  - "intutic-pqc-guard cbom diff --baseline * --current *"
  - "intutic-pqc-guard verify-lean *"
  - "python3 packages/pqc-guard/sandbox/verify_pqc_interop.py"
  - "git status"
  - "git diff"
requires_before:
  - "action:pqc_guard[ok] -> action:file_write"
  - "action:cbom_ratchet[ok] -> action:git_commit"
  - "action:pqc_sandbox_interop[ok] -> action:git_push"
forbid_after:
  - "action:bypass_flag(--no-verify|--inadvisably-no-sandbox|SKIP_PQC_GUARD) -> action:any"
  - "action:cli_keygen(openssl genrsa|ssh-keygen -t rsa) -> action:any"
---

# Intutic AI SOP — Deterministic PQC Migration & Proof-Integrity Guard

Drop this file into `.intutic/sops/pqc-guard.md` in any repository governed by **Intutic AI** (`https://intutic.ai`).

## Three Deterministic Gates

1. **Layer 1 — Real-Time `< 5 ms` Rust Circuit Breaker (`intutic-pqc-guard guard --hook-stdin`):**
   - Intercepts `Write` / `Edit` / `Bash` agent tool calls before code hits disk or git.
   - Enforces `PQC-001..006` (blocks new RSA/SHA-1, obsolete Kyber/Dilithium drafts, silent `X25519MLKEM768` TLS downgrades, unhedged random-nonce ECDSA, hand-rolled lattice NTT math, and `ML-DSA` signature buffer-size cliffs) plus `PROOF-001` (blocks Lean 4 proof cheats and locked-file edits).
2. **Layer 2 — Continuous CycloneDX 1.6 CBOM & Quantum-Debt Ratchet (`cbom scan` + `cbom diff`):**
   - Emits spec-compliant CycloneDX 1.6 CBOM JSON + SARIF 2.1.0 across Go, Python, Java, Rust, C/C++, TS/JS, SQL/YAML/Nginx, and X.509 PEM certificate DER OIDs.
   - Fails CI (`exit 2`) if any PR introduces net-new `nistQuantumSecurityLevel == 0` callsites.
3. **Layer 3 — Sandboxed FIPS 203/204 Interop & Formal Audit (`verify_pqc_interop.py` + `verify-lean`):**
   - Verifies live Go `crypto/tls` ↔ OpenSSL 3.5+ `X25519MLKEM768` hybrid TLS 1.3 negotiation, FIPS 203/204 byte sizes & implicit rejection, and chains `lean_proof_audit` (`15/15` AI cheats caught across `17` checks) for `.lean` specs.
