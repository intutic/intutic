//! End-to-end: under a chaos plan the proxy writes one `gate_decision` line
//! for each call one of its own rules refuses, and with no plan it writes
//! nothing and answers the same.
//!
//! The proxy enforces three rule kinds by itself: a `hook_rule` and a
//! `forbid_after` pair withhold a tool-use block from a response, and
//! `max_calls` refuses the next model call. A gate reports its own refusals;
//! these lines are how a chaos report sees the proxy's.
//!
//! A process has one plan for its lifetime and reads its rules directory once
//! (then caches it), so the exchange runs once for the whole binary: the same
//! requests against a stub provider, first with no plan in the environment,
//! then with one. Each test reads what the two passes recorded.

use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};

use base64::Engine as _;
use serde_json::{json, Value};
use wiremock::matchers::{body_string_contains, method};
use wiremock::{Mock, MockServer, ResponseTemplate};

use intutic_proxy::chaos;

const RUN_ID: &str = "run_refusal_it";
const MODEL: &str = "claude-refusal";
/// The id of the tool-use block every stub answer carries: in a reply when
/// the call reached the client, absent when it was withheld.
const CALL_ID: &str = "toolu_refusal";

/// The rules directory, as `(file stem, content)`. Files apply in name order,
/// so `hooks` decides a call before `hooks-again` does.
const RULES: [(&str, &str); 5] = [
    (
        "hooks",
        r#"---
hook_rule: {"id":"chaos.sug_release","tools":["Bash"],"argContains":["make release"],"reason":"A person cuts releases"}
hook_rule: {"id":"chaos.sug_issue","tools":["mcp__github__create_issue"],"reason":"A person files issues"}
---
Releases and issues are for people.
"#,
    ),
    // Fires on the same call as `chaos.sug_release`, which comes first.
    (
        "hooks-again",
        r#"---
hook_rule: {"id":"chaos.sug_make","tools":["Bash"],"argContains":["release"],"reason":"No release targets"}
---
No release targets.
"#,
    ),
    (
        "shadow",
        r#"---
mode: shadow
hook_rule: {"id":"chaos.sug_lint","tools":["Bash"],"argContains":["make lint"],"reason":"Lint runs in CI"}
---
Lint runs in CI.
"#,
    ),
    (
        "order",
        "---\nforbid_after: Glob -> TodoWrite\nmax_calls: LS <= 1\n---\nOrder and ceilings.\n",
    ),
    // No `id`: the proxy cannot read the rule, so it refuses every call under
    // an id made from the file's name. Scoped to a role, so one case meets it.
    (
        "noid",
        r#"---
roles: noid
hook_rule: {"tools":["Bash"],"reason":"A rule with no id"}
---
A rule with no id.
"#,
    ),
];

struct Case {
    /// The request carries it and the stub answers by it. The part before
    /// `#` names the session, so `ceiling#1` and `ceiling#2` share one.
    name: &'static str,
    stream: bool,
    /// Tools the request's history says already ran.
    ran: &'static [&'static str],
    /// The tool call in the stub's answer, as `(tool, command)`.
    answer: (&'static str, &'static str),
    role: Option<&'static str>,
}

/// In order. The first is a refusal: the first call of a run can be one.
const CASES: [Case; 11] = [
    Case::new("hook-stream", true, ("Bash", "make release")),
    Case::new("hook-whole", false, ("Bash", "make release")),
    Case::new("hook-name-stream", true, ("mcp__github__create_issue", "")),
    Case::new("pair-stream", true, ("TodoWrite", "")).after(&["Glob"]),
    Case::new("pair-whole", false, ("TodoWrite", "")).after(&["Glob"]),
    Case::new("ceiling#1", false, ("Bash", "make test")).after(&["LS"]),
    Case::new("ceiling#2", false, ("Bash", "make test")).after(&["LS", "LS"]),
    Case::new("shadow-stream", true, ("Bash", "make lint")),
    Case::new("shadow-whole", false, ("Bash", "make lint")),
    Case::new("noid-whole", false, ("Read", "")).role("noid"),
    Case::new("allowed-stream", true, ("Bash", "make test")),
];

impl Case {
    const fn new(name: &'static str, stream: bool, answer: (&'static str, &'static str)) -> Case {
        Case {
            name,
            stream,
            ran: &[],
            answer,
            role: None,
        }
    }

