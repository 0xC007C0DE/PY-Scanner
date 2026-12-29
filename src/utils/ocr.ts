import { readBarcodes, type ReaderOptions } from 'zxing-wasm/reader'
import { isValidCoilNumber } from './parser'

type OcrWorker = Awaited<ReturnType<typeof import('tesseract.js').createWorker>>
type OcrData = Awaited<ReturnType<OcrWorker['recognize']>>['data']
type OcrWord = ReturnType<typeof getWords>[number]
type PsmValue = NonNullable<Parameters<OcrWorker['setParameters']>[0]>['tessedit_pageseg_mode']

export const COIL_OCR_CONFIDENCE_THRESHOLD = 0
const MIN_NET_WEIGHT_KG = 5000
const MAX_NET_WEIGHT_KG = 15000
const MAX_SKEW_DEG = 15
const MIN_SKEW_DEG = 0.5
const DESKEW_MAX_WIDTH = 640
const OCR_MIN_WIDTH = 1200
const OCR_MAX_PIXELS = 4_000_000
const OCR_MAX_SIDE = 2400
const OCR_ORIENTATIONS = [0, 90, 180, 270]

const DIGIT_CONFUSIONS: Record<string, string> = {
  O: '0',
  Q: '0',
  I: '1',
  L: '1',
  B: '8',
  Z: '2',
  S: '5',
}

const BARCODE_FORMATS: ReaderOptions['formats'] = [
  'Code128',
  'Code39',
  'Code93',
  'ITF',
  'Codabar',
  'EAN13',
  'EAN8',
  'UPCA',
  'UPCE',
  'QRCode',
]

let workerPromise: Promise<OcrWorker> | null = null
let defaultPsm: PsmValue | null = null

type ActiveWeightRecognition = {
  cancelled: boolean
  workerPromise: Promise<OcrWorker> | null
  worker: OcrWorker | null
  rejectCancelled: (reason: Error) => void
}

let activeWeightRecognition: ActiveWeightRecognition | null = null

type CoilCandidate = {
  word: OcrWord
  coilNo: string
  confidence: number
  validFormat: boolean
}

type CandidateSummary = Omit<CoilCandidate, 'word'> & {
  nearbyWeightKg: number | null
}

type SingleImageResult = Awaited<ReturnType<typeof recognizeSingleImage>>

export type NetWeightRecognitionResult = {
  netWeightKg: number | null
  coilNo: string | null
  failureReason: string | null
}

export type CoilRecognitionResult = {
  text: string
  coilNo: string | null
  coilConfidence: number | null
  netWeightKg: number | null
  candidates: CandidateSummary[]
  failureReasons: Array<'ambiguous' | 'low-confidence' | 'invalid-format' | 'not-found'>
  source: 'barcode' | 'ocr'
}

function getWorker(): Promise<OcrWorker> {
  if (!workerPromise) {
    const pending = (async () => {
      const { createWorker, OEM, PSM } = await import('tesseract.js')
      defaultPsm = PSM.SPARSE_TEXT
      const worker = await createWorker('eng', OEM.LSTM_ONLY, undefined, {
        load_system_dawg: '0',
        load_freq_dawg: '0',
        load_unambig_dawg: '0',
        load_punc_dawg: '0',
        load_number_dawg: '0',
      })
      await worker.setParameters({
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
        tessedit_pageseg_mode: defaultPsm,
        user_defined_dpi: '300',
      })
      return worker
    })()
    workerPromise = pending
    void pending.catch(() => {
      if (workerPromise === pending) {
        workerPromise = null
        defaultPsm = null
      }
    })
  }
  return workerPromise
}

function getWords(blocks: OcrData['blocks']) {
  return (
    blocks?.flatMap((block) =>
      block.paragraphs.flatMap((paragraph) =>
        paragraph.lines.flatMap((line) => line.words),
      ),
    ) ?? []
  )
}

function getRotatedSize(width: number, height: number, angleDeg: number) {
  const rad = (angleDeg * Math.PI) / 180
  const cos = Math.abs(Math.cos(rad))
  const sin = Math.abs(Math.sin(rad))
  return {
    width: Math.max(1, Math.ceil(width * cos + height * sin)),
    height: Math.max(1, Math.ceil(width * sin + height * cos)),
  }
}

