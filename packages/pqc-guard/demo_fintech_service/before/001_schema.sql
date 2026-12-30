-- Legacy fintech ledger schema before PQC migration (64B ECDSA / 256B RSA assumption)
CREATE TABLE settlement_receipts (
    receipt_id   UUID PRIMARY KEY,
    mldsa_sig    VARCHAR(256) NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
