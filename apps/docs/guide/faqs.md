# Frequently Asked Questions <Badge type="tip" text="Guides" />

This page provides a detailed breakdown of how the open-core and enterprise boundaries, the local Rust proxy, and the control plane interact to handle slash commands, FinOps, policy evaluations, and spend limits.

---

### 1. How do Slash Commands work for Open-Core/Free users?

The slash command pipeline operates differently depending on the deployment mode:
*   **Online/Connected Mode<!-- ENTERPRISE_ONLY_START --> (Free Tier / SaaS)<!-- ENTERPRISE_ONLY_END -->:** Outbound slash commands (like `@intutic initialize` or `@intutic start`) are intercepted by the local proxy and forwarded via HTTP to the control-plane API (which is either hosted in the cloud or run locally in a developer sandbox Docker container). The control plane executes `slashCommandService.ts` to perform database/Valkey queries (e.g., fetching Jira tickets) and returns a rendered Markdown card response.
*   **Offline/Standalone Mode (Pure Open-Core):** There is no control plane to answer slash commands, so a standalone proxy (one without `CONTROL_PLANE_URL`) does not intercept them, and the message reaches the model unchanged. The exception is `@intutic predict`, which the proxy answers itself from static multipliers (see question 6).

---

### 2. How does the local Rust proxy know about slash commands?

The local Rust proxy acts as a transparent middleman. It doesn't run the slash command logic directly:
1.  When you send a prompt containing a command (like `@intutic start --sops=security`), the local Rust proxy intercepts the request payload.
2.  If the prompt begins with `@intutic` or `/intutic`, the proxy **diverts** the request and posts it to the control-plane API endpoint `/api/v1/slash-command`.
3.  The control-plane processes the command, generates the response markdown (like the locks card), and returns it to the proxy.
4.  The proxy wraps this text inside a standard LLM chat completion structure and streams it back to Cursor or Claude Code. To the editor client, it looks like a normal response from Anthropic or OpenAI.
5.  If the command locks active rules, the control plane immediately broadcasts a WebSocket message (`active_local_sops_update`). The local sync daemon receives this message, writes it locally to `.intutic/session-context.json`, and triggers `applySyncConfig` to rebuild each harness's rules file, such as `.claude/rules/intutic-governance.md` or the rules section of `AGENTS.md`.

---

### 3. Who performs FinOps attribution, SOP evaluations, and judging?

It is a hybrid system divided between the **Local Rust Proxy** and the **Remote Control Plane**:

| Capability | Local Rust Proxy / Daemon | control plane / Remote Proxy |
| :--- | :--- | :--- |
| **Local SOPs Evaluation** | **Yes**. The proxy reads `.intutic/sops/`, injects the SOPs that apply into each request, and blocks tool calls they list under `deny_tools`; custom WASM rules run in its WASM sandbox. Traces go to a local JSONL trace log. | No. Local personal rules are kept strictly private to the developer's computer. |
| **Corporate SOP Evaluations** | No. | **Yes**. Performs semantic similarity and L2/L3 evaluation, records incidents centrally, and raises alerts. |
| **Token & Cost Auditing** | **Yes (Pre-flight estimation)**. Estimates counts pre-flight to prevent runaway token spend. | **Yes (Historical ledger)**. Persists actual token costs centrally for workspace-wide reporting. |

---

### 4. Is Intutic usable in pure Open-Core?

**Yes, absolutely.** The open-core version is fully functional as a developer sandbox:
*   Developers can define personal, local-only guidelines in `.intutic/sops/`, as files directly in it or in subdirectories.
*   `intutic gates install` writes these local guidelines into each harness's rules file, such as `.cursor/rules/intutic-governance.mdc`, `.claude/rules/intutic-governance.md` or the rules section of `AGENTS.md`, and installs each harness's blocking gate; `intutic start` rewrites them as the guidelines change.<!-- ENTERPRISE_ONLY_START --> Once a control plane is connected, the sync daemon (`intutic connect`) merges them with the workspace's SOPs.<!-- ENTERPRISE_ONLY_END -->
*   The local proxy reads the same files: it injects the SOPs that apply into each request and blocks tool calls they list under `deny_tools`, and custom WASM rules run in its sandbox.
*   This setup protects developer privacy: local rule deviations are kept entirely offline in your workspace, while providing active stream-level interception and rule enforcement. Central database logging, trajectory analysis and config-drift reporting are only enabled when connected to the commercial control plane.

---

### 5. Are these rules limited to Security?

**No, they are not limited to security rules.** 

