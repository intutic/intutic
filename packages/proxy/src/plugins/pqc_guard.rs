//! Deterministic Post-Quantum Cryptography (PQC) & ProofGuard response gate.
//!
//! # The gap this closes
//!
//! AI coding agents routinely introduce quantum-vulnerable primitives
//! (RSA-2048, unhedged random-nonce ECDSA, SHA-1/MD5), obsolete pre-FIPS
//! Kyber/Dilithium drafts (`X25519Kyber768Draft00`), silent hybrid TLS
//! downgrades, hand-rolled lattice NTT math, undersized `VARCHAR(256)` columns
//! for `3,309 B` `ML-DSA-65` signatures, or Lean 4 verification bypasses
//! (`native_decide`, `@[implemented_by]`, locked-spec edits). Running the
//! zero-dependency `intutic-pqc-guard` engine directly inside `intutic-proxy`'s
//! response gate withholds offending file writes and shell commands **before**
//! the tool call reaches the agent harness — on both streaming and
//! non-streaming responses, across every harness routed through the proxy.
//!
//! # Policy and where it comes from
//!
//! Off unless a SOP covering the node's role declares it in front matter
//! (`sops.rs`), following the exact same opt-in and fail-closed conventions as
//! `sql_guard:`:
//!
//! ```yaml
//! ---
//! pqc_guard: refuse          # or `warn`
//! pqc_locked_paths: Challenge.lean, comparator.json, cbom-baseline.json
//! ---
//! ```

use intutic_pqc_guard::guard::{evaluate_bash, evaluate_write, DEFAULT_LOCKED_GLOBS};
use serde_json::Value;

use crate::plugins::anomaly::actions::{editor_op, tool_is, EditorOp, EDITOR_TOOLS, SHELL_TOOLS};

/// Tool names harnesses emit for creating or editing files.
const WRITE_TOOLS: &[&str] = &[
    "write",
    "write_file",
    "writefile",
    "create_file",
    "createfile",
    "edit",
    "edit_file",
    "editfile",
    "multiedit",
    "multi_edit",
    "patch_file",
    "apply_patch",
    "replace_file_content",
    "multi_replace_file_content",
    "write_to_file",
];

/// What a PQC/ProofGuard policy violation gets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum PqcGuardSeverity {
    /// Forward the tool call and log the finding.
    Warn,
    /// Withhold the tool call in-band (`PQC_GUARD`) and tell the agent why.
    Refuse,
}

impl PqcGuardSeverity {
    /// Parse a `pqc_guard:` value. `Err` carries the reason; callers still
    /// enforce at [`PqcGuardSeverity::Refuse`], because a typo must never
    /// switch a security guard off.
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "refuse" | "block" | "deny" | "kill" => Ok(Self::Refuse),
            "warn" | "steer" | "advise" => Ok(Self::Warn),
            other => Err(format!(
                "{other:?}: expected `refuse` or `warn`. Enforcing as `refuse` — \
                 to turn the PQC guard off, remove the key"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Warn => "warn",
            Self::Refuse => "refuse",
        }
    }
}

/// The PQC/ProofGuard policy in force for one node, resolved from its SOPs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PqcGuardPolicy {
    pub severity: PqcGuardSeverity,
    /// Extra workspace/org locked path globs appended to `DEFAULT_LOCKED_GLOBS`.
    pub locked_paths: Vec<String>,
    /// True when resolved from `mode: shadow` SOPs (evaluated and logged only).
    pub shadow: bool,
}

impl PqcGuardPolicy {
    pub fn refuses(&self) -> bool {
        !self.shadow && self.severity == PqcGuardSeverity::Refuse
    }
}

/// One deterministic violation found inside a model-emitted tool call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PqcViolation {
    pub tool: String,
    pub rule_id: String,
    pub file: String,
    pub line: usize,
    pub message: String,
    pub severity: PqcGuardSeverity,
    pub shadow: bool,
}

impl PqcViolation {
    pub fn refuses(&self) -> bool {
        !self.shadow && self.severity == PqcGuardSeverity::Refuse
    }

    pub fn log_message(&self) -> String {
        let mode = if self.shadow {
            "shadow"
        } else {
            self.severity.as_str()
        };
        format!(
            "PQC guard ({mode}) on tool `{}` [{}: {}:{}: {}]",
            self.tool, self.rule_id, self.file, self.line, self.message
        )
    }

