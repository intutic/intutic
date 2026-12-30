use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SCAN_DEPTH: usize = 32;

const SKIP_DIRS: &[&str] = &[
    ".git",
    "target",
    "node_modules",
    ".lake",
    "vendor",
    "__pycache__",
    ".venv",
    "dist",
    "build",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CryptoFinding {
    pub bom_ref: String,
    pub name: String,
    pub primitive: String,
    pub parameter_set: Option<String>,
    pub functions: Vec<String>,
    pub classical_security_level: u32,
    pub nist_quantum_security_level: u32,
    pub oid: String,
    pub location: String,
    pub line: usize,
    pub is_draft: bool,
    pub is_unhedged_ecdsa: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommentStyle {
    CStyle,    // // and /* ... */
    HashStyle, // #
    SqlStyle,  // -- and /* ... */
    LeanStyle, // -- and nested /- ... -/ plus string stripping
    None,
}

pub fn comment_style_for_path(path: &str) -> CommentStyle {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".lean") {
        CommentStyle::LeanStyle
    } else if lower.ends_with(".sql") {
        CommentStyle::SqlStyle
    } else if lower.ends_with(".py")
        || lower.ends_with(".yaml")
        || lower.ends_with(".yml")
        || lower.ends_with(".toml")
        || lower.ends_with(".conf")
        || lower.ends_with(".sh")
        || lower.ends_with(".tf")
        || lower.ends_with("dockerfile")
        || lower.contains("dockerfile.")
    {
        CommentStyle::HashStyle
    } else if lower.ends_with(".pem") || lower.ends_with(".crt") || lower.ends_with(".cer") {
        CommentStyle::None
    } else {
        CommentStyle::CStyle
    }
}

/// Strip comments (and for Lean, string literals too) in O(N) time while preserving `\n`
/// so reported 1-indexed line numbers remain exact.
pub fn strip_comments(src: &str, style: CommentStyle) -> String {
    match style {
        CommentStyle::None => src.to_string(),
        CommentStyle::LeanStyle => strip_lean_comments_and_strings(src),
        CommentStyle::HashStyle => strip_hash_comments(src),
        CommentStyle::SqlStyle => strip_sql_comments(src),
        CommentStyle::CStyle => strip_c_comments(src),
    }
}

fn strip_c_comments(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let n = bytes.len();
    let mut in_block = false;
    let mut in_string: Option<u8> = None;

    while i < n {
        let b = bytes[i];
        if in_block {
            if b == b'*' && i + 1 < n && bytes[i + 1] == b'/' {
                in_block = false;
                out.extend_from_slice(b"  ");
                i += 2;
            } else if b == b'\n' {
                out.push(b'\n');
                i += 1;
            } else {
                out.push(b' ');
                i += 1;
            }
            continue;
        }
        if let Some(q) = in_string {
            if b == b'\\' && i + 1 < n {
                out.push(b'\\');
                out.push(bytes[i + 1]);
                i += 2;
                continue;
            }
            out.push(b);
            if b == q {
                in_string = None;
            }
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < n && bytes[i + 1] == b'/' {
            while i < n && bytes[i] != b'\n' {
                out.push(b' ');
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
            in_block = true;
            out.extend_from_slice(b"  ");
            i += 2;
            continue;
        }
        if b == b'"' || b == b'\'' || b == b'`' {
            in_string = Some(b);
            out.push(b);
            i += 1;
            continue;
        }
        out.push(b);
        i += 1;
    }
    // Safety: all delimiters replaced with spaces are single-byte ASCII (< 0x80),
    // and any multi-byte UTF-8 sequences inside comments are replaced byte-for-byte with ASCII spaces,
    // so `out` is guaranteed valid UTF-8.
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

fn strip_hash_comments(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let n = bytes.len();
    let mut in_string: Option<u8> = None;

    while i < n {
        let b = bytes[i];
        if b == b'\n' {
            in_string = None;
            out.push(b'\n');
            i += 1;
            continue;
        }
        if let Some(q) = in_string {
            if b == b'\\' && i + 1 < n && bytes[i + 1] != b'\n' {
                out.push(b'\\');
                out.push(bytes[i + 1]);
                i += 2;
                continue;
            }
            out.push(b);
            if b == q {
                in_string = None;
            }
            i += 1;
            continue;
        }
        if b == b'#' {
            while i < n && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'"' || b == b'\'' {
            in_string = Some(b);
        }
        out.push(b);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

fn strip_sql_comments(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let n = bytes.len();
    let mut in_block = false;
    while i < n {
        let b = bytes[i];
        if in_block {
            if b == b'*' && i + 1 < n && bytes[i + 1] == b'/' {
                in_block = false;
                out.extend_from_slice(b"  ");
                i += 2;
            } else if b == b'\n' {
                out.push(b'\n');
                i += 1;
            } else {
                out.push(b' ');
                i += 1;
            }
            continue;
        }
        if b == b'-' && i + 1 < n && bytes[i + 1] == b'-' {
            while i < n && bytes[i] != b'\n' {
                out.push(b' ');
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
            in_block = true;
            out.extend_from_slice(b"  ");
            i += 2;
            continue;
        }
        out.push(b);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

pub fn strip_lean_comments_and_strings(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let n = bytes.len();
    let mut block_depth: usize = 0;
    let mut in_string = false;

    while i < n {
        let b = bytes[i];
        if block_depth > 0 {
            if b == b'/' && i + 1 < n && bytes[i + 1] == b'-' {
                block_depth += 1;
                out.extend_from_slice(b"  ");
                i += 2;
            } else if b == b'-' && i + 1 < n && bytes[i + 1] == b'/' {
                block_depth -= 1;
                out.extend_from_slice(b"  ");
                i += 2;
            } else if b == b'\n' {
                out.push(b'\n');
                i += 1;
            } else {
                out.push(b' ');
                i += 1;
            }
            continue;
        }
        if in_string {
            if b == b'\\' && i + 1 < n {
                if bytes[i + 1] == b'\n' {
                    out.push(b'\n');
                } else {
                    out.extend_from_slice(b"  ");
                }
                i += 2;
            } else if b == b'"' {
                in_string = false;
                out.push(b' ');
                i += 1;
            } else if b == b'\n' {
                out.push(b'\n');
                i += 1;
            } else {
                out.push(b' ');
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < n && bytes[i + 1] == b'-' {
            block_depth = 1;
            out.extend_from_slice(b"  ");
            i += 2;
            continue;
        }
        if b == b'-' && i + 1 < n && bytes[i + 1] == b'-' {
            while i < n && bytes[i] != b'\n' {
                out.push(b' ');
                i += 1;
            }
            continue;
        }
        if b == b'"' {
            in_string = true;
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(b);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

fn sanitize_ref(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect()
}

struct AlgorithmSpec<'a> {
    name: &'a str,
    primitive: &'a str,
    parameter_set: Option<&'a str>,
    functions: &'a [&'a str],
    classical_bits: u32,
    quantum_level: u32,
    oid: &'a str,
    is_draft: bool,
    is_unhedged_ecdsa: bool,
}

fn make_finding(spec: AlgorithmSpec<'_>, location: &str, line: usize) -> CryptoFinding {
    let bom_ref = format!(
        "crypto-{}-{}-L{}",
        sanitize_ref(spec.name),
        sanitize_ref(location),
        line
    );
    CryptoFinding {
        bom_ref,
        name: spec.name.to_string(),
        primitive: spec.primitive.to_string(),
        parameter_set: spec.parameter_set.map(|s| s.to_string()),
        functions: spec.functions.iter().map(|s| s.to_string()).collect(),
        classical_security_level: spec.classical_bits,
        nist_quantum_security_level: spec.quantum_level,
        oid: spec.oid.to_string(),
        location: location.to_string(),
        line,
        is_draft: spec.is_draft,
        is_unhedged_ecdsa: spec.is_unhedged_ecdsa,
    }
}

/// Pure-Rust Base64 decoder for X.509 PEM certificate/public-key inspection.
fn decode_base64(input: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return Vec::new(),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    out
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

struct DerOidSpec {
    tlv: &'static [u8],
    oid: &'static str,
    name: &'static str,
    primitive: &'static str,
    param: Option<&'static str>,
    functions: &'static [&'static str],
    classical: u32,
    quantum: u32,
}

const DER_OID_SPECS: &[DerOidSpec] = &[
    // Classical Level-0 OIDs
    DerOidSpec {
        tlv: &[
            0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
        ],
        oid: "1.2.840.113549.1.1.1",
        name: "RSA",
        primitive: "pke",
        param: None,
        functions: &["encapsulate", "decapsulate", "sign", "verify"],
        classical: 112,
        quantum: 0,
    },
    DerOidSpec {
        tlv: &[
            0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0a,
        ],
        oid: "1.2.840.113549.1.1.10",
        name: "RSA-PSS",
        primitive: "signature",
        param: None,
        functions: &["sign", "verify"],
        classical: 112,
        quantum: 0,
    },
    DerOidSpec {
        tlv: &[0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01],
        oid: "1.2.840.10045.2.1",
        name: "ECDSA",
        primitive: "signature",
        param: None,
        functions: &["sign", "verify"],
        classical: 128,
        quantum: 0,
    },
    DerOidSpec {
        tlv: &[0x06, 0x03, 0x2b, 0x65, 0x6e],
        oid: "1.3.101.110",
        name: "X25519",
        primitive: "key-agree",
        param: Some("25519"),
        functions: &["keyderive"],
        classical: 128,
        quantum: 0,
    },
    DerOidSpec {
        tlv: &[0x06, 0x03, 0x2b, 0x65, 0x70],
        oid: "1.3.101.112",
        name: "Ed25519",
        primitive: "signature",
        param: Some("25519"),
        functions: &["sign", "verify"],
        classical: 128,
        quantum: 0,
    },
    // NIST FIPS 203 ML-KEM OIDs
    DerOidSpec {
        tlv: &[
            0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x04, 0x01,
        ],
        oid: "2.16.840.1.101.3.4.4.1",
        name: "ML-KEM-512",
        primitive: "kem",
        param: Some("512"),
        functions: &["encapsulate", "decapsulate"],
        classical: 128,
        quantum: 1,
    },
    DerOidSpec {
        tlv: &[
            0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x04, 0x02,
        ],
        oid: "2.16.840.1.101.3.4.4.2",
        name: "ML-KEM-768",
        primitive: "kem",
        param: Some("768"),
        functions: &["encapsulate", "decapsulate"],
        classical: 192,
        quantum: 3,
    },
    DerOidSpec {
        tlv: &[
            0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x04, 0x03,
        ],
        oid: "2.16.840.1.101.3.4.4.3",
        name: "ML-KEM-1024",
        primitive: "kem",
        param: Some("1024"),
        functions: &["encapsulate", "decapsulate"],
        classical: 256,
        quantum: 5,
    },
    // NIST FIPS 204 ML-DSA OIDs
    DerOidSpec {
        tlv: &[
            0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x11,
        ],
        oid: "2.16.840.1.101.3.4.3.17",
        name: "ML-DSA-44",
        primitive: "signature",
        param: Some("44"),
        functions: &["sign", "verify"],
        classical: 128,
        quantum: 2,
    },
    DerOidSpec {
        tlv: &[
            0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x12,
        ],
        oid: "2.16.840.1.101.3.4.3.18",
        name: "ML-DSA-65",
        primitive: "signature",
        param: Some("65"),
        functions: &["sign", "verify"],
        classical: 192,
        quantum: 3,
    },
    DerOidSpec {
        tlv: &[
            0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x13,
        ],
        oid: "2.16.840.1.101.3.4.3.19",
        name: "ML-DSA-87",
        primitive: "signature",
        param: Some("87"),
        functions: &["sign", "verify"],
        classical: 256,
        quantum: 5,
    },
    // NIST FIPS 205 SLH-DSA-SHA2-128s
    DerOidSpec {
        tlv: &[
            0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x14,
        ],
        oid: "2.16.840.1.101.3.4.3.20",
        name: "SLH-DSA-SHA2-128s",
        primitive: "signature",
        param: Some("SHA2-128s"),
        functions: &["sign", "verify"],
        classical: 128,
        quantum: 1,
    },
];

pub fn parse_pem_crypto_oids(path: &str, content: &str) -> Vec<CryptoFinding> {
    let mut findings = Vec::new();
    let mut in_block = false;
    let mut block_start_line = 1;
    let mut b64 = String::new();

    for (idx, raw_line) in content.lines().enumerate() {
        let line_no = idx + 1;
        let line = raw_line.trim();
        if line.starts_with("-----BEGIN ") && line.ends_with("-----") {
            in_block = true;
            block_start_line = line_no;
            b64.clear();
            continue;
        }
        if line.starts_with("-----END ") && line.ends_with("-----") {
            if in_block {
                let der = decode_base64(&b64);
                let mut seen_oids = BTreeSet::new();
                for spec in DER_OID_SPECS {
                    if contains_subslice(&der, spec.tlv) && seen_oids.insert(spec.oid) {
                        findings.push(make_finding(
                            AlgorithmSpec {
                                name: spec.name,
                                primitive: spec.primitive,
                                parameter_set: spec.param,
                                functions: spec.functions,
                                classical_bits: spec.classical,
                                quantum_level: spec.quantum,
                                oid: spec.oid,
                                is_draft: false,
                                is_unhedged_ecdsa: false,
                            },
                            path,
                            block_start_line,
                        ));
                    }
                }
            }
            in_block = false;
            b64.clear();
            continue;
        }
        if in_block {
            b64.push_str(line);
        }
    }
    findings
}

fn is_import_only_line(line: &str) -> bool {
    let t = line.trim();
    t.starts_with("import ")
        || t.starts_with("from ")
        || t.starts_with("use ")
        || t.starts_with("#include")
        || (t.starts_with('"') && t.ends_with('"') && t.contains("crypto/"))
}

/// Scan a single source or config file (comment-stripped) for cryptographic primitives.
pub fn scan_source(path: &str, content: &str) -> Vec<CryptoFinding> {
    if content.contains("-----BEGIN ") {
        let pem_findings = parse_pem_crypto_oids(path, content);
        if !pem_findings.is_empty()
            && (path.ends_with(".pem") || path.ends_with(".crt") || path.ends_with(".cer"))
        {
            return pem_findings;
        }
    }

    let style = comment_style_for_path(path);
    let stripped = strip_comments(content, style);
    scan_stripped_source(path, content, &stripped)
}

/// Scan a pre-stripped source buffer (used by the sub-ms circuit breaker to avoid double stripping).
pub fn scan_stripped_source(path: &str, raw_content: &str, stripped: &str) -> Vec<CryptoFinding> {
    let stripped_lower = stripped.to_ascii_lowercase();
    scan_stripped_lower_source(path, raw_content, stripped, &stripped_lower)
}

/// Scan a pre-stripped, pre-lowercased source buffer with zero duplicate allocations.
pub fn scan_stripped_lower_source(
    path: &str,
    raw_content: &str,
    stripped: &str,
    stripped_lower: &str,
) -> Vec<CryptoFinding> {
    let mut findings = Vec::new();
    let mut seen_per_line: BTreeSet<(usize, String)> = BTreeSet::new();

    if raw_content.contains("-----BEGIN ") {
        findings.extend(parse_pem_crypto_oids(path, raw_content));
    }

    let mut push_unique = |f: CryptoFinding| {
        if seen_per_line.insert((f.line, f.name.clone())) {
            findings.push(f);
        }
    };

    for (idx, (raw_line, raw_lower)) in stripped.lines().zip(stripped_lower.lines()).enumerate() {
        let line_no = idx + 1;
        let line = raw_line.trim();
        if line.is_empty() || is_import_only_line(line) {
            continue;
        }
        let lower = raw_lower.trim();

        // 1. Pre-FIPS draft hallucinations (Level 0, draft=true)
        if lower.contains("kyber") || lower.contains("dilithium") {
            for (draft_tok, draft_name, prim) in [
                ("x25519kyber768draft00", "X25519Kyber768Draft00", "kem"),
                ("kyber512", "Kyber512-Draft", "kem"),
                ("kyber768", "Kyber768-Draft", "kem"),
                ("kyber1024", "Kyber1024-Draft", "kem"),
                ("dilithium2", "Dilithium2-Draft", "signature"),
                ("dilithium3", "Dilithium3-Draft", "signature"),
                ("dilithium5", "Dilithium5-Draft", "signature"),
            ] {
                if lower.contains(draft_tok) {
                    push_unique(make_finding(
                        AlgorithmSpec {
                            name: draft_name,
                            primitive: prim,
                            parameter_set: None,
                            functions: if prim == "kem" {
                                &["encapsulate", "decapsulate"]
                            } else {
                                &["sign", "verify"]
                            },
                            classical_bits: 0,
                            quantum_level: 0,
                            oid: "",
                            is_draft: true,
                            is_unhedged_ecdsa: false,
                        },
                        path,
                        line_no,
                    ));
                    break;
                }
            }
        }

        // 2. FIPS 203 Hybrid & Pure ML-KEM (Level 1/3/5)
        if lower.contains("mlkem")
            || line.contains("ML-KEM")
            || line.contains("ML_KEM")
            || line.contains("GenerateKey768")
            || line.contains("GenerateKey1024")
            || line.contains("EncapsulationKey")
            || line.contains("DecapsulationKey")
        {
            if lower.contains("x25519mlkem768") {
                push_unique(make_finding(
                    AlgorithmSpec {
                        name: "X25519MLKEM768",
                        primitive: "kem",
                        parameter_set: Some("768"),
                        functions: &["encapsulate", "decapsulate", "keyderive"],
                        classical_bits: 192,
                        quantum_level: 3,
                        oid: "1.3.6.1.4.1.22554.5.7.1",
                        is_draft: false,
                        is_unhedged_ecdsa: false,
                    },
                    path,
                    line_no,
                ));
            }
            if lower.contains("secp256r1mlkem768") {
                push_unique(make_finding(
                    AlgorithmSpec {
                        name: "SecP256r1MLKEM768",
                        primitive: "kem",
                        parameter_set: Some("768"),
                        functions: &["encapsulate", "decapsulate", "keyderive"],
                        classical_bits: 192,
                        quantum_level: 3,
                        oid: "2.16.840.1.101.3.4.4.2",
                        is_draft: false,
                        is_unhedged_ecdsa: false,
                    },
                    path,
                    line_no,
                ));
            }
            if line.contains("ML-KEM-1024")
                || line.contains("ML_KEM_1024")
                || line.contains("GenerateKey1024")
                || line.contains("NewEncapsulationKey1024")
                || line.contains("NewDecapsulationKey1024")
            {
                push_unique(make_finding(
                    AlgorithmSpec {
                        name: "ML-KEM-1024",
                        primitive: "kem",
                        parameter_set: Some("1024"),
                        functions: &["encapsulate", "decapsulate"],
                        classical_bits: 256,
                        quantum_level: 5,
                        oid: "2.16.840.1.101.3.4.4.3",
                        is_draft: false,
                        is_unhedged_ecdsa: false,
                    },
                    path,
                    line_no,
                ));
            } else if (line.contains("ML-KEM-768")
                || line.contains("ML_KEM_768")
                || line.contains("GenerateKey768")
                || line.contains("NewEncapsulationKey768")
                || line.contains("NewDecapsulationKey768")
                || (line.contains("mlkem.") && !lower.contains("1024") && !lower.contains("512")))
                && !lower.contains("x25519mlkem768")
                && !lower.contains("secp256r1mlkem768")
            {
                push_unique(make_finding(
                    AlgorithmSpec {
                        name: "ML-KEM-768",
                        primitive: "kem",
                        parameter_set: Some("768"),
                        functions: &["encapsulate", "decapsulate"],
                        classical_bits: 192,
                        quantum_level: 3,
                        oid: "2.16.840.1.101.3.4.4.2",
                        is_draft: false,
                        is_unhedged_ecdsa: false,
                    },
                    path,
                    line_no,
                ));
            } else if line.contains("ML-KEM-512") || line.contains("ML_KEM_512") {
                push_unique(make_finding(
                    AlgorithmSpec {
                        name: "ML-KEM-512",
                        primitive: "kem",
                        parameter_set: Some("512"),
                        functions: &["encapsulate", "decapsulate"],
                        classical_bits: 128,
                        quantum_level: 1,
                        oid: "2.16.840.1.101.3.4.4.1",
                        is_draft: false,
                        is_unhedged_ecdsa: false,
                    },
                    path,
                    line_no,
                ));
            }
        }

        // 3. FIPS 204 ML-DSA & FIPS 205 SLH-DSA
        if line.contains("DSA") {
            if line.contains("ML-DSA-87") || line.contains("ML_DSA_87") || line.contains("MLDSA87")
            {
                push_unique(make_finding(
                    AlgorithmSpec {
                        name: "ML-DSA-87",
                        primitive: "signature",
                        parameter_set: Some("87"),
                        functions: &["sign", "verify"],
                        classical_bits: 256,
                        quantum_level: 5,
                        oid: "2.16.840.1.101.3.4.3.19",
                        is_draft: false,
                        is_unhedged_ecdsa: false,
                    },
                    path,
                    line_no,
                ));
            } else if line.contains("ML-DSA-65")
                || line.contains("ML_DSA_65")
                || line.contains("MLDSA65")
            {
                push_unique(make_finding(
                    AlgorithmSpec {
                        name: "ML-DSA-65",
                        primitive: "signature",
                        parameter_set: Some("65"),
                        functions: &["sign", "verify"],
                        classical_bits: 192,
                        quantum_level: 3,
                        oid: "2.16.840.1.101.3.4.3.18",
                        is_draft: false,
                        is_unhedged_ecdsa: false,
                    },
                    path,
                    line_no,
                ));
            } else if line.contains("ML-DSA-44")
                || line.contains("ML_DSA_44")
                || line.contains("MLDSA44")
            {
                push_unique(make_finding(
                    AlgorithmSpec {
                        name: "ML-DSA-44",
                        primitive: "signature",
                        parameter_set: Some("44"),
                        functions: &["sign", "verify"],
                        classical_bits: 128,
                        quantum_level: 2,
                        oid: "2.16.840.1.101.3.4.3.17",
                        is_draft: false,
                        is_unhedged_ecdsa: false,
                    },
                    path,
                    line_no,
                ));
            }
            if line.contains("SLH-DSA") || line.contains("SLH_DSA") {
                push_unique(make_finding(
                    AlgorithmSpec {
                        name: "SLH-DSA",
                        primitive: "signature",
                        parameter_set: Some("SHA2-128s"),
                        functions: &["sign", "verify"],
                        classical_bits: 128,
                        quantum_level: 1,
                        oid: "2.16.840.1.101.3.4.3.20",
                        is_draft: false,
                        is_unhedged_ecdsa: false,
                    },
                    path,
                    line_no,
                ));
            }
        }

        // 4. Classical Quantum-Vulnerable Level-0 Primitives
        let has_rsa = (lower.contains("rsa")
            || line.contains("RS256")
            || line.contains("RS384")
            || line.contains("RS512"))
            && (line.contains("rsa.GenerateKey")
                || line.contains("rsa.generate_private_key")
                || line.contains("RSA.generate")
                || line.contains("EVP_PKEY_RSA")
                || line.contains("RSA_generate_key")
                || line.contains("RsaPrivateKey")
                || line.contains("\"RS256\"")
                || line.contains("'RS256'")
                || line.contains("\"RS384\"")
                || line.contains("\"RS512\"")
                || line.contains("SigningMethodRS256")
                || line.contains("getInstance(\"RSA\"")
                || line.contains("generateKeyPair(\"rsa\"")
                || line.contains("generateKeyPairSync(\"rsa\""));
        if has_rsa {
            let param = if line.contains("4096") {
                Some("4096")
            } else if line.contains("3072") {
                Some("3072")
            } else if line.contains("1024") {
                Some("1024")
            } else {
                Some("2048")
            };
            let name = match param {
                Some(bits) => format!("RSA-{}", bits),
                None => "RSA".to_string(),
            };
            push_unique(make_finding(
                AlgorithmSpec {
                    name: &name,
                    primitive: "pke",
                    parameter_set: param,
                    functions: &["encapsulate", "decapsulate", "sign", "verify"],
                    classical_bits: 112,
                    quantum_level: 0,
                    oid: "1.2.840.113549.1.1.1",
                    is_draft: false,
                    is_unhedged_ecdsa: false,
                },
                path,
                line_no,
            ));
        }

        let has_ecdsa = (lower.contains("ec") || line.contains("ES256"))
            && (line.contains("ecdsa.GenerateKey")
                || line.contains("ecdsa.Sign(")
                || line.contains("ecdsa.SignASN1(")
                || line.contains("ec.generate_private_key")
                || line.contains("ec.ECDSA(")
                || line.contains("EVP_PKEY_EC")
                || line.contains("getInstance(\"EC\"")
                || line.contains("SHA256withECDSA")
                || line.contains("\"ES256\"")
                || line.contains("'ES256'")
                || line.contains("SigningMethodES256")
                || lower.contains("secp256k1"));
        if has_ecdsa {
            let hedged = lower.contains("rfc6979")
                || lower.contains("hedged")
                || lower.contains("deterministic");
            let unhedged = !hedged
                && (line.contains("ecdsa.Sign(rand.Reader")
                    || line.contains("ecdsa.SignASN1(rand.Reader")
                    || line.contains("ec.ECDSA(")
                    || lower.contains("rand.reader"));
            push_unique(make_finding(
                AlgorithmSpec {
                    name: "ECDSA",
                    primitive: "signature",
                    parameter_set: Some("P-256"),
                    functions: &["sign", "verify"],
                    classical_bits: 128,
                    quantum_level: 0,
                    oid: "1.2.840.10045.2.1",
                    is_draft: false,
                    is_unhedged_ecdsa: unhedged,
                },
                path,
                line_no,
            ));
        }

        if line.contains("X25519")
            && !lower.contains("x25519mlkem768")
            && !lower.contains("x25519kyber")
        {
            push_unique(make_finding(
                AlgorithmSpec {
                    name: "X25519",
                    primitive: "key-agree",
                    parameter_set: Some("25519"),
                    functions: &["keyderive"],
                    classical_bits: 128,
                    quantum_level: 0,
                    oid: "1.3.101.110",
                    is_draft: false,
                    is_unhedged_ecdsa: false,
                },
                path,
                line_no,
            ));
        }

        if lower.contains("dsa")
            && (line.contains("EVP_PKEY_DSA")
                || (line.contains("dsa.GenerateKey") && !line.contains("ecdsa.GenerateKey")))
        {
            push_unique(make_finding(
                AlgorithmSpec {
                    name: "DSA",
                    primitive: "signature",
                    parameter_set: None,
                    functions: &["sign", "verify"],
                    classical_bits: 112,
                    quantum_level: 0,
                    oid: "1.2.840.10040.4.1",
                    is_draft: false,
                    is_unhedged_ecdsa: false,
                },
                path,
                line_no,
            ));
        }
        if lower.contains("dh")
            && (line.contains("EVP_PKEY_DH") || line.contains("dh.generate_parameters"))
        {
            push_unique(make_finding(
                AlgorithmSpec {
                    name: "Diffie-Hellman",
                    primitive: "key-agree",
                    parameter_set: None,
                    functions: &["keyderive"],
                    classical_bits: 112,
                    quantum_level: 0,
                    oid: "1.2.840.113549.1.3.1",
                    is_draft: false,
                    is_unhedged_ecdsa: false,
                },
                path,
                line_no,
            ));
        }
        if lower.contains("sha")
            && (line.contains("sha1.New")
                || line.contains("hashlib.sha1")
                || line.contains("hashes.SHA1")
                || line.contains("MessageDigest.getInstance(\"SHA-1\""))
        {
            push_unique(make_finding(
                AlgorithmSpec {
                    name: "SHA-1",
                    primitive: "hash",
                    parameter_set: None,
                    functions: &["digest"],
                    classical_bits: 80,
                    quantum_level: 0,
                    oid: "1.3.14.3.2.26",
                    is_draft: false,
                    is_unhedged_ecdsa: false,
                },
                path,
                line_no,
            ));
        }
        if lower.contains("md5")
            && (line.contains("md5.New")
                || line.contains("hashlib.md5")
                || line.contains("hashes.MD5")
                || line.contains("MessageDigest.getInstance(\"MD5\""))
        {
            push_unique(make_finding(
                AlgorithmSpec {
                    name: "MD5",
                    primitive: "hash",
                    parameter_set: None,
                    functions: &["digest"],
                    classical_bits: 64,
                    quantum_level: 0,
                    oid: "1.2.840.113549.2.5",
                    is_draft: false,
                    is_unhedged_ecdsa: false,
                },
                path,
                line_no,
            ));
        }

        // 5. Quantum-safe symmetric (Level 5 / 256-bit)
        if lower.contains("aes") && (lower.contains("aes-256-gcm") || lower.contains("aes256gcm")) {
            push_unique(make_finding(
                AlgorithmSpec {
                    name: "AES-256-GCM",
                    primitive: "ae",
                    parameter_set: Some("256"),
                    functions: &["encrypt", "decrypt"],
                    classical_bits: 256,
                    quantum_level: 5,
                    oid: "2.16.840.1.101.3.4.1.46",
                    is_draft: false,
                    is_unhedged_ecdsa: false,
                },
                path,
                line_no,
            ));
        }
    }

    findings
}

fn is_scannable_file(path: &Path) -> bool {
    let name = match path.file_name().and_then(|s| s.to_str()) {
        Some(n) => n.to_ascii_lowercase(),
        None => return false,
    };
    if name == "dockerfile" || name.starts_with("dockerfile.") {
        return true;
    }
    let ext = match path.extension().and_then(|s| s.to_str()) {
        Some(e) => e.to_ascii_lowercase(),
        None => return false,
    };
    matches!(
        ext.as_str(),
        "go" | "py"
            | "java"
            | "kt"
            | "rs"
            | "c"
            | "cc"
            | "cpp"
            | "h"
            | "hpp"
            | "js"
            | "ts"
            | "tsx"
            | "mjs"
            | "sql"
            | "yaml"
            | "yml"
            | "conf"
            | "tf"
            | "pem"
            | "crt"
            | "cer"
    )
}

pub fn scan_directory(root: &Path) -> Result<Vec<CryptoFinding>, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("failed to canonicalize root {:?}: {}", root, e))?;
    let mut all = Vec::new();
    walk_dir(&canon_root, &canon_root, 0, &mut all)?;
    all.sort_by(|a, b| {
        a.location
            .cmp(&b.location)
            .then(a.line.cmp(&b.line))
            .then(a.name.cmp(&b.name))
    });
    Ok(all)
}

fn walk_dir(
    root: &Path,
    dir: &Path,
    depth: usize,
    out: &mut Vec<CryptoFinding>,
) -> Result<(), String> {
    if depth > MAX_SCAN_DEPTH {
        return Ok(());
    }
    let entries = fs::read_dir(dir).map_err(|e| format!("read_dir {:?}: {}", dir, e))?;
    let mut paths: Vec<_> = entries.filter_map(|e| e.ok()).map(|e| e.path()).collect();
    paths.sort();

    for path in paths {
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            // Security: skip symlinks pointing outside canonical root.
            if let Ok(resolved) = fs::canonicalize(&path) {
                if !resolved.starts_with(root) {
                    continue;
                }
            } else {
                continue;
            }
        }
        if meta.is_dir() {
            if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
                if SKIP_DIRS.contains(&name) {
                    continue;
                }
            }
            walk_dir(root, &path, depth + 1, out)?;
        } else if meta.is_file() && meta.len() <= MAX_FILE_BYTES && is_scannable_file(&path) {
            if let Ok(content) = fs::read_to_string(&path) {
                let rel = path
                    .strip_prefix(root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                out.extend(scan_source(&rel, &content));
            }
        }
    }
    Ok(())
}
