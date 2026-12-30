use crate::scanner::CryptoFinding;
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RatchetReport {
    pub baseline_vulnerable: usize,
    pub current_vulnerable: usize,
    pub added_vulnerable: Vec<String>,
    pub retired_vulnerable: Vec<String>,
    pub passed: bool,
}

pub fn escape_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 4);
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// Emit a deterministic, spec-compliant CycloneDX 1.6 Cryptographic Bill of Materials (CBOM).
pub fn to_cyclonedx_16_json(findings: &[CryptoFinding]) -> String {
    let mut out = String::new();
    out.push_str("{\n");
    out.push_str("  \"bomFormat\": \"CycloneDX\",\n");
    out.push_str("  \"specVersion\": \"1.6\",\n");
    out.push_str("  \"serialNumber\": \"urn:uuid:00000000-0000-4000-8000-696e74757469\",\n");
    out.push_str("  \"version\": 1,\n");
    out.push_str("  \"metadata\": {\n");
    out.push_str("    \"tools\": {\n");
    out.push_str("      \"components\": [\n");
    out.push_str("        {\n");
    out.push_str("          \"type\": \"application\",\n");
    out.push_str("          \"name\": \"intutic-pqc-guard\",\n");
    out.push_str(concat!(
        "          \"version\": \"",
        env!("CARGO_PKG_VERSION"),
        "\"\n"
    ));
    out.push_str("        }\n");
    out.push_str("      ]\n");
    out.push_str("    }\n");
    out.push_str("  },\n");
    out.push_str("  \"components\": [\n");

    for (i, f) in findings.iter().enumerate() {
        out.push_str("    {\n");
        out.push_str("      \"type\": \"cryptographic-asset\",\n");
        out.push_str(&format!(
            "      \"bom-ref\": \"{}\",\n",
            escape_json(&f.bom_ref)
        ));
        out.push_str(&format!("      \"name\": \"{}\",\n", escape_json(&f.name)));
        out.push_str("      \"evidence\": {\n");
        out.push_str("        \"occurrences\": [\n");
        out.push_str(&format!(
            "          {{ \"location\": \"{}\", \"line\": {} }}\n",
            escape_json(&f.location),
            f.line
        ));
        out.push_str("        ]\n");
        out.push_str("      },\n");
        out.push_str("      \"cryptoProperties\": {\n");
        out.push_str("        \"assetType\": \"algorithm\",\n");
        out.push_str("        \"algorithmProperties\": {\n");
        out.push_str(&format!(
            "          \"primitive\": \"{}\",\n",
            escape_json(&f.primitive)
        ));
        if let Some(ref p) = f.parameter_set {
            out.push_str(&format!(
                "          \"parameterSetIdentifier\": \"{}\",\n",
                escape_json(p)
            ));
        }
        let funcs: Vec<String> = f
            .functions
            .iter()
            .map(|x| format!("\"{}\"", escape_json(x)))
            .collect();
        out.push_str(&format!(
            "          \"cryptoFunctions\": [{}],\n",
            funcs.join(", ")
        ));
        out.push_str(&format!(
            "          \"classicalSecurityLevel\": {},\n",
            f.classical_security_level
        ));
        out.push_str(&format!(
            "          \"nistQuantumSecurityLevel\": {}\n",
            f.nist_quantum_security_level
        ));
        out.push_str("        }");
        if !f.oid.is_empty() {
            out.push_str(",\n");
            out.push_str(&format!("        \"oid\": \"{}\"\n", escape_json(&f.oid)));
        } else {
            out.push('\n');
        }
        out.push_str("      }\n");
        if i + 1 < findings.len() {
            out.push_str("    },\n");
        } else {
            out.push_str("    }\n");
        }
    }

    out.push_str("  ]\n");
    out.push_str("}\n");
    out
}

/// Emit SARIF 2.1.0 for GitHub Code Scanning / CI annotations.
pub fn to_sarif_21_json(findings: &[CryptoFinding]) -> String {
    let vuln: Vec<&CryptoFinding> = findings
        .iter()
        .filter(|f| f.nist_quantum_security_level == 0 || f.is_draft)
        .collect();
    let mut out = String::new();
    out.push_str("{\n");
    out.push_str("  \"$schema\": \"https://json.schemastore.org/sarif-2.1.0.json\",\n");
    out.push_str("  \"version\": \"2.1.0\",\n");
    out.push_str("  \"runs\": [\n");
    out.push_str("    {\n");
    out.push_str("      \"tool\": {\n");
    out.push_str("        \"driver\": {\n");
    out.push_str("          \"name\": \"intutic-pqc-guard\",\n");
    out.push_str(concat!(
        "          \"version\": \"",
        env!("CARGO_PKG_VERSION"),
        "\"\n"
    ));
    out.push_str("        }\n");
    out.push_str("      },\n");
    out.push_str("      \"results\": [\n");
    for (i, f) in vuln.iter().enumerate() {
        let rule_id = if f.is_draft {
            "PQC-002"
        } else if f.is_unhedged_ecdsa {
            "PQC-004"
        } else {
            "PQC-001"
        };
        let msg = format!(
            "Quantum-vulnerable cryptographic asset '{}' (NIST quantum security level 0) detected.",
            f.name
        );
        out.push_str("        {\n");
        out.push_str(&format!("          \"ruleId\": \"{}\",\n", rule_id));
        out.push_str("          \"level\": \"error\",\n");
        out.push_str(&format!(
            "          \"message\": {{ \"text\": \"{}\" }},\n",
            escape_json(&msg)
        ));
        out.push_str("          \"locations\": [\n");
        out.push_str("            {\n");
        out.push_str("              \"physicalLocation\": {\n");
        out.push_str(&format!(
            "                \"artifactLocation\": {{ \"uri\": \"{}\" }},\n",
            escape_json(&f.location)
        ));
        out.push_str(&format!(
            "                \"region\": {{ \"startLine\": {} }}\n",
            f.line
        ));
        out.push_str("              }\n");
        out.push_str("            }\n");
        out.push_str("          ]\n");
        if i + 1 < vuln.len() {
            out.push_str("        },\n");
        } else {
            out.push_str("        }\n");
        }
    }
    out.push_str("      ]\n");
    out.push_str("    }\n");
    out.push_str("  ]\n");
    out.push_str("}\n");
    out
}