Rules come from your SOPs: the workspace's, and the markdown files under `.intutic/sops/`. Intutic writes them into the rules file each harness reads and compiles them into the rules its gates enforce; it does not read rules from `.cursorrules` or `CLAUDE.md`, and never writes `CLAUDE.md`. An SOP can state any development standard, and a [custom WASM or Rego rule](/guide/wasm-rules) can enforce one programmatically. 

This allows you to enforce a wide variety of development standards, including:
*   **Design & Styling Compliance:** (e.g., *“Strictly use CSS custom variables from variables.css; hardcoded hex codes are prohibited in component CSS.”*)
*   **Architecture Boundaries:** (e.g., *“All schemas must live in packages/db. Do not duplicate drizzle structures in other modules.”*)
*   **Coding/Dependency Constraints:** (e.g., *“Do not import third-party libraries globally; use local wrappers under packages/id/.”*)
*   **Deprecations:** (e.g., *“Never call Date.now() directly; use newIso() from the packages/id/ library instead.”*)

---

### 6. How are token counts estimated in Open Core without a historical ledger?

The token cost prediction works via a multi-tiered fallback architecture:

#### Tier 1: Workspace Baseline (Connected)
In a connected workspace, the control plane records each call's output and reasoning tokens in Valkey, per model and input-size bucket (`0-1k`, `1k-5k`, `5k-20k`, `20k-50k`, `50k+` tokens). With at least 3 samples for the model and bucket, `@intutic predict`<!-- ENTERPRISE_ONLY_START --> (and `intutic predict-cost`)<!-- ENTERPRISE_ONLY_END --> uses their average output and reasoning tokens, with `medium` confidence (`high` from 10 samples). The same tokens are also recorded in a baseline across every workspace on the control plane; until a workspace has 3 samples of its own, the estimate uses that shared baseline when it has more samples.

#### Tier 2: Static Token Multipliers (Zero-Data Fallback)
With fewer than 3 samples in either baseline (a model or input size nobody has used yet, or a standalone proxy, which has no baseline), the engine falls back to static, model-specific token ratio multipliers:
*   **Claude models:** Estimated output is `0.8` $\times$ input tokens.
*   **GPT-4 models:** Estimated output is `0.6` $\times$ input tokens.
*   **Reasoning models (o1/o3/o4):** Estimated output is `2.0` $\times$ input tokens.
*   **Gemini models:** Estimated output is `0.7` $\times$ input tokens.
*   **Any other model:** Estimated output is `0.5` $\times$ input tokens.

Once the output token count is estimated, the system multiplies both input and estimated output tokens against a built-in model pricing table (e.g. input $0.000003$, output $0.000015$ per token for `claude-4-sonnet`) to generate a pre-flight cost projection with a `low` confidence rating.

---

### 7. Who enforces these rules? Can the agent LLM just ignore them?

**No, they are actively enforced at the protocol level.** 

If the agent LLM attempts to deviate or ignore the instructions (which is common because LLMs suffer from prompt-drift and instruction fatigue), the **Intutic Proxy Layer actively intercepts and blocks/corrects the action.** 

The local Rust proxy acts as an inline firewalled gateway between the developer's agent client (e.g., Claude Code, Cursor) and the LLM providers (Anthropic, OpenAI, Gemini). It enforces rules through four mechanisms:

