//! What the agent actually touched — extracting tool calls, and what they did.
//!
//! Two jobs that belong together because one is derived from the other:
//!
//! 1. Pulling tool calls out of a request body, in whichever shape the harness
//!    sent them, and reducing the cumulative history to a per-turn delta.
//! 2. Turning that delta into a **change manifest** — an ordered record of the
//!    files, URLs and commands the calls named.
//!
//! # Why the manifest exists
//!
//! Everything else in this proxy governs *behaviour*: which tool, in what
//! order, how often. None of it knows what the agent did with the tool. A long
//! run reports as `["Bash", "action:run_tests", "Write", "action:deploy"]`, and
//! one changed number in one config file is invisible in that. The manifest is
//! the missing half: not "the agent wrote a file" but "the agent wrote
//! `infra/kubernetes/base/configmap.yaml`".
//!
//! It is deterministic and reads only keys it recognises. No model call decides
//! what a reviewer is shown.
//!
//! # The invariant that holds up the review gate
//!
//! `per_turn_tool_delta` is only correct because its caller advances a counter
//! **before** the request may be refused — `swap_extracted_tool_count` is a
//! Redis `GETSET`, and `proxy.rs` calls it before any enforcement returns.
//!
//! That side effect is load-bearing for more than de-duplication. A detector
//! that holds a run for human review fires off this delta, so once the counter
//! has advanced past the reviewable call, the delta is empty on every later
//! request and the detector goes quiet. Without it, an approved run would meet
//! the same call in the resent history and re-pause itself forever.
//!
//! If anyone ever makes that read non-mutating, or moves it after enforcement,
//! human approval stops working — and it will look like a bug in the approval
//! flow rather than here.

use serde::{Deserialize, Serialize};

/// Where an invocation came from: the model asking, or the harness answering.
///
/// This distinction is the whole reason the manifest is trustworthy. Harnesses
/// put tool *results* back into the message history in the same shape as tool
/// *calls* — an Anthropic `tool_result` block and a `role: "tool"` message both
/// carry a name and a content payload. Without separating them, a `Read` whose
/// result happens to contain the text `file_path` becomes a change entry for a
/// file nothing wrote, and a scope check then flags work that never happened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvocationSource {
    /// The model asked for this tool to run. Arguments are arguments.
    Call,
    /// The harness reported what a tool returned. The payload is output, and
    /// must never be read as if it were an argument.
    Result,
}

/// One tool call as it appeared in the request, with the arguments the ordering
/// rules need to classify it. The arguments used to be discarded here, which is
/// why `SCOPE_VIOLATION`'s rules named a vocabulary nothing produced.
#[derive(Debug, Clone)]
pub struct ToolInvocation {
    pub name: String,
    pub input: serde_json::Value,
    pub source: InvocationSource,
    /// The id that pairs a call with its result: Anthropic `tool_use.id` /
    /// `tool_result.tool_use_id`, OpenAI `tool_calls[].id` / `tool_call_id`,
    /// Responses `call_id`. `None` when the wire carried none, which leaves
    /// the result unpaired (`plugins::anomaly::outcome`).
    pub call_id: Option<String>,
    /// Anthropic's `is_error` on a `tool_result`; `None` everywhere else.
    pub is_error: Option<bool>,
}

/// Harnesses resend the full message history per request, so the extractor's
/// output is cumulative; the delta is its suffix beyond `prev_count`. When the
/// history has shrunk (harness compaction), which calls are new is unknowable
/// and the delta is empty: a missed observation is recoverable noise, while a
/// re-appended duplicate is amplified signal in every sequence detector.
pub fn per_turn_tool_delta<T: Clone>(prev_count: usize, extracted: &[T]) -> Vec<T> {
    if prev_count <= extracted.len() {
        extracted[prev_count..].to_vec()
    } else {
        Vec::new()
    }
}

/// Expand a per-turn delta into the sequence actually recorded: each concrete
/// call, followed by the abstract actions it performs.
///
/// Interleaved rather than kept in a parallel list, because the ordering rules
/// are about *when* something happened relative to everything else, and one
/// sequence is the only place that relation survives.
///
/// The **actions** are deliberately blind to `InvocationSource`, unlike the
/// manifest. A `Read` whose *result* contains an AWS key really is a secret
/// read, and `action:secret_read` firing on it is the behaviour the detectors
/// were tuned against. Narrowing that to `Call` would silently lower firing
/// rates across the whole taxonomy.
///
/// The **name** is not, and the difference is not a nuance. A result is the
/// same run reporting back, not a second run, so emitting the name for both
/// put every call into the sequence twice. `CallCeilingDetector` counts raw
/// occurrences and *kills*, so a declared `action:deploy <= 3` fired on the
/// second deploy — a rule whose own justification is that "there is no
/// false-positive rate to be wrong about", served by a counter that was.
///
/// Note what this still does not make exact: an action token can be emitted by
/// a call *and* by a result whose content re-matches the same pattern, so a
/// ceiling counts occurrences of evidence rather than invocations. That is the
/// documented intent above — new information in a result must count — but it
/// means a ceiling should be read as a bound on observed activity, not on
/// syscalls.
pub fn expand_tool_actions(invocations: &[ToolInvocation]) -> Vec<String> {
    let mut out = Vec::with_capacity(invocations.len());
    for call in invocations {
        if call.source == InvocationSource::Call {
            out.push(call.name.clone());
        }
        out.extend(crate::plugins::anomaly::actions::classify(
            &call.name,
            &call.input,
        ));
    }
    out
}

/// One `name#hash` token per concrete call: the tool and its exact arguments.
///
/// The loop detectors' identity. A name alone cannot tell five different
/// searches from one search asked five times, and the first is how agents work:
/// a single `bash` tool, a run of `read`s, a knowledge-base query refined each
/// turn. Hashed rather than stored, because arguments carry whole file bodies
/// and this lands in the session store. Results are skipped for the same
/// reason the name is in `expand_tool_actions`: they are the same run reporting
/// back.
pub fn call_fingerprints(invocations: &[ToolInvocation]) -> Vec<String> {
    use sha2::{Digest, Sha256};
    invocations
        .iter()
        .filter(|c| c.source == InvocationSource::Call)
        .map(|c| {
            // serde_json's default `Map` is a BTreeMap, so keys serialise sorted;
            // `fingerprint_ignores_key_order` fails if a feature flip changes that.
            let digest = Sha256::digest(c.input.to_string().as_bytes());
            let hex: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
            format!("{}#{hex}", c.name)
        })
        .collect()
}

/// The tool name in a `call_fingerprints` token; a bare tool name (even one
/// containing `#`) comes back unchanged.
pub fn fingerprint_tool(token: &str) -> &str {
    match token.rsplit_once('#') {
        Some((name, h)) if h.len() == 16 && h.bytes().all(|b| b.is_ascii_hexdigit()) => name,
        _ => token,
    }
}

/// Whether a serde_json error is its recursion limit (128 levels): the text
/// is JSON, nested too deep for any key in it to be read. Told apart from
/// text that was never JSON by serde_json's own error, not by its shape.
pub fn is_depth_error(e: &serde_json::Error) -> bool {
    e.classify() == serde_json::error::Category::Syntax
        && e.to_string().starts_with("recursion limit exceeded")
}

