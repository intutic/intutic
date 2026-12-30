# `intutic-pqc-guard` (`packages/pqc-guard`)

Deterministic Post-Quantum Cryptography (PQC) migration guardrails, CycloneDX 1.6 CBOM ratchet, and Lean 4 formal-verification anti-cheat circuit breaker for **Intutic Enterprise** and standalone CI (`https://github.com/intutic/intutic-pqc-guard`).

`intutic-pqc-guard` compiles to a zero-dependency static Rust library and CLI (`0` external crates) that embeds directly inside `intutic-proxy` (`pqc_guard: refuse` / `warn` in `.intutic/sops/*.md`) and runs standalone in developer hooks and GitHub Actions.

---

## Architecture

| Layer | Component | Enforcement Scope | Measured Latency / Benchmark |
|---|---|---|---|
| **Layer 1: Live Circuit Breaker** | `intutic_pqc_guard::guard` + `intutic-proxy` response gate + [.intutic/sops/pqc-guard.md](.intutic/sops/pqc-guard.md) | Real-time `PreToolUse`, proxy streaming/non-streaming tool gate, and `git` hook blocking `PQC-001..006` and `PROOF-001` before code lands | `12/12` (`100%`) adversarial crypto-sprawl recall, `0/6` (`0%`) false positives, `< 0.25 ms` avg on 200-LOC files |
| **Layer 2: CycloneDX 1.6 CBOM & Ratchet** | `intutic-pqc-guard cbom scan` & `cbom diff` | Linear-time comment-stripped multi-language source scanner + pure-Rust X.509 PEM ASN.1 DER OID parser emitting **CycloneDX 1.6 CBOM** and **SARIF 2.1.0**; blocks net-new `nistQuantumSecurityLevel == 0` debt | `0.0% -> 100.0%` CNSA 2.0 readiness and `6 -> 0` Level-0 ratchet burn-down on [demo_fintech_service/](demo_fintech_service/) |
| **Layer 3: FIPS Interop & Kernel Audit** | [sandbox/verify_pqc_interop.py](sandbox/verify_pqc_interop.py) + `intutic-pqc-guard verify-lean` | Live OpenSSL 3.5+ native FIPS 203/204 (`ML-DSA-65`, `ML-DSA-87`) <-> Go 1.25+ `crypto/mlkem` and `127.0.0.1` `X25519MLKEM768` (`0x11ec`) TLS 1.3 interop, paired with [`lean-proof-audit`](https://github.com/intutic/lean-proof-audit) `v0.3.1` (`15/15` compiling AI proof cheats caught across `17` checks) | Verified on host and inside a read-only, `--network none` non-root (`UID 10001`) container |

---

## Rule Reference

| Rule ID | Severity | Policy |
|---|---|---|
| `PQC-001` | `BLOCK` | Blocks net-new quantum-vulnerable asymmetric/hash primitives (RSA, DSA, DH, classical ECDH/ECDSA, SHA-1, MD5) and `openssl genrsa` / `ssh-keygen -t rsa` CLI key generation (Shor's polynomial-time factoring vulnerability in `UniformBQP` is machine-checked end to end in zero-Mathlib Lean 4 via `factoring_in_uniform_bqp`, Geblomi `p-equals-bqp` `v2.3.0`, `doi:10.5281/zenodo.25728510`, complementing our machine-checked hedged-ECDSA bounds under `PQC-004`). |
| `PQC-002` | `BLOCK` | Blocks obsolete pre-FIPS draft identifiers (`X25519Kyber768Draft00`, `Kyber512/768/1024`, `Dilithium2/3/5`); requires finalized NIST FIPS 203 (`ML-KEM`) and FIPS 204 (`ML-DSA`). |
| `PQC-003` | `BLOCK` | Blocks `CurvePreferences`, `SSL_CTX_set1_groups_list`, and `ssl_ecdh_curve` configurations that omit hybrid `X25519MLKEM768` or `SecP256r1MLKEM768`. |
| `PQC-004` | `BLOCK` | Blocks unhedged random-nonce `ecdsa.Sign(rand.Reader, ...)` during PQC transition; requires RFC 6979 / NIST FIPS 186-5 deterministic or hedged signing or `ML-DSA-65`. |
| `PQC-005` | `BLOCK` | Blocks hand-rolled lattice NTT or `q = 3329` / `q = 8380417` modular arithmetic outside FIPS-validated libraries. |
| `PQC-006` | `BLOCK` | Blocks PQC payload-size truncation cliffs (`VARCHAR(< 2048)` SQL columns or `< 1024 B` fixed buffers storing `ML-DSA` / `ML-KEM` keys, ciphertexts, or `3,309 B` signatures). |
| `PROOF-001` | `BLOCK` | Blocks Lean 4 proof-cheating constructs (`sorry`, `admit`, `axiom`, `native_decide`, `opaque`, `unsafe`, `partial def`, `#eval`, totalized junk-value fallbacks, `@[implemented_by]`, `@[csimp]`, `@[extern]`), specification metaprogramming (`elab`, `macro`, `run_cmd`, `initialize`, `open private`, `modifyEnv`, `setMainModule`), in-definition `sorry` / `._proof_N` obligations, challenge-solution import coupling, locked-spec edits, and `--no-verify` bypass flags. |

---

## Usage

### Build & Test in Workspace
```bash
cargo test -p intutic-pqc-guard
cargo test -p intutic-proxy --features control-plane --test pqc_guard_response_test
```

### Run the 3-Layer Fintech Migration Demo
```bash
(cd packages/pqc-guard && bash demo_fintech_service/run_demo.sh)
```

### Proxy & Agent Hook Configuration
- **Intutic Proxy SOP front matter:** Set `pqc_guard: refuse` (or `warn`) and optional `pqc_locked_paths: Challenge.lean, cbom-baseline.json` in `.intutic/sops/*.md` (documented in `apps/docs/reference/sop-front-matter.md`).
- **CLI `PreToolUse` hook:** Pipe tool JSON on stdin into `intutic-pqc-guard guard --hook-stdin` (`exit 0` allow, `exit 2` block).
- **GitHub Actions:** Copy [github-action/intutic-pqc-guard.yml](github-action/intutic-pqc-guard.yml) into `.github/workflows/`.

---

## Security Limits

- **No private key fixtures:** Demo fixtures contain only ephemeral public certificates and keys (`legacy_rsa2048.crt.pem`, `mldsa65.pub.pem`).
- **Bounded linear-time scanning:** Rejects symlinks escaping the scan root, caps single files at `8 MiB` and directory depth at `32`, and uses $O(N)$ comment strippers with zero regex backtracking.
- **Loopback-only interop:** Hybrid TLS 1.3 handshake tests bind strictly to `127.0.0.1` on an ephemeral OS port.