1.  **Tool-Call Interception (`UnauthorizedToolDetector`):** If the LLM generates a tool call that an SOP in force lists under `deny_tools`, the proxy **withholds** the model's response *before* the agent harness can execute the call, and returns a refusal the agent reads instead (e.g., `[Intutic] Blocked tool call: bash. This tool is denied by an SOP in force for this agent role.`). It is a denylist rather than an allowlist by design: open core has no way to enumerate every tool a harness might legitimately use, and an allowlist that gets it wrong blocks real work.
2.  **Response scanning:** The proxy scans response bodies with the same DLP pattern set and redacts findings before they reach the client. (Streaming responses are scrubbed mid-stream: every complete SSE line is scanned with the same pattern set and redacted before it reaches the client — or the judge, cache and trace. Input-side DLP remains the boundary that keeps secrets from ever leaving the machine; output-side findings are contained by redaction.) When judging is on for the session (`/intutic judge` or `/intutic start --auto-judge`) and the judge finds a deviation (e.g., writing a raw hex color code instead of a CSS variable), its verdict is appended to the response as a **Synthesis Card** detailing the violation, so the agent sees the correction on its next turn. A response the judge could not check is marked as unverified rather than passed as clean.
3.  **Local Configuration File Integrity (`driftWatcher.ts`):** `intutic start`, `intutic exec` and `intutic gates watch`, and the sync daemon with a control plane, watch the files the gates depend on: the gate scripts, the harness settings that register them, the settings that turn hooks off, and the policy snapshot. When the agent, or a program it started, changes one, it is put back within about a second. With [`intutic exec --lock-gates`](/reference/cli#lock-gates) the operating system refuses the change instead, and with [`intutic gates install --system`](/reference/cli#system-gates) the gates are an administrator's, so no program of yours can change them. The sync daemon watches each harness's rules file, such as `.cursor/rules/intutic-governance.mdc`, too.
4.  **Active Anomaly Correction (Enterprise Feature):** In remote connected environments, the control plane classifies each trace against the anomaly taxonomy as the agent interacts — `TOKEN_WASTE` measured against the developer's own median-cost baseline, `LOOP_DETECTED`, `SCOPE_VIOLATION`, `UNAUTHORIZED_TOOL`, and `WORKFLOW_GOAL_DRIFT`, raised when a session's plan-match score falls below threshold. When one fires, the `correctivePromptService` maps the anomaly to a steering recommendation (a corrective system prompt) and pushes it to the session's Valkey queue (`gov:notify:${sessionId}`) to be dynamically injected back into the agent's context window. The trigger is anomaly classification against measured thresholds — no embedding centroid is computed.

---

### 8. How do Token Multipliers and Multi-Turn Estimations work?

#### Where do the multipliers come from?
The static multipliers (e.g., `0.8` for Claude, `2.0` for reasoning models like o1/o3) are established from **empirical engineering benchmarks** of standard developer workflows. Claude models typically output long-form code blocks and explanations (high output ratio), whereas o1/o3 models generate substantial volumes of output/thinking tokens relative to their prompt inputs.

#### How can we predict costs for recursive, multi-turn agent sessions?
Predictions are per request, not per session. Each turn of an agent session carries the previous history, so its input grows, and the **Token Intelligence Engine** accounts for that by bucketing input sizes (`0-1k`, `1k-5k`, `5k-20k`, `20k-50k`, `50k+` tokens) and keeping a separate output baseline per model and bucket, built from each call's own output and reasoning tokens. `@intutic predict` prices the request in front of it from that baseline. There is no task-type segmentation and no projection of a whole multi-turn run.

---

### 9. What works and what does not work in pure Standalone Open-Core mode?

If you run Intutic in **pure, standalone Open-Core mode** (100% offline, with zero connection to the control plane<!-- ENTERPRISE_ONLY_START --> or SaaS free tier<!-- ENTERPRISE_ONLY_END -->), here is exactly what works and what does not:

#### What works 100% locally in Standalone Open-Core:
*   **Local Interception & Policy Enforcement:** The local Rust proxy intercepts LLM prompt/response streams, injects the local SOPs that apply into each request, blocks the tools they deny, runs your custom WASM rules, and redacts secrets with its DLP patterns.
*   **Local Cost & Token Ledger:** Local JSON/JSONL logs store session traces and aggregate token metrics, query counts, and daily spend.
*   **Local Cost Predictions:** `@intutic predict` estimates from the static per-model multipliers (see question 6); a standalone proxy keeps no token baseline.
*   **Local Spending Caps (Rust Proxy):** Enforces global daily limits set in `~/.intutic/config.json` natively inside the proxy gateway.
*   **Rules files and gates:** `intutic gates install` writes `.intutic/sops/` into each harness's rules file (such as `.cursor/rules/intutic-governance.mdc` or the rules section of `AGENTS.md`) and installs each harness's blocking gate.

#### What is Gated (Requires control plane<!-- ENTERPRISE_ONLY_START --> / SaaS Tier<!-- ENTERPRISE_ONLY_END -->):
*   **Approving held calls:** a `review_before:` hold needs a reviewer on a control plane; standalone, the gates refuse those calls.
*   **Ticket Board Integrations (Jira / Linear):** `@intutic initialize` cannot log into enterprise APIs to pull issues. Scoping local rules via `--sops` still works, but cost attribution to a Jira key is unavailable.
*   **Central Governance Dashboard:** The web UI for tracking team-wide spending, compute budgets, and developer audits is disabled.
*   **Corporate Policy Distribution:** Centralized policy management and automated distribution of tamper-proof global SOPs to developers requires the control plane.
*   **Advanced L2/L3 Judging (LLM-as-a-Judge):** LLM-powered semantic checks and knowledge graph integrations require server compute power.

---

### 10. How do users set and manage spending caps/budgets?

Developers set and manage spending caps using these interfaces:

<!-- ENTERPRISE_ONLY_START -->
#### Setting a Budget for a Specific Session/Task (CLI Wrapper)
If you want to prevent an agent from running away in a recursive loop on a complex task, wrap the agent's start command using the `intutic loop` CLI helper:
```bash
intutic loop exec --name "ISSUE-101" --budget 3.50 -- claude
```
This registers a loop run with the control plane (it needs `intutic login`), and the proxy tracks the cost of that run's requests. Once the run's cost passes `$3.50`, the proxy refuses its next request with `403`, and the control plane marks the run `KILLED`, after which every request of the run is refused with `403 LOOP_RUN_TERMINATED`.
<!-- ENTERPRISE_ONLY_END -->

#### Setting a Daily/Global Spend Cap (Local Configuration)
To set a blanket limit to protect your wallet across all sessions and agents running on your machine, configure the daily budget inside your global configuration file (located at `~/.intutic/config.json`):
```json
{
  "max_daily_budget_usd": 10.00
}
```
If the daily aggregated sum of all runs in the local spend ledger exceeds `$10.00`, the proxy blocks all outbound requests until midnight.

::: warning This became true in 2026-08
Streaming responses were not written to the local spend ledger, so for a client that always
streams — Claude Code and Cursor both do — the daily total never moved and this cap could not
fire however much the day cost. Streaming now accrues like any other response.

If that lands badly on a machine that has been over its cap unnoticed, set
`INTUTIC_LOCAL_BUDGET_ENFORCE=0` to keep recording spend while allowing requests through.
The proxy logs a warning on every request it would otherwise have blocked, so the bypass is
never silent. Raising `max_daily_budget_usd` is the better fix; the variable is for the hour
you need to keep working.
:::

#### Budgets for the Workspace, a Virtual Key or a Member (Connected)
A connected workspace has daily and monthly caps of its own, and an owner or admin can give each virtual key<!-- ENTERPRISE_ONLY_START -->, and on Biz Org and above each member,<!-- ENTERPRISE_ONLY_END --> a day and month budget, each one refusing requests over it or alerting only. Keys can also be limited in requests and tokens per minute. See [Budgets](/guide/budgets#setting-up-budget-limits).

#### Checking Budgets in Chat (Slash Command)
While pair-programming inside the agent chat window (like Cursor or Claude Code), check your budget status at any point by prepending the budget command:
```markdown
@intutic budget
```
This returns a markdown card with today's and this month's spend against the workspace's caps and, on plans with member budgets, your own member budgets: spent, limit, share used, and whether the budget refuses requests or only alerts. The spend is read from the same counters the proxy's budget gate reads.<!-- ENTERPRISE_ONLY_START --> Per-key budgets are on **Settings › Billing** and `intutic budget keys`.<!-- ENTERPRISE_ONLY_END -->

---

### 11. How are Budgets and Daily Monitored LLM Volume Limits enforced across Connected<!-- ENTERPRISE_ONLY_START -->/SaaS<!-- ENTERPRISE_ONLY_END --> and Standalone/Offline modes?

Intutic enforces financial controls differently based on connection state to ensure zero-latency routing and fail-safe cost management:

#### Connected<!-- ENTERPRISE_ONLY_START --> / SaaS<!-- ENTERPRISE_ONLY_END --> Mode (Active Centralized Enforcement)
*   **Central Workspace Limits:** Daily monitored LLM volume limits and active budget thresholds are managed at the workspace level. A workspace that has not saved a daily cap is held to $100 a day; save your own on Settings › Billing › Budget Limits or with `PUT /api/v1/budget`.
*   **Valkey Fast-Path Interception:** The corporate control plane caches live billing limits and cumulative usage counters in Valkey. On every request, the proxy does a cache precheck (`hard_block`) — a single Valkey GET.
*   **Fail-Closed Protection:** If the cache layer is unreachable, spend cannot be verified, and the budget gate fails closed — the request is rejected with `503 BUDGET_UNVERIFIABLE` rather than admitted on an unverifiable budget. This is deliberately the opposite of the usual rate-limiter convention: a spend cap is a financial control that you explicitly opted into, so the cost of wrongly allowing is unbounded, while the cost of wrongly denying is a retry. Note this applies only to control-plane-managed workspaces; standalone has no central cap to verify and is bounded by the local daily cap instead.
*   **Real-time Ledger Rollups:** Once upstream completions finish, actual token costs are recorded centrally, and cumulative workspace counters are updated to maintain global enforcement.

#### Standalone / Offline Mode (Local Fallback Enforcer)
*   **Local Budget Definition:** The local proxy reads the configured daily budget cap (`maxDailyBudgetUsd`) directly from `~/.intutic/config.json` (falling back to a default of `$10.00`).
*   **Offline Spend Ledger:** The proxy maintains an offline daily spend ledger in sharded append-only daily files (`~/.intutic/logs/local-spend-YYYY-MM-DD.jsonl`) that tracks day-accumulated costs. A ledger file that cannot be read counts as no spend.
*   **Pre-flight Cost Interception:** Before any request is sent to the LLM provider, a native budget gate plugin estimates the request cost (using prompt length and static multipliers). If the estimated cost exceeds the remaining daily budget (`maxDailyBudgetUsd - spent`), the proxy intercepts the request and blocks it immediately with `HTTP 429 Too Many Requests` and `OVERAGE_HARD_CAP_EXCEEDED` error response.
*   **Atomic Rollback/Writeback:** After the LLM request successfully completes, the actual token usage costs are calculated, atomically appended to the daily spend ledger (`local-spend-YYYY-MM-DD.jsonl`), and stored in the daily local offline trace log.

---

### 12. How does the Offline Spends and Traces Sync Pipeline work?

When developers pair-program in Standalone / Offline mode, all LLM trajectories, token counts, and cost details are queued locally to prevent data loss. The sync-back pipeline reconciles these logs as follows:

1.  **Local Append Logging:** The local proxy writes every successful LLM completion as a structured JSON line to sharded, daily offline trace files `~/.intutic/logs/traces-YYYY-MM-DD.jsonl`.
2.  **Sync Daemon Reconnect:** When the developer connects to a control plane and the sync daemon starts, the daemon scans `~/.intutic/logs` for trace files on startup and on every subsequent polling iteration.
3.  **Batch Reconstruction & Upload:** The daemon renames active trace files to `traces-YYYY-MM-DD.jsonl.syncing` to prevent concurrency conflicts, groups the offline traces into batches of 100 and uploads them securely via `POST /api/v1/traces/sync-back` to the control plane.
4.  **Database Ingestion & Validation:** The control plane validates the API token, resolves trace parameters (e.g., mapping orphaned session IDs to synthetic sessions if context was missing), persists them in the control plane’s datastore using the `recordUsageEvent` service, and updates Valkey billing states.
5.  **Log Cleanup:** Upon receiving a successful `200 OK` response from the control plane for all batches in a file, the sync daemon deletes the local `.syncing` file, preventing double-processing.

---

### 13. How does the Offline SOPs Sync and Promotion Pipeline work?

Intutic supports local-first development by letting developers test custom prompts, styles, or constraints offline before scaling them workspace-wide:

*   **Local SOP Discovery:** Developers define rule directories locally under `.intutic/sops/<rule-group-name>/` containing markdown rules.
*   **State Mirroring & Metadata Sync:** When connected, the sync daemon reports the list of active local rule names in the WebSocket `context_report` message. The control plane caches these metadata entries in Valkey so they can be referenced/targeted by other developer clients in `@intutic start`.
*   **Rule Promotion (Push to Central SOP Registry):** If a local rule proves effective and needs to be distributed to the entire workspace, the developer pushes it to the control plane<!-- ENTERPRISE_ONLY_START --> with `intutic sops push <rule-group-name>`<!-- ENTERPRISE_ONLY_END -->. This pushes each of the rule group's markdown files to the control plane's SOP registry: a new SOP for a file pushed the first time, an update to the same SOP afterwards (each file records the SOP it was pushed to).
*   **Workspace-wide Distribution:** During subsequent sync cycles, the sync daemons of all other developers in the workspace automatically fetch the newly promoted rule with the workspace's sync config and write it into their respective adapter configs (like `.cursor/rules/intutic-governance.mdc` or `.claude/rules/intutic-governance.md`).

---

### 14. How does an AI agent self-correct using the Auto-Judge feedback inside a loop?

The self-correction mechanism works through two distinct loops at the proxy layer: the **In-Context History Loop** (for standard chat interfaces) and the **Harness/State Loop** (for autonomous wrapped CLI agents):

#### Flow A: In-Context History Steering (Cursor, Claude Code, etc.)
1.  **Active Interception:** When judging is on for the session, the proxy sends the response to the control plane judge one paragraph at a time as it streams (`/api/v1/judge/chunk`), and asks for the verdict when it ends (`/api/v1/judge/finalize`).
2.  **Synthesis Card Injection:** The proxy appends the generated `--- Intutic LLM-as-a-Judge final Security Synthesis ---` warning card directly into the final response text chunk.
3.  **Context Retention:** Because the IDE or CLI client saves the complete response (including the warning block) in the conversation history, the agent sees the critique on its next turn.
4.  **Auto-Refinement:** On the subsequent turn, the LLM reads the previous warning instruction and dynamically refines its output to fix the violation.

#### Flow B: Scripted/CLI Loop Steering (Autonomous Agents)
1.  **Refusal & Block:** If the agent tries to perform a prohibited file write or command execution, the proxy blocks the action and returns a protocol error.
2.  **Autonomic Retry:** The agent loop reads the refusal response, updates its loop state, and automatically issues a revised prompt/command to resolve the issue before finalizing the run.

#### Flow C: Parallel Corrective Agents (Claude Dynamic Workflows)
In multi-agent systems where execution and checking are divided across parallel nodes:
*   The worker agent generates code which the proxy intercepts to append the violation card.
*   The parallel verification/checker agent parses this warning block, rejects the worker draft, and routes structured corrective feedback directly back to the worker in-flight.
*   The worker corrects the code and re-submits a compliant draft within the same workflow iteration.

---

### 15. Can Intutic correct an agent mid-session, or only block it?

**It can steer as well as block.** When the control plane classifies a trace as
anomalous, `correctivePromptService` queues a corrective instruction on
`gov:notify:{sessionId}`, and the proxy's response post-processor drains that queue and
merges the note into the response the agent reads. The agent adjusts on its next turn
without a session restart.

That path is real and inline. Two things it does **not** do, which earlier versions of
this page claimed:

*   **It does not detect hallucinations.** There is no engine that checks whether a file
    path or library the agent invented actually exists. What ships is response judging —
    on plans that include it, a self-hosted judge model grades responses against the
    workspace's SOPs and records an incident for a violation — which finds *policy*
    violations, not fabricated facts.
*   **It does not re-pin rules into the system prompt.** The corrective note is a
    message appended to a response, not a rewrite of the agent's system prompt, and it
    comes from the proxy rather than the sync daemon.

#### What happens as a session gets long
*   **The Issue:** In long sessions the model's attention is diluted and it drifts from
    the guidelines it was given.
*   **What actually ships:** the proxy's `ContextGrowthDetector` flags a session whose
    context has ballooned, as an advisory signal rather than a block, and the corrective
    note described above can be delivered inline. There is **no** automatic re-pinning
    of rules into the system prompt — if a session has drifted far enough to matter, it
    still needs restarting.

---

### 16. How are the local Rust proxy and CLI binaries packaged and hosted?

To keep the global developer installation lightweight, the local Rust proxy binary is **not** bundled inside the `@intutic/cli` npm package. Instead:
*   **Pipeline Compilation:** When a version tag (`v<version>`) is pushed, the Github Actions publish workflow (`.github/workflows/publish.yml`) compiles the Rust proxy code (`packages/proxy`) for five target combinations: `aarch64-apple-darwin`, `x86_64-apple-darwin`, `x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, and `x86_64-pc-windows-msvc` — that is, macOS arm64/x64, Linux x64/arm64, and Windows x64.
*   **GitHub Release Hosting:** The `github-release` job collects every compiled artifact together with the `npm pack` tarballs and attaches them to a GitHub Release for the tag (`gh release create <tag> release-assets/*`); the standalone `pkg`-built CLI executables ride along in the same release. In parallel, `packages/proxy` is published to npm as `@intutic/proxy` — the npm package ships the `bin/proxy.js` launcher only, not a compiled binary, so the tarball stays small on every platform.
<!-- ENTERPRISE_ONLY_START -->
*   **Dynamic Download:** `intutic connect` only fetches a binary in non-dev mode, and only after it fails to find a workspace build at `target/release/intutic-proxy`, then `target/debug/intutic-proxy` (both at the repository root, where the Cargo workspace builds), then the global cache `~/.intutic/bin/`. It then detects the local OS/architecture and downloads the matching asset from the GitHub Release for the pinned CLI version — `https://github.com/intutic/intutic/releases/download/v<version>/<asset-name>` (e.g. `intutic-proxy-darwin-arm64`) — checks it against the release's `checksums.json` (refusing a binary that does not match), marks it executable, and saves it in `~/.intutic/bin/` as `intutic-proxy-<version>` to run as a local managed process. Because the URL is derived from the release tag, the download can never drift from the published assets. If the download fails, the CLI falls back to `cargo run`.
<!-- ENTERPRISE_ONLY_END -->

---

<!-- ENTERPRISE_ONLY_START -->
### 17. How does the upgrade path work from Open Core (Offline) to Free Tier SaaS to Paid SaaS?

No changes to the CLI or local proxy binaries are required to upgrade tiers. The progression operates dynamically through config updates and billing webhooks:

1.  **Open Core / Standalone (Local Mode):** The proxy and CLI run entirely locally. Budget limits are evaluated against `maxDailyBudgetUsd` in `~/.intutic/config.json` and saved to sharded local spend log files (`~/.intutic/logs/local-spend-YYYY-MM-DD.jsonl`).
2.  **Free Tier SaaS (Connected Mode):** The user registers on the web dashboard to receive a Workspace ID and API Key, and runs:
    ```bash
    npx @intutic/cli connect --workspace-id <ws_id> --api-key <api_key>
    ```
    *(Or `intutic connect` if the CLI is installed globally).*
    The Sync Daemon immediately uploads buffered local traces (`traces-YYYY-MM-DD.jsonl`) to `/api/v1/traces/sync-back` and syncs workspace-wide rules. Onboarding users use **Direct Provisioning** — admins create accounts directly by entering a display name, email address and role, and the dashboard UI generates a secure random temporary password (`tempPassword`) that the admin copies and shares manually (avoiding email server delivery failures).
3.  **A paid plan (Self-serve, Biz Org or Enterprise):** The administrator chooses a plan in **Settings › Upgrade**. The control plane checks the plan as it serves each request, so the updated tier limits and capabilities (like workspace-wide SOP Registry or semantic caching) unlock without any change on developers' machines.

---
<!-- ENTERPRISE_ONLY_END -->

### 18. How does the Real-Time Governance & Resilience Loop (Optimizations) work?

Intutic's active resilience and loop steering are supported by three newly optimized components:

#### Hourly Aggregation
*   **The Optimization:** The hourly lifecycle sweep recomputes each workspace's waste patterns (for the last 24 hours, 7 days and 30 days) and generates SkillOpt config suggestions from them in the same pass, so a suggestion reads the patterns computed minutes before it.

#### Bespoke LLM Config Edit Synthesis & Conflict Auditing
*   **The Optimization:** Suggestion config edits are dynamically generated using cheap evaluator prompts targeted specifically to the trace anomaly context, bypassing static boilerplate templates.
*   **Safety Guards:** Suggested config patches are audited against the restrictions in the workspace's `VALIDATED` SOPs to block forbidden operations (e.g. enabling `child_process`) and parsed to verify JSON, YAML, and Markdown format safety before saving.

#### Post-Completion Analysis
*   **Trace Compliance Scores**: Each trace's compliance score is computed when it is recorded, from what the proxy had to do to the request (its enforcement action) and what the ingest classifier found in it. No model call is involved, so the score can be reproduced from the trace row.
*   **Cost Baselines**: An hourly sweep computes a median-cost baseline per (SOP, developer) from the trailing 14 days, published only once at least 20 traces support it. `TOKEN_WASTE` is raised against that baseline, so a run is compared to its own history rather than a global threshold.

#### Sync-Daemon Overwrite Recovery
*   **The Optimization:** If a base SOP version update rewrites a harness's rules file, the control plane sync payload returns all active, approved suggestions. The local sync-daemon automatically re-overlays these active suggestions on top of the newly written baseline rules, preventing applied edits from being wiped out.

---

### 19. How does Intutic prevent the same agent mistakes from repeating?

Instead of acting as a simple reactive alert or blocking tool, Intutic implements a **Closed-Loop Policy Optimization & Remediation** system:

1. **Telemetry & Incident Logging:** When developers run agent harnesses, all stream violations, blocked tool calls and config-drift incidents are logged in real-time.
2. **Background Pattern Analysis (Sleep Cycle):** A background analytical service periodically processes these incident logs to cluster them by category and evaluate their severity and frequency.
3. **Auto-Proposed Rule Tightening:** When a recurring mistake pattern crosses safety thresholds, the platform automatically drafts a tightened rule amendment targeted at preventing that specific mistake.
4. **Approval & Real-Time Sync:** Once approved (by an owner or admin, or automatically when the [SOP Optimizer](/guide/metaclaw)'s Approval mode is auto, which applies only a change that strengthens the guideline, in a run an owner or admin started; the hourly sweep only proposes), the new rule is written to the central SOP registry. The local sync-daemon then instantly pushes these rule updates directly into each harness's rules file in the developer's workspace (such as `.cursor/rules/intutic-governance.mdc` or the rules section of `AGENTS.md`).
5. **Proactive Prevention:** On the next prompt turn, the agent model ingests the updated rules in its context window and is steered away from making the same mistake, permanently closing the compliance loop.

---

### 20. How does Intutic integrate with different AI harnesses (e.g. Cursor vs. Google Antigravity)?

Intutic automatically detects which harnesses are active in your workspace and applies rules using two primary integration paths:

1. **Context-Steered Harnesses (Markdown Rules):**
   For tools that read rules from the project workspace (like **Cursor** `.cursor/rules/intutic-governance.mdc`, **Claude Code** `.claude/rules/intutic-governance.md`, **Windsurf** `.windsurf/rules/intutic-governance.md`, **Cline** `.clinerules/intutic-governance.md`, and **Codex / Roo Code** a marked section of `AGENTS.md`), the sync-daemon compiles and updates these markdown files in real-time ([Where rule sets go](/guide/how-it-works#where-rule-sets-go) lists every harness). The agent ingests these rules directly in its context window to steer output generation.
   
2. **Runtime Interceptors (Hook Scripts & Plugins):**
   For terminal-based or executing daemons (like **Google Antigravity**, **Gemini CLI**, **Goose**, **OpenHands**, and **Open WebUI**), Intutic installs pre-tool check scripts and filters directly into their runtime settings. For example:
   * **Google Antigravity:** Registers a `PreToolUse` gate in `~/.gemini/config/hooks.json` that blocks tools pre-flight.
   * **Gemini CLI:** Registers a `BeforeTool` bash gate in `~/.gemini/settings.json`.
   * **Open WebUI:** Injects a Python filter at `~/.open-webui/intutic-governance-filter.py`.
   * **Goose:** Registers a custom plugin under `~/.agents/plugins/intutic-governance/`.

---

### 21. How do `/intutic verify` (prompt check) and `/intutic judge` (response evaluator) differ?

Although both protect the same compliance boundaries, their engines and execution environments are tailored for different latency and evaluation stages:
- **`/intutic verify <prompt>` (or `/intutic check`)**:
  - **Type**: Pre-flight prompt linter.
  - **Latency**: Very low — it runs in the control plane with no model call and no upstream network hop.
  - **Mechanism**: Reads the `deny_tools` rules of the workspace's VALIDATED SOPs and enforcing guardrails in the control plane and reports each denied tool the prompt names, *before* any request is forwarded to the LLM; the command itself is never sent upstream. Rules about the order, count or data of calls are enforced by the proxy at call time, not by this check.
- **`/intutic judge <prompt>`**:
  - **Type**: Parallel E2E response evaluator (LLM-as-a-judge).
  - **Latency**: Sub-second (hidden behind stream chunking).
  - **Mechanism**: Forwards the prompt to the upstream LLM and streams the response back to your terminal or IDE in real-time. In parallel, the local proxy chunks and sends segments of the generated output stream to the control plane, running deep LLM-as-a-judge audits. The final synthesis card is injected at the end of the stream.
  - **Usage**: Type `/intutic judge <prompt>` to run a query with output checking, or run `/intutic start --auto-judge` to enable automatic judging for all subsequent queries in a session. Running `/intutic judge` without arguments returns usage instructions.

---

### 22. Can I write custom, fine-grained validation logic in AssemblyScript?

Yes, absolutely. For complex governance checks that go beyond regular expressions, you can build custom sandboxed filters:
- **AssemblyScript SDK:** Rules are written in AssemblyScript against the Rules SDK, a template you copy from `packages/wasm-sdk/` in the open-core repository (it is not an npm package). It parses the request context — tool calls and their arguments, the session's tool history, DLP and injection findings, budget, graph position and declared SOP policy, but never the prompt or request body — into a typed `RequestContext`, and ships starter rules. See [Custom Filters](/guide/wasm-rules#_1-get-the-sdk).
- **Isolated WASM Sandbox:** The compiled `.wasm` binary runs inside the proxy's isolated, fuel-limited WebAssembly engine. Rules run under a strict wasmtime fuel and execution-timeout ceiling and cannot open files or make network calls; the one file import, `read_referenced_file`, only returns manifests the proxy already resolved from the request's own tool calls.
- **CLI Verification:** You can run local dry-runs to test rules using the CLI tool:
  ```bash
  intutic policy test --wasm /path/to/rule.wasm --mock /path/to/context.json
  ```
  Once verified, `intutic policy install` (or a dashboard upload) puts the rule in place, and the proxy hot-reloads it without a restart.

<!-- ENTERPRISE_ONLY_START -->
---

### 23. How long does a connected workspace's data stay?

Traces are kept for 3 years. Sign-in records (time, method, IP address, user agent) are deleted after 12 months, and expired refresh tokens 12 months after they expire. Billing records are kept for 7 years, including after the workspace is deleted. Deleting a workspace deletes its traces, audit records, findings and policies with it, and the rows that outlive that delete are deleted within 90 days. See [Security › Compliance](/security#compliance).
<!-- ENTERPRISE_ONLY_END -->

