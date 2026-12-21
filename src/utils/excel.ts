import { strToU8, zip } from 'fflate'
import type { Zippable } from 'fflate'
import type { ImageBounds, ScanRecord } from '../types'

const IMAGE_COLUMN = 5
const IMAGE_MAX_WIDTH = 170
const IMAGE_MAX_HEIGHT = 48
const IMAGE_ROW_HEIGHT = 38
const EMU_PER_PIXEL = 9525
const XLSX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

type ImageExtension = 'jpeg' | 'png' | 'gif'

type EmbeddedImage = {
  extension: ImageExtension
  filename: string
  data: Uint8Array
  width: number
  height: number
  row: number
}

export type ExportProgress =
  | { phase: 'preparing'; completed: number; total: number }
  | { phase: 'compressing' }

function getImageExtension(image: Blob): ImageExtension {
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

async function addImageBoundsOverlay(image: Blob, bounds: ImageBounds): Promise<Blob> {
  const bitmap = await createImageBitmap(image)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法创建图片标注 canvas context')

    context.drawImage(bitmap, 0, 0)
    const scaleX = bitmap.width / bounds.imageWidth
    const scaleY = bitmap.height / bounds.imageHeight
    const corners = bounds.corners?.length
      ? bounds.corners
      : [
          { x: bounds.x, y: bounds.y },
          { x: bounds.x + bounds.width, y: bounds.y },
          { x: bounds.x + bounds.width, y: bounds.y + bounds.height },
          { x: bounds.x, y: bounds.y + bounds.height },
        ]
    context.beginPath()
    context.moveTo(corners[0].x * scaleX, corners[0].y * scaleY)
    for (const corner of corners.slice(1)) {
      context.lineTo(corner.x * scaleX, corner.y * scaleY)
    }
    context.closePath()
    context.strokeStyle = '#2563eb'
    context.lineWidth = 3
    context.stroke()

    return await new Promise<Blob>((resolve, reject) => {
      try {
        canvas.toBlob(
          (blob) => blob
            ? resolve(blob)
            : reject(new Error('导出图片时无法编码蓝色定位框')),
          'image/jpeg',
          0.9,
        )
      } catch (error) {
        reject(error)
      }
    })
  } finally {
    bitmap.close()
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function getColumnName(columnNumber: number): string {
  let number = columnNumber
  let name = ''
  while (number > 0) {
    const remainder = (number - 1) % 26
    name = String.fromCharCode(65 + remainder) + name
    number = Math.floor((number - 1) / 26)
  }
  return name
}

function createCell(reference: string, value: string | number): string {
  if (typeof value === 'number') {
    return `<c r="${reference}"><v>${value}</v></c>`
  }
  return `<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(
    value,
  )}</t></is></c>`
}

function createImageDrawing(images: EmbeddedImage[]): string {
  const anchors = images
    .map((image, index) => {
      const relationshipId = `rId${index + 1}`
      const width = Math.round(image.width * EMU_PER_PIXEL)
      const height = Math.round(image.height * EMU_PER_PIXEL)
      const row = image.row - 1
      return `<xdr:oneCellAnchor><xdr:from><xdr:col>${IMAGE_COLUMN}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="${width}" cy="${height}"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${index + 1}" name="Scan image ${
        index + 1
      }"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="${relationshipId}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${width}" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>`
    })
    .join('')
  return `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${anchors}</xdr:wsDr>`
}

function createZip(files: Zippable): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    zip(files, { level: 6 }, (error, data) => {
      if (error) reject(error)
      else resolve(data)
    })
  })
}

