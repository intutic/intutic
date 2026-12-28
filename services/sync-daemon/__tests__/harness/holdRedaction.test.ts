/**
 * A review hold is the one place raw tool *arguments* leave the machine.
 *
 * `Write` carries file contents. `Bash` carries whole command lines. Both
 * routinely contain credentials the developer never meant to publish, and the
 * proxy's DLP scanner cannot help — it sits on the HTTP path, and this runs
 * inside the harness before any request exists.
 *
 * So the snapshot is scrubbed in the hook, before it touches disk. Scrubbing on
 * the way out instead would leave the plaintext sitting in `.intutic/events/`,
 * and a file that exists is a file that ends up in a bug report.
 *
 * Every credential below is ASSEMBLED AT RUNTIME. A contiguous credential-shaped
 * literal in source is itself the thing being defended against: secret scanners
 * flag the fixture, and the fixture is what teaches the next reader the shape.
 */
import { describe, it, expect } from 'vitest'
import {
  redactSecrets,
  buildContextSnapshot,
  REDACTOR_JS_SOURCE,
  MAX_STRING,
  MAX_ARRAY,
  MAX_DEPTH,
  MAX_SNAPSHOT_BYTES,
} from '../../src/harness/holdRedaction.js'

/** Builds a credential-shaped string without ever writing one down. */
const shape = (prefix: string, body: string, n: number): string =>
  prefix + body.repeat(Math.ceil(n / body.length)).slice(0, n)

