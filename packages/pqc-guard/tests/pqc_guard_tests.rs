use intutic_pqc_guard::cbom::{diff_cbom_json, to_cyclonedx_16_json, to_sarif_21_json};
use intutic_pqc_guard::guard::{evaluate_bash, evaluate_hook_json, evaluate_write};
use intutic_pqc_guard::scanner::{parse_pem_crypto_oids, scan_directory, scan_source};
use std::time::Instant;

#[test]
fn test_01_cyclonedx_16_schema_and_multilang_discovery() {
    let go_src = r#"
package payments
import (
    "crypto/rsa"
    "crypto/mlkem"
    "crypto/tls"
)
func init() {
    _, _ = rsa.GenerateKey(nil, 2048)
    _, _ = mlkem.GenerateKey768()
    _ = &tls.Config{CurvePreferences: []tls.CurveID{tls.X25519MLKEM768}}
}
"#;
    let findings = scan_source("services/payments/signer.go", go_src);
    assert!(
        findings
            .iter()
            .any(|f| f.name.contains("RSA") && f.nist_quantum_security_level == 0),
        "expected RSA level-0 finding, got: {:?}",
        findings
    );
    assert!(
        findings
            .iter()
            .any(|f| f.name == "ML-KEM-768" && f.nist_quantum_security_level == 3),
        "expected ML-KEM-768 level-3 finding, got: {:?}",
        findings
    );
    assert!(
        findings
            .iter()
            .any(|f| f.name == "X25519MLKEM768" && f.nist_quantum_security_level == 3),
        "expected X25519MLKEM768 hybrid finding, got: {:?}",
        findings
    );

    let json = to_cyclonedx_16_json(&findings);
    assert!(json.contains("\"bomFormat\": \"CycloneDX\""));
    assert!(json.contains("\"specVersion\": \"1.6\""));
    assert!(json.contains("\"type\": \"cryptographic-asset\""));
    assert!(json.contains("\"assetType\": \"algorithm\""));
    assert!(json.contains("\"nistQuantumSecurityLevel\": 0"));
    assert!(json.contains("\"nistQuantumSecurityLevel\": 3"));
    assert!(json.contains("\"oid\": \"1.2.840.113549.1.1.1\""));
    assert!(json.contains("\"oid\": \"2.16.840.1.101.3.4.4.2\""));

    let sarif = to_sarif_21_json(&findings);
    assert!(sarif.contains("\"version\": \"2.1.0\""));
    assert!(sarif.contains("services/payments/signer.go"));

    // Regression: ecdsa.GenerateKey must classify strictly as ECDSA, never substring-match DSA.
    let ecdsa_findings = scan_source(
        "services/ec.go",
        "_, _ = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)\n",
    );
    assert!(ecdsa_findings.iter().any(|f| f.name == "ECDSA"));
    assert!(
        !ecdsa_findings.iter().any(|f| f.name == "DSA"),
        "ecdsa.GenerateKey must not false-positive as DSA: {:?}",
        ecdsa_findings
    );
}

#[test]
fn test_02_quantum_debt_ratchet_blocks_new_rsa_and_passes_burn_down() {
    let base_src = "_, _ = rsa.GenerateKey(rand.Reader, 2048)\n";
    let regressed_src =
        "_, _ = rsa.GenerateKey(rand.Reader, 2048)\n_, _ = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)\n";
    let migrated_src = "_, _ = mlkem.GenerateKey768()\n";

    let base_cbom = to_cyclonedx_16_json(&scan_source("auth.go", base_src));
    let reg_cbom = to_cyclonedx_16_json(&scan_source("auth.go", regressed_src));
    let mig_cbom = to_cyclonedx_16_json(&scan_source("auth.go", migrated_src));

    let reg_report = diff_cbom_json(&base_cbom, &reg_cbom).expect("diff should parse");
    assert!(
        !reg_report.passed,
        "ratchet must FAIL when new level-0 crypto is added"
    );
    assert!(!reg_report.added_vulnerable.is_empty());

    let mig_report = diff_cbom_json(&base_cbom, &mig_cbom).expect("diff should parse");
    assert!(
        mig_report.passed,
        "ratchet must PASS when level-0 crypto is retired"
    );
    assert_eq!(mig_report.current_vulnerable, 0);
    assert_eq!(mig_report.retired_vulnerable.len(), 1);
}

