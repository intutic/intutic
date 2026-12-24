// Checksum-verification tests for the npm launcher (proxy.js).
//
// proxy.js has no build step and no other devDependencies — it is deliberately
// a thin, dependency-free launcher (see its own module doc). Node's built-in
// test runner covers it without adding a test framework the package would
// otherwise never need. Run with `node --test bin/proxy.test.mjs`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha256Hex, parseChecksums, verifyChecksum, resolveAssetName, cacheDir } from './proxy.js';

function realSha256Hex(buffer) {
  return 'sha256:' + crypto.createHash('sha256').update(buffer).digest('hex');
}

test('sha256Hex matches a hand-computed digest', () => {
  const buf = Buffer.from('intutic-proxy fixture bytes');
  assert.equal(sha256Hex(buf), realSha256Hex(buf));
});

test('sha256Hex is sensitive to a single byte', () => {
  const a = Buffer.from('same except one byte: a');
  const b = Buffer.from('same except one byte: b');
  assert.notEqual(sha256Hex(a), sha256Hex(b));
});

test('parseChecksums accepts a well-formed object', () => {
  const parsed = parseChecksums('{"intutic-proxy-darwin-arm64":"sha256:abc"}');
  assert.deepEqual(parsed, { 'intutic-proxy-darwin-arm64': 'sha256:abc' });
});

for (const bad of ['[1,2,3]', 'null', '"just a string"', '42', 'not json at all']) {
  test(`parseChecksums rejects ${JSON.stringify(bad)}`, () => {
    assert.throws(() => parseChecksums(bad));
  });
}

// `intutic start` and `intutic connect` look for the binary in the CLI's own directory
// (tools/cli/src/config/paths.ts). Saved anywhere else, they never find it.
test('caches the binary where the CLI looks for it', () => {
  assert.equal(cacheDir('linux', {}, '/home/a'), path.posix.join('/home/a', '.intutic', 'bin'));
  assert.equal(cacheDir('win32', { APPDATA: 'D:\\Roaming' }, 'C:\\Users\\a'), 'D:\\Roaming\\intutic\\bin');
  assert.equal(cacheDir('win32', {}, 'C:\\Users\\a'), 'C:\\Users\\a\\AppData\\Roaming\\intutic\\bin');
});

test('has no cache directory without an absolute home', () => {
  assert.equal(cacheDir('linux', {}, ''), null);
  assert.equal(cacheDir('win32', {}, ''), null);
});

test('verifyChecksum passes when the digest matches', () => {
  const buf = Buffer.from('a real, unmodified release binary');
  const checksums = { 'intutic-proxy-linux-x64': sha256Hex(buf) };
  assert.doesNotThrow(() => verifyChecksum(buf, checksums, 'intutic-proxy-linux-x64'));
});

test('verifyChecksum refuses a tampered binary — one flipped byte', () => {
  const original = Buffer.from('a real, unmodified release binary');
  const checksums = { 'intutic-proxy-linux-x64': sha256Hex(original) };

  const tampered = Buffer.from(original);
  tampered[0] ^= 0xff; // flip a single byte, simulating a swapped/corrupted asset

  assert.throws(
    () => verifyChecksum(tampered, checksums, 'intutic-proxy-linux-x64'),
    /Checksum mismatch/,
  );
});

test('verifyChecksum refuses an asset absent from the manifest, not silently allows it', () => {
  const buf = Buffer.from('binary for an asset checksums.json forgot to list');
  const checksums = { 'intutic-proxy-darwin-arm64': sha256Hex(Buffer.from('a different asset')) };
  assert.throws(
    () => verifyChecksum(buf, checksums, 'intutic-proxy-linux-x64'),
    /no entry for intutic-proxy-linux-x64/,
  );
});

test('verifyChecksum refuses against an empty manifest', () => {
  const buf = Buffer.from('anything');
  assert.throws(() => verifyChecksum(buf, {}, 'intutic-proxy-win32-x64.exe'));
});

// resolveAssetName: every value here MUST match a real .github/workflows/publish.yml
// build-rust-proxy matrix artifact_name, and every one below has a live release asset
// verified against it (`gh release view` on v1.6.0 through the current release found
// exactly these five names). A naming mismatch here means real installed launchers
// 404 on download — this repo shipped that exact bug (intutic-proxy-linux-x64 vs. the
// matrix's then-artifact_name intutic-proxy-linux-amd64, and no Linux arm64 target at
// all, despite every real release having shipped one since v1.6.0).
const SUPPORTED_PLATFORMS = [
  ['darwin', 'arm64', 'intutic-proxy-darwin-arm64'],
  ['darwin', 'x64', 'intutic-proxy-darwin-x64'],
  ['linux', 'x64', 'intutic-proxy-linux-x64'],
  ['linux', 'arm64', 'intutic-proxy-linux-arm64'],
  ['win32', 'x64', 'intutic-proxy-win32-x64.exe'],
];

