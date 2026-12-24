/**
 * Where the MCP daemon and its clients meet: `MCP_DAEMON_SOCKET`, by default
 * `~/.intutic/mcp-proxy.sock`.
 *
 * Node has no Unix sockets on Windows, only named pipes, and any user of the
 * machine can take a pipe name first and answer as the daemon. So there the
 * file at that path, in the user's own folder, holds the random name of the
 * daemon's pipe.
 *
 * @module
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function getSocketPath(): string {
  return process.env['MCP_DAEMON_SOCKET'] ??
    path.join(os.homedir(), '.intutic', 'mcp-proxy.sock')
}

/** What the daemon listens on. */
export function socketToListenOn(): string {
  if (process.platform !== 'win32') return getSocketPath()
  const pipe = `\\\\.\\pipe\\intutic-${randomUUID()}`
  writeFileSync(getSocketPath(), pipe, { mode: 0o600 })
  return pipe
}

/** What a client connects to. Throws on Windows when no daemon has written the file. */
export function socketToConnectTo(): string {
  return process.platform === 'win32' ? readFileSync(getSocketPath(), 'utf-8') : getSocketPath()
}
