import type { Location, ScanRecord } from '../types'

const LOCATION_KEY = 'coil-inventory-last-location'
const DATABASE_NAME = 'coil-inventory'
const DATABASE_VERSION = 1
const RECORDS_STORE = 'records'

let databasePromise: Promise<IDBDatabase> | null = null

export const DEFAULT_LOCATION: Location = { row: 1, layer: 1, slot: 1 }
export const LOCATION_LIMITS = {
  row: { min: 0, max: 99 },
  layer: { min: 1, max: 3 },
  slot: { min: 1, max: 22 },
} as const

export function clampLocationValue(part: keyof Location, value: number): number {
  const integer = Number.isFinite(value) ? Math.trunc(value) : DEFAULT_LOCATION[part]
  const { min, max } = LOCATION_LIMITS[part]
  return Math.min(max, Math.max(min, integer))
}

function normalizeLocationValue(part: keyof Location, value: number): number {
  return Number.isFinite(value) ? Math.trunc(value) : DEFAULT_LOCATION[part]
}

export function formatLocation(location: Location): string {
  return `${location.row}-${location.layer}-${location.slot}`
}

export function getNextAutomaticLocation(location: Location, reverse = false): Location {
  const isForward = (location.row % 2 !== 0) !== reverse
  const slotIndex = isForward
    ? location.slot - LOCATION_LIMITS.slot.min
    : LOCATION_LIMITS.slot.max - location.slot
  const firstLayer = isForward
    ? LOCATION_LIMITS.layer.min
    : LOCATION_LIMITS.layer.min + 1
  const secondLayer = isForward
    ? LOCATION_LIMITS.layer.min + 1
    : LOCATION_LIMITS.layer.min

  if (location.layer === firstLayer) {
    return { ...location, layer: secondLayer }
  }

  const nextSlotIndex = slotIndex + 1
  const slotCount = LOCATION_LIMITS.slot.max - LOCATION_LIMITS.slot.min + 1
  if (nextSlotIndex < slotCount) {
    return {
      row: location.row,
      layer: firstLayer,
      slot: isForward
        ? LOCATION_LIMITS.slot.min + nextSlotIndex
        : LOCATION_LIMITS.slot.max - nextSlotIndex,
    }
  }

  const nextRow =
    location.row >= LOCATION_LIMITS.row.max
      ? LOCATION_LIMITS.row.min
      : location.row + 1
  const nextRowIsForward = (nextRow % 2 !== 0) !== reverse
  const nextRowFirstLayer = nextRowIsForward
    ? LOCATION_LIMITS.layer.min
    : LOCATION_LIMITS.layer.min + 1
  return {
    row: nextRow,
    layer: nextRowFirstLayer,
    slot: nextRowIsForward ? LOCATION_LIMITS.slot.min : LOCATION_LIMITS.slot.max,
  }
}

export function getRecordsStorageSize(records: ScanRecord[]): number {
  const metadata = records.map((record) => {
    const { image: _image, ...savedRecord } = record
    return savedRecord
  })
  const metadataSize = new TextEncoder().encode(JSON.stringify(metadata)).byteLength
  return metadataSize + records.reduce((size, record) => size + (record.image?.size ?? 0), 0)
}

function openRecordsDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('当前浏览器不支持 IndexedDB'))
  }

  if (databasePromise) return databasePromise

  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains(RECORDS_STORE)) {
        const store = database.createObjectStore(RECORDS_STORE, {
          keyPath: 'id',
          autoIncrement: true,
        })
        store.createIndex('coilNo', 'coilNo', { unique: false })
      }
    }
    request.onsuccess = () => {
      const database = request.result
      database.onversionchange = () => {
        database.close()
        databasePromise = null
      }
      resolve(database)
    }
    request.onerror = () => {
      databasePromise = null
      reject(request.error ?? new Error('无法打开扫描记录数据库'))
    }
  })

  return databasePromise
}

export async function loadRecords(): Promise<ScanRecord[]> {
  const database = await openRecordsDatabase()

  return new Promise((resolve, reject) => {
    const transaction = database.transaction(RECORDS_STORE, 'readonly')
    const store = transaction.objectStore(RECORDS_STORE)
    let records: ScanRecord[] = []

    transaction.oncomplete = () => {
      resolve(records)
    }
    transaction.onerror = () => {
      reject(transaction.error ?? new Error('读取扫描记录失败'))
    }
    transaction.onabort = () => {
      reject(transaction.error ?? new Error('读取扫描记录失败'))
    }

    const recordsRequest = store.getAll()
    recordsRequest.onsuccess = () => {
      records = recordsRequest.result as ScanRecord[]
    }
  })
}

export async function saveRecord(record: ScanRecord): Promise<ScanRecord> {
  const database = await openRecordsDatabase()

  return new Promise((resolve, reject) => {
    const transaction = database.transaction(RECORDS_STORE, 'readwrite')
    const store = transaction.objectStore(RECORDS_STORE)
    let savedRecord: ScanRecord | null = null

    transaction.oncomplete = () => {
      if (!savedRecord) {
        reject(new Error('扫描记录未能保存'))
        return
      }
      resolve(savedRecord)
    }
    transaction.onerror = () => {
      reject(transaction.error ?? new Error('保存扫描记录失败'))
    }
    transaction.onabort = () => {
      reject(transaction.error ?? new Error('保存扫描记录失败'))
    }

    const existingRequest = store.index('coilNo').getAllKeys(record.coilNo)
    existingRequest.onsuccess = () => {
      for (const key of existingRequest.result) {
        store.delete(key)
      }
      const recordToStore = { ...record }
      delete recordToStore.id
      const addRequest = store.add(recordToStore)
      addRequest.onsuccess = () => {
        savedRecord = { ...record, id: Number(addRequest.result) }
      }
    }
  })
}

export function loadLastLocation(): Location {
  try {
    const raw = localStorage.getItem(LOCATION_KEY)
    if (!raw) return { ...DEFAULT_LOCATION }
    const parsed = JSON.parse(raw) as Location
    return {
      row: clampLocationValue('row', normalizeLocationValue('row', parsed.row)),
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

export async function clearAllData(): Promise<void> {
  const database = await openRecordsDatabase()
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(RECORDS_STORE, 'readwrite')
    transaction.objectStore(RECORDS_STORE).clear()
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => {
      reject(transaction.error ?? new Error('清空扫描记录失败'))
    }
    transaction.onabort = () => {
      reject(transaction.error ?? new Error('清空扫描记录失败'))
    }
  })
  try {
    localStorage.removeItem(LOCATION_KEY)
  } catch (error) {
    throw error instanceof Error ? error : new Error('清理本地库位数据失败')
  }
}
