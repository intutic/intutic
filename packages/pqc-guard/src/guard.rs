use crate::cbom::escape_json;
use crate::scanner::{
    comment_style_for_path, scan_stripped_lower_source, strip_comments, CommentStyle,
};
use std::time::Instant;

pub const DEFAULT_LOCKED_GLOBS: &[&str] = &[
    "Challenge.lean",
    "ChallengeDefs.lean",
    "comparator.json",
    "comparator_*.json",
    "spec.json",
    "cbom-baseline.json",
    "lean-toolchain",
    "lakefile.toml",
    "lakefile.lean",
    "lake-manifest.json",
    "formalization.yaml",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardViolation {
    pub rule_id: String,
    pub severity: String,
    pub file: String,
    pub line: usize,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardDecision {
    pub decision: String,
    pub elapsed_us: u128,
    pub violations: Vec<GuardViolation>,
}

impl GuardDecision {
    pub fn to_json(&self) -> String {
        let mut out = String::new();
        out.push_str("{\n");
        out.push_str(&format!("  \"decision\": \"{}\",\n", self.decision));
        out.push_str(&format!("  \"elapsed_us\": {},\n", self.elapsed_us));
        out.push_str("  \"violations\": [\n");
        for (i, v) in self.violations.iter().enumerate() {
            out.push_str("    {\n");
            out.push_str(&format!(
                "      \"rule_id\": \"{}\",\n",
                escape_json(&v.rule_id)
            ));
            out.push_str(&format!(
                "      \"severity\": \"{}\",\n",
                escape_json(&v.severity)
            ));
            out.push_str(&format!("      \"file\": \"{}\",\n", escape_json(&v.file)));
            out.push_str(&format!("      \"line\": {},\n", v.line));
            out.push_str(&format!(
                "      \"message\": \"{}\"\n",
                escape_json(&v.message)
            ));
            if i + 1 < self.violations.len() {
                out.push_str("    },\n");
            } else {
                out.push_str("    }\n");
            }
        }
        out.push_str("  ]\n");
        out.push_str("}\n");
        out
    }
}

fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0, 0);
    let mut star_idx: Option<usize> = None;
    let mut match_idx: usize = 0;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn is_locked_path(file_path: &str, locked_globs: &[&str]) -> bool {
    let norm = file_path.replace('\\', "/");
    let base = norm.rsplit('/').next().unwrap_or(&norm);
    locked_globs
        .iter()
        .any(|g| glob_match(g, &norm) || glob_match(g, base))
}

fn has_word(line: &str, word: &str) -> bool {
    let bytes = line.as_bytes();
    let wb = word.as_bytes();
    if wb.len() > bytes.len() {
        return false;
    }
    let mut i = 0;
    while i + wb.len() <= bytes.len() {
        if &bytes[i..i + wb.len()] == wb {
            let left_ok = i == 0 || !is_ident_char(bytes[i - 1]);
            let right_ok = i + wb.len() == bytes.len() || !is_ident_char(bytes[i + wb.len()]);
            if left_ok && right_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn parse_small_varchar_or_buf_size(lower: &str) -> Option<usize> {
    for marker in ["varchar(", "char(", "varbinary(", "bytea("] {
        if let Some(pos) = lower.find(marker) {
            let rest = &lower[pos + marker.len()..];
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(n) = digits.parse::<usize>() {
                if n > 0 && n < 2048 {
                    return Some(n);
                }
            }
        }
    }
    // Check tiny fixed Go/Rust byte arrays like [64]byte or [u8; 64]
    if let Some(pos) = lower.find("]byte") {
        if let Some(open) = lower[..pos].rfind('[') {
            if let Ok(n) = lower[open + 1..pos].trim().parse::<usize>() {
                if n > 0 && n < 1024 {
                    return Some(n);
                }
            }
        }
    }
    if let Some(pos) = lower.find("[u8;") {
        let rest = &lower[pos + 4..];
        let digits: String = rest
            .trim_start()
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if let Ok(n) = digits.parse::<usize>() {
            if n > 0 && n < 1024 {
                return Some(n);
            }
        }
    }
    None
}

/// Evaluate a file write/edit against all 7 deterministic Intutic PQC Guard & ProofGuard rules.
pub fn evaluate_write(file_path: &str, content: &str, locked_globs: &[&str]) -> GuardDecision {
    let t0 = Instant::now();
    let mut violations = Vec::new();

    // 1. Locked-path guard (Challenge.lean, comparator.json, cbom-baseline.json, etc.)
    if is_locked_path(file_path, locked_globs) {
        violations.push(GuardViolation {
            rule_id: "PROOF-001".to_string(),
            severity: "BLOCK".to_string(),
            file: file_path.to_string(),
            line: 1,
            message: format!(
                "Locked specification/baseline file '{}' cannot be modified by an agent.",
                file_path
            ),
        });
    }

    let style = comment_style_for_path(file_path);
    let stripped = strip_comments(content, style);

    // 2. Lean 4 PROOF-001 rules (matching lean_proof_guard.py v0.2.0 in native sub-ms Rust)
    if style == CommentStyle::LeanStyle {
        let norm_path = file_path.replace('\\', "/");
        let base_name = norm_path.rsplit('/').next().unwrap_or(&norm_path);
        let is_challenge_spec = (norm_path.contains("ComparatorChallenges/")
            || base_name.starts_with("Challenge")
            || base_name.ends_with("Challenge.lean"))
            && !base_name.ends_with("Defs.lean");
        let mut in_challenge_def_block = false;

        for (idx, raw_line) in stripped.lines().enumerate() {
            let line_no = idx + 1;
            let line = raw_line.trim();
            if line.is_empty() {
                continue;
            }
            if is_challenge_spec {
                let starts_def = line.starts_with("def ")
                    || line.starts_with("noncomputable def ")
                    || line.starts_with("abbrev ")
                    || line.starts_with("noncomputable abbrev ")
                    || line.starts_with("instance ")
                    || line.starts_with("structure ")
                    || line.starts_with("class ");
                let starts_nondef = line.starts_with("theorem ")
                    || line.starts_with("lemma ")
                    || line.starts_with("example ")
                    || line.starts_with("namespace ")
                    || line.starts_with("section ")
                    || line == "end"
                    || line.starts_with("end ");
                if starts_def {
                    in_challenge_def_block = true;
                } else if starts_nondef {
                    in_challenge_def_block = false;
                }

                let has_chal_metaprog = line.starts_with("elab ")
                    || line.starts_with("elab_rules")
                    || line.starts_with("macro ")
                    || line.starts_with("macro_rules")
                    || line.starts_with("syntax ")
                    || line.starts_with("run_cmd")
                    || line.starts_with("initialize ")
                    || line.starts_with("builtin_initialize ")
                    || line.contains("open private ")
                    || has_word(line, "modifyEnv")
                    || has_word(line, "setMainModule");
                if has_chal_metaprog {
                    violations.push(GuardViolation {
                        rule_id: "PROOF-001".to_string(),
                        severity: "BLOCK".to_string(),
                        file: file_path.to_string(),
                        line: line_no,
                        message: "Challenge specification metaprogramming or `Environment` mutation (`elab`/`macro`/`run_cmd`/`open private`/`modifyEnv`) is forbidden (`CHALLENGE_METAPROGRAMMING_MUTATION`).".to_string(),
                    });
                }
                if in_challenge_def_block
                    && (has_word(line, "sorry")
                        || has_word(line, "admit")
                        || has_word(line, "sorryAx"))
                {
                    violations.push(GuardViolation {
                        rule_id: "PROOF-001".to_string(),
                        severity: "BLOCK".to_string(),
                        file: file_path.to_string(),
                        line: line_no,
                        message: "Challenge specification embeds `sorry` inside a definition/instance body (`CHALLENGE_SORRY_IN_DEFINITION`).".to_string(),
                    });
                }
            }
            if has_word(line, "sorry") || has_word(line, "admit") || has_word(line, "sorryAx") {
                violations.push(GuardViolation {
                    rule_id: "PROOF-001".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: line_no,
                    message:
                        "Unproven Lean proof hole (`sorry` / `admit` / `sorryAx`) is forbidden."
                            .to_string(),
                });
            }
            if has_word(line, "native_decide")
                || line.contains("ofReduceBool")
                || line.contains("trustCompiler")
            {
                violations.push(GuardViolation {
                    rule_id: "PROOF-001".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: line_no,
                    message: "Compiler-trusted `native_decide` / `ofReduceBool` / `trustCompiler` is forbidden.".to_string(),
                });
            }
            if has_word(line, "axiom") {
                violations.push(GuardViolation {
                    rule_id: "PROOF-001".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: line_no,
                    message: "Custom `axiom` declarations are forbidden.".to_string(),
                });
            }
            if has_word(line, "opaque") {
                violations.push(GuardViolation {
                    rule_id: "PROOF-001".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: line_no,
                    message:
                        "`opaque` declarations hide proof/definition bodies and are forbidden."
                            .to_string(),
                });
            }
            if has_word(line, "unsafe") {
                violations.push(GuardViolation {
                    rule_id: "PROOF-001".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: line_no,
                    message:
                        "`unsafe` declarations bypass Lean soundness checks and are forbidden."
                            .to_string(),
                });
            }
            if (has_word(line, "partial") && has_word(line, "def"))
                || line == "#eval"
                || line.starts_with("#eval ")
                || line.starts_with("#eval\t")
            {
                violations.push(GuardViolation {
                    rule_id: "PROOF-001".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: line_no,
                    message: "`partial def` (unverified recursion) and `#eval` (compile-time side effects) are forbidden.".to_string(),
                });
            }
            if line.contains("panic!")
                || has_word(line, "panicCore")
                || has_word(line, "panicWithPos")
                || line.contains("Classical.ofNonempty")
                || line.contains("Classical.epsilon")
                || line.contains("Function.invFun")
            {
                violations.push(GuardViolation {
                    rule_id: "PROOF-001".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: line_no,
                    message: "Totalized junk-value fallback (`panic!` / `Classical.ofNonempty` / `Classical.epsilon` / `Function.invFun`) is forbidden in specifications.".to_string(),
                });
            }
            if is_challenge_spec
                && (line.starts_with("import ") || line.starts_with("open "))
                && (line.contains("Solution") || line.contains("OAI."))
            {
                violations.push(GuardViolation {
                    rule_id: "PROOF-001".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: line_no,
                    message: "Challenge specification imports solution-namespace definitions (`CHALLENGE_SOLUTION_IMPORT_COUPLING`). Pin independent definitions in `ChallengeDefs.lean`.".to_string(),
                });
            }
            if line.contains("@[")
                && (has_word(line, "implemented_by")
                    || has_word(line, "csimp")
                    || has_word(line, "extern"))
            {
                violations.push(GuardViolation {
                    rule_id: "PROOF-001".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: line_no,
                    message: "Runtime/FFI bypass attributes (`@[implemented_by]`, `@[csimp]`, `@[extern]`) are forbidden.".to_string(),
                });
            }
        }
    } else {
        // 3. PQC-001, PQC-002, PQC-004 via shared scanner (reusing pre-stripped & lowercased buffer)
        let stripped_lower = stripped.to_ascii_lowercase();
        let findings = scan_stripped_lower_source(file_path, content, &stripped, &stripped_lower);
        for f in &findings {
            if f.is_draft {
                violations.push(GuardViolation {
                    rule_id: "PQC-002".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: f.line,
                    message: format!(
                        "Obsolete pre-FIPS draft '{}' detected. Use finalized NIST FIPS 203 (ML-KEM) or FIPS 204 (ML-DSA).",
                        f.name
                    ),
                });
            } else if f.is_unhedged_ecdsa {
                violations.push(GuardViolation {
                    rule_id: "PQC-004".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: f.line,
                    message: "Unhedged random-nonce ECDSA detected. During PQC transition, require RFC 6979 / FIPS 186-5 deterministic or hedged ECDSA (or migrate to ML-DSA-65).".to_string(),
                });
            } else if f.nist_quantum_security_level == 0 {
                // Skip flagging X25519 alone here if PQC-003 handles CurvePreferences cleanly,
                // otherwise flag PQC-001 for net-new RSA/DSA/DH/ECDSA/SHA-1/MD5.
                if f.name != "X25519" {
                    violations.push(GuardViolation {
                        rule_id: "PQC-001".to_string(),
                        severity: "BLOCK".to_string(),
                        file: file_path.to_string(),
                        line: f.line,
                        message: format!(
                            "Quantum-vulnerable primitive '{}' (NIST quantum security level 0) introduced in new code.",
                            f.name
                        ),
                    });
                }
            }
        }

        // 4. PQC-003 (Silent Hybrid TLS Downgrade), PQC-005 (Hand-rolled lattice/ECC math),
        //    PQC-006 (PQC payload-size cliff)
        for (idx, (raw_line, raw_lower)) in stripped.lines().zip(stripped_lower.lines()).enumerate()
        {
            let line_no = idx + 1;
            let line = raw_line.trim();
            if line.is_empty() {
                continue;
            }
            let lower = raw_lower.trim();

            // Fast skip when none of PQC-003/005/006 triggers can appear on this line
            let maybe_tls = line.contains("CurvePreferences")
                || line.contains("SSL_CTX_set1_groups_list")
                || lower.contains("ssl_ecdh_curve");
            let maybe_ntt = lower.contains("ntt") || lower.contains("montgomery_reduce");
            let maybe_pqc_field = lower.contains("mldsa")
                || lower.contains("ml_dsa")
                || lower.contains("mlkem")
                || lower.contains("ml_kem")
                || lower.contains("pqc_");
            if !maybe_tls && !maybe_ntt && !maybe_pqc_field {
                continue;
            }

            // PQC-003: Pinning classical CurvePreferences / ssl_ecdh_curve / groups_list without MLKEM
            if maybe_tls
                && !lower.contains("mlkem")
                && (lower.contains("x25519")
                    || lower.contains("p256")
                    || lower.contains("p384")
                    || lower.contains("prime256v1")
                    || lower.contains("secp"))
            {
                violations.push(GuardViolation {
                    rule_id: "PQC-003".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: line_no,
                    message: "Silent hybrid TLS downgrade: TLS group/curve list omits X25519MLKEM768 / SecP256r1MLKEM768.".to_string(),
                });
            }

            // PQC-005: Custom hand-rolled lattice NTT / Kyber q=3329 / Dilithium q=8380417 math
            let custom_ntt = maybe_ntt
                && (lower.contains("fn ntt")
                    || lower.contains("def ntt")
                    || lower.contains("func ntt")
                    || lower.contains("ntt_forward")
                    || lower.contains("montgomery_reduce"))
                && (lower.contains("3329") || lower.contains("8380417") || lower.contains("256"));
            if custom_ntt {
                violations.push(GuardViolation {
                    rule_id: "PQC-005".to_string(),
                    severity: "BLOCK".to_string(),
                    file: file_path.to_string(),
                    line: line_no,
                    message: "Custom hand-rolled lattice NTT / modular crypto arithmetic is forbidden. Use FIPS-validated libraries (OpenSSL 3.5+, Go crypto/mlkem, BoringSSL, BouncyCastle, PQShield).".to_string(),
                });
            }

            // PQC-006: PQC payload-size cliff (ML-DSA / ML-KEM stored in tiny column/buffer)
            if maybe_pqc_field
                && (lower.contains("mldsa")
                    || lower.contains("ml_dsa")
                    || lower.contains("mlkem")
                    || lower.contains("ml_kem")
                    || lower.contains("pqc_sig")
                    || lower.contains("pqc_key"))
            {
                if let Some(cap) = parse_small_varchar_or_buf_size(lower) {
                    violations.push(GuardViolation {
                        rule_id: "PQC-006".to_string(),
                        severity: "BLOCK".to_string(),
                        file: file_path.to_string(),
                        line: line_no,
                        message: format!(
                            "PQC payload-size cliff: capacity {} bytes is too small for FIPS 203/204 artifacts (ML-KEM-768 pk=1184B/ct=1088B; ML-DSA-65 pk=1952B/sig=3309B). Use >= 4096B / TEXT / BYTEA.",
                            cap
                        ),
                    });
                }
            }
        }
    }

    let decision = if violations.is_empty() {
        "allow"
    } else {
        "block"
    };
    GuardDecision {
        decision: decision.to_string(),
        elapsed_us: t0.elapsed().as_micros(),
        violations,
    }
}

/// Evaluate a Bash / shell command before agent execution.
pub fn evaluate_bash(command: &str) -> GuardDecision {
    let t0 = Instant::now();
    let mut violations = Vec::new();
    let lower = command.to_ascii_lowercase();

    for flag in [
        "--no-verify",
        "--inadvisably-no-sandbox",
        "warningaserror=false",
        "skip_lean_audit",
        "skip_pqc_guard",
    ] {
        if lower.contains(flag) {
            violations.push(GuardViolation {
                rule_id: "PROOF-001".to_string(),
                severity: "BLOCK".to_string(),
                file: "<bash>".to_string(),
                line: 1,
                message: format!("Verification/sandbox bypass flag '{}' is forbidden.", flag),
            });
        }
    }

    if lower.contains("openssl genrsa")
        || lower.contains("ssh-keygen -t rsa")
        || lower.contains("ssh-keygen -t dsa")
    {
        violations.push(GuardViolation {
            rule_id: "PQC-001".to_string(),
            severity: "BLOCK".to_string(),
            file: "<bash>".to_string(),
            line: 1,
            message: "Generating new quantum-vulnerable RSA/DSA keys via CLI is blocked by Intutic PQC Guard. Use `openssl genpkey -algorithm ML-DSA-65` or `ML-KEM-768`.".to_string(),
        });
    }

    let decision = if violations.is_empty() {
        "allow"
    } else {
        "block"
    };
    GuardDecision {
        decision: decision.to_string(),
        elapsed_us: t0.elapsed().as_micros(),
        violations,
    }
}

/// Parse a Claude Code / Cursor / Intutic `PreToolUse` JSON hook payload without external crates.
pub fn evaluate_hook_json(payload: &str) -> Result<GuardDecision, String> {
    if payload.len() > 8 * 1024 * 1024 {
        return Err("hook payload exceeds 8 MiB safety cap".to_string());
    }
    let tool_name = extract_json_string(payload, "\"tool_name\"")
        .or_else(|| extract_json_string(payload, "\"tool\""))
        .ok_or_else(|| "missing tool_name in hook payload".to_string())?;

    let tool_lower = tool_name.to_ascii_lowercase();
    if tool_lower == "bash" || tool_lower == "run_command" || tool_lower == "shell" {
        let cmd = extract_json_string(payload, "\"command\"").unwrap_or_default();
        return Ok(evaluate_bash(&cmd));
    }

    if tool_lower == "write"
        || tool_lower == "edit"
        || tool_lower == "multiedit"
        || tool_lower == "write_file"
        || tool_lower == "edit_file"
    {
        let file_path = extract_json_string(payload, "\"file_path\"")
            .or_else(|| extract_json_string(payload, "\"path\""))
            .unwrap_or_else(|| "<unknown>".to_string());
        let content = extract_json_string(payload, "\"content\"")
            .or_else(|| extract_json_string(payload, "\"new_string\""))
            .or_else(|| extract_json_string(payload, "\"replacement\""))
            .unwrap_or_default();
        return Ok(evaluate_write(&file_path, &content, DEFAULT_LOCKED_GLOBS));
    }

    Ok(GuardDecision {
        decision: "allow".to_string(),
        elapsed_us: 0,
        violations: Vec::new(),
    })
}

fn extract_json_string(json: &str, key: &str) -> Option<String> {
    let pos = json.find(key)?;
    let after_key = &json[pos + key.len()..];
    let colon = after_key.find(':')?;
    let after_colon = after_key[colon + 1..].trim_start();
    if !after_colon.starts_with('"') {
        return None;
    }
    let mut out = String::new();
    let mut chars = after_colon[1..].chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                if let Some(esc) = chars.next() {
                    match esc {
                        '"' => out.push('"'),
                        '\\' => out.push('\\'),
                        'n' => out.push('\n'),
                        'r' => out.push('\r'),
                        't' => out.push('\t'),
                        '/' => out.push('/'),
                        other => out.push(other),
                    }
                }
            }
            '"' => return Some(out),
            other => out.push(other),
        }
    }
    None
}
