use intutic_pqc_guard::cbom::{
    diff_cbom_json, escape_json, format_cbom_summary, to_cyclonedx_16_json, to_sarif_21_json,
};
use intutic_pqc_guard::guard::{
    evaluate_bash, evaluate_hook_json, evaluate_write, DEFAULT_LOCKED_GLOBS,
};
use intutic_pqc_guard::scanner::{scan_directory, scan_source};
use std::env;
use std::fs;
use std::io::{self, Read};
use std::path::Path;
use std::process::{self, Command};

fn usage() -> &'static str {
    concat!(
        "intutic-pqc-guard v",
        env!("CARGO_PKG_VERSION"),
        " (Intutic AI)\n",
        "Usage:\n",
        "  intutic-pqc-guard cbom scan <DIR> [--out cbom.json] [--sarif out.sarif] [--format json|summary]\n",
        "  intutic-pqc-guard cbom diff --baseline <OLD.json> --current <NEW.json> [--json]\n",
        "  intutic-pqc-guard guard --hook-stdin\n",
        "  intutic-pqc-guard guard --bash <COMMAND>\n",
        "  intutic-pqc-guard guard --files <F1> [F2 ...]\n",
        "  intutic-pqc-guard verify-lean --project-dir <DIR> --module <MOD> [--root-prefix <P>] [--spec <SPEC.json>] [--json <OUT.json>] [--audit-bin <BIN>]\n"
    )
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if !args.is_empty() && (args[0] == "-V" || args[0] == "--version") {
        println!("intutic-pqc-guard {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    if args.is_empty() || args[0] == "-h" || args[0] == "--help" {
        print!("{}", usage());
        return;
    }

    match args[0].as_str() {
        "cbom" => handle_cbom(&args[1..]),
        "guard" => handle_guard(&args[1..]),
        "verify-lean" => handle_verify_lean(&args[1..]),
        other => {
            eprintln!("Unknown subcommand: {}\n{}", other, usage());
            process::exit(1);
        }
    }
}

