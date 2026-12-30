-- PQC-ready fintech ledger schema supporting FIPS 204 ML-DSA-65 (3,309 B) / ML-DSA-87 (4,627 B)
-- and FIPS 203 ML-KEM-768 ciphertexts (1,088 B) without truncation cliffs.
CREATE TABLE settlement_receipts (
    receipt_id      UUID PRIMARY KEY,
    mldsa_sig       BYTEA NOT NULL,
    mlkem_ct        BYTEA NOT NULL,
    cipher_profile  TEXT NOT NULL DEFAULT 'X25519MLKEM768+ML-DSA-65+AES-256-GCM',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
