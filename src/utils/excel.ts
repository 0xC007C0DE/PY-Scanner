import * as XLSX from 'xlsx'
import type { ScanRecord } from '../types'

export function exportRecords(records: ScanRecord[]): void {
  const rows = records.map((item) => ({
    母卷号: item.coilNo,
    吨数: item.netWeightKg != null ? Number((item.netWeightKg / 1000).toFixed(3)) : '-',
    实际库位: `Y${item.row.toString().padStart(2, '0')}-${item.layer
      .toString()
      .padStart(2, '0')}-${item.slot.toString().padStart(2, '0')}`,
    时间: item.scannedAt,
  }))

  const sheet = XLSX.utils.json_to_sheet(rows)
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, sheet, '仓库盘点记录')

  const now = new Date()
  const dateStr = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日`
  const timeStr = `${now.getHours().toString().padStart(2, '0')}${now
    .getMinutes()
    .toString()
    .padStart(2, '0')}${now.getSeconds().toString().padStart(2, '0')}`
  XLSX.writeFile(workbook, `${dateStr}仓库盘点数据-${timeStr}.xlsx`)
}