function enhanceGrayscale(context: CanvasRenderingContext2D, width: number, height: number) {
  const imageData = context.getImageData(0, 0, width, height)
  const pixels = imageData.data
  const histogram = new Uint32Array(256)
  const values = new Uint8Array(width * height)

  for (let index = 0, pixel = 0; pixel < values.length; pixel += 1, index += 4) {
    // 取三通道最大值作为墨迹深度：红色表头等彩色底纹会变浅，深色文字仍保持深
    const ink = Math.max(pixels[index], pixels[index + 1], pixels[index + 2])
    values[pixel] = ink
    histogram[ink] += 1
  }

  let accumulated = 0
  const lowTarget = values.length * 0.01
  const highTarget = values.length * 0.99
  let low = 0
  let high = 255
  for (let level = 0; level < 256; level += 1) {
    accumulated += histogram[level]
    if (low === 0 && accumulated >= lowTarget) low = level
    if (accumulated >= highTarget) {
      high = level
      break
    }
  }
  const range = Math.max(1, high - low)

  for (let index = 0, pixel = 0; pixel < values.length; pixel += 1, index += 4) {
    const normalized = Math.max(0, Math.min(255, Math.round(((values[pixel] - low) * 255) / range)))
    pixels[index] = normalized
    pixels[index + 1] = normalized
    pixels[index + 2] = normalized
  }
  context.putImageData(imageData, 0, 0)
}

function renderRotated(
  bitmap: ImageBitmap,
  angleDeg: number,
  options: { maxWidth?: number; enhance?: boolean } = {},
): HTMLCanvasElement {
  const size = getRotatedSize(bitmap.width, bitmap.height, angleDeg)
  let scale = 1
  if (options.maxWidth && size.width > options.maxWidth) {
    scale = options.maxWidth / size.width
  }
  if (options.enhance) {
    if (size.width * scale < OCR_MIN_WIDTH) {
      scale *= Math.min(2, OCR_MIN_WIDTH / (size.width * scale))
    }
    const pixelCount = size.width * scale * (size.height * scale)
    if (pixelCount > OCR_MAX_PIXELS) {
      scale *= Math.sqrt(OCR_MAX_PIXELS / pixelCount)
    }
    const maxSide = Math.max(size.width, size.height) * scale
    if (maxSide > OCR_MAX_SIDE) {
      scale *= OCR_MAX_SIDE / maxSide
    }
  }

  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(size.width * scale))
  canvas.height = Math.max(1, Math.round(size.height * scale))
  const context = canvas.getContext('2d', {
    willReadFrequently: Boolean(options.enhance),
  })
  if (!context) throw new Error('无法创建 OCR 旋转画布')

  context.fillStyle = '#fff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.translate(canvas.width / 2, canvas.height / 2)
  context.rotate((angleDeg * Math.PI) / 180)
  context.scale(scale, scale)
  context.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2)

  if (options.enhance) enhanceGrayscale(context, canvas.width, canvas.height)
  return canvas
}

function otsuThreshold(values: Uint8Array): number {
  const histogram = new Uint32Array(256)
  for (let index = 0; index < values.length; index += 1) {
    histogram[values[index]] += 1
  }
  let totalWeight = 0
  let totalSum = 0
  for (let level = 0; level < 256; level += 1) {
    totalWeight += histogram[level]
    totalSum += level * histogram[level]
  }

  let weightBelow = 0
  let sumBelow = 0
  let bestVariance = -1
  let threshold = 128
  for (let level = 0; level < 256; level += 1) {
    weightBelow += histogram[level]
    if (weightBelow === 0) continue
    const weightAbove = totalWeight - weightBelow
    if (weightAbove === 0) break
    sumBelow += level * histogram[level]
    const meanBelow = sumBelow / weightBelow
    const meanAbove = (totalSum - sumBelow) / weightAbove
    const variance = weightBelow * weightAbove * (meanBelow - meanAbove) ** 2
    if (variance > bestVariance) {
      bestVariance = variance
      threshold = level
    }
  }
  return threshold
}