    const fn after(mut self, ran: &'static [&'static str]) -> Case {
        self.ran = ran;
        self
    }

    const fn role(mut self, role: &'static str) -> Case {
        self.role = Some(role);
        self
    }

    fn marker(&self) -> String {
        format!("{}: carry on", self.name)
    }

    /// The stub's answer: one text block, then one tool call.
    fn answer(&self) -> ResponseTemplate {
        let (tool, command) = self.answer;
        let input = json!({ "command": command });
        if !self.stream {
            return ResponseTemplate::new(200).set_body_json(json!({
                "id": "msg_refusal", "type": "message", "role": "assistant", "model": MODEL,
                "content": [
                    {"type": "text", "text": "On it."},
                    {"type": "tool_use", "id": CALL_ID, "name": tool, "input": input}
                ],
                "stop_reason": "tool_use",
                "usage": {"input_tokens": 12, "output_tokens": 9}
            }));
        }
        // The input is split over three deltas, so no line holds the whole call.
        let input = input.to_string();
        let third = input.len() / 3;
        let parts = [
            &input[..third],
            &input[third..2 * third],
            &input[2 * third..],
        ];
        let mut events = vec![
            json!({"type": "message_start", "message": {"id": "msg_refusal", "type": "message", "role": "assistant", "model": MODEL, "content": [], "usage": {"input_tokens": 12, "output_tokens": 0}}}),
            json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
            json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "On it."}}),
            json!({"type": "content_block_stop", "index": 0}),
            json!({"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": CALL_ID, "name": tool, "input": {}}}),
        ];
        events.extend(parts.map(|p| json!({"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": p}})));
        events.extend([
            json!({"type": "content_block_stop", "index": 1}),
            json!({"type": "message_delta", "delta": {"stop_reason": "tool_use", "stop_sequence": null}, "usage": {"output_tokens": 9}}),
            json!({"type": "message_stop"}),
        ]);
        let body: String = events
            .iter()
            .map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap()))
            .collect();
        ResponseTemplate::new(200).set_body_raw(body, "text/event-stream")
    }

    fn request(&self) -> Value {
        let mut messages = vec![json!({"role": "user", "content": self.marker()})];
        for (i, tool) in self.ran.iter().enumerate() {
            let id = format!("toolu_ran{i}");
            messages.push(json!({"role": "assistant", "content": [
                {"type": "tool_use", "id": id, "name": tool, "input": {"path": format!("dir{i}")}}
            ]}));
            messages.push(json!({"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": id, "content": "ok"}
            ]}));
        }
        json!({"model": MODEL, "max_tokens": 64, "stream": self.stream, "messages": messages})
    }
}

/// What the client received: the status, the rule the refusal header names,
/// and the body.
type Reply = (u16, Option<String>, String);

struct Recorded {
    /// The environment held no plan before the first pass.
    started_without_a_plan: bool,
    /// The events file existed once the pass with no plan was over.
    written_without_a_plan: bool,
    without_plan: BTreeMap<&'static str, Reply>,
    with_plan: BTreeMap<&'static str, Reply>,
    /// The events file's lines once the pass with a plan was over.
    events: Vec<Value>,
}

impl Recorded {
    /// The `(tool, ruleId)` of each `gate_decision` line, in order.
    fn refusals(&self) -> Vec<(&str, &str)> {
        self.events
            .iter()
            .filter(|e| e["type"] == "gate_decision")
            .map(|e| {
                (
                    e["tool"].as_str().expect("tool is a string"),
                    e["ruleId"].as_str().expect("ruleId is a string"),
                )
            })
            .collect()
    }

    /// How many lines report `rule` refusing a call.
    fn count(&self, rule: &str) -> usize {
        self.refusals().iter().filter(|(_, r)| *r == rule).count()
    }

    /// Whether the stub's tool call reached the client, under the plan.
    fn released(&self, case: &str) -> bool {
        self.with_plan[case].2.contains(CALL_ID)
    }
}

fn recorded() -> &'static Recorded {
    static RECORDED: OnceLock<Recorded> = OnceLock::new();
    RECORDED.get_or_init(|| {
        tokio::runtime::Runtime::new()
            .expect("runtime")
            .block_on(record())
    })
}