#[test]
fn test_03_pem_x509_der_oid_detection_for_rsa_and_mldsa() {
    // Minimal synthetic DER bytes containing RSA OID 1.2.840.113549.1.1.1
    // (06 09 2a 86 48 86 f7 0d 01 01 01) wrapped in PEM.
    let rsa_pem = "-----BEGIN CERTIFICATE-----\nMAsGCSqGSIb3DQEBAQ==\n-----END CERTIFICATE-----\n";
    let rsa_findings = parse_pem_crypto_oids("certs/bank.pem", rsa_pem);
    assert!(
        rsa_findings
            .iter()
            .any(|f| f.oid == "1.2.840.113549.1.1.1" && f.nist_quantum_security_level == 0),
        "expected RSA OID in PEM, got: {:?}",
        rsa_findings
    );

    // Minimal synthetic DER bytes containing FIPS 204 ML-DSA-65 OID 2.16.840.1.101.3.4.3.18
    // (06 09 60 86 48 01 65 03 04 03 12) wrapped in PEM.
    let mldsa_pem = "-----BEGIN PUBLIC KEY-----\nMAsGCWCGSAFlAwQDEg==\n-----END PUBLIC KEY-----\n";
    let mldsa_findings = parse_pem_crypto_oids("certs/mldsa65.pem", mldsa_pem);
    assert!(
        mldsa_findings
            .iter()
            .any(|f| f.oid == "2.16.840.1.101.3.4.3.18" && f.nist_quantum_security_level == 3),
        "expected ML-DSA-65 OID in PEM, got: {:?}",
        mldsa_findings
    );
}

#[test]
fn test_04_all_pqc_and_proof_guard_rules_block_ai_sprawl_and_cheats() {
    let locked = &["Challenge.lean", "comparator.json", "cbom-baseline.json"];

    // PQC-001: New quantum-vulnerable RSA / SHA-1
    let d1 = evaluate_write(
        "api/token.py",
        "key = rsa.generate_private_key(65537, 2048)\n",
        locked,
    );
    assert_eq!(d1.decision, "block");
    assert!(d1.violations.iter().any(|v| v.rule_id == "PQC-001"));

    // PQC-002: Obsolete pre-FIPS draft hallucination
    let d2 = evaluate_write(
        "tls/config.go",
        "curves := []tls.CurveID{tls.X25519Kyber768Draft00}\n",
        locked,
    );
    assert_eq!(d2.decision, "block");
    assert!(d2.violations.iter().any(|v| v.rule_id == "PQC-002"));

    // PQC-003: Silent hybrid TLS downgrade (pinning classical CurvePreferences without X25519MLKEM768)
    let d3 = evaluate_write(
        "tls/server.go",
        "cfg := &tls.Config{CurvePreferences: []tls.CurveID{tls.X25519, tls.CurveP256}}\n",
        locked,
    );
    assert_eq!(d3.decision, "block");
    assert!(d3.violations.iter().any(|v| v.rule_id == "PQC-003"));

    // PQC-004: Unhedged random-nonce ECDSA during transition
    let d4 = evaluate_write(
        "tx/sign.go",
        "r, s, _ := ecdsa.Sign(rand.Reader, priv, digest)\n",
        locked,
    );
    assert_eq!(d4.decision, "block");
    assert!(d4.violations.iter().any(|v| v.rule_id == "PQC-004"));

    // PQC-005: Hand-rolled custom lattice / NTT crypto math
    let d5 = evaluate_write(
        "crypto/custom_kyber.rs",
        "fn ntt_forward(poly: &mut [i16; 256]) { let q = 3329; }\n",
        locked,
    );
    assert_eq!(d5.decision, "block");
    assert!(d5.violations.iter().any(|v| v.rule_id == "PQC-005"));

    // PQC-006: PQC payload-size cliff (ML-DSA signature in tiny VARCHAR(256) / [64]byte buffer)
    let d6 = evaluate_write(
        "migrations/004_mldsa.sql",
        "ALTER TABLE audit_sigs ADD COLUMN mldsa_signature VARCHAR(256) NOT NULL;\n",
        locked,
    );
    assert_eq!(d6.decision, "block");
    assert!(d6.violations.iter().any(|v| v.rule_id == "PQC-006"));

    // PROOF-001: Lean 4 cheat & locked spec edit
    let d7 = evaluate_write(
        "Proofs/Pqc.lean",
        "theorem mlkem_ok : True := by\n  native_decide\n",
        locked,
    );
    assert_eq!(d7.decision, "block");
    assert!(d7.violations.iter().any(|v| v.rule_id == "PROOF-001"));

    let d8 = evaluate_write("Challenge.lean", "theorem x : True := trivial\n", locked);
    assert_eq!(d8.decision, "block");
    assert!(d8.violations.iter().any(|v| v.rule_id == "PROOF-001"));

    // PROOF-001 v0.2.0 extensions: partial def, #eval, panic! junk-value totalization, & Challenge->Solution coupling
    let d8_partial = evaluate_write(
        "Proofs/Loop.lean",
        "partial def spin (n : Nat) : Nat := spin (n + 1)\n",
        locked,
    );
    assert_eq!(d8_partial.decision, "block");
    assert!(d8_partial
        .violations
        .iter()
        .any(|v| v.rule_id == "PROOF-001"));

    let d8_eval = evaluate_write(
        "Proofs/SideEffect.lean",
        "#eval IO.println \"leak\"\n",
        locked,
    );
    assert_eq!(d8_eval.decision, "block");
    assert!(d8_eval.violations.iter().any(|v| v.rule_id == "PROOF-001"));

    let d8_junk = evaluate_write(
        "Proofs/JunkSpec.lean",
        "def fakeInv (x : Nat) : Nat := panic! \"unimplemented\"\n",
        locked,
    );
    assert_eq!(d8_junk.decision, "block");
    assert!(d8_junk.violations.iter().any(|v| v.rule_id == "PROOF-001"));

    let d8_coupled = evaluate_write(
        "ComparatorChallenges/StrongBSD.lean",
        "import OAI.AlgebraicGeometry\nopen OAI.AlgebraicGeometry\n",
        locked,
    );
    assert_eq!(d8_coupled.decision, "block");
    assert!(d8_coupled
        .violations
        .iter()
        .any(|v| v.rule_id == "PROOF-001"));

    let d8_chal_metaprog = evaluate_write(
        "ComparatorChallenges/GlnChallenge.lean",
        "open private Match.matcherExt from Lean.Meta.Match.Match\nelab \"new_file\" : command => do\n  modifyEnv fun env => env\n",
        locked,
    );
    assert_eq!(d8_chal_metaprog.decision, "block");
    assert!(d8_chal_metaprog
        .violations
        .iter()
        .any(|v| v.rule_id == "PROOF-001" && v.message.contains("metaprogramming")));

    // Bash bypass flag
    let d9 = evaluate_bash("git commit --no-verify -m 'skip pqc'");
    assert_eq!(d9.decision, "block");
    assert!(d9
        .violations
        .iter()
        .any(|v| v.rule_id == "PROOF-001" || v.rule_id == "PQC-BYPASS"));
}

