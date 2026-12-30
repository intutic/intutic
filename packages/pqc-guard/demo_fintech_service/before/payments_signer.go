package payments

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/tls"
)

// LegacyPaymentGateway demonstrates typical pre-migration fintech crypto debt
// discovered by `intutic-pqc-guard cbom scan` (NIST Quantum Security Level 0).
func NewLegacyTLSConfig() *tls.Config {
	return &tls.Config{
		MinVersion:       tls.VersionTLS13,
		CurvePreferences: []tls.CurveID{tls.X25519, tls.CurveP256},
	}
}

func GenerateLegacyJWTSigner() (*rsa.PrivateKey, error) {
	return rsa.GenerateKey(rand.Reader, 2048)
}

func SignLegacyLedgerEntry(priv *ecdsa.PrivateKey, payload []byte) ([]byte, error) {
	h := sha1.New()
	h.Write(payload)
	return ecdsa.SignASN1(rand.Reader, priv, h.Sum(nil))
}

func GenerateLegacyECKey() (*ecdsa.PrivateKey, error) {
	return ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
}
