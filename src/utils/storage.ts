import type { Location, ScanRecord } from '../types'

const RECORDS_KEY = 'coil-inventory-records'
const LOCATION_KEY = 'coil-inventory-last-location'

export const DEFAULT_LOCATION: Location = { row: 1, layer: 1, slot: 1 }
export const LOCATION_LIMITS = {
  layer: { min: 1, max: 3 },
  slot: { min: 1, max: 22 },
} as const

export function clampLocationValue(part: keyof Location, value: number): number {
  const integer = Number.isFinite(value) ? Math.trunc(value) : DEFAULT_LOCATION[part]
  if (part === 'row') return Math.max(0, integer)
  const { min, max } = LOCATION_LIMITS[part]
  return Math.min(max, Math.max(min, integer))
}

function normalizeLocationValue(part: keyof Location, value: number): number {
  return Number.isFinite(value) ? Math.trunc(value) : DEFAULT_LOCATION[part]
}

export function formatLocation(location: Location): string {
  return `${location.row}-${location.layer}-${location.slot}`
}

export function getRecordsStorageSize(records: ScanRecord[]): number {
  return new TextEncoder().encode(JSON.stringify(records)).byteLength
}

export function loadRecords(): ScanRecord[] {
  try {
    const raw = localStorage.getItem(RECORDS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as ScanRecord[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function saveRecords(records: ScanRecord[]): void {
  try {
    localStorage.setItem(RECORDS_KEY, JSON.stringify(records))
  } catch {
    // 存储空间不足等异常时静默失败，避免中断扫码流程
  }
}

export function loadLastLocation(): Location {
  try {
    const raw = localStorage.getItem(LOCATION_KEY)
    if (!raw) return { ...DEFAULT_LOCATION }
    const parsed = JSON.parse(raw) as Location
    return {
      row: normalizeLocationValue('row', parsed.row),
      layer: normalizeLocationValue('layer', parsed.layer),
      slot: normalizeLocationValue('slot', parsed.slot),
    }
  } catch {
    return { ...DEFAULT_LOCATION }
  }
}

export function saveLastLocation(location: Location): void {
  localStorage.setItem(LOCATION_KEY, JSON.stringify(location))
}

export function clearAllData(): void {
  localStorage.removeItem(RECORDS_KEY)
}
