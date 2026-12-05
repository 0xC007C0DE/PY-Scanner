export type BarcodeType = '二维码' | '一维码'
export type CollectionMethod = '条码扫描' | 'OCR识别' | '手动录入'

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

export type ImageBounds = {
  x: number
  y: number
  width: number
  height: number
  imageWidth: number
  imageHeight: number
  corners?: Array<{ x: number; y: number }>
}

export type ScanRecord = CoilFields & {
  id?: number
  row: number
  layer: number
  slot: number
  location: string
  image: Blob | null
  imageBounds?: ImageBounds | null
  collectionMethod: CollectionMethod
  barcodeType: BarcodeType
  rawContent: string
  scannedAt: string
}

export type ParseResult = {
  barcodeType: BarcodeType
  fields: CoilFields
}