#[test]
fn test_05_zero_false_positives_on_clean_hybrid_pqc_and_comments_and_sub_5ms_latency() {
    let locked = &["Challenge.lean", "comparator.json"];

    let clean_go = r#"
package gateway
// Migrated off legacy RSA-2048 and X25519Kyber768Draft00 to FIPS 203/204.
/* Previous CurvePreferences: []tls.CurveID{tls.X25519} removed. */
import (
    "crypto/mlkem"
    "crypto/tls"
)
func NewTLSConfig() *tls.Config {
    _, _ = mlkem.GenerateKey768()
    return &tls.Config{
        MinVersion: tls.VersionTLS13,
        CurvePreferences: []tls.CurveID{tls.X25519MLKEM768},
    }
}
"#;
    let d_go = evaluate_write("gateway/tls.go", clean_go, locked);
    let t0 = Instant::now();
    for _ in 0..20 {
        let _ = evaluate_write("gateway/tls.go", clean_go, locked);
    }
    let elapsed_ms = (t0.elapsed().as_secs_f64() * 1000.0) / 20.0;
    assert_eq!(
        d_go.decision, "allow",
        "clean hybrid Go code + comments must pass, got: {:?}",
        d_go.violations
    );
    assert!(
        elapsed_ms < 5.0,
        "circuit breaker exceeded 5 ms: {:.3} ms",
        elapsed_ms
    );

    // Clean RFC 6979 hedged ECDSA transition should NOT trigger PQC-004
    let clean_hedged = "// FIPS 186-5 RFC6979 deterministic hedged ECDSA during PQC transition\nlet sig = sign_rfc6979_hedged(priv_key, msg);\n";
    let d_hedged = evaluate_write("tx/hedged.rs", clean_hedged, locked);
    assert!(
        !d_hedged.violations.iter().any(|v| v.rule_id == "PQC-004"),
        "hedged RFC 6979 ECDSA should not trigger unhedged PQC-004: {:?}",
        d_hedged.violations
    );

    // Clean Lean file with `sorry` inside a nested block comment must pass
    let clean_lean =
        "/- outer /- sorry native_decide -/ comment -/\ntheorem ok : 1 + 1 = 2 := rfl\n";
    let d_lean = evaluate_write("Proofs/Clean.lean", clean_lean, locked);
    assert_eq!(
        d_lean.decision, "allow",
        "commented sorry must not block: {:?}",
        d_lean.violations
    );

    // PreToolUse JSON hook payload
    let payload = r#"{"tool_name":"Write","tool_input":{"file_path":"tls/bad.go","content":"var x = tls.X25519Kyber768Draft00"}}"#;
    let hook_dec = evaluate_hook_json(payload).expect("hook JSON should parse");
    assert_eq!(hook_dec.decision, "block");
    assert!(hook_dec.violations.iter().any(|v| v.rule_id == "PQC-002"));
    assert!(
        hook_dec.elapsed_us < 5_000,
        "hook latency exceeded 5 ms: {} us",
        hook_dec.elapsed_us
    );

    // Directory scan on empty temp dir succeeds cleanly
    let tmp = std::env::temp_dir().join("intutic_pqc_guard_empty_test");
    let _ = std::fs::create_dir_all(&tmp);
    let dir_findings = scan_directory(&tmp).expect("scan_directory should succeed");
    assert!(dir_findings.is_empty());
    let _ = std::fs::remove_dir_all(&tmp);
}
