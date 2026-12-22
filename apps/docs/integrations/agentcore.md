---
title: AWS Bedrock AgentCore
description: What Intutic can and cannot govern across AgentCore Runtime, Gateway, Policy, and Harness — plus the interceptor Lambda deployment walkthrough.
---

# AWS Bedrock AgentCore

AWS Bedrock AgentCore (GA 2025-10) is a 13-module platform for hosting and running agents on AWS — Runtime, Gateway, Policy, Harness, Memory, Identity, Code Interpreter, Browser, Observability, Payments, Evaluations, Optimization, Registry. This page covers exactly the four modules that intersect with tool-call governance: **Runtime**, **Gateway**, **Policy**, and **Harness**. The other nine (Memory, Identity, Code Interpreter, Browser, Observability, Payments, Evaluations, Optimization, Registry) have no tool-call surface for Intutic to govern and are out of scope here.

::: warning This page covers two structurally different integrations
**AgentCore Runtime** hosts your own agent code — it is governed via whichever already-supported framework SDK gate your code uses (Strands, LangGraph, CrewAI, ...), the same way that framework is governed anywhere else. There is a `HarnessType` entry (`agentcore-runtime`) and `intutic init` detects it, but it writes no config of its own.

**AgentCore Gateway** is a deployed AWS resource, not something on a developer's laptop — like [QM](/integrations/qm), it has **no `HarnessType` entry** and `intutic init`/`intutic gates install` never detect or configure it. Its coverage is the `tools/agentcore-interceptor` Lambda, deployed once by an operator, calling a dedicated Intutic control-plane endpoint for a verdict.
:::

## What IS governable