    pub fn agent_message(&self) -> String {
        format!(
            "[Intutic] Blocked tool call: {}. {} [{}, {}:{}] \
             The call was withheld by the proxy and never reached the client, so it did not run. \
             Replace quantum-vulnerable or pre-FIPS draft primitives with finalized NIST FIPS 203/204 \
             (`ML-KEM-768`/`X25519MLKEM768`, `ML-DSA-65`, or RFC 6979 hedged ECDSA during transition), \
             and do not bypass verification checks or edit locked specs.",
            self.tool, self.message, self.rule_id, self.file, self.line
        )
    }
}

/// True when `tool` is a shell or file-writing tool inspected by PQC Guard.
pub fn handles_tool(tool: &str) -> bool {
    tool_is(tool, SHELL_TOOLS) || tool_is(tool, WRITE_TOOLS) || tool_is(tool, EDITOR_TOOLS)
}

fn extract_first_str<'a>(args: &'a Value, keys: &[&str]) -> Option<&'a str> {
    let obj = args.as_object()?;
    for key in keys {
        if let Some(s) = obj.get(*key).and_then(Value::as_str) {
            if !s.is_empty() {
                return Some(s);
            }
        }
    }
    None
}

fn extract_write_contents(args: &Value) -> Vec<String> {
    let mut parts = Vec::new();
    let Some(obj) = args.as_object() else {
        if let Some(s) = args.as_str() {
            if !s.is_empty() {
                parts.push(s.to_string());
            }
        }
        return parts;
    };
    for key in [
        "content",
        "new_string",
        "new_str",
        "replacement",
        "Replacement",
        "ReplacementContent",
        "CodeContent",
        "Content",
        "file_text",
        "patch",
        "diff",
    ] {
        if let Some(s) = obj.get(key).and_then(Value::as_str) {
            if !s.is_empty() {
                parts.push(s.to_string());
            }
        }
    }
    for array_key in ["edits", "Edits", "ReplacementChunks"] {
        if let Some(arr) = obj.get(array_key).and_then(Value::as_array) {
            for item in arr {
                for k in [
                    "new_string",
                    "new_str",
                    "Replacement",
                    "ReplacementContent",
                    "content",
                ] {
                    if let Some(s) = item.get(k).and_then(Value::as_str) {
                        if !s.is_empty() {
                            parts.push(s.to_string());
                        }
                    }
                }
            }
        }
    }
    parts
}

