/**
 * The chaos routes of a workspace's control plane, one function for each.
 *
 * Nothing here decides anything. A check, a comparison, a suggestion and a
 * trial's verdict are worked out where the runs are stored; a caller prints
 * what came back. On a machine with no login every function answers "not
 * connected" and sends nothing.
 *
 * @module
 */

import {
  ChaosCompareResponse,
  ChaosIncidentDraftResponse,
  ChaosRunCreateResponse,
  ChaosRunDetailResponse,
  ChaosRunListResponse,
  ChaosSuggestionListResponse,
  ChaosTrialCreateResponse,
  ChaosTrialPublishResponse,
  type ChaosRunCreate,
} from '@intutic/shared-types'
import { controlPlaneLogin, controlPlaneRequest } from '../controlPlane.js'

/**
 * Why a request has no result:
 * - `not_connected`: this machine has no login, and nothing was sent;
 * - `no_answer`: nothing answered in time, or the answer was not one this CLI reads;
 * - `plan`: the workspace's plan does not include chaos runs;
 * - `refused`: any other answer outside 2xx, with its `status` and `code`.
 *
 * `message` is one line for the user.
 */
export interface ChaosFailure {
  ok: false
  reason: 'not_connected' | 'no_answer' | 'plan' | 'refused'
  status?: number
  code?: string
  message: string
}
export type ChaosResult<T> = { ok: true; data: T } | ChaosFailure

/** What the workspace answered for an uploaded run. The report files show it; without an upload they show none of it. */
export type ServerExtras = ChaosRunCreateResponse

/** The filters of the run list, each an exact match. */
export interface ChaosRunListQuery {
  experiment?: string
  experimentHash?: string
  commit?: string
  project?: string
  harness?: string
  limit?: number
  cursor?: string
}

type Answer = { status: number; body: Record<string, unknown> | null }
/** A response schema, as much of it as is used here. */
type Reads<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } }

const BASE = '/api/v1/chaos'
const id = encodeURIComponent

async function send(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Answer | ChaosFailure> {
  const cp = await controlPlaneLogin()
  if (!cp) return { ok: false, reason: 'not_connected', message: 'this machine is not connected to a workspace (`intutic login`)' }
  try {
    return await controlPlaneRequest(cp, method, `${BASE}${path}`, body)
  } catch (err) {
    return { ok: false, reason: 'no_answer', message: `no answer from ${cp.url} (${err instanceof Error ? err.message : String(err)})` }
  }
}

function read<T>(schema: Reads<T>, answer: Answer | ChaosFailure): ChaosResult<T> {
  if ('ok' in answer) return answer
  const { status, body } = answer
  if (status >= 200 && status < 300) {
    const parsed = schema.safeParse(body)
    if (parsed.success) return { ok: true, data: parsed.data }
    return { ok: false, reason: 'no_answer', status, message: `the workspace answered ${status} with something this CLI does not read; it may be newer than the CLI` }
  }
  const code = typeof body?.code === 'string' ? body.code : undefined
  // `detail` says what is missing (a scope, a role). A server's words go to a terminal: one line, no control characters.
  const words = [body?.detail, body?.error].find((w): w is string => typeof w === 'string' && w !== '') ?? 'the workspace refused'
  const said = `${words.replace(/\p{Cc}+/gu, ' ').slice(0, 300)} (${status}${code ? ` ${code}` : ''})`
  const plan = status === 403 && code === 'FEATURE_NOT_AVAILABLE'
  return {
    ok: false,
    reason: plan ? 'plan' : 'refused',
    status,
    ...(code ? { code } : {}),
    message: plan ? `this workspace's plan does not include chaos runs: ${said}` : said,
  }
}

/**
 * `POST /api/v1/chaos/runs`. The same run uploaded twice is refused with 409
 * and the stored run's id; the answer is then that run's id and check.
 */
export async function uploadRun(summary: ChaosRunCreate): Promise<ChaosResult<ChaosRunCreateResponse>> {
  const answer = await send('POST', '/runs', summary)
  if (!('ok' in answer) && answer.status === 409 && typeof answer.body?.chaosRunId === 'string') {
    const stored = await getRun(answer.body.chaosRunId)
    return stored.ok ? { ok: true, data: { chaosRunId: stored.data.run.chaosRunId, check: stored.data.run.check } } : stored
  }
  return read(ChaosRunCreateResponse, answer)
}

/** `GET /api/v1/chaos/runs`: the workspace's runs, newest first. */
export async function listRuns(query: ChaosRunListQuery = {}): Promise<ChaosResult<ChaosRunListResponse>> {
  const given = Object.entries(query).flatMap(([key, value]) => (value === undefined ? [] : [[key, String(value)]]))
  const search = new URLSearchParams(given).toString()
  return read(ChaosRunListResponse, await send('GET', `/runs${search ? `?${search}` : ''}`))
}

/** `GET /api/v1/chaos/runs/:chaosRunId`: one run with its evidence and its trials. */
export async function getRun(chaosRunId: string): Promise<ChaosResult<ChaosRunDetailResponse>> {
  return read(ChaosRunDetailResponse, await send('GET', `/runs/${id(chaosRunId)}`))
}

/**
 * `GET /api/v1/chaos/runs/:chaosRunId/compare`. `withRun` is a run id, or
 * `previous` for the run before this one. Runs of two experiments are refused
 * with 409 `EXPERIMENT_MISMATCH` unless `force`.
 */
export async function compareRuns(chaosRunId: string, withRun: string, force = false): Promise<ChaosResult<ChaosCompareResponse>> {
  const search = new URLSearchParams({ with: withRun, ...(force ? { force: 'true' } : {}) })
  return read(ChaosCompareResponse, await send('GET', `/runs/${id(chaosRunId)}/compare?${search}`))
}

/** `GET /api/v1/chaos/runs/:chaosRunId/suggestions`. */
export async function getSuggestions(chaosRunId: string): Promise<ChaosResult<ChaosSuggestionListResponse>> {
  return read(ChaosSuggestionListResponse, await send('GET', `/runs/${id(chaosRunId)}/suggestions`))
}

/** `POST /api/v1/chaos/runs/:chaosRunId/trials`: the run in the path is the one before the change. */
export async function recordTrial(beforeRunId: string, afterRunId: string, suggestionId: string): Promise<ChaosResult<ChaosTrialCreateResponse>> {
  return read(ChaosTrialCreateResponse, await send('POST', `/runs/${id(beforeRunId)}/trials`, { afterRunId, suggestionId }))
}

/** `POST /api/v1/chaos/trials/:chaosTrialId/publish`. */
export async function publishTrial(chaosTrialId: string): Promise<ChaosResult<ChaosTrialPublishResponse>> {
  return read(ChaosTrialPublishResponse, await send('POST', `/trials/${id(chaosTrialId)}/publish`, {}))
}

/** `GET /api/v1/chaos/drafts/incident/:incidentId`: a draft experiment for a person to complete. */
export async function getIncidentDraft(incidentId: string): Promise<ChaosResult<ChaosIncidentDraftResponse>> {
  return read(ChaosIncidentDraftResponse, await send('GET', `/drafts/incident/${id(incidentId)}`))
}