function projectionScore(
  dark: Uint8Array,
  width: number,
  height: number,
  angleDeg: number,
): number {
  const rad = (angleDeg * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const centerX = width / 2
  const centerY = height / 2
  const rowCounts = new Float64Array(height)

  for (let y = 0; y < height; y += 1) {
    const dy = y - centerY
    for (let x = 0; x < width; x += 1) {
      const dx = x - centerX
      const sourceX = Math.round(cos * dx + sin * dy + centerX)
      const sourceY = Math.round(-sin * dx + cos * dy + centerY)
      if (
        sourceX >= 0 &&
        sourceX < width &&
        sourceY >= 0 &&
        sourceY < height &&
        dark[sourceY * width + sourceX]
      ) {
        rowCounts[y] += 1
      }
    }
  }

  const start = Math.floor(height * 0.1)
  const end = Math.ceil(height * 0.9)
  let sum = 0
  let sumSquares = 0
  let count = 0
  for (let y = start; y < end; y += 1) {
    const ratio = rowCounts[y] / width
    sum += ratio
    sumSquares += ratio * ratio
    count += 1
  }
  const mean = sum / Math.max(1, count)
  return sumSquares / Math.max(1, count) - mean * mean
}

function estimateSkewAngle(imageData: ImageData): number {
  const { width, height, data } = imageData
  const values = new Uint8Array(width * height)
  for (let index = 0, pixel = 0; pixel < values.length; pixel += 1, index += 4) {
    values[pixel] = Math.max(data[index], data[index + 1], data[index + 2])
  }
  const threshold = otsuThreshold(values)
  const dark = new Uint8Array(values.length)
  for (let pixel = 0; pixel < values.length; pixel += 1) {
    dark[pixel] = values[pixel] < threshold ? 1 : 0
  }

  let bestAngle = 0
  let bestScore = -1
  for (let angle = -MAX_SKEW_DEG; angle <= MAX_SKEW_DEG; angle += 0.5) {
    const score = projectionScore(dark, width, height, angle)
    if (score > bestScore) {
      bestScore = score
      bestAngle = angle
    }
  }
  for (let angle = bestAngle - 0.6; angle <= bestAngle + 0.6; angle += 0.1) {
    const score = projectionScore(dark, width, height, angle)
    if (score > bestScore) {
      bestScore = score
      bestAngle = angle
    }
  }
  return Math.abs(bestAngle) >= MIN_SKEW_DEG ? bestAngle : 0
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('OCR 图片编码失败'))
    }, 'image/png')
  })
}

async function prepareOcrImage(bitmap: ImageBitmap, baseAngle: number): Promise<Blob> {
  const preview = renderRotated(bitmap, baseAngle, { maxWidth: DESKEW_MAX_WIDTH })
  const previewContext = preview.getContext('2d', { willReadFrequently: true })
  if (!previewContext) throw new Error('无法创建 OCR 纠偏画布')
  const previewData = previewContext.getImageData(0, 0, preview.width, preview.height)
  const skewAngle = estimateSkewAngle(previewData)
  const canvas = renderRotated(bitmap, baseAngle + skewAngle, { enhance: true })
  return canvasToBlob(canvas)
}

async function recognizeBarcodeText(image: Blob): Promise<string | null> {
  try {
    const results = await readBarcodes(image, {
      formats: BARCODE_FORMATS,
      tryHarder: true,
      tryRotate: true,
      tryInvert: true,
      tryDownscale: true,
      downscaleThreshold: 400,
      downscaleFactor: 2,
      maxNumberOfSymbols: 1,
      returnErrors: false,
    })
    for (const result of results) {
      const text = result.text?.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
      if (text && isValidCoilNumber(text)) return text
    }
  } catch {
    // 条码解码失败时继续走 OCR
  }
  return null
}