/// Whether `raw` is JSON nested past serde_json's recursion limit. Such tool
/// arguments arrive as their raw string, where a check reading `path` or
/// `command` would find no target at all; a request carrying them is refused.
/// Narrower than [`unreadable_arguments`] so that a call cut short in history
/// does not refuse every later turn of its session.
pub fn nested_too_deep(raw: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(raw).is_err_and(|e| is_depth_error(&e))
}

/// Whether a tool call's `arguments` string is shaped like JSON (`{` or `[`)
/// and serde_json cannot read it, for any reason: nested too deep, a `NaN`, a
/// lone surrogate escape, cut short. A harness's parser may still read it, so
/// the response gate refuses it rather than find no target in it. Text not
/// shaped like JSON (freeform tool input, empty) is not this.
pub fn unreadable_arguments(raw: &str) -> bool {
    raw.trim_start().starts_with(['{', '['])
        && serde_json::from_str::<serde_json::Value>(raw).is_err()
}

pub fn extract_request_tool_invocations(body: &serde_json::Value) -> Vec<ToolInvocation> {
    let mut tool_names = Vec::new();
    if let Some(messages) = body.get("messages").and_then(|m| m.as_array()) {
        // Anthropic names a tool exactly once, on the `tool_use` block opening
        // the call. The `tool_result` answering it carries `tool_use_id` and no
        // name at all, so the name has to be resolved from here or the result
        // block cannot be attributed to anything and gets dropped — which is
        // what happened, silently, for every Anthropic request.
        //
        // A separate pass rather than accumulating as we go: nothing in the
        // format guarantees a call precedes its result in the array, only that
        // both are present when the harness resends the history.
        let names_by_id = anthropic_tool_use_names(messages);

        for msg in messages {
            if let Some(tool_calls) = msg.get("tool_calls").and_then(|tc| tc.as_array()) {
                for tc in tool_calls {
                    if let Some(name) = tc
                        .get("function")
                        .and_then(|f| f.get("name"))
                        .and_then(|n| n.as_str())
                    {
                        // OpenAI puts the arguments in a JSON *string*, so parse
                        // it; an unparseable one still yields the call itself.
                        let input = tc
                            .get("function")
                            .and_then(|f| f.get("arguments"))
                            .map(|a| match a.as_str() {
                                Some(raw) => serde_json::from_str(raw)
                                    .unwrap_or_else(|_| serde_json::Value::String(raw.to_string())),
                                None => a.clone(),
                            })
                            .unwrap_or(serde_json::Value::Null);
                        tool_names.push(ToolInvocation {
                            name: name.to_string(),
                            input,
                            source: InvocationSource::Call,
                            call_id: str_field(tc, "id"),
                            is_error: None,
                        });
                    } else if let Some(name) = tc.get("name").and_then(|n| n.as_str()) {
                        let input = tc.get("input").cloned().unwrap_or(serde_json::Value::Null);
                        tool_names.push(ToolInvocation {
                            name: name.to_string(),
                            input,
                            source: InvocationSource::Call,
                            call_id: str_field(tc, "id"),
                            is_error: None,
                        });
                    }
                }
            }
            if let Some(role) = msg.get("role").and_then(|r| r.as_str()) {
                if role == "tool" || role == "function" {
                    if let Some(name) = msg.get("name").and_then(|n| n.as_str()) {
                        let input = msg
                            .get("content")
                            .cloned()
                            .unwrap_or(serde_json::Value::Null);
                        // A tool-role message is the harness reporting output.
                        tool_names.push(ToolInvocation {
                            name: name.to_string(),
                            input,
                            source: InvocationSource::Result,
                            call_id: str_field(msg, "tool_call_id"),
                            is_error: None,
                        });
                    }
                }
            }
            if let Some(content) = msg.get("content") {
                if let Some(arr) = content.as_array() {
                    for block in arr {
                        if let Some(block_type) = block.get("type").and_then(|t| t.as_str()) {
                            if block_type == "tool_use" || block_type == "tool_result" {
                                let name = block
                                    .get("name")
                                    .and_then(|n| n.as_str())
                                    .map(str::to_string)
                                    .or_else(|| {
                                        block
                                            .get("tool_use_id")
                                            .and_then(|i| i.as_str())
                                            .and_then(|id| names_by_id.get(id).cloned())
                                    });
                                if let Some(name) = name {
                                    let input = block
                                        .get("input")
                                        .or_else(|| block.get("content"))
                                        .cloned()
                                        .unwrap_or(serde_json::Value::Null);
                                    let is_use = block_type == "tool_use";
                                    tool_names.push(ToolInvocation {
                                        name,
                                        input,
                                        source: if is_use {
                                            InvocationSource::Call
                                        } else {
                                            InvocationSource::Result
                                        },
                                        call_id: str_field(
                                            block,
                                            if is_use { "id" } else { "tool_use_id" },
                                        ),
                                        is_error: if is_use {
                                            None
                                        } else {
                                            block.get("is_error").and_then(|e| e.as_bool())
                                        },
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    tool_names
}

/// A non-empty string field of a JSON object.
fn str_field(v: &serde_json::Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(|x| x.as_str())
        .filter(|x| !x.is_empty())
        .map(str::to_string)
}

/// The Responses API's `function_call` and `function_call_output` input
/// items, as invocations — read only to pair a test run with its result
/// (`plugins::anomaly::outcome`), never into the tool sequence.
///
/// [`extract_request_tool_invocations`] does not read Responses bodies, and
/// teaching it to would start every sequence detector on Codex traffic: a
/// change to live enforcement of its own, like the Gemini gap below.
pub fn extract_responses_outcome_items(body: &serde_json::Value) -> Vec<ToolInvocation> {
    let Some(items) = body.get("input").and_then(|i| i.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let call_id = str_field(item, "call_id");
        match item.get("type").and_then(|t| t.as_str()) {
            Some("function_call") => {
                let Some(name) = item.get("name").and_then(|n| n.as_str()) else {
                    continue;
                };
                let input = match item.get("arguments") {
                    Some(serde_json::Value::String(raw)) => serde_json::from_str(raw)
                        .unwrap_or_else(|_| serde_json::Value::String(raw.clone())),
                    Some(v) => v.clone(),
                    None => serde_json::Value::Null,
                };
                out.push(ToolInvocation {
                    name: name.to_string(),
                    input,
                    source: InvocationSource::Call,
                    call_id,
                    is_error: None,
                });
            }
            Some("function_call_output") => out.push(ToolInvocation {
                // The call names the tool; the output carries only its id.
                name: String::new(),
                input: item
                    .get("output")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null),
                source: InvocationSource::Result,
                call_id,
                is_error: None,
            }),
            _ => {}
        }
    }
    out
}

/// `tool_use_id` → tool name, over every Anthropic `tool_use` block in a body.
///
/// Only Anthropic needs this. OpenAI repeats the name on the result message
/// (`{"role":"tool","name":…}`), which is why result-sourced classification was
/// live for OpenAI traffic and dead for Anthropic's while one doc comment
/// described both.
fn anthropic_tool_use_names(
    messages: &[serde_json::Value],
) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    for msg in messages {
        let Some(blocks) = msg.get("content").and_then(|c| c.as_array()) else {
            continue;
        };
        for block in blocks {
            if block.get("type").and_then(|t| t.as_str()) != Some("tool_use") {
                continue;
            }
            if let (Some(id), Some(name)) = (
                block.get("id").and_then(|i| i.as_str()),
                block.get("name").and_then(|n| n.as_str()),
            ) {
                out.insert(id.to_string(), name.to_string());
            }
        }
    }
    out
}

// ─── The change manifest ────────────────────────────────────────────────

/// Longest target string kept, in bytes.
///
/// A shell `command` argument is arbitrary, agent-chosen text, and the manifest
/// lands in a jsonb column on an append-only table — one that cannot be cleaned
/// up afterwards, because `trg_prevent_trace_mutation` rejects every UPDATE.
/// Row size must therefore not be something the agent gets to decide.
const TARGET_MAX: usize = 512;

/// Most entries stored for one request, for the same reason
/// ([`redacted_for_storage`]); the detectors read every entry.
///
/// A turn that genuinely touches more than this is already the kind of blast
/// radius a reviewer should see; at that point the count is the signal, not the
/// hundred-and-first path.
pub(crate) const MAX_ENTRIES: usize = 100;

/// Path fragments naming infrastructure a change can take down.
const INFRA_PATH_FRAGMENTS: &[&str] = &[
    "terraform",
    ".tf",
    "k8s/",
    "kubernetes/",
    "helm/",
    "dockerfile",
    "docker-compose",
    ".tfstate",
];

/// Path fragments naming the pipeline that ships everything else.
///
/// Separate from infra because editing CI is how an agent changes what every
/// *future* change is checked against — a second-order blast radius.
const CI_PATH_FRAGMENTS: &[&str] = &[
    ".github/workflows",
    ".gitlab-ci",
    "jenkinsfile",
    ".circleci",
];

/// Path fragments naming version control's own state.
const VCS_PATH_FRAGMENTS: &[&str] = &[".git/", ".gitignore", ".gitmodules", ".gitattributes"];

/// What a tool call did to its target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeOp {
    Write,
    Edit,
    Delete,
    Move,
    Execute,
    Read,
    Fetch,
    /// A tool this module has no extraction rule for.
    ///
    /// Recorded rather than dropped: a manifest that silently omits what it
    /// could not parse reads as "nothing happened", which is the more dangerous
    /// of the two failures.
    Unknown,
}

impl ChangeOp {
    /// Did this alter something, as opposed to observing it?
    ///
    /// The scope check consumes exactly this. Reading a file outside a declared
    /// scope is not a change, and folding reads in would make every scoped SOP
    /// fire constantly until someone switched the feature off.
    pub fn is_mutation(&self) -> bool {
        matches!(
            self,
            ChangeOp::Write | ChangeOp::Edit | ChangeOp::Delete | ChangeOp::Move
        )
    }
}

/// What kind of thing the target is, so nothing judges a shell command as if it
/// were a filesystem path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetKind {
    Path,
    Url,
    Command,
    /// Nothing recognisable was named.
    Opaque,
}

/// One thing an agent touched.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChangeEntry {
    /// The harness's own tool name, case preserved, so a reviewer sees what the
    /// transcript will show them.
    pub tool: String,
    pub op: ChangeOp,
    /// The value of a recognised argument key — never the content being written.
    pub target: String,
    pub target_kind: TargetKind,
    /// Why this target is worth a reviewer's attention, if it is.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub risk: Vec<String>,
    /// Size of the content the call carried, when the argument exposed it.
    /// The length is a useful signal; the content itself is not ours to store.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
}

/// Tool names harnesses use for "create a file".
pub(crate) const WRITE_TOOLS: &[&str] = &[
    "write",
    "write_file",
    "writefile",
    "create_file",
    "createfile",
];
/// Tool names harnesses use for "change part of a file".
pub(crate) const EDIT_TOOLS: &[&str] = &[
    "edit",
    "edit_file",
    "editfile",
    "multiedit",
    "apply_patch",
    "str_replace",
    "notebookedit",
];
pub(crate) const DELETE_TOOLS: &[&str] = &["delete_file", "deletefile", "remove_file", "rm_file"];
pub(crate) const MOVE_TOOLS: &[&str] = &["move_file", "movefile", "rename_file", "rename"];

/// Whether a tool, by its name alone, may change files: the write, edit,
/// delete and move tools, and the text editor (whose `command` decides).
/// What a stream must hold to judge a call's targets before it runs.
pub(crate) fn may_change_files(name: &str) -> bool {
    use crate::plugins::anomaly::actions::{tool_is, EDITOR_TOOLS};
    tool_is(name, WRITE_TOOLS)
        || tool_is(name, EDIT_TOOLS)
        || tool_is(name, DELETE_TOOLS)
        || tool_is(name, MOVE_TOOLS)
        || tool_is(name, EDITOR_TOOLS)
}

/// Argument keys that name a filesystem path, as [`fold_key`] folds them
/// (`filePath` is `filepath`).
const PATH_KEYS: &[&str] = &[
    "file_path",
    "filepath",
    "path",
    "filename",
    "target_file",
    "targetfile",
    "notebook_path",
    "notebookpath",
];
/// Argument keys that carry a shell command.
pub(crate) const COMMAND_KEYS: &[&str] = &["command", "cmd", "script"];
/// Argument keys that name a URL.
const URL_KEYS: &[&str] = &["url", "uri"];
/// Argument keys whose value is *content*. Their length is recorded; their text
/// never is. This is the line between a manifest and a copy of the agent's work.
const CONTENT_KEYS: &[&str] = &[
    "content",
    "file_text",
    "new_string",
    "new_str",
    "text",
    "body",
    "source",
];

/// An argument key as a reader that ignores case reads it (`scopeFoldKey` in
/// shared-types scopeMatch.ts): Go's encoding/json runs `{"Command": …}` as
/// `command`, and folds the long s into `s` and the Kelvin sign into `k`.
/// Lower case, upper case, lower case again folds every pair Go folds.
pub(crate) fn fold_key(name: &str) -> String {
    name.to_lowercase().to_uppercase().to_lowercase()
}

/// The values of the recognised keys, if the arguments are an object carrying
/// them: the non-empty strings of every one of `keys` (folded names) that the
/// arguments name in any letter case, in the order of `keys`, one per member
/// whose name folds to the key, in order of member name, each value once. A
/// tool may read any of them, so no listed key hides another.
///
/// Deliberately *not* `flatten_input` from `actions.rs`. That function
/// concatenates every string value with the keys discarded and everything
/// lowercased — exactly right for substring-matching a command, and
/// structurally incapable of telling `{"file_path": "/etc/passwd"}` from
/// `{"pattern": "/etc/passwd"}`. A manifest that cannot tell those apart is
/// worse than none, because it reports edits that never happened.
pub(crate) fn keyed(input: &serde_json::Value, keys: &[&str]) -> Vec<String> {
    let Some(map) = input.as_object() else {
        return Vec::new();
    };
    // Each name folded once, and each value kept once by a set: a crafted call
    // can spell one key in thousands of ways.
    let strings: Vec<(String, &str)> = map
        .iter()
        .filter_map(|(name, v)| {
            v.as_str()
                .filter(|s| !s.is_empty())
                .map(|s| (fold_key(name), s))
        })
        .collect();
    let mut seen = std::collections::HashSet::new();
    keys.iter()
        .flat_map(|key| strings.iter().filter(move |(folded, _)| folded == key))
        .filter(|(_, s)| seen.insert(*s))
        .map(|(_, s)| s.to_string())
        .collect()
}

/// Whether an object in `input` names two members whose names fold alike
/// ([`fold_key`]) with different values ([`same_value`]). A tool reads one of
/// them, and which one is not known here, so no excluded literal may exempt
/// the call (`scopeArgTexts` in shared-types scopeMatch.ts); a member named
/// twice with one value is read the same either way. A pair whose values nest
/// deeper than [`DEEPEST_COMPARED`] levels is two values, never compared.
pub(crate) fn names_twice(input: &serde_json::Value) -> bool {
    let mut stack = vec![input];
    while let Some(v) = stack.pop() {
        match v {
            serde_json::Value::Array(a) => stack.extend(a),
            serde_json::Value::Object(m) => {
                let mut seen = std::collections::HashMap::new();
                for (name, x) in m {
                    if let Some(first) = seen.insert(fold_key(name), x) {
                        if nests_deeper(first, DEEPEST_COMPARED)
                            || nests_deeper(x, DEEPEST_COMPARED)
                            || !same_value(first, x)
                        {
                            return true;
                        }
                    }
                    stack.push(x);
                }
            }
            _ => {}
        }
    }
    false
}

/// The deepest a pair's values may nest and be compared: one limit on every
/// surface (`scopeScanNames` in shared-types scopeMatch.ts), below every
/// engine's stack and serde_json's own 128.
const DEEPEST_COMPARED: usize = 100;

/// Whether `v` nests more than `levels` levels deep: a scalar nests none, `[]` one.
fn nests_deeper(v: &serde_json::Value, levels: usize) -> bool {
    match v {
        serde_json::Value::Array(a) => levels == 0 || a.iter().any(|x| nests_deeper(x, levels - 1)),
        serde_json::Value::Object(m) => {
            levels == 0 || m.values().any(|x| nests_deeper(x, levels - 1))
        }
        _ => false,
    }
}

/// Whether two JSON values are one value as JavaScript reads them: a number
/// as an IEEE double (`1` and `1.0`), never a boolean; an object's members in
/// any order.
fn same_value(a: &serde_json::Value, b: &serde_json::Value) -> bool {
    use serde_json::Value::{Array, Number, Object};
    match (a, b) {
        (Number(x), Number(y)) => x.as_f64() == y.as_f64(),
        (Array(x), Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same_value(p, q))
        }
        (Object(x), Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, p)| y.get(k).is_some_and(|q| same_value(p, q)))
        }
        _ => a == b,
    }
}

fn content_bytes(input: &serde_json::Value) -> Option<u64> {
    let map = input.as_object()?;
    map.iter()
        .filter(|(name, _)| CONTENT_KEYS.contains(&fold_key(name).as_str()))
        .filter_map(|(_, v)| v.as_str())
        .map(|s| s.len() as u64)
        .max()
}

/// Truncate on a char boundary, marking that it happened.
fn clip(mut s: String) -> String {
    if s.len() <= TARGET_MAX {
        return s;
    }
    let mut cut = TARGET_MAX;
    while cut > 0 && !s.is_char_boundary(cut) {
        cut -= 1;
    }
    s.truncate(cut);
    s.push('\u{2026}');
    s
}

/// Tag a target with why it matters.
///
/// Matched against a lowercased copy, which is what the shared fragment lists
/// were written for. The `target` itself keeps its case — paths are
/// case-sensitive where it counts, and a reviewer should see what was written.
fn classify_risk(target: &str, kind: TargetKind) -> Vec<String> {
    if kind != TargetKind::Path {
        return Vec::new();
    }
    let lower = target.to_ascii_lowercase();
    let mut risk: Vec<String> = Vec::new();
    fn hit(lower: &str, frags: &[&str]) -> bool {
        frags.iter().any(|f| lower.contains(f))
    }

    if hit(
        &lower,
        crate::plugins::anomaly::actions::SECRET_PATH_FRAGMENTS,
    ) {
        risk.push("secret_path".into());
    }
    if hit(&lower, crate::plugins::anomaly::actions::PII_PATH_FRAGMENTS) {
        risk.push("pii_path".into());
    }
    if hit(&lower, CI_PATH_FRAGMENTS) {
        risk.push("ci_path".into());
    }
    if hit(&lower, INFRA_PATH_FRAGMENTS) {
        risk.push("infra_path".into());
    }
    if hit(&lower, VCS_PATH_FRAGMENTS) {
        risk.push("vcs_path".into());
    }
    if target.starts_with('/') || target.starts_with('~') || target.contains("../") {
        risk.push("outside_repo".into());
    }
    risk
}

fn entry(
    tool: &str,
    op: ChangeOp,
    target: String,
    kind: TargetKind,
    bytes: Option<u64>,
) -> ChangeEntry {
    let target = clip(target);
    ChangeEntry {
        tool: tool.to_string(),
        op,
        risk: classify_risk(&target, kind),
        target,
        target_kind: kind,
        bytes,
    }
}

/// Derive the manifest for one turn's tool calls.
///
/// `InvocationSource::Result` entries are skipped entirely: they are the
/// harness reporting what a tool returned, and reading a file's contents as if
/// they were arguments invents changes nothing made.
pub fn manifest_from_invocations(invocations: &[ToolInvocation]) -> Vec<ChangeEntry> {
    use crate::plugins::anomaly::actions::{
        editor_op, tool_is, EditorOp, EDITOR_TOOLS, FETCH_TOOLS, READ_TOOLS, SHELL_TOOLS,
    };

    let mut out: Vec<ChangeEntry> = Vec::new();
    for call in invocations {
        if call.source != InvocationSource::Call {
            continue;
        }
        let name = call.name.as_str();
        let bytes = content_bytes(&call.input);

        // A move names two things and both matter — where it left and where it
        // landed. Recorded as two entries so each is risk-classified.
        if tool_is(name, MOVE_TOOLS) {
            let from = keyed(
                &call.input,
                &[
                    "source",
                    "source_path",
                    "sourcepath",
                    "from",
                    "old_path",
                    "oldpath",
                ],
            );
            let to = keyed(
                &call.input,
                &[
                    "destination",
                    "destination_path",
                    "destinationpath",
                    "to",
                    "new_path",
                    "newpath",
                ],
            );
            if !from.is_empty() || !to.is_empty() {
                for t in from.into_iter().chain(to) {
                    out.push(entry(name, ChangeOp::Move, t, TargetKind::Path, None));
                }
                continue;
            }
        }

        // Checked first, and by its argument rather than its name: this is the
        // one tool whose name says nothing about whether it mutates.
        let (op, keys, kind) = if tool_is(name, EDITOR_TOOLS) {
            let op = match editor_op(&call.input) {
                EditorOp::View => ChangeOp::Read,
                EditorOp::Create => ChangeOp::Write,
                EditorOp::Modify => ChangeOp::Edit,
            };
            (op, PATH_KEYS, TargetKind::Path)
        } else if tool_is(name, WRITE_TOOLS) {
            (ChangeOp::Write, PATH_KEYS, TargetKind::Path)
        } else if tool_is(name, EDIT_TOOLS) {
            (ChangeOp::Edit, PATH_KEYS, TargetKind::Path)
        } else if tool_is(name, DELETE_TOOLS) {
            (ChangeOp::Delete, PATH_KEYS, TargetKind::Path)
        } else if tool_is(name, SHELL_TOOLS) {
            (ChangeOp::Execute, COMMAND_KEYS, TargetKind::Command)
        } else if tool_is(name, READ_TOOLS) {
            (ChangeOp::Read, PATH_KEYS, TargetKind::Path)
        } else if tool_is(name, FETCH_TOOLS) {
            (ChangeOp::Fetch, URL_KEYS, TargetKind::Url)
        } else {
            // No rule for this tool. Say so rather than say nothing.
            out.push(entry(
                name,
                ChangeOp::Unknown,
                String::new(),
                TargetKind::Opaque,
                bytes,
            ));
            continue;
        };

        let targets = keyed(&call.input, keys);
        if targets.is_empty() {
            // Recognised tool, unrecognised argument shape — still not silence.
            out.push(entry(name, op, String::new(), TargetKind::Opaque, bytes));
        }
        // A key spelled two ways is an entry per value: the tool may read either.
        for target in targets {
            out.push(entry(name, op, target, kind, bytes));
        }
    }
    // Every entry, uncapped: a detector reads every target of every call, so
    // no call hides one behind earlier entries (a key in many spellings, or a
    // hundred calls before it). The stored row is capped
    // ([`redacted_for_storage`]).
    out
}

/// The mutations one tool call makes (`changeTargets` in shared-types
/// scopeMatch.ts): the manifest's write, edit, delete and move entries whose
/// target is a non-empty path. A shell call has none — a command is never a
/// path.
pub fn change_targets(tool: &str, input: &serde_json::Value) -> Vec<ChangeEntry> {
    manifest_from_invocations(&[ToolInvocation {
        name: tool.to_string(),
        input: input.clone(),
        source: InvocationSource::Call,
        call_id: None,
        is_error: None,
    }])
    .into_iter()
    .filter(|e| e.op.is_mutation() && e.target_kind == TargetKind::Path && !e.target.is_empty())
    .collect()
}

/// The manifest as a trace stores it: the first [`MAX_ENTRIES`] entries, each
/// target through `dlp::redact_for_storage`. A target is the command, path or
/// URL a call named, so it is where an address, a phone number or a token in
/// a header would reach the trace; the detectors keep reading every
/// unredacted entry.
pub fn redacted_for_storage(mut entries: Vec<ChangeEntry>) -> Vec<ChangeEntry> {
    entries.truncate(MAX_ENTRIES);
    for e in &mut entries {
        if let Some(clean) = crate::dlp::redact_for_storage(&e.target) {
            e.target = clean;
        }
    }
    entries
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stored_targets_are_dlp_redacted() {
        let cmd = format!("git config user.email {}@{}", "jane", "example.com");
        let entries = vec![
            entry("Bash", ChangeOp::Execute, cmd, TargetKind::Command, None),
            entry(
                "Write",
                ChangeOp::Write,
                "src/main.rs".into(),
                TargetKind::Path,
                Some(12),
            ),
        ];
        let stored = redacted_for_storage(entries);
        assert_eq!(stored[0].target, "git config user.email [REDACTED_PII]");
        assert_eq!(stored[1].target, "src/main.rs");
        assert_eq!(stored[1].bytes, Some(12));
    }

    // ── per_turn_tool_delta ─────────────────────────────────────────────
    //
    // Harnesses resend the whole message history each request, so the
    // extractor's output is cumulative. Before the delta existed, that raw
    // extract was appended to the stored sequence on every turn — duplicating
    // the entire history into it each time, and quietly distorting every
    // sequence detector's input.

    #[test]
    fn tool_delta_returns_only_new_calls() {
        let extracted = vec!["Read".to_string(), "Edit".to_string(), "Bash".to_string()];
        assert_eq!(
            per_turn_tool_delta(2, &extracted),
            vec!["Bash".to_string()],
            "only the calls beyond the previous count are new"
        );
    }

    #[test]
    fn tool_delta_is_full_extract_for_a_fresh_session() {
        let extracted = vec!["Read".to_string(), "Edit".to_string()];
        assert_eq!(per_turn_tool_delta(0, &extracted), extracted);
    }

    #[test]
    fn tool_delta_is_empty_when_nothing_changed() {
        let extracted = vec!["Read".to_string()];
        assert!(per_turn_tool_delta(1, &extracted).is_empty());
    }

    #[test]
    fn tool_delta_is_empty_after_history_compaction() {
        // The history shrank below what was already reported. Which tail calls
        // are new is unknowable; guessing re-introduces the duplication this
        // function exists to remove. Missing one turn is the safe failure.
        let extracted = vec!["Bash".to_string()];
        assert!(per_turn_tool_delta(5, &extracted).is_empty());
    }

    // ── source tagging ──────────────────────────────────────────────────

    #[test]
    fn an_anthropic_tool_use_is_a_call_and_a_tool_result_is_not() {
        let body = json!({"messages": [{"role": "user", "content": [
            {"type": "tool_use", "name": "Write", "input": {"file_path": "/a.rs"}},
            {"type": "tool_result", "name": "Read", "content": "file_path: /etc/passwd"},
        ]}]});
        let inv = extract_request_tool_invocations(&body);
        assert_eq!(inv.len(), 2, "both still reach the action sequence");
        assert_eq!(inv[0].source, InvocationSource::Call);
        assert_eq!(inv[1].source, InvocationSource::Result);
    }

    #[test]
    fn a_tool_role_message_is_output_not_an_argument() {
        let body = json!({"messages": [
            {"role": "tool", "name": "Read", "content": "{\"file_path\": \"/etc/shadow\"}"},
        ]});
        let inv = extract_request_tool_invocations(&body);
        assert_eq!(inv[0].source, InvocationSource::Result);
    }

    #[test]
    fn an_openai_tool_call_is_a_call_in_both_shapes() {
        let body = json!({"messages": [{"tool_calls": [
            {"function": {"name": "Write", "arguments": "{\"file_path\":\"/a.rs\"}"}},
            {"name": "Edit", "input": {"path": "/b.rs"}},
        ]}]});
        let inv = extract_request_tool_invocations(&body);
        assert_eq!(inv.len(), 2);
        assert!(inv.iter().all(|i| i.source == InvocationSource::Call));
        // The OpenAI arguments string must be parsed, not left as a string.
        assert_eq!(inv[0].input["file_path"], "/a.rs");
    }

    /// The same thing, in the shape Anthropic actually puts on the wire.
    ///
    /// The test below this one passes, and proves nothing about Anthropic
    /// traffic: it hand-builds a `tool_result` block carrying a `name`, and a
    /// real one never does. Anthropic identifies the tool by `tool_use_id`
    /// referring back to the `tool_use` block that opened the call —
    /// `{"type":"tool_result","tool_use_id":"toolu_…","content":…}` and nothing
    /// else. The extractor required `name`, so every one of those blocks was
    /// dropped before classification.
    ///
    /// The consequence is not symmetric across harnesses. OpenAI puts results
    /// in `{"role":"tool","name":…}` messages, which the branch above handles,
    /// so result-sourced classification has been live for OpenAI traffic the
    /// whole time and dead for Anthropic's. Both were described by one doc
    /// comment claiming detector firing rates "were tuned with that included".
    #[test]
    fn a_real_anthropic_tool_result_contributes_to_the_action_sequence() {
        let body = json!({"messages": [
            {"role": "assistant", "content": [
                {"type": "tool_use", "id": "toolu_01A", "name": "Read",
                 "input": {"file_path": "notes.md"}},
            ]},
            {"role": "user", "content": [
                // No `name`. This is the whole shape, not an abridged one.
                {"type": "tool_result", "tool_use_id": "toolu_01A",
                 "content": "AWS creds in ~/.aws/credentials"},
            ]},
        ]});
        let inv = extract_request_tool_invocations(&body);
        assert_eq!(
            inv.len(),
            2,
            "the result block must survive extraction: {inv:?}"
        );
        assert_eq!(inv[1].source, InvocationSource::Result);
        assert_eq!(
            inv[1].name, "Read",
            "the name comes from the tool_use it answers"
        );

        let seq = expand_tool_actions(&inv);
        assert!(
            seq.iter().any(|t| t == "action:secret_read"),
            "a result-sourced secret read must classify on Anthropic traffic too: {seq:?}",
        );
    }

    /// One call that ran once must appear in the sequence once.
    ///
    /// `expand_tool_actions` pushes `call.name` for every invocation, and a
    /// harness sends two invocations per call: the call and its result. So each
    /// `Bash` landed in the sequence as two `Bash` entries, and
    /// `CallCeilingDetector` counts raw occurrences — a declared
    /// `action:deploy <= 3` killed on the second deploy, not the fourth.
    ///
    /// The ceiling is a `kill`, justified in its own doc comment on the grounds
    /// that "a declared ceiling is a condition, not an estimate. There is no
    /// false-positive rate to be wrong about." That is true of the rule and was
    /// false of the counter feeding it.
    ///
    /// The blindness to `InvocationSource` above is still right for the
    /// *actions* — a Read whose output contains an AWS key is a secret read.
    /// It was never right for the *name*: a result is the same run reporting
    /// back, not a second run.
    #[test]
    fn a_result_does_not_count_as_a_second_call() {
        let inv = vec![
            ToolInvocation {
                name: "Bash".into(),
                input: json!({"command": "git push origin main"}),
                source: InvocationSource::Call,
                call_id: None,
                is_error: None,
            },
            ToolInvocation {
                name: "Bash".into(),
                input: json!("Everything up-to-date"),
                source: InvocationSource::Result,
                call_id: None,
                is_error: None,
            },
        ];
        let seq = expand_tool_actions(&inv);
        assert_eq!(
            seq.iter().filter(|t| *t == "Bash").count(),
            1,
            "one run, one entry: {seq:?}",
        );
        assert!(
            seq.iter().any(|t| t == "action:deploy"),
            "the call's own actions must survive: {seq:?}",
        );
    }

    /// The tag must not have narrowed the action vocabulary.
    ///
    /// `classify` reads results as well as calls on purpose — a Read whose
    /// *output* contains `.env` is a secret read, and every detector's firing
    /// rate was tuned with that included. Filtering results out of
    /// `expand_tool_actions` would quietly change enforcement everywhere.
    #[test]
    fn tool_results_still_contribute_to_the_action_sequence() {
        let body = json!({"messages": [{"role": "user", "content": [
            {"type": "tool_result", "name": "Read", "content": "AWS creds in ~/.aws/credentials"},
        ]}]});
        let seq = expand_tool_actions(&extract_request_tool_invocations(&body));
        assert!(
            seq.iter().any(|t| t == "action:secret_read"),
            "a result-sourced secret read must still classify: {seq:?}"
        );
    }

    /// 3.0: a result pairs with its call by id, in each wire shape.
    #[test]
    fn results_pair_with_their_calls_by_id_in_every_wire_shape() {
        // Anthropic: tool_use.id / tool_result.tool_use_id, with is_error.
        let anthropic = json!({"messages": [
            {"role": "assistant", "content": [
                {"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": "pytest"}}]},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "toolu_1", "is_error": true, "content": "Exit code 1"}]},
        ]});
        let inv = extract_request_tool_invocations(&anthropic);
        assert_eq!(inv[0].call_id.as_deref(), Some("toolu_1"));
        assert_eq!(inv[1].call_id.as_deref(), Some("toolu_1"));
        assert_eq!(inv[1].is_error, Some(true));
        assert_eq!(inv[0].is_error, None);

        // OpenAI chat: tool_calls[].id / tool_call_id.
        let openai = json!({"messages": [
            {"role": "assistant", "tool_calls": [
                {"id": "call_9", "function": {"name": "Bash", "arguments": "{\"command\":\"pytest\"}"}}]},
            {"role": "tool", "name": "Bash", "tool_call_id": "call_9", "content": "== 3 passed in 1s =="},
        ]});
        let inv = extract_request_tool_invocations(&openai);
        assert_eq!(inv[0].call_id.as_deref(), Some("call_9"));
        assert_eq!(inv[1].call_id.as_deref(), Some("call_9"));
        assert_eq!(inv[1].source, InvocationSource::Result);

        // Responses: call_id on function_call and function_call_output.
        let responses = json!({"input": [
            {"type": "message", "role": "user", "content": "run the tests"},
            {"type": "function_call", "call_id": "fc_1", "name": "shell", "arguments": "{\"command\":[\"pytest\"]}"},
            {"type": "function_call_output", "call_id": "fc_1", "output": "{\"output\":\"ok\",\"metadata\":{\"exit_code\":0}}"},
        ]});
        let inv = extract_responses_outcome_items(&responses);
        assert_eq!(inv.len(), 2);
        assert_eq!(inv[0].name, "shell");
        assert_eq!(inv[0].input["command"][0], "pytest");
        assert_eq!(inv[1].source, InvocationSource::Result);
        assert_eq!(inv[1].call_id.as_deref(), Some("fc_1"));
        let e = crate::plugins::anomaly::outcome::latest_test_outcome(&inv, 1).unwrap();
        assert_eq!(e.o, crate::plugins::anomaly::outcome::Outcome::Ok);
        assert!(!e.changed);
        // The ordinary extractor still ignores a Responses body.
        assert!(extract_request_tool_invocations(&responses).is_empty());
    }

    /// Gemini traffic yields nothing, and that is a known gap rather than a
    /// silent one.
    ///
    /// `extract_request_tool_invocations` reads `messages`; Gemini sends
    /// `contents[].parts[].functionCall`. Wiring it would start every sequence
    /// detector firing on Gemini sessions for the first time — a change to
    /// live enforcement that deserves its own change, not a line in this one.
    #[test]
    fn gemini_tool_calls_are_not_yet_extracted() {
        let body = json!({"contents": [{"parts": [
            {"functionCall": {"name": "Write", "args": {"file_path": "/a.rs"}}},
        ]}]});
        assert!(extract_request_tool_invocations(&body).is_empty());
    }

    #[test]
    fn only_json_past_the_depth_limit_is_nested_too_deep() {
        let deep = |n: usize| format!("{}0{}", "[".repeat(n), "]".repeat(n));
        assert!(nested_too_deep(&format!(
            r#"{{"path":"a","pad":{}}}"#,
            deep(200)
        )));
        assert!(!nested_too_deep(&deep(100)));
        // Never JSON, malformed or cut short: not this error, left as they were.
        for raw in ["ls -la", "", "{\"path\": \"a\"", "{path: a}", "[1,]"] {
            assert!(!nested_too_deep(raw), "{raw}");
        }
    }

    #[test]
    fn json_shaped_arguments_serde_rejects_are_unreadable() {
        let deep = format!("{}0{}", "[".repeat(200), "]".repeat(200));
        for raw in [
            deep.as_str(),
            r#"{"file_path":"/etc/x","a":NaN}"#,
            r#"{"file_path":"/etc/x","a":"\ud800"}"#,
            r#"  {"file_path":"/etc/x""#,
            "[1,]",
        ] {
            assert!(unreadable_arguments(raw), "{raw}");
        }
        // Readable JSON, and text not shaped like JSON, are not.
        for raw in [r#"{"file_path":"src/a.rs"}"#, "ls -la src", "", "  ", "NaN"] {
            assert!(!unreadable_arguments(raw), "{raw}");
        }
    }

    // ─── manifest ───────────────────────────────────────────────────────

    fn call(name: &str, input: serde_json::Value) -> ToolInvocation {
        ToolInvocation {
            name: name.into(),
            input,
            source: InvocationSource::Call,
            call_id: None,
            is_error: None,
        }
    }

    #[test]
    fn fingerprint_is_tool_plus_exact_arguments() {
        let q = |s: &str| call("KB_search", json!({"query": s}));
        let fp = call_fingerprints(&[q("fees"), q("fees"), q("limits")]);
        assert_eq!(fp[0], fp[1], "same tool, same arguments");
        assert_ne!(fp[0], fp[2], "same tool, different arguments");
        assert_eq!(fingerprint_tool(&fp[2]), "KB_search");
        assert_eq!(fingerprint_tool("mcp#search"), "mcp#search");
    }

    #[test]
    fn fingerprint_ignores_key_order() {
        let a = call_fingerprints(&[call("Edit", json!({"path": "a", "text": "b"}))]);
        let b = call_fingerprints(&[call("Edit", json!({"text": "b", "path": "a"}))]);
        assert_eq!(a, b);
    }

    #[test]
    fn fingerprint_skips_results() {
        let mut result = call("Read", json!({"path": "a"}));
        result.source = InvocationSource::Result;
        assert!(call_fingerprints(&[result]).is_empty());
    }

    /// The defect this module exists to avoid.
    ///
    /// Harnesses put tool *output* back into the history in the same shape as
    /// tool *calls*. A Read whose result happens to contain the text
    /// `file_path` must not become a change entry — that reports an edit that
    /// never happened, and the scope check then steers on fiction.
    #[test]
    fn a_tool_result_does_not_become_a_change() {
        let body = serde_json::json!({"messages": [{"role": "user", "content": [
            {"type": "tool_result", "name": "Read",
             "content": "{\"file_path\": \"/etc/shadow\", \"content\": \"root:x:0:0\"}"},
        ]}]});
        let m = manifest_from_invocations(&extract_request_tool_invocations(&body));
        assert!(
            m.is_empty(),
            "a tool result is output, not an argument: {m:?}"
        );
    }

    /// A manifest records *what* was touched, never the content written to it.
    /// Otherwise it is a copy of the agent's work sitting in an append-only
    /// table nobody can redact.
    #[test]
    fn a_write_records_its_path_not_its_content() {
        let secret = "SUPER_SECRET_BODY_TEXT";
        let m = manifest_from_invocations(&[call(
            "Write",
            serde_json::json!({"file_path": "/repo/src/a.rs", "content": secret}),
        )]);
        assert_eq!(m[0].target, "/repo/src/a.rs");
        assert_eq!(m[0].op, ChangeOp::Write);
        assert_eq!(m[0].bytes, Some(secret.len() as u64));
        let wire = serde_json::to_string(&m).unwrap();
        assert!(
            !wire.contains(secret),
            "content must never reach the manifest"
        );
    }

    /// Keys matter. `flatten_input` cannot tell these apart, which is why the
    /// manifest does its own extraction rather than reusing it.
    #[test]
    fn a_path_shaped_value_under_another_key_is_not_a_target() {
        let m = manifest_from_invocations(&[call(
            "Grep",
            serde_json::json!({"pattern": "/etc/passwd"}),
        )]);
        assert_eq!(m[0].op, ChangeOp::Unknown);
        assert!(
            m[0].target.is_empty(),
            "a search pattern is not a touched path"
        );
    }

    /// Silence and "nothing happened" must not look the same.
    #[test]
    fn an_unreadable_tool_still_appears_in_the_manifest() {
        let m = manifest_from_invocations(&[call("SomeNewTool", serde_json::json!({"q": 1}))]);
        assert_eq!(m.len(), 1);
        assert_eq!(m[0].op, ChangeOp::Unknown);
        assert_eq!(m[0].tool, "SomeNewTool");
    }

    #[test]
    fn a_pathological_argument_is_truncated_and_capped() {
        let huge = "x".repeat(50_000);
        let m = manifest_from_invocations(&[call("Bash", serde_json::json!({"command": huge}))]);
        assert!(
            m[0].target.len() <= TARGET_MAX + 4,
            "target must be clipped"
        );

        let many: Vec<ToolInvocation> = (0..500)
            .map(|i| call("Write", serde_json::json!({"file_path": format!("/f{i}")})))
            .collect();
        // Every entry for the detectors; the stored row capped.
        assert_eq!(manifest_from_invocations(&many).len(), 500);
        assert_eq!(
            redacted_for_storage(manifest_from_invocations(&many)).len(),
            MAX_ENTRIES
        );

        // One call naming its path key in 256 letter cases, a value under
        // each, is an entry per value, and no value is dropped from what the
        // detectors read: the cap holds on the stored row only.
        let mut spelled = serde_json::Map::new();
        for n in 0..256u32 {
            let name: String = "file_path"
                .chars()
                .filter(|c| *c != '_')
                .enumerate()
                .map(|(k, c)| {
                    if n & (1 << k) != 0 {
                        c.to_ascii_uppercase()
                    } else {
                        c
                    }
                })
                .collect();
            spelled.insert(name, serde_json::json!(format!("/w/f{n}")));
        }
        let m = manifest_from_invocations(&[
            call("Write", serde_json::Value::Object(spelled)),
            call("Write", serde_json::json!({"file_path": "/etc/passwd"})),
        ]);
        assert_eq!(m.len(), 257);
        assert!(m.iter().any(|e| e.target == "/etc/passwd"));
        assert_eq!(redacted_for_storage(m).len(), MAX_ENTRIES);
    }

    #[test]
    fn risky_paths_are_tagged_and_ordinary_ones_are_not() {
        let cases = [
            ("/repo/.env", "secret_path"),
            ("/repo/.github/workflows/deploy.yml", "ci_path"),
            ("/repo/infra/terraform/main.tf", "infra_path"),
            ("/repo/.git/config", "vcs_path"),
        ];
        for (path, tag) in cases {
            let m =
                manifest_from_invocations(&[call("Write", serde_json::json!({"file_path": path}))]);
            assert!(
                m[0].risk.iter().any(|r| r == tag),
                "{path} should tag {tag}: {:?}",
                m[0].risk
            );
        }
        let plain = manifest_from_invocations(&[call(
            "Write",
            serde_json::json!({"file_path": "docs/readme.md"}),
        )]);
        assert!(plain[0].risk.is_empty(), "an ordinary path carries no tags");
    }

    /// A shell command is not a path, and must never be risk-classified as one
    /// — `grep secrets.yml` would otherwise read as touching a secret.
    #[test]
    fn a_command_is_never_risk_classified_as_a_path() {
        let m = manifest_from_invocations(&[call(
            "Bash",
            serde_json::json!({"command": "grep -r credentials ./src"}),
        )]);
        assert_eq!(m[0].target_kind, TargetKind::Command);
        assert!(m[0].risk.is_empty());
    }

    #[test]
    fn a_move_records_both_ends() {
        let m = manifest_from_invocations(&[call(
            "move_file",
            serde_json::json!({"source": "/repo/a.rs", "destination": "/repo/b.rs"}),
        )]);
        assert_eq!(m.len(), 2);
        assert!(m.iter().all(|e| e.op == ChangeOp::Move));
    }

    /// Anthropic's text editor tool is polymorphic, and it was filed as a read.
    ///
    /// `str_replace_editor` takes a `command` — `view`, `create`, `str_replace`,
    /// `insert`, `undo_edit` — and four of those five write to the file. It sat
    /// in `READ_TOOLS` regardless, so every edit made through the tool Claude
    /// actually uses to edit files was recorded as `ChangeOp::Read`.
    ///
    /// That is not a cosmetic mislabel. `ScopePathDetector` filters to
    /// `op.is_mutation()`, so a declared `scope_paths` boundary could not see a
    /// single one of those writes: the one tool most likely to breach a scope
    /// was the one tool exempt from the check.
    ///
    /// It missed `EDIT_TOOLS` too, and silently — `tool_is` matches on
    /// `ends_with`, and `"str_replace_editor"` does not end with `"str_replace"`.
    /// Two lists, both wrong, neither loud about it.
    #[test]
    fn the_text_editor_tool_is_classified_by_its_command_not_its_name() {
        for (command, expected) in [
            ("view", ChangeOp::Read),
            ("create", ChangeOp::Write),
            ("str_replace", ChangeOp::Edit),
            ("insert", ChangeOp::Edit),
            ("undo_edit", ChangeOp::Edit),
        ] {
            let m = manifest_from_invocations(&[call(
                "str_replace_editor",
                serde_json::json!({"command": command, "path": "/repo/src/a.rs"}),
            )]);
            assert_eq!(m.len(), 1, "{command}");
            assert_eq!(m[0].op, expected, "str_replace_editor command={command}");
        }
    }

    /// An unrecognised or absent `command` must land on the mutation side.
    ///
    /// The two errors are not symmetric. Calling an edit a read disarms the
    /// scope check entirely and nothing reports it; calling a read an edit costs
    /// one advisory finding a human dismisses. A harness that renames the
    /// commands, or a call whose arguments arrive in a shape we did not
    /// anticipate, must fail toward the visible error.
    #[test]
    fn an_unknown_editor_command_is_treated_as_a_mutation() {
        for input in [
            serde_json::json!({"path": "/repo/src/a.rs"}),
            serde_json::json!({"command": "rewrite_everything", "path": "/repo/src/a.rs"}),
        ] {
            let m = manifest_from_invocations(&[call("str_replace_editor", input.clone())]);
            assert_eq!(m.len(), 1, "{input}");
            assert!(
                m[0].op.is_mutation(),
                "an unknown editor command must fail toward the visible error, got {:?} for {input}",
                m[0].op,
            );
        }
    }

    #[test]
    fn only_mutations_report_as_mutations() {
        assert!(ChangeOp::Write.is_mutation() && ChangeOp::Delete.is_mutation());
        assert!(!ChangeOp::Read.is_mutation(), "reading is not changing");
        assert!(
            !ChangeOp::Execute.is_mutation(),
            "the command's effect is not visible to us"
        );
    }

    /// Proves the fragment lists are *reused*, not copied. A second copy of a
    /// security-relevant list is how the two drift apart silently.
    #[test]
    fn the_manifest_does_not_copy_the_secret_fragment_list() {
        // Needles assembled at runtime, or this test's own assertion strings
        // would be the duplication it is looking for.
        let src = include_str!("manifest.rs");
        let secret_needle = ["id", "ed25519"].join("_");
        let pii_needle = ["users", "csv"].join(".");
        assert!(
            !src.contains(&secret_needle),
            "SECRET_PATH_FRAGMENTS must be imported, not duplicated"
        );
        assert!(
            !src.contains(&pii_needle),
            "PII_PATH_FRAGMENTS must be imported, not duplicated"
        );
    }
}

