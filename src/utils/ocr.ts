import { isValidCoilNumber } from './parser'

type OcrWorker = Awaited<ReturnType<typeof import('tesseract.js').createWorker>>
type OcrData = Awaited<ReturnType<OcrWorker['recognize']>>['data']
type OcrWord = ReturnType<typeof getWords>[number]

export const COIL_OCR_CONFIDENCE_THRESHOLD = 0
const MIN_NET_WEIGHT_KG = 5000
const MAX_NET_WEIGHT_KG = 15000

let workerPromise: Promise<OcrWorker> | null = null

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

function getWorker(): Promise<OcrWorker> {
  if (!workerPromise) {
    const pending = (async () => {
      const { createWorker, PSM } = await import('tesseract.js')
      const worker = await createWorker('eng')
      await worker.setParameters({
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,',
        tessedit_pageseg_mode: PSM.SPARSE_TEXT,
      })
      return worker
    })()
    workerPromise = pending
    void pending.catch(() => {
      if (workerPromise === pending) workerPromise = null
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

async function rotateImage(image: ImageBitmap, angle: number): Promise<Blob> {
  const isSideways = angle === 90 || angle === 270
  const canvas = document.createElement('canvas')
  canvas.width = isSideways ? image.height : image.width
  canvas.height = isSideways ? image.width : image.height

  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法创建 OCR 旋转画布')

  context.translate(canvas.width / 2, canvas.height / 2)
  context.rotate((angle * Math.PI) / 180)
  context.drawImage(image, -image.width / 2, -image.height / 2)

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('OCR 图片旋转失败'))
    }, 'image/jpeg', 0.95)
  })
}

function findCoilCandidates(words: OcrWord[]): CoilCandidate[] {
  return words
    .flatMap((word) => {
      const coilNo = word.text.toUpperCase().replace(/[^A-Z0-9]/g, '')
      if (!/^[A-Z][A-Z0-9]{7,11}$/.test(coilNo)) return []
      return [{
        word,
        coilNo,
        confidence: word.confidence,
        validFormat: isValidCoilNumber(coilNo),
      }]
    })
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
    const numericText = word.text.replace(/\s/g, '')
    if (!/^\d+(?:[.,]\d+)*$/.test(numericText)) return []

    const value = Number(numericText.replace(/,/g, ''))
    if (
      !Number.isFinite(value) ||
      value < MIN_NET_WEIGHT_KG ||
      value > MAX_NET_WEIGHT_KG
    ) {
      return []
    }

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

  return {
    text,
    coilNo: coilCandidate?.coilNo ?? null,
    coilConfidence: coilCandidate?.confidence ?? formattedCandidates[0]?.confidence ?? null,
    netWeightKg: coilCandidate
      ? findNetWeightKg(words, coilCandidate.word)
      : null,
    selectionAmbiguous,
    candidates: rankedCandidates.map(({ coilNo, confidence, validFormat, nearbyWeightKg }) => ({
      coilNo,
      confidence,
      validFormat,
      nearbyWeightKg,
    })),
  }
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

export async function recognizeCoilNumber(image: Blob): Promise<{
  text: string
  coilNo: string | null
  coilConfidence: number | null
  netWeightKg: number | null
  candidates: CandidateSummary[]
  failureReasons: Array<'ambiguous' | 'low-confidence' | 'invalid-format' | 'not-found'>
}> {
  const worker = await getWorker()
  const bitmap = await createImageBitmap(image)
  let result: SingleImageResult | null = null
  try {
    for (const angle of [0, 90, 180, 270]) {
      const orientedImage = angle === 0 ? image : await rotateImage(bitmap, angle)
      const attempt = await recognizeSingleImage(orientedImage, worker)
      if (!result || scoreAttempt(attempt) > scoreAttempt(result)) {
        result = attempt
      }
    }
  } finally {
    bitmap.close()
  }
  if (!result) throw new Error('OCR 图片方向识别失败')

  if (result.coilNo) return { ...result, failureReasons: [] }
  if (result.selectionAmbiguous) return { ...result, failureReasons: ['ambiguous'] }

  const hasLowConfidence = result.candidates.some((candidate) => candidate.validFormat)
  const hasInvalidFormat = result.candidates.some((candidate) => !candidate.validFormat)
  const failureReasons: Array<
    'ambiguous' | 'low-confidence' | 'invalid-format' | 'not-found'
  > = []
  if (hasLowConfidence) failureReasons.push('low-confidence')
  if (hasInvalidFormat) failureReasons.push('invalid-format')
  if (failureReasons.length === 0) failureReasons.push('not-found')
  return { ...result, failureReasons }
}
