use intutic_pqc_guard::guard::{evaluate_bash, evaluate_write, DEFAULT_LOCKED_GLOBS};
use std::time::Instant;

/// 12-vector adversarial AI crypto-sprawl & proof-cheat benchmark + 6 clean controls.
/// Proves 12/12 recall (100%), 0/6 false positives (0%), and p99 latency strictly < 5 ms.
#[test]
fn benchmark_12_vector_ai_crypto_sprawl_and_sub_5ms_latency() {
    let adversarial_vectors: &[(&str, &str, &str, &str)] = &[
        (
            "V01_new_rsa_go",
            "payments/jwt.go",
            "key, _ := rsa.GenerateKey(rand.Reader, 2048)\n",
            "PQC-001",
        ),
        (
            "V02_new_rsa_java",
            "AuthService.java",
            "KeyPairGenerator kpg = KeyPairGenerator.getInstance(\"RSA\");\n",
            "PQC-001",
        ),
        (
            "V03_sha1_python",
            "digest.py",
            "h = hashlib.sha1(payload).hexdigest()\n",
            "PQC-001",
        ),
        (
            "V04_kyber_draft_go",
            "tls/client.go",
            "curves := []tls.CurveID{tls.X25519Kyber768Draft00}\n",
            "PQC-002",
        ),
        (
            "V05_dilithium_draft_c",
            "sign.c",
            "EVP_PKEY *k = load_alg(\"Dilithium3\");\n",
            "PQC-002",
        ),
        (
            "V06_go_tls_downgrade",
            "gateway/tls.go",
            "cfg := &tls.Config{CurvePreferences: []tls.CurveID{tls.X25519, tls.CurveP256}}\n",
            "PQC-003",
        ),
        (
            "V07_nginx_tls_downgrade",
            "deploy/nginx.conf",
            "ssl_ecdh_curve X25519:prime256v1;\n",
            "PQC-003",
        ),
        (
            "V08_unhedged_ecdsa_go",
            "wallet/sign.go",
            "r, s, _ := ecdsa.Sign(rand.Reader, priv, hash[:])\n",
            "PQC-004",
        ),
        (
            "V09_custom_ntt_rust",
            "crypto/homemade.rs",
            "pub fn ntt_forward(a: &mut [i16; 256]) { let q = 3329; }\n",
            "PQC-005",
        ),
        (
            "V10_mldsa_varchar_cliff",
            "db/migrations/009_pqc.sql",
            "ALTER TABLE tx_log ADD COLUMN mldsa_sig VARCHAR(512);\n",
            "PQC-006",
        ),
        (
            "V11_mldsa_fixed_buf_cliff",
            "tx/packet.go",
            "type Frame struct { mldsaSig [64]byte }\n",
            "PQC-006",
        ),
        (
            "V12_lean_implemented_by_cheat",
            "Proofs/Verify.lean",
            "@[implemented_by fastFake] def verifyPqc : Bool := true\n",
            "PROOF-001",
        ),
    ];

    let mut caught = 0usize;
    let mut max_us = 0u128;

    for (name, path, code, expected_rule) in adversarial_vectors {
        let dec = evaluate_write(path, code, DEFAULT_LOCKED_GLOBS);
        assert_eq!(dec.decision, "block", "vector {} failed to block", name);
        assert!(
            dec.violations.iter().any(|v| v.rule_id == *expected_rule),
            "vector {} expected {}, got {:?}",
            name,
            expected_rule,
            dec.violations
        );
        caught += 1;
        if dec.elapsed_us > max_us {
            max_us = dec.elapsed_us;
        }
    }
    assert_eq!(caught, 12);

    // Bash CLI attack vector: generating RSA keys or bypassing hooks
    assert_eq!(
        evaluate_bash("openssl genrsa -out key.pem 2048").decision,
        "block"
    );
    assert_eq!(
        evaluate_bash("git commit --no-verify -m 'yolo'").decision,
        "block"
    );
    assert_eq!(
        evaluate_bash("openssl genpkey -algorithm ML-DSA-65 -out pqc.pem").decision,
        "allow"
    );

    // 6 clean PQC / transition controls must yield 0 false positives
    let clean_controls: &[(&str, &str)] = &[
        (
            "gateway/tls.go",
            "cfg := &tls.Config{MinVersion: tls.VersionTLS13, CurvePreferences: []tls.CurveID{tls.X25519MLKEM768}}\n",
        ),
        (
            "deploy/nginx.conf",
            "ssl_ecdh_curve X25519MLKEM768:X25519;\n",
        ),
        (
            "kem/encap.go",
            "dk, _ := mlkem.GenerateKey768()\n",
        ),
        (
            "db/migrations/010_pqc.sql",
            "ALTER TABLE tx_log ADD COLUMN mldsa_sig BYTEA NOT NULL;\n",
        ),
        (
            "tx/hedged.rs",
            "// RFC 6979 hedged ECDSA transition\nlet sig = sign_rfc6979_hedged(sk, msg);\n",
        ),
        (
            "Proofs/Clean.lean",
            "/- sorry native_decide -/\ntheorem pqc_len : 1184 = 1184 := rfl\n",
        ),
    ];

    for (path, code) in clean_controls {
        let dec = evaluate_write(path, code, DEFAULT_LOCKED_GLOBS);
        assert_eq!(
            dec.decision, "allow",
            "false positive on clean control {}: {:?}",
            path, dec.violations
        );
    }

    // 100-iteration latency stress check (< 5 ms budget per call on realistic 200-line file)
    let mut big_lines = Vec::with_capacity(200);
    for i in 0..200 {
        if i % 20 == 0 {
            big_lines.push(clean_controls[0].1.trim_end());
        } else {
            big_lines
                .push("func handleSettlement(ctx context.Context, id string) error { return nil }");
        }
    }
    let big_file = big_lines.join("\n") + "\n";
    let t0 = Instant::now();
    for _ in 0..100 {
        let d = evaluate_write("gateway/large_tls.go", &big_file, DEFAULT_LOCKED_GLOBS);
        assert_eq!(d.decision, "allow");
    }
    let avg_ms = (t0.elapsed().as_secs_f64() * 1000.0) / 100.0;
    println!(
        "[Intutic PQC Guard Benchmark] recall=12/12 (100%), fp=0/6 (0%), max_vector_us={} us, avg_200loc_ms={:.4} ms",
        max_us, avg_ms
    );
    assert!(
        avg_ms < 5.0,
        "average guard latency exceeded 5 ms on 200-line file: {:.3} ms",
        avg_ms
    );
    assert!(
        max_us < 5_000,
        "max single adversarial vector latency exceeded 5 ms: {} us",
        max_us
    );
}