fn handle_cbom(args: &[String]) {
    if args.is_empty() {
        eprintln!("{}", usage());
        process::exit(1);
    }
    match args[0].as_str() {
        "scan" => {
            if args.len() < 2 {
                eprintln!("cbom scan requires <DIR>");
                process::exit(1);
            }
            let target = Path::new(&args[1]);
            let mut out_path: Option<String> = None;
            let mut sarif_path: Option<String> = None;
            let mut format = "summary".to_string();

            let mut i = 2;
            while i < args.len() {
                match args[i].as_str() {
                    "--out" if i + 1 < args.len() => {
                        out_path = Some(args[i + 1].clone());
                        i += 2;
                    }
                    "--sarif" if i + 1 < args.len() => {
                        sarif_path = Some(args[i + 1].clone());
                        i += 2;
                    }
                    "--format" if i + 1 < args.len() => {
                        format = args[i + 1].clone();
                        i += 2;
                    }
                    other => {
                        eprintln!("Unknown flag: {}", other);
                        process::exit(1);
                    }
                }
            }

            let findings = if target.is_file() {
                match fs::read_to_string(target) {
                    Ok(c) => scan_source(&target.to_string_lossy(), &c),
                    Err(e) => {
                        eprintln!("Failed to read {:?}: {}", target, e);
                        process::exit(1);
                    }
                }
            } else {
                match scan_directory(target) {
                    Ok(f) => f,
                    Err(e) => {
                        eprintln!("Scan failed: {}", e);
                        process::exit(1);
                    }
                }
            };

            let cbom_json = to_cyclonedx_16_json(&findings);
            if let Some(p) = out_path {
                if let Err(e) = fs::write(&p, &cbom_json) {
                    eprintln!("Failed to write {}: {}", p, e);
                    process::exit(1);
                }
            }
            if let Some(sp) = sarif_path {
                let sarif = to_sarif_21_json(&findings);
                if let Err(e) = fs::write(&sp, &sarif) {
                    eprintln!("Failed to write {}: {}", sp, e);
                    process::exit(1);
                }
            }

            if format == "json" {
                print!("{}", cbom_json);
            } else {
                print!("{}", format_cbom_summary(&findings));
            }
        }
        "diff" => {
            let mut baseline_path: Option<String> = None;
            let mut current_path: Option<String> = None;
            let mut as_json = false;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--baseline" if i + 1 < args.len() => {
                        baseline_path = Some(args[i + 1].clone());
                        i += 2;
                    }
                    "--current" if i + 1 < args.len() => {
                        current_path = Some(args[i + 1].clone());
                        i += 2;
                    }
                    "--json" => {
                        as_json = true;
                        i += 1;
                    }
                    other => {
                        eprintln!("Unknown flag: {}", other);
                        process::exit(1);
                    }
                }
            }
            let bp = baseline_path.unwrap_or_else(|| {
                eprintln!("--baseline is required");
                process::exit(1);
            });
            let cp = current_path.unwrap_or_else(|| {
                eprintln!("--current is required");
                process::exit(1);
            });
            let b_str = fs::read_to_string(&bp).unwrap_or_else(|e| {
                eprintln!("Cannot read {}: {}", bp, e);
                process::exit(1);
            });
            let c_str = fs::read_to_string(&cp).unwrap_or_else(|e| {
                eprintln!("Cannot read {}: {}", cp, e);
                process::exit(1);
            });
            let rep = diff_cbom_json(&b_str, &c_str).unwrap_or_else(|e| {
                eprintln!("Ratchet diff error: {}", e);
                process::exit(1);
            });
            if as_json {
                let added: Vec<String> = rep
                    .added_vulnerable
                    .iter()
                    .map(|x| format!("\"{}\"", escape_json(x)))
                    .collect();
                let retired: Vec<String> = rep
                    .retired_vulnerable
                    .iter()
                    .map(|x| format!("\"{}\"", escape_json(x)))
                    .collect();
                println!(
                    "{{\n  \"passed\": {},\n  \"baseline_vulnerable\": {},\n  \"current_vulnerable\": {},\n  \"added_vulnerable\": [{}],\n  \"retired_vulnerable\": [{}]\n}}",
                    rep.passed,
                    rep.baseline_vulnerable,
                    rep.current_vulnerable,
                    added.join(", "),
                    retired.join(", ")
                );
            } else {
                println!(
                    "Quantum-Debt Ratchet: {} (baseline L0={}, current L0={}, added={}, retired={})",
                    if rep.passed { "PASS" } else { "FAIL" },
                    rep.baseline_vulnerable,
                    rep.current_vulnerable,
                    rep.added_vulnerable.len(),
                    rep.retired_vulnerable.len()
                );
                for a in &rep.added_vulnerable {
                    println!("  + REGRESSION: {}", a);
                }
                for r in &rep.retired_vulnerable {
                    println!("  - RETIRED   : {}", r);
                }
            }
            if !rep.passed {
                process::exit(2);
            }
        }
        other => {
            eprintln!("Unknown cbom action: {}", other);
            process::exit(1);
        }
    }
}

fn handle_guard(args: &[String]) {
    if args.is_empty() {
        eprintln!("{}", usage());
        process::exit(1);
    }
    match args[0].as_str() {
        "--hook-stdin" => {
            let mut input = String::new();
            if let Err(e) = io::stdin().read_to_string(&mut input) {
                eprintln!("Failed reading stdin: {}", e);
                process::exit(1);
            }
            match evaluate_hook_json(&input) {
                Ok(dec) => {
                    print!("{}", dec.to_json());
                    if dec.decision != "allow" {
                        process::exit(2);
                    }
                }
                Err(e) => {
                    eprintln!("Hook parse error: {}", e);
                    process::exit(1);
                }
            }
        }
        "--bash" => {
            let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("");
            let dec = evaluate_bash(cmd);
            print!("{}", dec.to_json());
            if dec.decision != "allow" {
                process::exit(2);
            }
        }
        "--files" => {
            let mut all_violations = Vec::new();
            let mut total_us = 0u128;
            for f in &args[1..] {
                let content = fs::read_to_string(f).unwrap_or_else(|e| {
                    eprintln!("Cannot read {}: {}", f, e);
                    process::exit(1);
                });
                let dec = evaluate_write(f, &content, DEFAULT_LOCKED_GLOBS);
                total_us += dec.elapsed_us;
                all_violations.extend(dec.violations);
            }
            let merged = intutic_pqc_guard::guard::GuardDecision {
                decision: if all_violations.is_empty() {
                    "allow".to_string()
                } else {
                    "block".to_string()
                },
                elapsed_us: total_us,
                violations: all_violations,
            };
            print!("{}", merged.to_json());
            if merged.decision != "allow" {
                process::exit(2);
            }
        }
        other => {
            eprintln!("Unknown guard mode: {}", other);
            process::exit(1);
        }
    }
}

