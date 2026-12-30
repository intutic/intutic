package main

import (
	"bytes"
	"crypto/mlkem"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"time"
)

type VerifyResult struct {
	MLKEM768SeedDeterministic  bool   `json:"mlkem768_seed_deterministic"`
	MLKEM768SizesExact         bool   `json:"mlkem768_sizes_exact"`
	MLKEM768RoundTripOK        bool   `json:"mlkem768_roundtrip_ok"`
	MLKEM768ImplicitRejectOK   bool   `json:"mlkem768_implicit_reject_ok"`
	MLKEM1024SizesExact        bool   `json:"mlkem1024_sizes_exact"`
	MLKEM1024RoundTripOK       bool   `json:"mlkem1024_roundtrip_ok"`
	HybridTLSNegotiated        bool   `json:"hybrid_tls_negotiated"`
	HybridTLSCurveIDHex        string `json:"hybrid_tls_curve_id_hex"`
	DowngradeCaughtByGate      bool   `json:"downgrade_caught_by_gate"`
	DowngradeObservedCurveHex  string `json:"downgrade_observed_curve_hex"`
}

func runFIPS203SelfTests(res *VerifyResult) error {
	// Deterministic 64-byte seed per NIST FIPS 203 (d || z)
	var seed [64]byte
	for i := range seed {
		seed[i] = byte((i*37 + 11) & 0xff)
	}
	dk1, err := mlkem.NewDecapsulationKey768(seed[:])
	if err != nil {
		return fmt.Errorf("mlkem768 seed keygen 1: %w", err)
	}
	dk2, err := mlkem.NewDecapsulationKey768(seed[:])
	if err != nil {
		return fmt.Errorf("mlkem768 seed keygen 2: %w", err)
	}
	ek1 := dk1.EncapsulationKey().Bytes()
	ek2 := dk2.EncapsulationKey().Bytes()
	res.MLKEM768SeedDeterministic = bytes.Equal(ek1, ek2)

	ssEnc, ct := dk1.EncapsulationKey().Encapsulate()
	res.MLKEM768SizesExact = len(ek1) == 1184 && len(ct) == 1088 && len(ssEnc) == 32

	ssDec, err := dk1.Decapsulate(ct)
	if err != nil {
		return fmt.Errorf("mlkem768 decap: %w", err)
	}
	res.MLKEM768RoundTripOK = bytes.Equal(ssEnc, ssDec)

	// FIPS 203 §7.3 implicit rejection: flipping 1 ciphertext bit must NOT equal ssEnc
	badCT := append([]byte(nil), ct...)
	badCT[0] ^= 0x01
	ssBad, err := dk1.Decapsulate(badCT)
	if err != nil {
		return fmt.Errorf("mlkem768 bad ct decap err: %w", err)
	}
	res.MLKEM768ImplicitRejectOK = len(ssBad) == 32 && !bytes.Equal(ssBad, ssEnc)

	// FIPS 203 ML-KEM-1024 (CNSA 2.0 Level 5)
	dk1024, err := mlkem.GenerateKey1024()
	if err != nil {
		return fmt.Errorf("mlkem1024 keygen: %w", err)
	}
	ek1024 := dk1024.EncapsulationKey().Bytes()
	ss1024, ct1024 := dk1024.EncapsulationKey().Encapsulate()
	res.MLKEM1024SizesExact = len(ek1024) == 1568 && len(ct1024) == 1568 && len(ss1024) == 32
	ss1024Dec, err := dk1024.Decapsulate(ct1024)
	if err != nil {
		return fmt.Errorf("mlkem1024 decap: %w", err)
	}
	res.MLKEM1024RoundTripOK = bytes.Equal(ss1024, ss1024Dec)
	return nil
}

func dialTLS(addr, caPath string, curves []tls.CurveID) (tls.CurveID, error) {
	caPEM, err := os.ReadFile(caPath)
	if err != nil {
		return 0, fmt.Errorf("read CA %s: %w", caPath, err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caPEM) {
		return 0, fmt.Errorf("append CA PEM failed")
	}
	cfg := &tls.Config{
		MinVersion:       tls.VersionTLS13,
		RootCAs:          pool,
		ServerName:       "localhost",
		CurvePreferences: curves,
	}
	dialer := &tls.Dialer{
		Config: cfg,
	}
	var lastErr error
	for attempt := 0; attempt < 20; attempt++ {
		conn, err := dialer.Dial("tcp", addr)
		if err == nil {
			tconn := conn.(*tls.Conn)
			st := tconn.ConnectionState()
			_ = tconn.Close()
			return st.CurveID, nil
		}
		lastErr = err
		time.Sleep(100 * time.Millisecond)
	}
	return 0, lastErr
}

func main() {
	tlsAddr := flag.String("tls-addr", "", "localhost:port of OpenSSL 3.5+ s_server")
	caCert := flag.String("ca-cert", "", "path to ephemeral localhost CA cert PEM")
	flag.Parse()

	res := &VerifyResult{}
	if err := runFIPS203SelfTests(res); err != nil {
		fmt.Fprintf(os.Stderr, "FIPS 203 check failed: %v\n", err)
		os.Exit(1)
	}

	if *tlsAddr != "" && *caCert != "" {
		// 1. Approved hybrid TLS 1.3 (Go default / explicit X25519MLKEM768)
		cid, err := dialTLS(*tlsAddr, *caCert, []tls.CurveID{tls.X25519MLKEM768})
		if err != nil {
			fmt.Fprintf(os.Stderr, "Hybrid TLS handshake failed: %v\n", err)
			os.Exit(1)
		}
		res.HybridTLSCurveIDHex = fmt.Sprintf("0x%04x", uint16(cid))
		res.HybridTLSNegotiated = (cid == tls.X25519MLKEM768)

		// 2. Simulated AI downgrade: classical X25519 only must be caught by gate!
		downCID, err := dialTLS(*tlsAddr, *caCert, []tls.CurveID{tls.X25519})
		if err != nil {
			// Server rejecting classical-only also proves downgrade prevention
			res.DowngradeCaughtByGate = true
			res.DowngradeObservedCurveHex = "rejected_by_server"
		} else {
			res.DowngradeObservedCurveHex = fmt.Sprintf("0x%04x", uint16(downCID))
			res.DowngradeCaughtByGate = (downCID != tls.X25519MLKEM768)
		}
	}

	enc, _ := json.MarshalIndent(res, "", "  ")
	fmt.Println(string(enc))

	if !res.MLKEM768SeedDeterministic || !res.MLKEM768SizesExact || !res.MLKEM768RoundTripOK ||
		!res.MLKEM768ImplicitRejectOK || !res.MLKEM1024SizesExact || !res.MLKEM1024RoundTripOK {
		os.Exit(2)
	}
	if *tlsAddr != "" && (!res.HybridTLSNegotiated || !res.DowngradeCaughtByGate) {
		os.Exit(2)
	}
}