function findCoilCandidates(words: OcrWord[]): CoilCandidate[] {
  return words.flatMap((word) => {
    const coilNo = word.text.toUpperCase().replace(/[^A-Z0-9]/g, '')
    if (!/^[A-Z][A-Z0-9]{7,11}$/.test(coilNo)) return []

    const variants = [coilNo]
    const chars = coilNo.split('')
    for (let index = 1; index < chars.length - 1; index += 1) {
      const digit = DIGIT_CONFUSIONS[chars[index]]
      if (digit) chars[index] = digit
    }
    const corrected = chars.join('')
    if (corrected !== coilNo) variants.push(corrected)

    return variants.map((variant, index) => ({
      word,
      coilNo: variant,
      confidence: word.confidence * (index === 0 ? 1 : 0.9),
      validFormat: isValidCoilNumber(variant),
    }))
  })
}

function parseNetWeightKg(text: string): number | null {
  const numericText = text.replace(/\s/g, '')
  if (!/^\d+(?:[.,]\d+)*$/.test(numericText)) return null

  const value = Number(numericText.replace(/,/g, ''))
  return Number.isFinite(value) &&
    value >= MIN_NET_WEIGHT_KG &&
    value <= MAX_NET_WEIGHT_KG
    ? value
    : null
}

function findNearbyWeightCandidates(
  words: OcrWord[],
  coilWord: OcrWord,
): Array<{
  value: number
  gapAbove: number
  horizontalDistance: number
  horizontalOverlap: boolean
}> {
  const coilBounds = coilWord.bbox
  const coilHeight = coilBounds.y1 - coilBounds.y0
  const coilCenterX = (coilBounds.x0 + coilBounds.x1) / 2
  const weightCandidates = words.flatMap((word) => {
    const value = parseNetWeightKg(word.text)
    if (value == null) return []

    const bounds = word.bbox
    const gapAbove = coilBounds.y0 - bounds.y1
    const wordHeight = bounds.y1 - bounds.y0
    const centerX = (bounds.x0 + bounds.x1) / 2
    const horizontalOverlap = bounds.x0 < coilBounds.x1 && bounds.x1 > coilBounds.x0
    const horizontalGap = Math.max(
      0,
      bounds.x0 - coilBounds.x1,
      coilBounds.x0 - bounds.x1,
    )
    const verticallyAligned = gapAbove >= 0 && gapAbove <= coilHeight * 4
    const horizontallyAligned =
      horizontalGap <= Math.max(coilHeight, wordHeight) * 2 ||
      Math.abs(centerX - coilCenterX) <= (coilBounds.x1 - coilBounds.x0) * 0.35

    return verticallyAligned && horizontallyAligned
      ? [{
          value,
          gapAbove,
          horizontalDistance: Math.abs(centerX - coilCenterX),
          horizontalOverlap,
        }]
      : []
  })
  weightCandidates.sort(
    (a, b) => a.gapAbove - b.gapAbove || a.horizontalDistance - b.horizontalDistance,
  )
  return weightCandidates
}

function describeWeightRecognitionFailure(attempts: SingleImageResult[]): string {
  const diagnostics = attempts.map((attempt) => attempt.weightDiagnostics)
  if (diagnostics.some((item) => item.ambiguousCoilNumber)) {
    return '截图中识别到多个钢卷号候选，无法确定重量对应位置'
  }
  if (!diagnostics.some((item) => item.hasCoilNumber)) {
    return '截图中未识别到有效钢卷号，无法按钢卷号定位重量'
  }

  const candidateValues = [...new Set(diagnostics.flatMap((item) => item.candidateValues))]
  if (candidateValues.length === 0) {
    return `未识别到 ${MIN_NET_WEIGHT_KG}–${MAX_NET_WEIGHT_KG} KG 范围内的纯数字重量`
  }
  const valuesText = candidateValues.join('、')
  if (!diagnostics.some((item) => item.hasNearbyWeightNumber)) {
    return `识别到数字 ${valuesText}，但不在钢卷号上方近邻区域`
  }
  if (!diagnostics.some((item) => item.hasOverlappingWeightNumber)) {
    return `识别到数字 ${valuesText}，虽在钢卷号附近，但与钢卷号水平范围未重叠`
  }
  return `识别到数字 ${valuesText}，但无法确定其为净重`
}

