/**
 * One JSON request to the control plane this machine is logged in to.
 *
 * It has a timeout, which the general API client does not: a command a CI
 * job waits on must fail, never hang.
 *
 * @module
 */

/** How long one request to the control plane may take. */
const CONTROL_PLANE_TIMEOUT_MS = 10_000

export interface ControlPlane {
  url: string
  apiKey: string
}

/**
 * The control plane this machine is logged in to, or null when it is not.
 * The URL is chosen as every command chooses it (`INTUTIC_CONTROL_PLANE_URL`
 * ahead of the one saved at login; see `configuredControlPlaneUrl`).
 */
export async function controlPlaneLogin(): Promise<ControlPlane | null> {
  const { loadCredentials } = await import('../config/store.js')
  const { configuredControlPlaneUrl } = await import('../config/paths.js')
  const creds = await loadCredentials()
  const url = configuredControlPlaneUrl()
  if (!creds?.apiKey || !url) return null
  return { url, apiKey: creds.apiKey }
}

/** One JSON request to the control plane. Throws when it gets no answer; a non-2xx answer is returned. */
export async function controlPlaneRequest(cp: ControlPlane, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const res = await fetch(`${cp.url}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cp.apiKey}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(CONTROL_PLANE_TIMEOUT_MS),
  })
  const { unwrapToonEnvelope } = await import('./api.js')
  let parsed: unknown
  try {
    parsed = unwrapToonEnvelope(await res.json())
  } catch {
    parsed = null
  }
  return { status: res.status, body: typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null }
}
