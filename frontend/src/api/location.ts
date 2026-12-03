import { getInitData } from '../platform/messenger'
import { env } from '../config/env'

const API_BASE_URL = env.apiBaseUrl

export type LocationRequestStatus = 'pending' | 'sent' | 'received' | 'expired' | 'failed'

export interface LocationRequestResult {
  requestId: string
  status: LocationRequestStatus
  latitude?: number
  longitude?: number
  expiresAt: string
  error?: string
}

function initDataHeaders(): Record<string, string> {
  const initData = getInitData()
  return initData ? { 'X-Init-Data': initData } : {}
}

export async function requestMaxLocation(sessionId?: string): Promise<LocationRequestResult> {
  const headers: Record<string, string> = { ...initDataHeaders() }
  if (sessionId) headers['X-Session-Id'] = sessionId
  const response = await fetch(`${API_BASE_URL}/api/v1/location/request`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(env.apiRequestTimeoutMs),
  })
  const body = await response.json().catch(() => ({} as any))
  if (!response.ok) {
    throw new Error(body?.error || `Не удалось запросить геолокацию (${response.status})`)
  }
  return body as LocationRequestResult
}

export async function getMaxLocationStatus(requestId: string): Promise<LocationRequestResult> {
  const response = await fetch(`${API_BASE_URL}/api/v1/location/status/${encodeURIComponent(requestId)}`, {
    headers: initDataHeaders(),
    signal: AbortSignal.timeout(env.apiRequestTimeoutMs),
  })
  const body = await response.json().catch(() => ({} as any))
  if (!response.ok) {
    throw new Error(body?.error || `Не удалось получить геолокацию (${response.status})`)
  }
  return body as LocationRequestResult
}

export async function getActiveMaxLocation(): Promise<LocationRequestResult | null> {
  const response = await fetch(`${API_BASE_URL}/api/v1/location/active`, {
    headers: initDataHeaders(),
    signal: AbortSignal.timeout(env.apiRequestTimeoutMs),
  })
  if (response.status === 204) return null
  const body = await response.json().catch(() => ({} as any))
  if (!response.ok) {
    throw new Error(body?.error || `Не удалось получить геолокацию (${response.status})`)
  }
  return body as LocationRequestResult
}