fn handle_verify_lean(args: &[String]) {
    let mut project_dir: Option<String> = None;
    let mut module: Option<String> = None;
    let mut root_prefix: Option<String> = None;
    let mut spec: Option<String> = None;
    let mut json_out: Option<String> = None;
    let mut audit_bin = "../lean_proof_audit/.lake/build/bin/lean_proof_audit".to_string();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--project-dir" if i + 1 < args.len() => {
                project_dir = Some(args[i + 1].clone());
                i += 2;
            }
            "--module" if i + 1 < args.len() => {
                module = Some(args[i + 1].clone());
                i += 2;
            }
            "--root-prefix" if i + 1 < args.len() => {
                root_prefix = Some(args[i + 1].clone());
                i += 2;
            }
            "--spec" if i + 1 < args.len() => {
                spec = Some(args[i + 1].clone());
                i += 2;
            }
            "--json" if i + 1 < args.len() => {
                json_out = Some(args[i + 1].clone());
                i += 2;
            }
            "--audit-bin" if i + 1 < args.len() => {
                audit_bin = args[i + 1].clone();
                i += 2;
            }
            other => {
                eprintln!("Unknown verify-lean flag: {}", other);
                process::exit(1);
            }
        }
    }
    let pd = project_dir.unwrap_or_else(|| {
        eprintln!("--project-dir required");
        process::exit(1);
    });
    let md = module.unwrap_or_else(|| {
        eprintln!("--module required");
        process::exit(1);
    });

    let bin_path = Path::new(&audit_bin);
    if !bin_path.exists() {
        eprintln!(
            "lean_proof_audit binary not found at {:?}. Build it with: (cd lean_proof_audit && lake --log-level=error build)",
            bin_path
        );
        process::exit(1);
    }

    let mut cmd = Command::new(bin_path);
    cmd.arg("--module").arg(&md);
    if let Some(rp) = root_prefix {
        cmd.arg("--root-prefix").arg(&rp);
    }
    if let Some(s) = spec {
        cmd.arg("--spec").arg(&s);
    }
    if let Some(j) = json_out {
        cmd.arg("--json").arg(&j);
    }

    let mut lean_paths: Vec<String> = Vec::new();
    if let Some(auditor_lib) = bin_path
        .parent()
        .and_then(|p| p.parent())
        .map(|p| p.join("lib/lean"))
    {
        if auditor_lib.exists() {
            lean_paths.push(auditor_lib.to_string_lossy().into_owned());
        }
    }
    let proj_lib = Path::new(&pd).join(".lake/build/lib/lean");
    if proj_lib.exists() {
        lean_paths.push(proj_lib.to_string_lossy().into_owned());
    }
    if let Ok(existing) = env::var("LEAN_PATH") {
        if !existing.is_empty() {
            lean_paths.push(existing);
        }
    }
    if !lean_paths.is_empty() {
        let sep = if cfg!(windows) { ";" } else { ":" };
        cmd.env("LEAN_PATH", lean_paths.join(sep));
    }

    let status = cmd.status().unwrap_or_else(|e| {
        eprintln!("Failed to execute lean_proof_audit: {}", e);
        process::exit(1);
    });
    process::exit(status.code().unwrap_or(1));
}