function getFileName(): string {
  const now = new Date()
  const dateStr = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日`
  const timeStr = `${now.getHours().toString().padStart(2, '0')}${
    now.getMinutes().toString().padStart(2, '0')}${
    now.getSeconds().toString().padStart(2, '0')}`
  return `${dateStr}仓库盘点数据(${timeStr}).xlsx`
}

export async function exportRecords(
  records: ScanRecord[],
  onProgress?: (progress: ExportProgress) => void,
): Promise<void> {
  const images: EmbeddedImage[] = []
  const dataRows: string[] = []

  onProgress?.({ phase: 'preparing', completed: 0, total: records.length })
  for (const [index, item] of records.entries()) {
    const rowNumber = index + 2
    const tons =
      item.netWeightKg != null ? Number((item.netWeightKg / 1000).toFixed(3)) : '-'
    const location = `Y${item.row.toString().padStart(2, '0')}-${item.layer
      .toString()
      .padStart(2, '0')}-${item.slot.toString().padStart(2, '0')}`
    const values: (string | number)[] = [
      item.coilNo,
      tons,
      location,
      item.scannedAt,
      item.collectionMethod ?? '',
      '',
    ]
    const cells = values
      .map((value, columnIndex) =>
        createCell(`${getColumnName(columnIndex + 1)}${rowNumber}`, value),
      )
      .join('')

    if (item.image) {
      const image = item.imageBounds
        ? await addImageBoundsOverlay(item.image, item.imageBounds)
        : item.image
      const bitmap = await createImageBitmap(image)
      const scale = Math.min(
        1,
        IMAGE_MAX_WIDTH / bitmap.width,
        IMAGE_MAX_HEIGHT / bitmap.height,
      )
      const width = bitmap.width * scale
      const height = bitmap.height * scale
      bitmap.close()

      const imageNumber = images.length + 1
      const extension = getImageExtension(image)
      images.push({
        extension,
        filename: `image${imageNumber}.${extension}`,
        data: new Uint8Array(await image.arrayBuffer()),
        width,
        height,
        row: rowNumber,
      })
    }

    const rowHeight = item.image ? ` ht="${IMAGE_ROW_HEIGHT}" customHeight="1"` : ''
    dataRows.push(`<row r="${rowNumber}"${rowHeight}>${cells}</row>`)
    if ((index + 1) % 10 === 0 || index === records.length - 1) {
      onProgress?.({
        phase: 'preparing',
        completed: index + 1,
        total: records.length,
      })
    }
    if ((index + 1) % 20 === 0) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    }
  }

  const headers = ['钢卷号', '吨数', '实际库位', '记录时间', '采集方式', '采集照片']
  const headerCells = headers
    .map((header, index) => createCell(`${getColumnName(index + 1)}1`, header))
    .join('')
  const columns = [18, 12, 16, 22, 14, 28]
    .map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`)
    .join('')

  const files: Zippable = {
    '[Content_Types].xml': strToU8(
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>${
        images.length
          ? `<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>${[
              ...new Set(images.map((image) => image.extension)),
            ]
              .map((extension) => {
                const contentType = extension === 'jpeg' ? 'image/jpeg' : `image/${extension}`
                return `<Default Extension="${extension}" ContentType="${contentType}"/>`
              })
              .join('')}`
          : ''
      }</Types>`,
    ),
    '_rels/.rels': strToU8(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    ),
    'xl/workbook.xml': strToU8(
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="盘点表" sheetId="1" r:id="rId1"/></sheets></workbook>',
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    ),
    'xl/worksheets/sheet1.xml': strToU8(
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><cols>${columns}</cols><sheetData><row r="1" ht="22" customHeight="1">${headerCells}</row>${dataRows.join(
        '',
      )}</sheetData>${images.length ? '<drawing r:id="rId1"/>' : ''}</worksheet>`,
    ),
  }

  if (images.length) {
    files['xl/worksheets/_rels/sheet1.xml.rels'] = strToU8(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>',
    )
    files['xl/drawings/drawing1.xml'] = strToU8(createImageDrawing(images))
    files['xl/drawings/_rels/drawing1.xml.rels'] = strToU8(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${images
        .map(
          (image, index) =>
            `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${image.filename}"/>`,
        )
        .join('')}</Relationships>`,
    )
    for (const image of images) {
      files[`xl/media/${image.filename}`] = image.data
    }
  }

  onProgress?.({ phase: 'compressing' })
  const buffer = await createZip(files)
  const url = URL.createObjectURL(new Blob([buffer], { type: XLSX_MIME_TYPE }))
  const link = document.createElement('a')
  link.href = url
  link.download = getFileName()
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