| Module | What's governed | Mechanism |
|---|---|---|
| **Runtime** | Tool calls made by your own agent code | Whichever framework SDK gate your code already uses (Strands, LangGraph, CrewAI, ...) — unchanged by running inside Runtime |
| **Gateway** | MCP `tools/call` requests the gateway forwards to a target, and what else the client sends a target (other requests, its answers to the target's sampling and elicitation requests, notifications, `initialize`), checked for credentials, personal data and destructive commands | The `tools/agentcore-interceptor` Lambda, attached as a REQUEST interceptor, calling `POST /api/v1/integrations/agentcore/gateway-check` |

## What is NOT governable, and why

| Module | Why not | |
|---|---|---|
| **Bedrock's own model-invocation traffic** (`Converse`/`InvokeModel`) | SigV4-signed — the signature covers the full request including the destination host, so it cannot be transparently redirected through the Intutic proxy the way an `OPENAI_BASE_URL`-style override works elsewhere in this product. This is a hard limitation, not a gap to close later. | Same limitation Strands' default Bedrock provider already documents — see [Strands' per-provider table](/integrations/strands#route-llm-traffic-through-the-proxy-per-provider-honesty). |
| **AgentCore Policy** (built on Cedar, internally "Dogwood") | Confirmed against the real `GatewayPolicyEngineConfiguration` API: its `arn` field only ever names an AWS-native `policy-engine/...` resource — there is no field for a third-party HTTP policy backend at all. AWS's own policy engine is closed; Intutic cannot plug into it the way it plugs into the Gateway interceptor. | [`GatewayPolicyEngineConfiguration` API reference](https://docs.aws.amazon.com/bedrock-agentcore-control/latest/APIReference/API_GatewayPolicyEngineConfiguration.html) |
| **AgentCore Harness** agents | A distinct module from Runtime: Harness agents run NO customer code, so there is nothing to attach an SDK gate to. If a Harness agent's tool calls are exposed through a Gateway, the Gateway interceptor path above still applies — but Harness itself has no independent surface. | |

You can run AgentCore Policy (`policyEngineConfiguration`) and the Gateway interceptor **on the same gateway** — they are independent `CreateGateway` fields — but Intutic only ever integrates with the interceptor half.

## AgentCore Runtime

### How it works

The `agentcore-runtime` adapter is detected via any of:
- `bedrock-agentcore` in a Python manifest (`pyproject.toml`, `requirements.txt`, `uv.lock`) or in `package.json` dependencies — the SDK itself (confirmed live: PyPI `bedrock-agentcore` at 1.22.0, npm `bedrock-agentcore` at 0.4.3)
- `bedrock-agentcore-starter-toolkit` in a Python manifest — the optional Python CLI/dev-loop toolkit (confirmed at 0.3.11)
- `@aws/agentcore` in `package.json` — the npm CLI (confirmed at 0.27.0)
- `.bedrock_agentcore.yaml` at the workspace root, or `agentcore/agentcore.json` / `agentcore/aws-targets.json` — config files the CLIs above write during `agentcore configure`/`agentcore launch`/`agentcore deploy`

It writes **no config of its own** and has no instructions file. Runtime hosts your agent code unchanged, so the actual tool-call gate is whichever already-supported framework adapter your code uses — if your project also matches `strands-agents`, `langgraph`, `crewai`, etc., THAT adapter writes the real `.env.intutic` proxy configuration and the gate stays SDK-side exactly as documented on that framework's own page. If your Runtime-hosted code uses no framework this product supports (raw `boto3`, a hand-rolled tool loop), coverage is genuinely zero — the same honest gap the [Agentic Orchestrator](/integrations/agentic-orchestrator) integration has for its OpenCode backend.

### Deployment-target constraints worth knowing

These are not gate concerns this adapter can fix — they're facts about the hosting environment that change what "governed" actually means once your code runs on Runtime instead of your laptop.

**Environment variables are capped.** `CreateAgentRuntime`'s `environmentVariables` accepts at most **50 entries**, each key up to **100 characters** and each value up to **5,000 characters** (confirmed against the current `CreateAgentRuntime` API reference). The proxy base-URL vars your framework's `.env.intutic` writes are small and comfortably fit; this matters if you're already close to the cap for other reasons.

**Egress is PUBLIC by default.** Runtime's `networkMode` is `PUBLIC` or `VPC` (confirmed via `NetworkConfiguration`'s API reference). Routing Runtime's outbound traffic through a local/on-prem Intutic proxy — the way a laptop's `ANTHROPIC_BASE_URL` env var does — requires the agent to actually be able to reach that proxy's network location. Under `PUBLIC` mode there is no private path to an on-prem proxy at all. Under `VPC` mode, reaching an on-prem/local proxy needs the customer's own explicit NAT/VPN/Direct Connect topology; this is network infrastructure work the adapter cannot do for you, only document. If your proxy is itself internet-reachable (e.g. a deployed Intutic control-plane/proxy endpoint, not a laptop-local one), `PUBLIC` mode reaches it directly and no extra topology work is needed.

**Bedrock's own model traffic still isn't proxyable** — see the table above. This holds inside Runtime exactly as it does anywhere else.

### Setup

```bash
intutic init
```

Then set up your chosen framework's own SDK gate exactly as documented on its page (e.g. [Strands](/integrations/strands), [LangGraph](/integrations/langgraph), [CrewAI](/integrations/crewai)) — nothing about running inside AgentCore Runtime changes that setup.

## AgentCore Gateway — interceptor Lambda

### How the interceptor works

AgentCore Gateway can front MCP tool calls. AWS lets an operator attach **at most one REQUEST interceptor and at most one RESPONSE interceptor per gateway** (confirmed: `CreateGateway`'s `interceptorConfigurations` accepts 1–2 items, and AWS's own devguide states plainly "you cannot have multiple interceptors of the same type") — **only Lambda functions can serve as interceptors**, no other runtime.

The REQUEST interceptor runs before the gateway calls the real tool target — this is the actual pre-execution veto point for `tools/call`. `tools/agentcore-interceptor` (`tools/agentcore-interceptor/src/handler.ts` in this repo) is that Lambda:

1. Extracts `params.name` / `params.arguments` from the incoming `tools/call` JSON-RPC request. Other messages get the DLP check described in [What else the client sends](#what-else-the-client-sends) below.
2. Calls `POST /api/v1/integrations/agentcore/gateway-check` on your Intutic control plane with `{ toolName, toolInput, sessionId?, gatewayId?, routing? }`, authenticated as `Authorization: Bearer vk_...` (a workspace virtual key — standard Bearer auth, not a special header scheme). The control plane runs the DLP scan, its credential and destructive-command patterns and the workspace's [PII detectors](/guide/policies#pii-detectors), on the arguments, the tool's name and what routes the call (`routing`: its id and a `_meta.progressToken`). A PII match blocks the call whether the detector's action is `redact` or `block`, as at the MCP proxy. Then it runs the workspace's `BLOCK:` SOP rules, then its [`hook_rule` policy guardrails](/guide/policy-guardrails) scoped to the key's member role: an enforcing guardrail match denies with the rule id in the reason, a shadow match allows and records the would-block.
3. On `{ allowed: true }`, returns the original request unchanged (`transformedGatewayRequest`).
4. On `{ allowed: false, reason }`, short-circuits with a JSON-RPC error response (`transformedGatewayResponse`) — the gateway returns that immediately without ever calling the target.
5. On a control-plane failure (timeout, network error, non-2xx, unparseable body), or a 403 `{ allowed: false, code: "GOVERNANCE_UNAVAILABLE" }` because one of the control plane's own checks (the DLP scan, the workspace's PII detector setting, the SOP rules, the guardrail rules) could not run, **fails CLOSED by default** — deny, don't silently let a governed gateway call through ungoverned. Set `INTUTIC_FAIL_OPEN=true` to invert this if your own uptime requirements call for it.
6. A 400 (`code: "INVALID_REQUEST"`, a body the control plane cannot read) is denied whatever `INTUTIC_FAIL_OPEN` says, and so is a 403 `code: "INSUFFICIENT_SCOPE"`: the key lacks the `gateway:use` scope (give it `gateway:use`, or `*`; see [API key scopes](/reference/api#api-key-scopes)). A workspace in shadow mode (`ff_shadow_enforcement`) gets `{ allowed: true, degraded: true, code: "GOVERNANCE_UNAVAILABLE" }` from the control plane instead of the 403, and the call goes through.

#### What else the client sends

A client sends a target more than tool calls: a `resources/read` URI, a prompt's arguments, a completion's value, its answers to the target's own sampling and elicitation requests, notifications, and `initialize`, where it describes itself. A credential or personal data in any of them reaches the target as surely as one in a tool call's arguments. The interceptor sends each such message to the same endpoint with `message` set (`request`, `answer`, `notification` or `initialize`): its members in `toolInput`, what routes it (below) in `routing`. The control plane runs its DLP scan over both: the credential patterns, the destructive-command patterns and the workspace's [PII detectors](/guide/policies#pii-detectors). SOP rules and guardrails are about tools, so they do not apply.

- **A request is refused**, as a tool call is: the caller gets the JSON-RPC error and the target is never called. That covers a tool call's `_meta` too, checked before the call itself, and a tool call that names no tool, whose arguments the tool check never sees. A tool call whose `_meta` carries more than a progress token makes two calls to the control plane: this check, then the tool check.
- **An answer, a notification or `initialize` goes on redacted.** The control plane returns a copy with each credential replaced by `[REDACTED <kind>]` and each match of an enabled PII detector by `[REDACTED_PII]`, whether the detector's action is `redact` or `block`, and the interceptor forwards that copy, with the routing values put back. An elicitation that asks for a key gets the placeholder, and a sampling answer that quotes one keeps the rest of its text. A tool call sent without an id is a notification: its redacted copy still goes through the tool check. A message with a method and `"id": null` is a request.
- **A destructive command is never sent**, in any of them: `rm -rf` on an absolute path, `DROP TABLE` and the other destructive SQL statements. A target that runs what its sampling request gets back would run it, and a command cut out of its text is not a redaction anyone can rely on, so the message is withheld (below), not redacted. The patterns match words, prose included: a sampling answer that suggests `rm -rf /tmp/cache` is withheld.
- **What cannot be redacted whole is withheld:** a destructive command; content nested more than 64 levels deep; a private key whose header has no footer in the same string, so its body may sit in the next one; two keys that would redact to the same key, so one would be lost; and a card number written as a JSON number, which has no text to replace. An answer is replaced by a JSON-RPC error with the same id (`-32603`, "The client's answer was withheld"), so the target is not left waiting and is not told what matched. A notification is not sent: the interceptor answers the client's POST with a 202 itself. `initialize` is refused, as a request is, so the client is not left waiting.
- **What routes a message is scanned and never redacted:** its `method`, its `id`, a list request's `cursor`, a `progressToken` (in `_meta`, or the one a progress notification reports on), and the `requestId` a cancellation names. A redacted value routes nowhere, so a match keeps the whole message back: a request or `initialize` is refused, a notification not sent, an answer withheld. An answer whose own `id` matched gets no error in its place, since the error would carry the id to the target; the target's request times out. A tool call's name, id and progress token are scanned with its arguments, and a match refuses it.
- **Recorded:** a refused request, a withheld answer and an unsent notification are logged as `agentcore_gateway_blocked` and written to the enforcement log and incidents, like a tool call's DLP block. A message sent on redacted is logged as `agentcore_gateway_redacted` and written to incidents only: the enforcement log has no verdict for a redaction. What is stored has every credential and every PII detector's match redacted, whichever detectors the workspace has on, the method's or tool's name included; a name that still matches once redacted is recorded as `[name withheld]`.
- **Not sent for the check:** a message whose method, if it has one, is one the MCP revision of 2025-06-18 defines for a client, and which carries nothing else the scan could match: no string, no number as long as a card number, no non-empty member. An empty answer under a numbered id is one.
- **A method MCP does not define is always sent**, so one that is empty or longer than 200 characters, which the check refuses as invalid (400), is refused or, as a notification, not sent.
- **Not one JSON-RPC message, refused:** a batch, a bare value, a `method` or `id` of the wrong type, or a body without `jsonrpc: "2.0"`. The caller gets a JSON-RPC error with id `null`, and none of it reaches the target. A message nested more than 1,000 levels deep cannot be checked, so it is refused too, under its own id, whatever `INTUTIC_FAIL_OPEN` says.
- **The fail rule** is the tool call's: when the control plane cannot be reached, a request is refused, an answer withheld and a notification not sent, unless `INTUTIC_FAIL_OPEN=true`, which forwards the message unchecked. An answer withheld without a check gets the error in its place only when its id is a number of 12 digits or fewer, too short to match anything; a string id, or a longer number, went unchecked, so the answer is not sent, as when its id matched. The same holds when the check itself is refused (a 400, or a key without `gateway:use`). While the control plane cannot read the workspace's PII detector setting, it checks these messages with every detector, the strictest setting a workspace can choose, and a tool call gets `GOVERNANCE_UNAVAILABLE`, as at an MCP proxy that fails closed.

**Routing values are checked whoever made them.** The MCP proxy remembers what a server handed out, its cursors, its requests' progress tokens and ids, and sends them back unscanned. The interceptor sees one request at a time and keeps nothing between them, so it cannot tell a cursor the target issued from one a model wrote: it checks them all. A value that happens to look like a credential or a card number is kept back like a leak:

- **Ids of 13 digits or more** can pass for a card number. Request ids numbered from zero or taken from the clock never do, and nor do UUIDs, but a client that picks large random numbers as ids has about 3 in 100 of its requests refused, and a target that numbers its own sampling or elicitation requests that way gets no answer to about 3 in 100 of them: the answer is not sent, and the request times out.
- **Cursors and tokens** seldom do: a random base64url cursor matches no PII detector, and the closest credential pattern, an OpenAI key, needs `sk-` and 20 letters or digits in a row. A target whose cursor does match cannot be paged past it through the gateway.

The reason names the id, cursor or token that matched, so you can tell this case from a leak.

AWS's documentation shows the REQUEST interceptor receiving requests. It does not say whether the gateway hands it the client's answers to a target's requests or its notifications. When it does, they are checked as above; when it does not, nothing here can see them. Sampling and elicitation need gateway sessions and response streaming turned on.

Deploy the control plane before the Lambda. An older control plane ignores `message` and `routing`, and checks such a message as a tool call named after its method: the DLP scan without the PII detectors, then the workspace's `BLOCK:` SOP rules and its guardrails, so a rule that matches the method name refuses the message. Routing values go unchecked, and no redacted copy comes back, so an answer with a credential in it is withheld and such a notification is not sent. A control plane that knows `message` but not `initialize` answers the interceptor's check of `initialize` with a 400, and the interceptor refuses `initialize`, so no session can start through the gateway until the control plane is upgraded.

::: tip Confirmed against AWS's real interceptor contract, not assumed
The exact event/response JSON shapes this Lambda implements (`interceptorInputVersion`/`interceptorOutputVersion: "1.0"`, `mcp.gatewayRequest`/`mcp.gatewayResponse`, `transformedGatewayRequest`/`transformedGatewayResponse`) were fetched live from AWS's current devguide (`docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-interceptors-types.html` and `.../gateway-interceptors-examples.html`, 2026-08-19) — see `tools/agentcore-interceptor/src/types.ts`'s module doc for exactly what was confirmed and where.
:::

### Composing with your own Lambda logic

A gateway can have only ONE REQUEST interceptor. If you need logic of your own on the same gateway (auth, header injection, model-routing rewrites, and so on), it has to run in the same Lambda as Intutic's check, not in a second interceptor. `tools/agentcore-interceptor/src/handler.ts` exports `composeRequestInterceptor` for this:

```ts
import { composeRequestInterceptor } from './handler.js'

export const handler = composeRequestInterceptor(async (event) => {
  const body = event.mcp.gatewayRequest.body
  if (!event.mcp.gatewayRequest.headers?.['X-Tenant']) {
    // Your own rejection: returned as-is, and Intutic is never called.
    return {
      interceptorOutputVersion: '1.0',
      mcp: {
        transformedGatewayResponse: {
          statusCode: 200,
          body: { jsonrpc: '2.0', id: body.id, error: { code: -32001, message: 'missing tenant' } },
        },
      },
    }
  }
  // Let the call continue. Rewriting the body here is fine.
  return { interceptorOutputVersion: '1.0', mcp: { transformedGatewayRequest: { body } } }
})
```

What the composed handler does:

- **Your logic runs first.** If it returns `transformedGatewayResponse`, that response goes back unchanged and Intutic is never called.
- **Otherwise Intutic checks the body your logic forwards**, rewrites included, because that is what reaches the target: a `tools/call` in full, any other message for the DLP scan. If Intutic allows it, your output is returned unchanged. If it denies, the caller gets the Intutic denial instead, and if it redacts an answer, a notification or `initialize`, the redacted copy is forwarded in place of yours.
- **Failures fail closed.** A control-plane failure follows `INTUTIC_FAIL_OPEN`, exactly as the stock handler does. If your logic throws, the call is denied regardless of that flag.

If you need a different order, `checkToolCall(config, { toolName, toolInput, sessionId, message?, routing? })` and `readConfig()` are exported too. `checkToolCall` returns `{ allowed, reason?, code?, degraded?, redacted?, idMatched? }` (a 400 comes back as a denial with `code: "INVALID_REQUEST"`, a key without the scope as one with `code: "INSUFFICIENT_SCOPE"`) and throws only when it gets no verdict: no answer at all, or `GOVERNANCE_UNAVAILABLE`. Deciding what that means is then up to you.

### Short-circuit and streaming behavior

- **Short-circuit visibility depends on target type.** For MCP targets (what this Lambda is deployed against), a REQUEST interceptor's `transformedGatewayResponse` short-circuit STILL invokes a configured RESPONSE interceptor afterward — confirmed against AWS's devguide. (For HTTP targets, the opposite is true: the RESPONSE interceptor does NOT run after a short-circuit. Don't assume MCP behavior carries over if you also front an HTTP/Runtime target through the same gateway.)
- **Streaming applies to the RESPONSE side only.** When gateway response streaming is enabled, AWS invokes the RESPONSE interceptor multiple times per request (once per eligible JSON-RPC event). This Lambda is a REQUEST interceptor and is invoked once per client message regardless of whether the eventual response streams — streaming does not change its behavior. If you also attach this Lambda as a RESPONSE interceptor (its `handleResponseInterceptor` path passes every response through unchanged today), be aware of the streaming input shape differences documented in `types.ts`.

### Deployment walkthrough

**1. Build and package the Lambda**

```bash
cd tools/agentcore-interceptor
pnpm install
pnpm build   # emits dist/handler.js
```

Package `dist/` (plus `node_modules` if you add runtime dependencies beyond Node's built-in `fetch`) into a Lambda deployment artifact using your normal AWS deployment tooling (SAM, CDK, Terraform, or a plain zip upload).

**2. Configure the Lambda's environment**

| Variable | Required | Meaning |
|---|---|---|
| `INTUTIC_CONTROL_PLANE_URL` | Yes | Your Intutic control-plane base URL, e.g. `https://your-intutic-control-plane.example.com` |
| `INTUTIC_API_KEY` | Yes | A workspace virtual key (`vk_...`) from Settings › Security › Virtual API Keys in your Intutic dashboard (or `POST /api/v1/keys`). The endpoint refuses a key whose member is a Viewer (403), which the Lambda treats as a control-plane failure |
| `INTUTIC_FAIL_OPEN` | No (default `false`) | Set `"true"` to allow tool calls through when the control-plane check itself fails or answers `GOVERNANCE_UNAVAILABLE`, instead of denying. A 400, or a key without `gateway:use`, is denied either way |
| `INTUTIC_TIMEOUT_MS` | No (default `3000`) | Control-plane call timeout |
| `AGENTCORE_GATEWAY_ID` | No | Attached to requests for control-plane log correlation only — never affects the verdict |

**3. Grant the gateway permission to invoke the Lambda**

Your gateway's service role needs `lambda:InvokeFunction` scoped to this specific function ARN (never a wildcard) — see [AWS's interceptor permissions guide](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-interceptors-permissions.html) for the exact policy shape.

**4. Attach the Lambda as a REQUEST interceptor**

```bash
aws bedrock-agentcore-control update-gateway \
  --gateway-identifier <your-gateway-id> \
  --interceptor-configurations '[{
      "interceptor": {
          "lambda": { "arn": "arn:aws:lambda:<region>:<account-id>:function:<your-function-name>" }
      },
      "interceptionPoints": ["REQUEST"],
      "inputConfiguration": { "passRequestHeaders": true }
  }]'
```

`passRequestHeaders: true` is needed only if you want `Mcp-Session-Id` forwarded to the control plane for log correlation — the allow/deny decision itself never depends on headers.

**5. Verify**

Send a `tools/call` request through the gateway for a tool your workspace has a `BLOCK:` SOP rule against, and confirm you receive a JSON-RPC error whose message starts with `Blocked by Intutic governance:`. Check your control-plane logs for `agentcore_gateway_blocked` entries to confirm the verdict is being recorded.

## Config details

| Property | Value |
|---|---|
| Harness type (Runtime only) | `agentcore-runtime` — no entry for Gateway (server-side, like [QM](/integrations/qm)) |
| Config file (Runtime) | none — delegates entirely to whichever framework adapter your code uses |
| Detection (Runtime) | `bedrock-agentcore`/`bedrock-agentcore-starter-toolkit`/`@aws/agentcore` in a manifest, or `.bedrock_agentcore.yaml`/`agentcore/agentcore.json`/`agentcore/aws-targets.json` |
| Gateway endpoint | `POST /api/v1/integrations/agentcore/gateway-check` |
| Gateway auth | `Authorization: Bearer vk_...` (standard workspace virtual key — no special header scheme) |
| Gateway request | `{ toolName: string, toolInput?: unknown, sessionId?: string, gatewayId?: string, message?: "request" \| "answer" \| "notification" \| "initialize", routing?: { id?, cursor?, progressToken?, requestId? } }` |
| Gateway response | `{ allowed: boolean, reason?: string, code?: string, degraded?: boolean, redacted?: unknown, idMatched?: boolean }` |
| Interceptor Lambda source | `tools/agentcore-interceptor/src/handler.ts` |