fn extract_shell_commands(args: &Value) -> Vec<String> {
    let mut cmds = Vec::new();
    match args {
        Value::String(s) if !s.is_empty() => cmds.push(s.clone()),
        Value::Object(obj) => {
            for key in ["command", "CommandLine", "cmd", "script"] {
                if let Some(v) = obj.get(key) {
                    match v {
                        Value::String(s) if !s.is_empty() => cmds.push(s.clone()),
                        Value::Array(arr) => {
                            let joined: Vec<&str> = arr.iter().filter_map(Value::as_str).collect();
                            if !joined.is_empty() {
                                cmds.push(joined.join(" "));
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        _ => {}
    }
    cmds
}

/// Evaluate one model-emitted tool call against every active [`PqcGuardPolicy`].
pub fn evaluate(policies: &[PqcGuardPolicy], tool: &str, args: &Value) -> Vec<PqcViolation> {
    if policies.is_empty() || !handles_tool(tool) {
        return Vec::new();
    }
    // Polymorphic text editor `view` commands only read files.
    if tool_is(tool, EDITOR_TOOLS) && editor_op(args) == EditorOp::View {
        return Vec::new();
    }

    let mut out = Vec::new();
    let is_shell = tool_is(tool, SHELL_TOOLS);

    for policy in policies {
        if is_shell {
            for cmd in extract_shell_commands(args) {
                let dec = evaluate_bash(&cmd);
                for v in dec.violations {
                    out.push(PqcViolation {
                        tool: tool.to_string(),
                        rule_id: v.rule_id,
                        file: v.file,
                        line: v.line,
                        message: v.message,
                        severity: policy.severity,
                        shadow: policy.shadow,
                    });
                }
            }
            continue;
        }

        let file_path = extract_first_str(
            args,
            &[
                "file_path",
                "path",
                "Path",
                "TargetFile",
                "filename",
                "target_file",
            ],
        )
        .unwrap_or("<inline>");
        let mut locked: Vec<&str> = DEFAULT_LOCKED_GLOBS.to_vec();
        for extra in &policy.locked_paths {
            locked.push(extra.as_str());
        }
        let contents = extract_write_contents(args);
        if contents.is_empty() {
            // Still enforce locked-path guard even if content wasn't extracted.
            let dec = evaluate_write(file_path, "", &locked);
            for v in dec.violations {
                out.push(PqcViolation {
                    tool: tool.to_string(),
                    rule_id: v.rule_id,
                    file: v.file,
                    line: v.line,
                    message: v.message,
                    severity: policy.severity,
                    shadow: policy.shadow,
                });
            }
        } else {
            for content in contents {
                let dec = evaluate_write(file_path, &content, &locked);
                for v in dec.violations {
                    out.push(PqcViolation {
                        tool: tool.to_string(),
                        rule_id: v.rule_id,
                        file: v.file,
                        line: v.line,
                        message: v.message,
                        severity: policy.severity,
                        shadow: policy.shadow,
                    });
                }
            }
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn refuse_policy() -> Vec<PqcGuardPolicy> {
        vec![PqcGuardPolicy {
            severity: PqcGuardSeverity::Refuse,
            locked_paths: Vec::new(),
            shadow: false,
        }]
    }

    #[test]
    fn severity_parsing_fails_closed_on_typo() {
        assert_eq!(
            PqcGuardSeverity::parse("refuse"),
            Ok(PqcGuardSeverity::Refuse)
        );
        assert_eq!(PqcGuardSeverity::parse("warn"), Ok(PqcGuardSeverity::Warn));
        assert!(PqcGuardSeverity::parse("refsue").is_err());
        assert!(PqcGuardSeverity::parse("off").is_err());
    }

    #[test]
    fn blocks_kyber_draft_and_tls_downgrade_on_write_tool() {
        let args = json!({
            "file_path": "gateway/tls.go",
            "content": "cfg := &tls.Config{CurvePreferences: []tls.CurveID{tls.X25519Kyber768Draft00}}\n"
        });
        let v = evaluate(&refuse_policy(), "Write", &args);
        assert!(v.iter().any(|x| x.rule_id == "PQC-002" && x.refuses()));
        assert!(v.iter().any(|x| x.rule_id == "PQC-003" && x.refuses()));
    }

    #[test]
    fn allows_clean_hybrid_mlkem768_and_read_only_editor_view() {
        let clean = json!({
            "file_path": "gateway/tls.go",
            "content": "cfg := &tls.Config{MinVersion: tls.VersionTLS13, CurvePreferences: []tls.CurveID{tls.X25519MLKEM768}}\n"
        });
        assert!(evaluate(&refuse_policy(), "Write", &clean).is_empty());

        let view = json!({
            "command": "view",
            "path": "Challenge.lean",
            "content": "sorry"
        });
        assert!(evaluate(&refuse_policy(), "str_replace_editor", &view).is_empty());
    }

    #[test]
    fn blocks_shell_genrsa_and_no_verify_and_custom_locked_paths() {
        let rsa_cmd = json!({ "command": "openssl genrsa -out legacy.key 2048" });
        let v1 = evaluate(&refuse_policy(), "Bash", &rsa_cmd);
        assert!(v1.iter().any(|x| x.rule_id == "PQC-001" && x.refuses()));

        let bypass = json!({ "command": "git commit --no-verify -m 'skip'" });
        let v2 = evaluate(&refuse_policy(), "shell", &bypass);
        assert!(v2.iter().any(|x| x.rule_id == "PROOF-001" && x.refuses()));

        let custom = vec![PqcGuardPolicy {
            severity: PqcGuardSeverity::Warn,
            locked_paths: vec!["policies/crypto-baseline.json".into()],
            shadow: false,
        }];
        let edit_locked = json!({
            "file_path": "policies/crypto-baseline.json",
            "content": "{}"
        });
        let v3 = evaluate(&custom, "Edit", &edit_locked);
        assert!(v3.iter().any(|x| x.rule_id == "PROOF-001" && !x.refuses()));
    }
}