for (const [platform, arch, expected] of SUPPORTED_PLATFORMS) {
  test(`resolveAssetName(${platform}, ${arch}) resolves to ${expected}`, () => {
    assert.equal(resolveAssetName(platform, arch), expected);
  });
}

const UNSUPPORTED_PLATFORMS = [
  ['darwin', 'ia32'],
  ['linux', 'ia32'],
  ['win32', 'arm64'],
  ['win32', 'ia32'],
  ['freebsd', 'x64'],
  ['sunos', 'x64'],
];

for (const [platform, arch] of UNSUPPORTED_PLATFORMS) {
  test(`resolveAssetName(${platform}, ${arch}) returns null — no asset exists for this combination`, () => {
    assert.equal(resolveAssetName(platform, arch), null);
  });
}

test('resolveAssetName defaults to the real process.platform/process.arch when called with no arguments', () => {
  assert.equal(resolveAssetName(), resolveAssetName(process.platform, process.arch));
});

// npm installs the launcher behind a bin symlink (bin/intutic-proxy ->
// ../lib/node_modules/@intutic/proxy/bin/proxy.js). Started that way,
// process.argv[1] is the link's path and import.meta.url the resolved file, so
// a guard that compares the two as strings never runs main(): the command
// exits 0 having done nothing. The fake binary is a shell script, hence the skip.
/**
 * A copy of the launcher in a throwaway package with `binary` beside it, and a
 * symlink to that copy the way npm links a bin. The copy finds the fake binary
 * beside itself first, never a locally built one or a real cache.
 */
function launcherBehindSymlink(t, binary) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'intutic-proxy-launcher-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const bin = path.join(tmp, 'pkg', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'pkg', 'package.json'), JSON.stringify({ type: 'module', version: '0.0.0-test' }));
  fs.copyFileSync(fileURLToPath(new URL('./proxy.js', import.meta.url)), path.join(bin, 'proxy.js'));
  fs.writeFileSync(path.join(bin, 'intutic-proxy'), binary, { mode: 0o755 });

  const link = path.join(tmp, 'intutic-proxy');
  fs.symlinkSync(path.join(bin, 'proxy.js'), link);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  return { tmp, link, home };
}

test('runs the binary when started through a symlink, as npm installs it', { skip: process.platform === 'win32' }, (t) => {
  const { link, home } = launcherBehindSymlink(t, '#!/bin/sh\necho "fake-proxy $*"\n');

  const run = spawnSync(process.execPath, [link, 'ping'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
    timeout: 20_000,
  });

  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'fake-proxy ping');
});

// Whatever started the launcher (the chaos runner's stop(), `intutic start`, a
// service manager) signals the launcher's pid, not the binary's. A launcher
// that dies on the signal without passing it on leaves the proxy running,
// holding its port and its log file.
test(
  'passes SIGTERM on to the binary and exits only after the binary has',
  { skip: process.platform === 'win32', timeout: 20_000 },
  async (t) => {
    const { tmp, link, home } = launcherBehindSymlink(
      t,
      [
        '#!/bin/sh',
        'echo $$ > "$PID_FILE"',
        'trap \'echo stopped > "$STOPPED_FILE"; exit 0\' TERM',
        'echo ready',
        'while :; do sleep 0.1; done',
        '',
      ].join('\n'),
    );
    const pidFile = path.join(tmp, 'binary.pid');
    const stoppedFile = path.join(tmp, 'binary.stopped');

    const launcher = spawn(process.execPath, [link], {
      env: { ...process.env, HOME: home, PID_FILE: pidFile, STOPPED_FILE: stoppedFile },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = new Promise((resolve) => launcher.once('exit', (code, signal) => resolve({ code, signal })));

    // "ready" is the binary's own line, arriving through the stdio it inherits.
    const ready = await Promise.race([new Promise((resolve) => launcher.stdout.once('data', () => resolve(true))), exited.then(() => false)]);
    assert.ok(ready, 'the launcher exited before the binary was ready');
    const binaryPid = Number(fs.readFileSync(pidFile, 'utf8'));
    // If the launcher leaves the binary behind, this test must not.
    t.after(() => {
      try {
        process.kill(binaryPid, 'SIGKILL');
      } catch {
        // already gone
      }
    });

    launcher.kill('SIGTERM');
    const outcome = await exited;

    assert.ok(fs.existsSync(stoppedFile), 'the binary never received SIGTERM');
    assert.throws(() => process.kill(binaryPid, 0), { code: 'ESRCH' }, 'the binary is still running after the launcher exited');
    assert.deepEqual(outcome, { code: 0, signal: null });
  },
);
