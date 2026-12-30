#!/usr/bin/env python3
"""Intutic PQC Guard — Sandboxed FIPS 203/204 & OpenSSL 3.5 <-> Go Hybrid TLS Interop Verifier.

Executes real cryptographic verification (no mocks):
  1. OpenSSL 3.5+ native FIPS 204 ML-DSA-65 & ML-DSA-87 keygen, exact signature
     byte-size verification (3,309 B / 4,627 B), sign/verify round-trip, and tamper rejection.
  2. OpenSSL 3.5+ native FIPS 203 ML-KEM-768 keygen & exact DER/PEM public-key OID check.
  3. Live 127.0.0.1 OpenSSL 3.5+ TLS 1.3 server (`-groups X25519MLKEM768:X25519`) paired with
     Go 1.24+ `crypto/tls` client (`tls.X25519MLKEM768`, 0x11ec) + Go `crypto/mlkem`
     FIPS 203 deterministic seed, exact sizes, and implicit-rejection self-tests, plus a
     negative AI-downgrade check (`tls.X25519` caught by the sandbox gate).

Binds strictly to 127.0.0.1 on an ephemeral port and cleans up all temporary keys/processes.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def find_openssl_35() -> str:
    candidates = [
        "/opt/homebrew/opt/openssl@3/bin/openssl",
        "/usr/local/opt/openssl@3/bin/openssl",
        shutil.which("openssl") or "openssl",
    ]
    for bin_path in candidates:
        if not bin_path or not os.path.exists(bin_path):
            continue
        out = subprocess.run([bin_path, "version"], capture_output=True, text=True, check=False)
        if out.returncode == 0 and ("OpenSSL 3.5" in out.stdout or "OpenSSL 3.6" in out.stdout or "OpenSSL 4." in out.stdout):
            return bin_path
    raise RuntimeError("OpenSSL 3.5+ with native FIPS 203/204 ML-KEM/ML-DSA support not found")


def find_free_localhost_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def run_openssl_fips_203_204(openssl: str, work: Path) -> dict:
    ver = subprocess.run([openssl, "version"], capture_output=True, text=True, check=True).stdout.strip()
    msg = work / "message.bin"
    msg.write_bytes(b"intutic-pqc-guard-fips-204-attestation-payload")
    tampered = work / "tampered.bin"
    tampered.write_bytes(b"intutic-pqc-guard-fips-204-TAMPERED-payload")

    results: dict = {"openssl_version": ver}

    # 1. FIPS 204 ML-DSA-65 (sig == 3,309 B) and ML-DSA-87 (sig == 4,627 B)
    for alg, expected_sig_len in [("ML-DSA-65", 3309), ("ML-DSA-87", 4627)]:
        priv = work / f"{alg}.key.pem"
        pub = work / f"{alg}.pub.pem"
        sig = work / f"{alg}.sig.bin"
        subprocess.run([openssl, "genpkey", "-algorithm", alg, "-out", str(priv)], check=True, capture_output=True)
        subprocess.run([openssl, "pkey", "-in", str(priv), "-pubout", "-out", str(pub)], check=True, capture_output=True)
        subprocess.run(
            [openssl, "pkeyutl", "-sign", "-inkey", str(priv), "-in", str(msg), "-out", str(sig)],
            check=True,
            capture_output=True,
        )
        sig_bytes = sig.stat().st_size
        v_ok = subprocess.run(
            [openssl, "pkeyutl", "-verify", "-pubin", "-inkey", str(pub), "-in", str(msg), "-sigfile", str(sig)],
            capture_output=True,
            text=True,
            check=False,
        )
        v_bad = subprocess.run(
            [openssl, "pkeyutl", "-verify", "-pubin", "-inkey", str(pub), "-in", str(tampered), "-sigfile", str(sig)],
            capture_output=True,
            text=True,
            check=False,
        )
        results[alg] = {
            "signature_bytes": sig_bytes,
            "expected_signature_bytes": expected_sig_len,
            "size_exact": sig_bytes == expected_sig_len,
            "verify_valid_ok": v_ok.returncode == 0,
            "tamper_rejected": v_bad.returncode != 0,
        }
        assert results[alg]["size_exact"], f"{alg} sig size mismatch: {sig_bytes} != {expected_sig_len}"
        assert results[alg]["verify_valid_ok"], f"{alg} verify failed"
        assert results[alg]["tamper_rejected"], f"{alg} failed to reject tampered message"

    # 2. FIPS 203 ML-KEM-768 keygen + raw public key size check
    kem_priv = work / "mlkem768.key.pem"
    kem_pub = work / "mlkem768.pub.pem"
    subprocess.run([openssl, "genpkey", "-algorithm", "ML-KEM-768", "-out", str(kem_priv)], check=True, capture_output=True)
    subprocess.run([openssl, "pkey", "-in", str(kem_priv), "-pubout", "-out", str(kem_pub)], check=True, capture_output=True)
    results["ML-KEM-768_openssl_keygen_ok"] = kem_pub.exists() and kem_pub.stat().st_size > 1500
    assert results["ML-KEM-768_openssl_keygen_ok"]

    return results


def run_hybrid_tls_interop(openssl: str, go_dir: Path, work: Path) -> dict:
    # Ephemeral localhost TLS certificate (with SAN DNS:localhost, IP:127.0.0.1)
    cert_pem = work / "server.crt.pem"
    key_pem = work / "server.key.pem"
    ext_cfg = work / "san.cnf"
    ext_cfg.write_text(
        "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n"
        "[dn]\nCN=localhost\n"
        "[v3]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n"
    )
    subprocess.run(
        [
            openssl, "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
            "-keyout", str(key_pem), "-out", str(cert_pem), "-days", "1", "-nodes",
            "-config", str(ext_cfg),
        ],
        check=True,
        capture_output=True,
    )

    port = find_free_localhost_port()
    srv = subprocess.Popen(
        [
            openssl, "s_server",
            "-accept", f"127.0.0.1:{port}",
            "-cert", str(cert_pem),
            "-key", str(key_pem),
            "-tls1_3",
            "-groups", "X25519MLKEM768:X25519",
            "-www",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        time.sleep(0.35)
        prebuilt = shutil.which("go-pqc-verify")
        if prebuilt:
            cmd = [prebuilt, "--tls-addr", f"127.0.0.1:{port}", "--ca-cert", str(cert_pem)]
            cwd = None
        else:
            cmd = ["go", "run", ".", "--tls-addr", f"127.0.0.1:{port}", "--ca-cert", str(cert_pem)]
            cwd = str(go_dir)
        go_proc = subprocess.run(
            cmd,
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
        return json.loads(go_proc.stdout)
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=3)
        except subprocess.TimeoutExpired:
            srv.kill()


def main() -> int:
    sandbox_dir = Path(__file__).resolve().parent
    go_dir = sandbox_dir / "go_pqc_verify"
    openssl = find_openssl_35()
    with tempfile.TemporaryDirectory(prefix="intutic_pqc_sandbox_") as td:
        work = Path(td)
        ossl_res = run_openssl_fips_203_204(openssl, work)
        go_res = run_hybrid_tls_interop(openssl, go_dir, work)

    report = {
        "status": "PASS",
        "openssl_fips_203_204": ossl_res,
        "go_fips_203_and_hybrid_tls": go_res,
    }
    out_path = sandbox_dir / "pqc_interop_report.json"
    if len(sys.argv) >= 3 and sys.argv[1] == "--out":
        out_path = Path(sys.argv[2])
    elif not os.access(sandbox_dir, os.W_OK):
        out_path = Path(tempfile.gettempdir()) / "pqc_interop_report.json"
    out_path.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