const AWS = shape('AK' + 'IA', 'QRSTUVWX34567890', 16)
const ANTHROPIC = shape('sk-' + 'ant-', 'aBcDeFgHiJkLmNoPqRsT', 40)
const OPENAI = shape('sk-', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ012345', 40)
const GITHUB = shape('gh' + 'p_', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789', 36)
const SLACK = shape('xo' + 'xb-', '1234567890-abcdefghij', 24)
const GOOGLE = shape('AI' + 'za', 'SyABCDEFGHIJKLMNOPQRSTUVWXYZ0123456', 35)
const JWT = [shape('ey' + 'J', 'hbGciOiJIUzI1NiJ9', 17), shape('ey', 'JzdWIiOiIxMjM0NTY3ODkwIn0', 24), shape('', 'dBjftJeZ4CVPmB92K27uhbUJU1p1r', 28)].join('.')

describe('credential shapes are scrubbed', () => {
  it.each([
    ['AWS access key', AWS],
    ['Anthropic key', ANTHROPIC],
    ['OpenAI key', OPENAI],
    ['GitHub token', GITHUB],
    ['Slack token', SLACK],
    ['Google API key', GOOGLE],
    ['JWT', JWT],
  ])('scrubs a %s embedded in a command', (label, secret) => {
    const out = redactSecrets({ command: `curl -H "x-key: ${secret}" https://example.test` })
    const text = JSON.stringify(out)
    expect(text, `${label} survived redaction and would have been uploaded`).not.toContain(secret)
    expect(text).toContain('[redacted]')
  })

  it('scrubs a private key block whole, not just its header', () => {
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(4)
    // Concatenated so no credential-shaped literal exists in source.
    const pem = '-----BEGIN ' + `RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`
    const out = JSON.stringify(redactSecrets({ file_text: pem }))
    expect(out).not.toContain(body)
  })

  it('scrubs a private key whose END line is missing, to the end of the text', () => {
    // A truncated key is still a key: the header with no END redacts what follows.
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(4)
    const pem = 'cat <<EOF\n-----BEGIN ' + `PRIVATE KEY-----\n${body}`
    const out = JSON.stringify(redactSecrets({ command: pem }))
    expect(out).not.toContain(body)
    expect(out).toContain('cat <<EOF')
  })

  it('redacts many unterminated key headers in bounded time', () => {
    // The lazy `BEGIN[\s\S]*?END` pattern rescanned to the end of the text from
    // every unmatched header: 520 KB of headers took 2.3 s, and the hook and the
    // config upload both run it before any length cap applies.
    const hostile = { command: ('-----BEGIN' + 'PRIVATE KEY-----').repeat(40_000) }
    const started = performance.now()
    redactSecrets(hostile)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('scrubs basic-auth credentials in a URL', () => {
    const out = JSON.stringify(redactSecrets({ command: 'git clone https://user:hunter2swordfish@git.test/r.git' }))
    expect(out).not.toContain('hunter2swordfish')
  })

  it('redacts by key name even when the value looks innocent', () => {
    // The value is 'abc' — no pattern matches it. The key is what condemns it.
    for (const key of ['password', 'api_key', 'apiKey', 'X-Api-Key', 'authorization', 'privateKey', 'cookie']) {
      const out = redactSecrets({ [key]: 'abc' }) as Record<string, unknown>
      expect(out[key], `${key} was passed through verbatim`).toBe('[redacted]')
    }
  })

  it('scrubs an assignment form under an innocent key', () => {
    const out = JSON.stringify(redactSecrets({ command: 'deploy --db-password=correcthorsebatterystaple' }))
    expect(out).not.toContain('correcthorsebatterystaple')
  })

  it('leaves ordinary arguments alone', () => {
    // Over-redaction is its own failure: a snapshot of [redacted] cannot serve
    // as a rule's block mock, which is the whole reason it is captured.
    const input = { command: 'pnpm test --filter @intutic/db', file_path: 'src/index.ts' }
    expect(redactSecrets(input)).toEqual(input)
  })
})

describe('the assignment form reaches the names it advertises', () => {
  // The pattern this replaced required a character before its keyword
  // alternation, so the keyword could only ever be an *infix* of the identifier.
  // `MY_API_KEY=` redacted; every one of the plain forms below did not — the
  // first three were the examples its own comment offered. They reached
  // `.intutic/events/` in plaintext.
  const VALUE = 'correcthorsebatterystaple'

  it.each([
    ['a long-option flag', `deploy --token=${VALUE}`],
    ['a bare environment assignment', `PASSWORD=${VALUE} ./run.sh`],
    ['a JSON-ish pair', `{"secret": "${VALUE}"}`],
    ['a passphrase, not a password', `gpg --passphrase=${VALUE}`],
    ['a credential flag', `login --credential=${VALUE}`],
    ['a colon separator', `DATABASE_PASSWORD:${VALUE}`],
    ['an Authorization bearer header', `curl -H 'authorization: Bearer ${VALUE}'`],
    ['an Authorization basic header', `curl -H "Authorization: Basic ${VALUE}"`],
    // A boring name must not shadow a secret packed into the same unbroken run.
    // Matching name-then-value leaves the scan positioned just past the
    // separator when a name is declined, so the inner assignment still gets its
    // own turn; consuming the value would have swallowed it.
    ['a secret nested behind an innocent one', `psql --set=PGPASSWORD=${VALUE}`],
  ])('redacts %s', (_label, command) => {
    expect(JSON.stringify(redactSecrets({ command }))).not.toContain(VALUE)
  })

  it('keeps the key name and separator so the hold stays reviewable', () => {
    // A snapshot exists to be reviewed. Replacing the whole match with a bare
    // `[redacted]` tells the reviewer that something was held and not what.
    const out = redactSecrets({ command: `deploy --token=${VALUE} --region=us-east-1` })
    expect((out as { command: string }).command).toBe(
      'deploy --token=[redacted] --region=us-east-1',
    )
  })

  it('leaves a value too short to be a credential', () => {
    // Below the 8-character floor, redacting costs more context than it buys.
    const input = { command: 'deploy --token=abc' }
    expect(redactSecrets(input)).toEqual(input)
  })

  it('redacts a large argument in bounded time', () => {
    // Not a performance nicety — a correctness bound. The old pattern put two
    // unbounded runs either side of its keyword alternation, so every start
    // offset enumerated every split point of the identifier: 59 KB took 566 ms
    // and 469 KB took 38 SECONDS. `scrub` redacts before it truncates, and
    // MAX_SNAPSHOT_BYTES is applied later still, so neither cap bounds this —
    // an ordinary `Write` of a few hundred KB stalled the hook synchronously.
    //
    // The ceiling is deliberately loose. It is here to catch a return to
    // quadratic behaviour, which overshoots it by three orders of magnitude, not
    // to police a slow CI runner.
    const hostile = { command: 'key'.repeat(400_000) }
    const started = performance.now()
    redactSecrets(hostile)
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})

describe('the snapshot stays bounded', () => {
  it('keeps both ends of a long string, not just the head', () => {
    const long = 'A'.repeat(MAX_STRING * 2) + 'THE-TARGET'
    const out = redactSecrets(long) as string
    expect(out.length).toBeLessThan(long.length)
    expect(out, 'the tail identifies what the hold was about').toContain('THE-TARGET')
    expect(out).toContain('elided')
  })

  it('caps arrays and says how many it dropped', () => {
    const out = redactSecrets(Array.from({ length: 200 }, (_, i) => i)) as unknown[]
    expect(out.length).toBeLessThanOrEqual(51)
    expect(String(out[out.length - 1])).toMatch(/more elided/)
  })

  it('stops at the depth limit instead of recursing forever', () => {
    let deep: Record<string, unknown> = { end: 'leaf' }
    for (let i = 0; i < 40; i++) deep = { nest: deep }
    expect(() => redactSecrets(deep)).not.toThrow()
    expect(JSON.stringify(redactSecrets(deep))).toContain('depth limit')
  })

  it('drops the arguments rather than emitting unparseable JSON', () => {
    // Many fields, not one long one: a single string is capped at MAX_STRING
    // long before the snapshot ceiling, so the ceiling is only reachable by
    // breadth. That is also the realistic shape — a tool input with a hundred
    // keys, not one enormous value.
    const wide: Record<string, string> = {}
    for (let i = 0; i < 60; i++) wide[`field_${i}`] = 'x'.repeat(MAX_STRING)
    const snapshot = buildContextSnapshot({
      tool: 'Write',
      toolInput: wide,
      cwd: '/repo',
      reason: 'action:deploy',
    })
    const text = JSON.stringify(snapshot)
    expect(() => JSON.parse(text)).not.toThrow()
    expect(text.length).toBeLessThan(MAX_SNAPSHOT_BYTES)
    expect(String(snapshot['toolInput'])).toMatch(/elided/)
    expect(snapshot['reason'], 'why it was held must survive the cap').toBe('action:deploy')
  })

  it('survives a cyclic object rather than hanging the hook', () => {
    // A hook that throws is a hook that does not block. Depth is what saves us
    // here — there is no seen-set — so this asserts the cap is load-bearing.
    const cyclic: Record<string, unknown> = { name: 'root' }
    cyclic['self'] = cyclic
    expect(() => JSON.stringify(redactSecrets(cyclic))).not.toThrow()
  })
})

describe('the emitted form is what runs', () => {
  const emitted = REDACTOR_JS_SOURCE

  it('binds both functions to fixed names', () => {
    expect(emitted).toContain('const __intuticRedact =')
    expect(emitted).toContain('const __intuticSnapshot =')
  })

  it('references no binding it does not also declare', () => {
    // The hook has no module resolution. A closure capture here emits a body
    // referencing something that does not exist, and the hold write throws
    // inside a catch — silently producing no snapshot at all.
    // Every module-level name the two functions can reach, not just the caps.
    // The caps-only version of this assertion passed while the emitted source
    // called a `redactSecrets` that was never declared.
    for (const name of [
      'MAX_STRING',
      'MAX_DEPTH',
      'MAX_ARRAY',
      'MAX_SNAPSHOT_BYTES',
      'redactSecrets',
      'buildContextSnapshot',
    ]) {
      if (!new RegExp(`\\b${name}\\b`).test(emitted)) continue
      expect(emitted, `${name} is referenced but not declared in the emitted source`).toContain(
        `const ${name} =`,
      )
    }
    expect(emitted, 'an import survived into the emitted hook').not.toMatch(/\brequire\(|\bimport\s/)
  })

  /** Runs the emitted text the way the hook will, and returns the snapshot. */
  const runEmitted = (command: string): Record<string, unknown> =>
    (
      new Function(`${emitted}
      return __intuticSnapshot({
        tool: 'Bash',
        toolInput: { command: ${JSON.stringify(command)} },
        cwd: '/repo',
        reason: 'action:deploy',
      });`) as () => Record<string, unknown>
    )()

  it('actually evaluates and redacts once emitted', () => {
    const snapshot = runEmitted(`aws configure set key ${AWS}`)
    const text = JSON.stringify(snapshot)
    expect(text).not.toContain(AWS)
    expect(text).toContain('[redacted]')
    expect(snapshot['tool']).toBe('Bash')
  })

  it('reaches the assignment path through the emitted text too', () => {
    // The case above is an AWS key, which only exercises SECRET_VALUE — a plain
    // array of regexes. The assignment path added four more bindings (`NAME`,
    // `NAME_IS_SECRET`, `VALUE_END`, `redactAssignments`), and until this test
    // existed NONE of them was reached by anything that evaluates the emitted
    // source. If one later drifts to module scope, the hook throws a
    // ReferenceError inside the hold-write catch and silently produces no
    // snapshot — the exact failure this file's history records — while the
    // structural assertion above still passes, because it checks a fixed list of
    // six names that would not include the new one.
    const secret = 'correcthorsebatterystaple'
    const snapshot = runEmitted(`deploy --token=${secret}`)
    const text = JSON.stringify(snapshot)
    expect(text, 'the assignment path did not run inside the emitted hook').not.toContain(secret)
    expect(text).toContain('--token=[redacted]')
  })

  it('runs every branch of the redactor inside the emitted hook', () => {
    // A missing binding only throws when the path that reads it executes, so
    // the guarantee is branch coverage of the EMITTED text — not a scan of it.
    // (Scanning was tried: identifier-shaped text inside a regex literal, such
    // as the `AKIA` in the AWS pattern, is indistinguishable from a reference.)
    //
    // Every arm of `redactSecrets` in one snapshot: a string carrying both a
    // shaped credential and an assignment, a secret-named key, an array past
    // MAX_ARRAY, nesting past MAX_DEPTH, and a non-JSON value. Any binding that
    // drifts to module scope fails here rather than silently producing no
    // snapshot inside the hold-write catch.
    const deep = (n: number): unknown => (n === 0 ? 'floor' : { [`l${n}`]: deep(n - 1) })
    const run = new Function(`${emitted}
      return __intuticSnapshot({
        tool: 'Bash',
        toolInput: ${JSON.stringify({
          command: `aws configure set key ${AWS} && deploy --token=correcthorsebatterystaple`,
          password: 'looks-innocent',
          many: Array.from({ length: MAX_ARRAY + 5 }, (_, i) => `item-${i}`),
          nested: deep(MAX_DEPTH + 2),
          size: 42,
          enabled: true,
          nothing: null,
        })},
        cwd: '/repo',
        reason: 'action:deploy',
      });`) as () => Record<string, unknown>

    const snapshot = run()
    const text = JSON.stringify(snapshot)
    const input = snapshot['toolInput'] as Record<string, unknown>

    expect(text, 'the shaped-credential arm').not.toContain(AWS)
    expect(text, 'the assignment arm').not.toContain('correcthorsebatterystaple')
    expect(text).toContain('--token=[redacted]')
    expect(input['password'], 'the secret-key arm').toBe('[redacted]')
    expect(JSON.stringify(input['many']), 'the array-cap arm').toContain('more elided')
    expect(text, 'the depth-limit arm').toContain('[depth limit]')
    expect(input['size'], 'numbers pass through').toBe(42)
    expect(input['enabled'], 'booleans pass through').toBe(true)
    expect(input['nothing'], 'null becomes null, not a marker').toBeNull()
  })
})