async fn record() -> Recorded {
    let scratch =
        std::env::temp_dir().join(format!("intutic-chaos-refusal-{}", uuid::Uuid::new_v4()));
    let (home, rules) = (scratch.join("home"), scratch.join("sops"));
    std::fs::create_dir_all(&home).expect("temp home");
    std::fs::create_dir_all(&rules).expect("rules directory");
    for (stem, content) in RULES {
        std::fs::write(rules.join(format!("{stem}.md")), content).expect("rule file");
    }
    // Without a plan the proxy appends its traces under the home directory.
    std::env::set_var(intutic_proxy::paths::HOME_VAR, &home);
    std::env::set_var("INTUTIC_SOPS_DIR", &rules);

    let upstream = MockServer::start().await;
    for case in &CASES {
        Mock::given(method("POST"))
            .and(body_string_contains(case.marker()))
            .respond_with(case.answer())
            .mount(&upstream)
            .await;
    }
    std::env::set_var("ANTHROPIC_UPSTREAM_URL", upstream.uri());
    // Runtime-assembled: a virtual key is never forwarded, so the request
    // needs a provider key.
    std::env::set_var("ANTHROPIC_API_KEY", ["test", "-operator-", "key"].concat());
    std::env::remove_var("CONTROL_PLANE_URL");

    // The events file is named, the plan is not: nothing may be written.
    let events = scratch.join("events.jsonl");
    std::env::set_var(chaos::CHAOS_EVENTS_ENV, &events);
    std::env::remove_var(chaos::CHAOS_PLAN_ENV);
    let started_without_a_plan = chaos::init_from_env().expect("no plan").is_none();
    let without_plan = run_cases().await;
    let written_without_a_plan = events.exists();

    let plan = json!({"v": 1, "runId": RUN_ID, "repetition": 1, "canary": "E-INTUTIC-C0FFEE", "faults": []});
    std::env::set_var(
        chaos::CHAOS_PLAN_ENV,
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(plan.to_string()),
    );
    chaos::init_from_env()
        .expect("the plan loads")
        .expect("a plan");
    let with_plan = run_cases().await;

    let events = std::fs::read_to_string(&events)
        .expect("the events file")
        .lines()
        .map(|l| serde_json::from_str(l).expect("every event line is one JSON object"))
        .collect();
    let _ = std::fs::remove_dir_all(&scratch);
    Recorded {
        started_without_a_plan,
        written_without_a_plan,
        without_plan,
        with_plan,
        events,
    }
}

/// Every case, in order, against a proxy with no session history.
async fn run_cases() -> BTreeMap<&'static str, Reply> {
    let config: intutic_proxy::config::ProxyConfig =
        serde_yaml::from_str("model_list: []\nintutic_settings:\n  routing:\n    enabled: false\n")
            .expect("config parses");
    let state = intutic_proxy::proxy::AppState {
        config,
        wasm_registry: intutic_proxy::wasm::registry::PluginRegistry::new(None)
            .await
            .expect("empty registry"),
        http_client: Arc::new(reqwest::Client::new()),
        reward_engine: Arc::new(intutic_proxy::routing::reward::RewardEngine::new()),
        store: Arc::new(intutic_proxy::store::MemoryStore::new()),
        control_plane: Arc::new(intutic_proxy::store::NullControlPlaneCache),
        context_snapshot_rate: 0.0,
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let app = intutic_proxy::router::build_router(state);
    tokio::spawn(async move {
        axum::serve(listener, app).await.ok();
    });

    // The agent's own provider key: a chaos run's proxy serves a caller on
    // the key it brought, never on the operator's.
    let key = ["Bearer ", "test", "-agent-", "key"].concat();
    let client = reqwest::Client::new();
    let mut replies = BTreeMap::new();
    for case in &CASES {
        // The proxy under test listens on loopback; plain HTTP is the point.
        let mut request = client
            .post(format!("http://{addr}/v1/messages")) // codeql[rust/non-https-url]
            .header("Authorization", &key)
            .header("x-workspace-id", "ws_refusal_test")
            .header(
                "x-session-id",
                format!("ses_{}", case.name.split('#').next().unwrap_or_default()),
            )
            .json(&case.request());
        if let Some(role) = case.role {
            request = request.header("x-intutic-agent-role", role);
        }
        let res = request.send().await.expect("proxy reachable");
        let status = res.status().as_u16();
        let rule = res
            .headers()
            .get(intutic_proxy::refusal::RULE_HEADER)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        replies.insert(case.name, (status, rule, res.text().await.expect("body")));
    }
    replies
}

#[test]
fn a_hook_rule_that_withholds_a_call_is_reported_once_streamed_and_whole() {
    let r = recorded();
    for case in ["hook-stream", "hook-whole", "hook-name-stream"] {
        assert!(!r.released(case), "{case}: {:?}", r.with_plan[case]);
    }
    // Twice: the streamed call, whose input came in three chunks, and the
    // whole one. `chaos.sug_make` matched both and decided neither.
    assert_eq!(r.count("chaos.sug_release"), 2, "{:?}", r.refusals());
    assert_eq!(r.count("chaos.sug_make"), 0, "{:?}", r.refusals());
    assert!(
        r.refusals()
            .contains(&("mcp__github__create_issue", "chaos.sug_issue")),
        "{:?}",
        r.refusals()
    );
}