pub fn format_cbom_summary(findings: &[CryptoFinding]) -> String {
    let total = findings.len();
    let level0 = findings
        .iter()
        .filter(|f| f.nist_quantum_security_level == 0)
        .count();
    let pqc = total.saturating_sub(level0);
    let readiness_pct = if total == 0 {
        100.0
    } else {
        (pqc as f64) * 100.0 / (total as f64)
    };
    let mut s = format!(
        "Intutic PQC Guard — CycloneDX 1.6 CBOM Summary\n  Total cryptographic assets : {}\n  Quantum-safe (Level >= 1)  : {}\n  Quantum-vulnerable (Lvl 0) : {}\n  CNSA 2.0 / PQC readiness   : {:.1}%\n",
        total, pqc, level0, readiness_pct
    );
    for f in findings {
        s.push_str(&format!(
            "  - [L{}] {:<22} {}:{}\n",
            f.nist_quantum_security_level, f.name, f.location, f.line
        ));
    }
    s
}

/// Extract `(location::name) -> count` for all Level-0 (`nistQuantumSecurityLevel == 0`)
/// cryptographic-asset components from a CycloneDX 1.6 CBOM JSON document.
fn extract_vulnerable_counts(cbom_json: &str) -> Result<BTreeMap<String, usize>, String> {
    if !cbom_json.contains("\"CycloneDX\"") {
        return Err("invalid CBOM JSON: missing CycloneDX bomFormat".to_string());
    }
    let comp_start = cbom_json
        .find("\"components\"")
        .ok_or_else(|| "invalid CBOM JSON: missing components array".to_string())?;
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();

    // Split on cryptographic-asset entries inside components[]
    let rest = &cbom_json[comp_start..];
    for chunk in rest.split("\"type\": \"cryptographic-asset\"").skip(1) {
        let name = extract_json_string_field(chunk, "\"name\"").unwrap_or_default();
        let location = extract_json_string_field(chunk, "\"location\"").unwrap_or_default();
        let qlevel = extract_json_uint_field(chunk, "\"nistQuantumSecurityLevel\"");
        if qlevel == Some(0) && !name.is_empty() {
            let key = format!("{}::{}", location, name);
            *counts.entry(key).or_insert(0) += 1;
        }
    }
    Ok(counts)
}

fn extract_json_string_field(slice: &str, key: &str) -> Option<String> {
    let pos = slice.find(key)?;
    let after_key = &slice[pos + key.len()..];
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
                        't' => out.push('\t'),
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

fn extract_json_uint_field(slice: &str, key: &str) -> Option<u32> {
    let pos = slice.find(key)?;
    let after_key = &slice[pos + key.len()..];
    let colon = after_key.find(':')?;
    let after_colon = after_key[colon + 1..].trim_start();
    let digits: String = after_colon
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse::<u32>().ok()
}

/// Quantum-Debt Ratchet: fails if ANY net-new quantum-vulnerable (`nistQuantumSecurityLevel == 0`)
/// callsite appears compared to the baseline CBOM.
pub fn diff_cbom_json(baseline_json: &str, current_json: &str) -> Result<RatchetReport, String> {
    let base = extract_vulnerable_counts(baseline_json)?;
    let curr = extract_vulnerable_counts(current_json)?;

    let baseline_vulnerable: usize = base.values().sum();
    let current_vulnerable: usize = curr.values().sum();
    let mut added_vulnerable = Vec::new();
    let mut retired_vulnerable = Vec::new();

    for (k, &c_cnt) in &curr {
        let b_cnt = base.get(k).copied().unwrap_or(0);
        if c_cnt > b_cnt {
            for _ in 0..(c_cnt - b_cnt) {
                added_vulnerable.push(k.clone());
            }
        }
    }
    for (k, &b_cnt) in &base {
        let c_cnt = curr.get(k).copied().unwrap_or(0);
        if b_cnt > c_cnt {
            for _ in 0..(b_cnt - c_cnt) {
                retired_vulnerable.push(k.clone());
            }
        }
    }

    let passed = added_vulnerable.is_empty();
    Ok(RatchetReport {
        baseline_vulnerable,
        current_vulnerable,
        added_vulnerable,
        retired_vulnerable,
        passed,
    })
}
