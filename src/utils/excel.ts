import { Workbook } from 'exceljs'
import type { ScanRecord } from '../types'

const IMAGE_COLUMN = 4
const IMAGE_MAX_WIDTH = 170
const IMAGE_MAX_HEIGHT = 48
const IMAGE_ROW_HEIGHT = 38
const XLSX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

function getImageExtension(image: Blob): 'jpeg' | 'png' | 'gif' {
  switch (image.type.toLowerCase()) {
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpeg'
    case 'image/png':
      return 'png'
    case 'image/gif':
      return 'gif'
    default:
      throw new Error(`不支持导出图片格式：${image.type || '未知格式'}`)
  }
}

async function getImageDimensions(image: Blob): Promise<{ width: number; height: number }> {
  const bitmap = await createImageBitmap(image)
  const { width, height } = bitmap
  bitmap.close()
  return { width, height }
}

function getFileName(): string {
  const now = new Date()
  const dateStr = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日`
  const timeStr = `${now.getHours().toString().padStart(2, '0')}${
    now.getMinutes().toString().padStart(2, '0')}${
    now.getSeconds().toString().padStart(2, '0')}`
  return `${dateStr}仓库盘点数据(${timeStr}).xlsx`
}

export async function exportRecords(records: ScanRecord[]): Promise<void> {
  const workbook = new Workbook()
  workbook.creator = 'PY-Scanner'
  const sheet = workbook.addWorksheet('盘点表')
  sheet.columns = [
    { header: '钢卷号', key: 'coilNo', width: 18 },
    { header: '吨数', key: 'tons', width: 12 },
    { header: '实际库位', key: 'location', width: 16 },
    { header: '记录时间', key: 'scannedAt', width: 22 },
    { header: '扫描图片', key: 'image', width: 28 },
  ]

  for (const [index, item] of records.entries()) {
    const row = sheet.addRow({
      coilNo: item.coilNo,
      tons: item.netWeightKg != null ? Number((item.netWeightKg / 1000).toFixed(3)) : '-',
      location: `Y${item.row.toString().padStart(2, '0')}-${item.layer
        .toString()
        .padStart(2, '0')}-${item.slot.toString().padStart(2, '0')}`,
      scannedAt: item.scannedAt,
      image: '',
    })

    if (!item.image) continue

    const dimensions = await getImageDimensions(item.image)
    const scale = Math.min(
      1,
      IMAGE_MAX_WIDTH / dimensions.width,
      IMAGE_MAX_HEIGHT / dimensions.height,
    )
    const imageId = workbook.addImage({
      buffer: await item.image.arrayBuffer(),
      extension: getImageExtension(item.image),
    })
    sheet.addImage(imageId, {
      tl: { col: IMAGE_COLUMN, row: index + 1 },
      ext: {
        width: dimensions.width * scale,
        height: dimensions.height * scale,
      },
      editAs: 'oneCell',
    })
    row.height = IMAGE_ROW_HEIGHT
  }

  const buffer = await workbook.xlsx.writeBuffer()
  const url = URL.createObjectURL(new Blob([buffer], { type: XLSX_MIME_TYPE }))
  const link = document.createElement('a')
  link.href = url
  link.download = getFileName()
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