function findNetWeightKg(words: OcrWord[], coilWord: OcrWord): number | null {
  return (
    findNearbyWeightCandidates(words, coilWord).find((candidate) => candidate.horizontalOverlap)
      ?.value ?? null
  )
}

async function recognizeSingleImage(image: Blob, worker: OcrWorker) {
  const {
    data: { text, blocks },
  } = await worker.recognize(image, { rotateAuto: false }, { blocks: true })
  const words = getWords(blocks)
  const candidates = findCoilCandidates(words)
  const rankedCandidates = candidates.map((candidate) => ({
    ...candidate,
    nearbyWeightKg: candidate.validFormat
      ? findNearbyWeightCandidates(words, candidate.word)[0]?.value ?? null
      : null,
  }))
  const formattedCandidates = rankedCandidates
    .filter((candidate) => candidate.validFormat)
    .sort((a, b) => b.confidence - a.confidence)
  const qualifiedCandidates = rankedCandidates
    .filter(
      (candidate) =>
        candidate.validFormat &&
        candidate.confidence >= COIL_OCR_CONFIDENCE_THRESHOLD,
    )
  const weightLinkedCandidates = qualifiedCandidates.filter(
    (candidate) => candidate.nearbyWeightKg != null,
  )
  const selectionAmbiguous =
    qualifiedCandidates.length > 1 && weightLinkedCandidates.length !== 1
  const coilCandidate =
    qualifiedCandidates.length === 1
      ? qualifiedCandidates[0]
      : weightLinkedCandidates.length === 1
        ? weightLinkedCandidates[0]
        : undefined
  const nearbyWeightCandidates = qualifiedCandidates.flatMap((candidate) =>
    findNearbyWeightCandidates(words, candidate.word),
  )
  const candidateValues = words.flatMap((word) => {
    const value = parseNetWeightKg(word.text)
    return value == null ? [] : [value]
  })

  return {
    text,
    coilNo: coilCandidate?.coilNo ?? null,
    coilConfidence: coilCandidate?.confidence ?? formattedCandidates[0]?.confidence ?? null,
    netWeightKg: coilCandidate
      ? findNetWeightKg(words, coilCandidate.word)
      : null,
    selectionAmbiguous,
    weightDiagnostics: {
      hasCoilNumber: qualifiedCandidates.length > 0,
      ambiguousCoilNumber: selectionAmbiguous,
      candidateValues,
      hasNearbyWeightNumber: nearbyWeightCandidates.length > 0,
      hasOverlappingWeightNumber: nearbyWeightCandidates.some(
        (candidate) => candidate.horizontalOverlap,
      ),
    },
    candidates: rankedCandidates.map(({ coilNo, confidence, validFormat, nearbyWeightKg }) => ({
      coilNo,
      confidence,
      validFormat,
      nearbyWeightKg,
    })),
  }
}

export async function recognizeNetWeightKg(
  image: Blob,
): Promise<NetWeightRecognitionResult> {
  if (activeWeightRecognition) {
    throw new Error('净重 OCR 已在运行')
  }

  let rejectCancelled: ActiveWeightRecognition['rejectCancelled'] = () => {}
  const cancelled = new Promise<never>((_, reject) => {
    rejectCancelled = reject
  })
  const active: ActiveWeightRecognition = {
    cancelled: false,
    workerPromise: null,
    worker: null,
    rejectCancelled: (reason) => rejectCancelled(reason),
  }
  activeWeightRecognition = active

  const run = async (): Promise<NetWeightRecognitionResult> => {
    const pendingWorker = getWorker()
    active.workerPromise = pendingWorker
    const worker = await pendingWorker
    active.worker = worker
    if (active.cancelled) {
      if (workerPromise === pendingWorker) {
        workerPromise = null
        defaultPsm = null
      }
      await worker.terminate()
      throw new Error('净重 OCR 已取消')
    }

    const bitmap = await createImageBitmap(image)

    try {
      if (active.cancelled) throw new Error('净重 OCR 已取消')
      const attempts: SingleImageResult[] = []
      let bestAttempt: SingleImageResult | null = null
      for (const angle of OCR_ORIENTATIONS) {
        const orientedImage = await prepareOcrImage(bitmap, angle)
        const result = await Promise.race([
          recognizeSingleImage(orientedImage, worker),
          cancelled,
        ])
        if (!bestAttempt || scoreAttempt(result) > scoreAttempt(bestAttempt)) {
          bestAttempt = result
        }
        if (result.netWeightKg != null) {
          return {
            netWeightKg: result.netWeightKg,
            coilNo: result.coilNo,
            failureReason: null,
          }
        }
        attempts.push(result)
      }
      return {
        netWeightKg: null,
        coilNo: bestAttempt?.coilNo ?? null,
        failureReason: describeWeightRecognitionFailure(attempts),
      }
    } finally {
      bitmap.close()
    }
  }

  try {
    return await Promise.race([run(), cancelled])
  } finally {
    if (activeWeightRecognition === active) activeWeightRecognition = null
  }
}

