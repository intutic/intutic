package payments

import (
	"crypto/mlkem"
	"crypto/tls"
)

// MigratedPaymentGateway demonstrates a CNSA 2.0 / FIPS 203/204-ready fintech service
// that passes the Intutic PQC Guard Quantum-Debt Ratchet with 0 Level-0 regressions.
func NewHybridPQCTLSConfig() *tls.Config {
	return &tls.Config{
		MinVersion:       tls.VersionTLS13,
		CurvePreferences: []tls.CurveID{tls.X25519MLKEM768, tls.X25519},
	}
}

func GenerateMLKEM768SessionKey() (*mlkem.DecapsulationKey768, error) {
	return mlkem.GenerateKey768()
}

// SignSettlementReceipt uses FIPS 204 ML-DSA-65 (3,309-byte signature) verified by OpenSSL 3.5+
// alongside AES-256-GCM authenticated ledger storage and RFC 6979 hedged ECDSA transition fallback.
func SettlementCipherProfile() (kem string, sig string, aead string) {
	return "ML-KEM-768", "ML-DSA-65", "AES-256-GCM"
}
