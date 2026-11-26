export type BarcodeType = '二维码' | '一维码'

export type CoilFields = {
  antiFakeCode: string
  orderNo: string
  productName: string
  productGrade: string
  standard: string
  grade: string
  furnaceNo: string
  coilNo: string
  spec: string
  netWeightKg: number | null
  grossWeightKg: number | null
  date: string
  coatingWeight: string
  surfaceState: string
  surfaceTreatment: string
}

export type Location = {
  row: number
  layer: number
  slot: number
}

export type ScanRecord = CoilFields & {
  row: number
  layer: number
  slot: number
  location: string
  barcodeType: BarcodeType
  rawContent: string
  scannedAt: string
}

export type ParseResult = {
  barcodeType: BarcodeType
  fields: CoilFields
}
