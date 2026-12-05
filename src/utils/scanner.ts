import { readBarcodes, type ReaderOptions, type ReadResult } from 'zxing-wasm/reader'

const AUTO_TORCH_ENABLE_BRIGHTNESS = 55
const AUTO_TORCH_DISABLE_BRIGHTNESS = 230
const AUTO_TORCH_MIN_SWITCH_INTERVAL_MS = 5000
const SCAN_INTERVAL_MS = 250
const MAX_CROP_ASPECT_RATIO = 3.2

export type ScanHit = {
  text: string
  format: string
  image: Blob | null
}

export type TorchMode = 'off' | 'on' | 'auto'

type ScanHandler = (hit: ScanHit) => void

type NativeBarcodeDetector = {
  detect(source: HTMLCanvasElement): Promise<Array<{
    rawValue: string
    format: string
    boundingBox?: Pick<DOMRectReadOnly, 'x' | 'y' | 'width' | 'height'>
    cornerPoints?: Array<{ x: number; y: number }>
  }>>
}

type NativeBarcodeDetectorConstructor = new (options?: {
  formats?: string[]
}) => NativeBarcodeDetector

declare global {
  interface Window {
    BarcodeDetector?: NativeBarcodeDetectorConstructor
  }
}

type LegacyNavigator = Navigator & {
  getUserMedia?: (
    constraints: MediaStreamConstraints,
    success: (stream: MediaStream) => void,
    error: (error: Error) => void,
  ) => void
  webkitGetUserMedia?: LegacyNavigator['getUserMedia']
  mozGetUserMedia?: LegacyNavigator['getUserMedia']
}

type FocusMediaTrackCapabilities = MediaTrackCapabilities & {
  focusMode?: string[]
}

export type CameraZoomRange = {
  min: number
  max: number
  step: number
  current: number
}

type ZoomMediaTrackCapabilities = MediaTrackCapabilities & {
  zoom?: { min: number; max: number; step?: number }
}

type FocusMediaTrackConstraintSet = MediaTrackConstraintSet & {
  focusMode?: ConstrainDOMString
}

type ZoomMediaTrackConstraintSet = MediaTrackConstraintSet & {
  zoom?: number
}

function cameraError(message: string): Error {
  return new Error(message)
}

function requestUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
  if (navigator.mediaDevices?.getUserMedia) {
    return navigator.mediaDevices.getUserMedia(constraints)
  }

  const nav = navigator as LegacyNavigator
  const legacy = nav.getUserMedia || nav.webkitGetUserMedia || nav.mozGetUserMedia
  if (legacy) {
    return new Promise((resolve, reject) => {
      legacy.call(nav, constraints, resolve, reject)
    })
  }

  if (!window.isSecureContext) {
    throw cameraError(
      '当前是 HTTP 页面，手机浏览器不允许调用摄像头。请改用 https 地址打开，并允许证书警告。',
    )
  }
  throw cameraError('当前浏览器不支持摄像头（mediaDevices.getUserMedia 不可用）')
}

async function openRearCamera(): Promise<MediaStream> {
  const attempts: MediaStreamConstraints[] = [
    {
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30, min: 20 },
      },
    },
    {
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
    },
    { audio: false, video: { facingMode: 'environment' } },
    { audio: false, video: true },
  ]

  let lastError: unknown
  for (const constraints of attempts) {
    try {
      const mediaStream = await requestUserMedia(constraints)
      return mediaStream
    } catch (error) {
      lastError = error
    }
  }

  if (lastError instanceof Error && lastError.message) {
    throw lastError
  }
  throw cameraError('无法打开摄像头')
}