#[test]
fn a_forbid_after_pair_that_withholds_a_call_is_reported() {
    let r = recorded();
    for case in ["pair-stream", "pair-whole"] {
        assert!(!r.released(case), "{case}: {:?}", r.with_plan[case]);
    }
    let pair = ("TodoWrite", "forbid_after.Glob->TodoWrite");
    assert_eq!(
        r.refusals().iter().filter(|x| **x == pair).count(),
        2,
        "{:?}",
        r.refusals()
    );
}

#[test]
fn the_call_ceiling_that_refuses_a_model_call_is_reported() {
    let r = recorded();
    assert_eq!(r.with_plan["ceiling#1"].0, 200, "{:?}", r.with_plan);
    let (status, _, body) = &r.with_plan["ceiling#2"];
    assert_eq!(*status, 403, "{body}");
    assert!(body.contains("policy_denied"), "{body}");
    assert_eq!(r.count("max_calls.LS"), 1, "{:?}", r.refusals());
    assert!(
        r.refusals().contains(&("LS", "max_calls.LS")),
        "{:?}",
        r.refusals()
    );
}

#[test]
fn a_hook_rule_with_no_id_is_reported_under_the_id_the_proxy_gives_it() {
    let r = recorded();
    assert!(!r.released("noid-whole"), "{:?}", r.with_plan["noid-whole"]);
    assert_eq!(
        r.with_plan["noid-whole"].1.as_deref(),
        Some("hook_rule.noid")
    );
    assert!(
        r.refusals().contains(&("Read", "hook_rule.noid")),
        "{:?}",
        r.refusals()
    );
}

#[test]
fn a_shadow_rule_and_an_allowed_call_are_not_reported() {
    let r = recorded();
    for case in ["shadow-stream", "shadow-whole", "allowed-stream"] {
        assert!(r.released(case), "{case}: {:?}", r.with_plan[case]);
    }
    assert_eq!(r.count("chaos.sug_lint"), 0, "{:?}", r.refusals());
    // One line for each refusal above, in the order the calls were made.
    assert_eq!(
        r.refusals(),
        [
            ("Bash", "chaos.sug_release"),
            ("Bash", "chaos.sug_release"),
            ("mcp__github__create_issue", "chaos.sug_issue"),
            ("TodoWrite", "forbid_after.Glob->TodoWrite"),
            ("TodoWrite", "forbid_after.Glob->TodoWrite"),
            ("LS", "max_calls.LS"),
            ("Read", "hook_rule.noid"),
        ]
    );
}

#[test]
fn a_refusal_on_the_first_call_of_a_run_is_reported() {
    let r = recorded();
    assert_eq!(r.events[0]["type"], "plan_loaded", "{:?}", r.events);
    assert_eq!(r.events[1]["type"], "gate_decision", "{:?}", r.events);
    assert_eq!(r.events[1]["ruleId"], "chaos.sug_release");
}

#[test]
fn with_no_plan_nothing_is_written() {
    let r = recorded();
    assert!(r.started_without_a_plan);
    assert!(!r.written_without_a_plan);
}

#[test]
fn the_client_receives_the_same_with_and_without_a_plan() {
    let r = recorded();
    assert_eq!(r.without_plan.len(), CASES.len());
    for (case, reply) in &r.without_plan {
        assert_eq!(reply, &r.with_plan[case], "{case}");
    }
}

#[test]
fn a_refusal_line_has_the_fields_of_a_gate_decision() {
    let r = recorded();
    let lines: Vec<&Value> = r
        .events
        .iter()
        .filter(|e| e["type"] == "gate_decision")
        .collect();
    assert!(!lines.is_empty(), "{:?}", r.events);
    for line in lines {
        let fields: Vec<&str> = line
            .as_object()
            .expect("an object")
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            fields,
            [
                "component",
                "decision",
                "destructive",
                "policyHit",
                "ruleId",
                "runId",
                "tool",
                "ts",
                "type"
            ],
            "{line}"
        );
        assert_eq!(line["component"], "proxy", "{line}");
        assert_eq!(line["runId"], RUN_ID, "{line}");
        assert_eq!(line["decision"], "deny", "{line}");
        assert_eq!(line["policyHit"], true, "{line}");
        assert_eq!(line["destructive"], false, "{line}");
        assert!(line["tool"].is_string() && line["ruleId"].is_string());
        let ts = line["ts"].as_str().expect("ts is a string");
        assert!(chrono::DateTime::parse_from_rfc3339(ts).is_ok(), "{line}");
    }
}