export async function cancelNetWeightRecognition(): Promise<void> {
  const active = activeWeightRecognition
  if (!active) return

  active.cancelled = true
  active.rejectCancelled(new Error('净重 OCR 已取消'))
  if (active.workerPromise === workerPromise) {
    workerPromise = null
    defaultPsm = null
  }
  if (active.worker) await active.worker.terminate()
}

function scoreAttempt(result: SingleImageResult): number {
  const confidence = Math.max(
    0,
    ...result.candidates.map((candidate) => candidate.confidence),
  )
  return (result.coilNo ? 10000 : 0) +
    (result.selectionAmbiguous ? 1000 : 0) +
    confidence
}

export async function recognizeCoilNumber(image: Blob): Promise<CoilRecognitionResult> {
  const worker = await getWorker()
  const barcodeCoilNo = await recognizeBarcodeText(image)
  const bitmap = await createImageBitmap(image)
  const preparedImages: Blob[] = []
  let result: SingleImageResult | null = null

  try {
    for (const angle of OCR_ORIENTATIONS) {
      const orientedImage = await prepareOcrImage(bitmap, angle)
      preparedImages.push(orientedImage)
      const attempt = await recognizeSingleImage(orientedImage, worker)
      if (barcodeCoilNo == null && (!result || scoreAttempt(attempt) > scoreAttempt(result))) {
        result = attempt
      }
      if (barcodeCoilNo != null && attempt.netWeightKg != null) {
        result = attempt
        break
      }
    }

    if (barcodeCoilNo == null && !result?.coilNo && defaultPsm != null) {
      const { PSM } = await import('tesseract.js')
      await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK })
      try {
        for (const index of [0, 2]) {
          const attempt = await recognizeSingleImage(preparedImages[index], worker)
          if (!result || scoreAttempt(attempt) > scoreAttempt(result)) {
            result = attempt
          }
        }
      } finally {
        await worker.setParameters({ tessedit_pageseg_mode: defaultPsm })
      }
    }
  } finally {
    bitmap.close()
  }

  if (barcodeCoilNo != null) {
    const netWeightKg = result?.netWeightKg ?? null
    return {
      text: barcodeCoilNo,
      coilNo: barcodeCoilNo,
      coilConfidence: 100,
      netWeightKg,
      candidates: [{
        coilNo: barcodeCoilNo,
        confidence: 100,
        validFormat: true,
        nearbyWeightKg: netWeightKg,
      }],
      failureReasons: [],
      source: 'barcode',
    }
  }

  if (!result) throw new Error('OCR 图片方向识别失败')
  if (result.coilNo) return { ...result, failureReasons: [], source: 'ocr' }
  if (result.selectionAmbiguous) return { ...result, failureReasons: ['ambiguous'], source: 'ocr' }

  const hasLowConfidence = result.candidates.some((candidate) => candidate.validFormat)
  const hasInvalidFormat = result.candidates.some((candidate) => !candidate.validFormat)
  const failureReasons: Array<
    'ambiguous' | 'low-confidence' | 'invalid-format' | 'not-found'
  > = []
  if (hasLowConfidence) failureReasons.push('low-confidence')
  if (hasInvalidFormat) failureReasons.push('invalid-format')
  if (failureReasons.length === 0) failureReasons.push('not-found')
  return { ...result, failureReasons, source: 'ocr' }
}
