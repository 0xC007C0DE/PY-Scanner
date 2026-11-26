import type { CoilFields, ParseResult } from '../types'

const EMPTY_FIELDS: CoilFields = {
  antiFakeCode: '',
  orderNo: '',
  productName: '',
  productGrade: '',
  standard: '',
  grade: '',
  furnaceNo: '',
  coilNo: '',
  spec: '',
  netWeightKg: null,
  grossWeightKg: null,
  date: '',
  coatingWeight: '',
  surfaceState: '',
  surfaceTreatment: '',
}

const COIL_NUMBER_PATTERN = /^[HVBE]\d{8}[\dA-Z]$/

export function isValidCoilNumber(value: string): boolean {
  return COIL_NUMBER_PATTERN.test(value)
}

function emptyFields(): CoilFields {
  return { ...EMPTY_FIELDS }
}

export function parseBarcode(raw: string): ParseResult {
  const text = raw.replace(/\r\n/g, '\n').trim()
  const fields = emptyFields()
  fields.coilNo = text
  return { barcodeType: '一维码', fields }
}