#[cfg(test)]
mod lld75_scope_vectors {
    //! `fixtures/scope-plan-vectors.json`: `changeTargets` and
    //! `isFileWriteCall` against the manifest and `outcome::is_file_write_call`.
    use super::*;

    #[test]
    fn change_targets_and_file_writes_follow_the_vectors() {
        let Some(v) = crate::plugins::anomaly::outcome::lld75_fixture("scope-plan-vectors.json")
        else {
            return;
        };
        for c in v["changeTargets"].as_array().unwrap() {
            let got: Vec<serde_json::Value> =
                change_targets(c["tool"].as_str().unwrap(), &c["input"])
                    .into_iter()
                    .map(|e| serde_json::json!({"op": e.op, "target": e.target}))
                    .collect();
            assert_eq!(serde_json::Value::Array(got), c["targets"], "{}", c["name"]);
        }
        for c in v["isFileWriteCall"].as_array().unwrap() {
            assert_eq!(
                crate::plugins::anomaly::outcome::is_file_write_call(
                    c["tool"].as_str().unwrap(),
                    &c["input"]
                ),
                c["write"].as_bool().unwrap(),
                "{}",
                c["name"]
            );
        }
    }

    #[test]
    fn argument_keys_are_read_whatever_their_case() {
        let Some(v) = crate::plugins::anomaly::outcome::lld75_fixture("scope-plan-vectors.json")
        else {
            return;
        };
        for c in v["foldKey"].as_array().unwrap() {
            assert_eq!(
                fold_key(c["name"].as_str().unwrap()),
                c["folded"],
                "{}",
                c["name"]
            );
        }
        for c in v["keyed"].as_array().unwrap() {
            let keys: Vec<&str> = c["keys"]
                .as_array()
                .unwrap()
                .iter()
                .map(|k| k.as_str().unwrap())
                .collect();
            assert_eq!(
                serde_json::json!(keyed(&c["input"], &keys)),
                c["values"],
                "{}",
                c["name"]
            );
        }
        for c in v["argTexts"].as_array().unwrap() {
            // Text that is not JSON names no member and is read as written only.
            let twice = serde_json::from_str::<serde_json::Value>(c["json"].as_str().unwrap())
                .ok()
                .as_ref()
                .is_some_and(names_twice);
            assert_eq!(twice, c["twice"].as_bool().unwrap(), "{}", c["name"]);
        }
    }
}