export function createScanner() {
  let stream: MediaStream | null = null
  let running = false
  // 代际令牌：start/stop 每次调用递增，用于废弃过期的异步启动，
  // 防止 StrictMode 或快速重启产生多个并行解码循环（孤儿循环无法被 stop）
  let session = 0
  let wasmTimer: number | null = null
  let wasmScanning = false
  let scanCanvas: HTMLCanvasElement | null = null
  let enhancedCanvas: HTMLCanvasElement | null = null
  let nativeCanvas: HTMLCanvasElement | null = null
  let cropCanvas: HTMLCanvasElement | null = null
  let focusTimer: number | null = null
  let lastNativeScanAt = 0
  let nativeDetector: NativeBarcodeDetector | null = null
  let torchMode: TorchMode = 'off'
  let torchOn = false
  let autoTorchDarkFrames = 0
  let autoTorchBrightFrames = 0
  let lastAutoTorchChangeAt = 0

  const wasmFormats: ReaderOptions['formats'] = [
    'Code128',
    'Code39',
    'Code93',
    'ITF',
    'Codabar',
    'EAN13',
    'EAN8',
    'UPCA',
    'UPCE',
  ]

  async function configureAutoFocus(mediaStream: MediaStream): Promise<void> {
    const track = mediaStream.getVideoTracks()[0]
    if (!track) return

    if (!track.getCapabilities || !track.applyConstraints) return

    try {
      const capabilities = track.getCapabilities() as FocusMediaTrackCapabilities
      const supportedModes = capabilities.focusMode
      if (!supportedModes?.length) return

      const mode = supportedModes.includes('continuous')
        ? 'continuous'
        : supportedModes.includes('auto')
          ? 'auto'
          : supportedModes.includes('single-shot')
            ? 'single-shot'
            : null
      if (!mode) return

      const constraints: MediaTrackConstraints = {
        advanced: [
          { focusMode: mode } as FocusMediaTrackConstraintSet,
        ],
      }
      await track.applyConstraints(constraints)

      if (mode !== 'single-shot') return

      if (focusTimer != null) {
        window.clearInterval(focusTimer)
      }
      focusTimer = window.setInterval(() => {
        if (!running) return
        void track.applyConstraints({
          advanced: [
            { focusMode: 'single-shot' } as FocusMediaTrackConstraintSet,
          ],
        }).catch(() => {})
      }, 2200)
    } catch {
      return
    }
  }

  function getScanImageData(
    video: HTMLVideoElement,
  ): ImageData | null {
    if (!video.videoWidth || !video.videoHeight) return null

    const maxWidth = 1280
    const scale = Math.min(1, maxWidth / video.videoWidth)
    const width = Math.max(1, Math.round(video.videoWidth * scale))
    const height = Math.max(1, Math.round(video.videoHeight * scale))
    const canvas = scanCanvas ??= document.createElement('canvas')

    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }

    const context = canvas.getContext('2d', {
      willReadFrequently: true,
    })
    if (!context) return null

    context.drawImage(video, 0, 0, width, height)
    return context.getImageData(0, 0, width, height)
  }

  function getEnhancedScanImageData(imageData: ImageData): ImageData | null {
    const canvas = enhancedCanvas ??= document.createElement('canvas')
    if (canvas.width !== imageData.width || canvas.height !== imageData.height) {
      canvas.width = imageData.width
      canvas.height = imageData.height
    }

    const context = canvas.getContext('2d', {
      willReadFrequently: true,
    })
    if (!context) return null

    context.putImageData(imageData, 0, 0)
    const enhancedImageData = context.getImageData(0, 0, imageData.width, imageData.height)
    const pixels = enhancedImageData.data
    for (let i = 0; i < pixels.length; i += 4) {
      const luminance = 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]
      const contrast = Math.max(0, Math.min(255, (luminance - 128) * 1.32 + 128))
      pixels[i] = contrast
      pixels[i + 1] = contrast
      pixels[i + 2] = contrast
    }
    context.putImageData(enhancedImageData, 0, 0)
    return enhancedImageData
  }

  function getBounds(points: Array<{ x: number; y: number }>) {
    if (points.length === 0 || points.some((point) => !Number.isFinite(point.x) || !Number.isFinite(point.y))) {
      return null
    }

    const xs = points.map((point) => point.x)
    const ys = points.map((point) => point.y)
    return {
      x: Math.min(...xs),
      y: Math.min(...ys),
      width: Math.max(...xs) - Math.min(...xs),
      height: Math.max(...ys) - Math.min(...ys),
    }
  }

  async function cropBarcodeImage(
    imageData: ImageData,
    bounds: { x: number; y: number; width: number; height: number } | null,
  ): Promise<Blob | null> {
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null

    const wideBarcode = bounds.width >= bounds.height
    const paddingX = Math.max(8, Math.round(bounds.width * (wideBarcode ? 0.3 : 0.9)))
    const paddingY = Math.max(8, Math.round(bounds.height * (wideBarcode ? 0.9 : 0.3)))
    let left = Math.max(0, Math.floor(bounds.x - paddingX))
    let right = Math.min(imageData.width, Math.ceil(bounds.x + bounds.width + paddingX))
    let width = right - left
    let top = Math.max(0, Math.floor(bounds.y - paddingY))
    let bottom = Math.min(imageData.height, Math.ceil(bounds.y + bounds.height + paddingY))
    let height = bottom - top
    if (width <= 0 || height <= 0) return null

    if (wideBarcode) {
      const minHeight = Math.min(imageData.height, Math.ceil(width / MAX_CROP_ASPECT_RATIO))
      if (height < minHeight) {
        const centerY = (top + bottom) / 2
        top = Math.max(0, Math.floor(centerY - minHeight / 2))
        bottom = Math.min(imageData.height, top + minHeight)
        top = Math.max(0, bottom - minHeight)
        height = bottom - top
      }
    } else {
      const minWidth = Math.min(imageData.width, Math.ceil(height / MAX_CROP_ASPECT_RATIO))
      if (width < minWidth) {
        const centerX = (left + right) / 2
        left = Math.max(0, Math.floor(centerX - minWidth / 2))
        right = Math.min(imageData.width, left + minWidth)
        left = Math.max(0, right - minWidth)
        width = right - left
      }
    }

    const canvas = cropCanvas ??= document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) return null
    context.putImageData(imageData, -left, -top)
    return new Promise((resolve) => {
      canvas.toBlob(resolve, 'image/jpeg', 0.9)
    })
  }

  async function formatWasmHit(result: ReadResult, imageData: ImageData): Promise<ScanHit | null> {
    const text = result.text?.trim()
    if (!text) return null
    const bounds = getBounds([
      result.position.topLeft,
      result.position.topRight,
      result.position.bottomLeft,
      result.position.bottomRight,
    ])
    return {
      text,
      format: result.format || 'Unknown',
      image: await cropBarcodeImage(imageData, bounds),
    }
  }

  async function scanWithNativeDetector(
    imageData: ImageData,
  ): Promise<ScanHit | null> {
    if (!window.BarcodeDetector) return null

    try {
      nativeDetector ??= new window.BarcodeDetector({
        formats: [
          'code_128',
          'code_39',
          'code_93',
          'codabar',
          'ean_13',
          'ean_8',
          'itf',
          'upc_a',
          'upc_e',
        ],
      })
      const canvas = nativeCanvas ??= document.createElement('canvas')
      canvas.width = imageData.width
      canvas.height = imageData.height
      const context = canvas.getContext('2d')
      if (!context) return null
      context.putImageData(imageData, 0, 0)
      const detections = await nativeDetector.detect(canvas)
      const valid = detections.find((detection) => detection.rawValue?.trim())
      if (!valid) return null

      const bounds = valid.boundingBox
        ? {
            x: valid.boundingBox.x,
            y: valid.boundingBox.y,
            width: valid.boundingBox.width,
            height: valid.boundingBox.height,
          }
        : getBounds(valid.cornerPoints ?? [])
      return {
        text: valid.rawValue.trim(),
        format: valid.format,
        image: await cropBarcodeImage(imageData, bounds),
      }
    } catch {
      return null
    }
  }

  function averageLuminance(imageData: ImageData): number {
    const sampleStride = 64 * 4
    let total = 0
    let samples = 0
    for (let i = 0; i < imageData.data.length; i += sampleStride) {
      total +=
        0.299 * imageData.data[i] +
        0.587 * imageData.data[i + 1] +
        0.114 * imageData.data[i + 2]
      samples += 1
    }
    return samples ? total / samples : 255
  }

  async function updateAutomaticTorch(imageData: ImageData): Promise<void> {
    if (torchMode !== 'auto') return

    const brightness = averageLuminance(imageData)
    if (torchOn) {
      autoTorchDarkFrames = 0
      autoTorchBrightFrames =
        brightness >= AUTO_TORCH_DISABLE_BRIGHTNESS ? autoTorchBrightFrames + 1 : 0
      if (autoTorchBrightFrames < 4) return
    } else {
      autoTorchBrightFrames = 0
      autoTorchDarkFrames =
        brightness <= AUTO_TORCH_ENABLE_BRIGHTNESS ? autoTorchDarkFrames + 1 : 0
      if (autoTorchDarkFrames < 2) return
    }

    const now = Date.now()
    if (now - lastAutoTorchChangeAt < AUTO_TORCH_MIN_SWITCH_INTERVAL_MS) return
    const nextTorchState = !torchOn
    await applyTorch(nextTorchState)
    lastAutoTorchChangeAt = now
    autoTorchDarkFrames = 0
    autoTorchBrightFrames = 0
  }

  async function scanFrame(video: HTMLVideoElement, onHit: ScanHandler) {
    if (!running || wasmScanning || document.visibilityState !== 'visible') return
    wasmScanning = true
    try {
      const original = getScanImageData(video)
      if (!original) return
      await updateAutomaticTorch(original)

      const commonOptions: ReaderOptions = {
        formats: wasmFormats,
        tryHarder: true,
        tryRotate: true,
        tryInvert: true,
        tryDenoise: false,
        tryDownscale: true,
        downscaleThreshold: 400,
        downscaleFactor: 2,
        isPure: false,
        binarizer: 'LocalAverage',
        minLineCount: 1,
        maxNumberOfSymbols: 1,
        validateOptionalChecksum: false,
        returnErrors: false,
      }

      let results = await readBarcodes(original, commonOptions)
      if (results.length === 0) {
        const enhanced = getEnhancedScanImageData(original)
        if (enhanced) {
          results = await readBarcodes(enhanced, {
            ...commonOptions,
            binarizer: 'GlobalHistogram',
            tryDenoise: false,
          })
        }
      }
      const nativeNow = Date.now()
      if (results.length === 0 && nativeNow - lastNativeScanAt >= 2000) {
        lastNativeScanAt = nativeNow
        const nativeHit = await scanWithNativeDetector(original)
        if (nativeHit) {
          onHit(nativeHit)
          return
        }
      }

      if (!running || results.length === 0) return
      const hit = await formatWasmHit(results[0], original)
      if (hit) {
        onHit(hit)
      }
    } catch {
      return
    } finally {
      wasmScanning = false
    }
  }

  // 启动队列：保证同一时刻只有一个 decodeFromStream 在进行，
  // 避免并发启动产生无法清理的孤儿解码循环
  let startQueue: Promise<void> = Promise.resolve()

  function start(video: HTMLVideoElement, onHit: ScanHandler): Promise<void> {
    const run = startQueue.then(() => doStart(video, onHit))
    startQueue = run.catch(() => {})
    return run
  }

  async function doStart(video: HTMLVideoElement, onHit: ScanHandler): Promise<void> {
    await stop()
    const mySession = session
    running = true

    const mediaStream = await openRearCamera()
    if (mySession !== session) {
      for (const track of mediaStream.getTracks()) {
        track.stop()
      }
      return
    }
    stream = mediaStream
    await configureAutoFocus(mediaStream)
    if (video.srcObject !== mediaStream) {
      video.srcObject = mediaStream
    }
    video.setAttribute('playsinline', 'true')
    video.setAttribute('webkit-playsinline', 'true')
    video.muted = true
    video.autoplay = true
    try {
      await video.play()
    } catch {}
    await new Promise<void>((resolve) => {
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        resolve()
        return
      }
      const onReady = () => {
        video.removeEventListener('loadeddata', onReady)
        resolve()
      }
      video.addEventListener('loadeddata', onReady, { once: true })
      window.setTimeout(() => {
        video.removeEventListener('loadeddata', onReady)
        resolve()
      }, 1500)
    })

    if (wasmTimer != null) {
      window.clearInterval(wasmTimer)
    }
    wasmTimer = window.setInterval(() => {
      if (running) {
        void scanFrame(video, onHit)
      }
    }, SCAN_INTERVAL_MS)

    if (torchMode === 'on') {
      await applyTorch(true)
    } else if (torchMode === 'auto') {
      await applyTorch(false)
    }

  }

  async function stop(): Promise<void> {
    session += 1
    running = false
    lastNativeScanAt = 0
    if (focusTimer != null) {
      window.clearInterval(focusTimer)
      focusTimer = null
    }
    if (wasmTimer != null) {
      window.clearInterval(wasmTimer)
      wasmTimer = null
    }
    wasmScanning = false
    torchOn = false
    autoTorchDarkFrames = 0
    autoTorchBrightFrames = 0
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop()
      }
      stream = null
    }
    for (const video of document.querySelectorAll('video')) {
      if (video.srcObject) {
        video.srcObject = null
      }
    }
  }

  async function applyTorch(on: boolean): Promise<boolean> {
    const track = stream?.getVideoTracks()[0]
    if (!track?.applyConstraints) {
      return false
    }
    try {
      await track.applyConstraints({
        advanced: [{ torch: on } as MediaTrackConstraintSet],
      })
      torchOn = on
      return true
    } catch {
      return false
    }
  }

  async function setTorchMode(mode: TorchMode): Promise<boolean> {
    const applied = await applyTorch(mode === 'on')
    if (!applied) return false
    torchMode = mode
    autoTorchDarkFrames = 0
    autoTorchBrightFrames = 0
    lastAutoTorchChangeAt = 0
    return true
  }

  function getZoomRange(): CameraZoomRange | null {
    const track = stream?.getVideoTracks()[0]
    if (!track?.getCapabilities || !track.getSettings) return null

    const capabilities = track.getCapabilities() as ZoomMediaTrackCapabilities
    const zoom = capabilities.zoom
    if (!zoom || !Number.isFinite(zoom.min) || !Number.isFinite(zoom.max) || zoom.max <= zoom.min) {
      return null
    }

    const settings = track.getSettings() as MediaTrackSettings & { zoom?: number }
    const current = settings.zoom ?? zoom.min
    return {
      min: zoom.min,
      max: zoom.max,
      step: zoom.step && zoom.step > 0 ? zoom.step : 0.1,
      current: Math.min(zoom.max, Math.max(zoom.min, current)),
    }
  }

  async function setZoom(value: number): Promise<boolean> {
    const track = stream?.getVideoTracks()[0]
    const range = getZoomRange()
    if (!track?.applyConstraints || !range || !Number.isFinite(value)) return false

    const zoom = Math.min(range.max, Math.max(range.min, value))
    try {
      await track.applyConstraints({
        advanced: [{ zoom } as ZoomMediaTrackConstraintSet],
      })
      return true
    } catch {
      return false
    }
  }

  return { start, stop, setTorchMode, getZoomRange, setZoom }
}
