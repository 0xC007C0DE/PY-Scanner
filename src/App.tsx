import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import './App.css'
import type { CoilFields, ImageBounds, Location, ScanRecord } from './types'
import { isValidCoilNumber, parseBarcode } from './utils/parser'
import {
  createScanner,
  type CameraZoomRange,
  type ScanHit,
  type TorchMode,
} from './utils/scanner'
import {
  cancelNetWeightRecognition,
  COIL_OCR_CONFIDENCE_THRESHOLD,
  recognizeCoilNumber,
  recognizeNetWeightKg,
} from './utils/ocr'
import { exportRecords, type ExportProgress } from './utils/excel'
import {
  clampLocationValue,
  clearAllData,
  DEFAULT_LOCATION,
  formatLocation,
  getNextAutomaticLocation,
  getRecordsStorageSize,
  LOCATION_LIMITS,
  loadLastLocation,
  loadRecords,
  saveLastLocation,
  saveRecord,
} from './utils/storage'

type PendingScan = {
  fields: CoilFields
  barcodeType: ScanRecord['barcodeType']
  collectionMethod: ScanRecord['collectionMethod']
  rawContent: string
  autoFocusCoilNo: boolean
  ocrCoilNo: string | null
  netWeightInput: string
  locationInput: Record<keyof Location, string>
  image: Blob | null
  imageBounds: ImageBounds | null
  netWeightRecognizing: boolean
}

type BannerVariant = 'warning' | 'info'

let audioCtx: AudioContext | null = null
const OCR_CAPTURE_SCALE_X = 0.9
const OCR_CAPTURE_SCALE_Y = 0.55

function playBeep(frequency = 3333, volume = 3.333, duration = 0.12, type: OscillatorType = 'triangle') {
  try {
    audioCtx ??= new AudioContext()
    if (audioCtx.state === 'suspended') {
      void audioCtx.resume()
    }
    const osc = audioCtx.createOscillator()
    const gain = audioCtx.createGain()
    osc.type = type
    osc.frequency.value = frequency
    gain.gain.setValueAtTime(volume, audioCtx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + duration)
    osc.connect(gain)
    gain.connect(audioCtx.destination)
    osc.start()
    osc.stop(audioCtx.currentTime + duration)
  } catch {
    // 浏览器不支持或未获授权时静默忽略
  }
}

function todayText(): string {
  const d = new Date()
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}

function getLocationInput(location: Location): Record<keyof Location, string> {
  return {
    row: String(location.row),
    layer: String(location.layer),
    slot: String(location.slot),
  }
}

function formatStorageSize(bytes: number, decimals = 2) {
  if (bytes === 0) return '0 B';

  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));

  const value = bytes / Math.pow(1024, i);

  return `${value.toFixed(decimals)} ${units[i]}`;
}

function LocationDigit({
  label,
  value,
  min = 0,
  max,
  onChange,
}: {
  label: string
  value: number
  min?: number
  max?: number
  onChange: (direction: 1 | -1) => void
}) {
  return (
    <div className="digit">
      <div className="digit-label">{label}</div>
      <button
        type="button"
        className="step"
        disabled={max != null && value >= max}
        onClick={() => onChange(1)}
      >
        ▲
      </button>
      <div className="digit-value">{Number.isFinite(value) ? value : ''}</div>
      <button
        type="button"
        className="step"
        disabled={value <= min}
        onClick={() => onChange(-1)}
      >
        ▼
      </button>
    </div>
  )
}

function LocationDigitInput({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (next: string) => void
}) {
  return (
    <div className="digit">
      <div className="digit-label">{label}</div>
      <input
        className="digit-input"
        type="text"
        inputMode="numeric"
        value={value}
        onChange={(event) => {
          onChange(event.currentTarget.value)
        }}
      />
    </div>
  )
}

function LocationInputs({
  locationInput,
  onChange,
}: {
  locationInput: Record<keyof Location, string>
  onChange: (part: keyof Location, value: string) => void
}) {
  return (
    <div className="digits digits-input">
      <LocationDigitInput
        label="排号"
        value={locationInput.row}
        onChange={(value) => onChange('row', value)}
      />
      <span className="digit-sep">-</span>
      <LocationDigitInput
        label="层号"
        value={locationInput.layer}
        onChange={(value) => onChange('layer', value)}
      />
      <span className="digit-sep">-</span>
      <LocationDigitInput
        label="序号"
        value={locationInput.slot}
        onChange={(value) => onChange('slot', value)}
      />
    </div>
  )
}

function LocationBoard({
  location,
  onChange,
}: {
  location: Location
  onChange: (part: keyof Location, direction: 1 | -1) => void
}) {
  return (
    <div className="digits">
      <LocationDigit
        label="排号"
        value={location.row}
        min={LOCATION_LIMITS.row.min}
        max={LOCATION_LIMITS.row.max}
        onChange={(direction) => onChange('row', direction)}
      />
      <span className="digit-sep">-</span>
      <LocationDigit
        label="层号"
        value={location.layer}
        min={LOCATION_LIMITS.layer.min}
        max={LOCATION_LIMITS.layer.max}
        onChange={(direction) => onChange('layer', direction)}
      />
      <span className="digit-sep">-</span>
      <LocationDigit
        label="序号"
        value={location.slot}
        min={LOCATION_LIMITS.slot.min}
        max={LOCATION_LIMITS.slot.max}
        onChange={(direction) => onChange('slot', direction)}
      />
    </div>
  )
}

export default function App() {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [scanner] = useState(() => createScanner())
  const lockedRef = useRef(false)
  const lastIgnoredRef = useRef({ text: '', time: 0 })
  const handleHitRef = useRef<(hit: ScanHit) => void>(() => {})
  const confirmPendingRef = useRef<(scan: PendingScan) => void>(() => {})
  const barcodeOcrTokenRef = useRef(0)
  const confirmingRef = useRef(false)

  const [records, setRecords] = useState<ScanRecord[]>([])
  const [recordsLoaded, setRecordsLoaded] = useState(false)
  const [recordsLoadError, setRecordsLoadError] = useState(false)
  const [location, setLocation] = useState<Location>(() => loadLastLocation())
  const [autoLocationEnabled, setAutoLocationEnabled] = useState(true)
  const [reverseLocationEnabled, setReverseLocationEnabled] = useState(true)
  const [quickScanEnabled, setQuickScanEnabled] = useState(false)
  const [quickScanNeedsReview, setQuickScanNeedsReview] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [managementOpen, setManagementOpen] = useState(false)
  const [pending, setPending] = useState<PendingScan | null>(null)
  const [selectedPhoto, setSelectedPhoto] = useState<{
    record: ScanRecord
    url: string
  } | null>(null)
  const [cameraReady, setCameraReady] = useState(false)
  const [photoScanning, setPhotoScanning] = useState(false)
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null)
  const [exportSuccess, setExportSuccess] = useState(false)
  const [toast, setToast] = useState('')
  const [banner, setBanner] = useState('')
  const [bannerVariant, setBannerVariant] = useState<BannerVariant>('warning')
  const [bannerImageUrl, setBannerImageUrl] = useState<string | null>(null)
  const [torchMode, setTorchMode] = useState<TorchMode>('off')
  const [cameraZoom, setCameraZoom] = useState<CameraZoomRange | null>(null)
  const [zoomIndicator, setZoomIndicator] = useState<number | null>(null)
  const [zoomControlActive, setZoomControlActive] = useState(false)
  const zoomPreferenceRef = useRef<number | null>(null)
  const exportingRef = useRef(false)
  const toastTimerRef = useRef<number | null>(null)
  const exportSuccessTimerRef = useRef<number | null>(null)
  const bannerTimerRef = useRef<number | null>(null)
  const zoomIndicatorTimerRef = useRef<number | null>(null)
  const bannerImageUrlRef = useRef<string | null>(null)

  const dismissBanner = useCallback(() => {
    setBanner('')
    if (bannerTimerRef.current != null) {
      window.clearTimeout(bannerTimerRef.current)
      bannerTimerRef.current = null
    }
    if (bannerImageUrlRef.current) {
      URL.revokeObjectURL(bannerImageUrlRef.current)
      bannerImageUrlRef.current = null
    }
    setBannerImageUrl(null)
  }, [])

  const showBanner = useCallback((
    message: string,
    duration = 6000,
    image?: Blob,
    variant: BannerVariant = 'warning',
  ) => {
    dismissBanner()
    setBanner(message)
    setBannerVariant(variant)
    if (image) {
      const imageUrl = URL.createObjectURL(image)
      bannerImageUrlRef.current = imageUrl
      setBannerImageUrl(imageUrl)
    }
    bannerTimerRef.current = window.setTimeout(dismissBanner, duration)
  }, [dismissBanner])

  useEffect(() => {
    let active = true
    void loadRecords()
      .then((loadedRecords) => {
        if (!active) return
        setRecords(loadedRecords)
        setRecordsLoaded(true)
      })
      .catch((error: unknown) => {
        if (!active) return
        setRecordsLoadError(true)
        const message = error instanceof Error ? error.message : '未知错误'
        showBanner(`扫描记录加载失败：${message}`)
      })
    return () => {
      active = false
    }
  }, [showBanner])

  const updateLocation = (part: keyof Location, direction: 1 | -1) => {
    setLocation((prev) => ({
      ...prev,
      [part]: clampLocationValue(part, prev[part] + direction),
    }))
  }

  const updateLocationValue = (part: keyof Location, value: string) => {
    setPending((current) =>
      current
        ? {
            ...current,
            locationInput: {
              ...current.locationInput,
              [part]: value,
            },
          }
        : current,
    )
  }

  const startScan = useCallback(async () => {
    if (!recordsLoaded) return
    const video = videoRef.current
    if (!video) return
    try {
      await scanner.start(video, (hit) => handleHitRef.current(hit))
      if (zoomPreferenceRef.current != null) {
        const restored = await scanner.setZoom(zoomPreferenceRef.current)
        if (!restored) {
          showBanner('无法恢复镜头放大倍率')
        }
      }
      setCameraReady(true)
      setCameraZoom(scanner.getZoomRange())
    } catch (error) {
      const text = error instanceof Error ? error.message : '摄像头启动失败'
      setCameraReady(false)
      setCameraZoom(null)
      showBanner(`摄像头不可用：${text}`)
    }
  }, [recordsLoaded, scanner, showBanner])

  async function retryLoadRecords() {
    try {
      const loadedRecords = await loadRecords()
      setRecords(loadedRecords)
      setRecordsLoaded(true)
      setRecordsLoadError(false)
    } catch (error) {
      const message = error instanceof Error ? error.message : '未知错误'
      showBanner(`扫描记录加载失败：${message}`)
    }
  }

  async function handleZoomChange(value: number) {
    if (lockedRef.current || !cameraReady) return

    setCameraZoom((current) => current ? { ...current, current: value } : current)
    setZoomIndicator(value)
    if (zoomIndicatorTimerRef.current != null) {
      window.clearTimeout(zoomIndicatorTimerRef.current)
    }
    zoomIndicatorTimerRef.current = window.setTimeout(() => {
      setZoomIndicator(null)
      zoomIndicatorTimerRef.current = null
    }, 1200)
    const applied = await scanner.setZoom(value)
    if (lockedRef.current || !cameraReady) return

    if (applied) {
      zoomPreferenceRef.current = value
      setCameraZoom(scanner.getZoomRange())
      return
    }
    setCameraZoom(scanner.getZoomRange())
    showBanner('当前设备无法调整镜头放大倍率')
  }

  const handleHit = useCallback((hit: ScanHit) => {
    if (lockedRef.current) return

    if (hit.format.toUpperCase().includes('QR')) {
      return
    }

    const parsed = parseBarcode(hit.text)
    const barcodeType = parsed.barcodeType

    // 当前只扫描一维码，整段条码内容即钢卷号
    const invalid = !isValidCoilNumber(parsed.fields.coilNo)
    if (invalid) {
      const now = Date.now()
      if (hit.text !== lastIgnoredRef.current.text || now - lastIgnoredRef.current.time > 3000) {
        lastIgnoredRef.current = { text: hit.text, time: now }
        const preview = hit.text.length > 80 ? `${hit.text.slice(0, 80)}…` : hit.text
        const reason = parsed.fields.coilNo
          ? '钢卷号格式无效'
          : '内容无有效钢卷号'
        showBanner(`已识别到${barcodeType || '条码'}，但${reason}：${preview}`, 6000)
      }
      return
    }

    if (!hit.image) {
      showBanner(
        `条码已识别，但未能截取定位图片；本条记录将不包含图片。调试信息：${hit.imageError ?? '未提供失败原因'}`,
        60000,
      )
    }
    lockedRef.current = true
    playBeep()
    void scanner.stop()
    setQuickScanNeedsReview(false)
    const scanImage = hit.image
    const scanPending: PendingScan = {
      fields: parsed.fields,
      barcodeType,
      collectionMethod: '条码扫描',
      rawContent: hit.text,
      autoFocusCoilNo: false,
      ocrCoilNo: null,
      netWeightInput: '',
      locationInput: getLocationInput(location),
      image: scanImage,
      imageBounds: hit.imageBounds,
      netWeightRecognizing: scanImage != null,
    }
    setPending(scanPending)
    if (!scanImage) {
      if (quickScanEnabled) confirmPendingRef.current(scanPending)
      return
    }

    const ocrToken = ++barcodeOcrTokenRef.current
    showBanner('条码已识别，正在识别净重…', 60000, scanImage, 'info')
    void recognizeNetWeightKg(scanImage).then(
      ({ netWeightKg, coilNo: ocrCoilNo, failureReason }) => {
        if (ocrToken !== barcodeOcrTokenRef.current) return

        const completedPending: PendingScan = {
          ...scanPending,
          fields: { ...scanPending.fields, netWeightKg },
          ocrCoilNo,
          netWeightInput: netWeightKg == null ? '' : String(netWeightKg),
          netWeightRecognizing: false,
        }
        setPending((current) =>
          current?.image === scanImage
            ? {
                ...current,
                fields: { ...current.fields, netWeightKg },
                ocrCoilNo,
                netWeightInput: completedPending.netWeightInput,
                netWeightRecognizing: false,
              }
            : current,
        )
        if (netWeightKg == null) {
          showBanner(
            `未识别到净重：${failureReason ?? '未找到符合条件的重量数字'}。请手动填写`,
            6000,
            scanImage,
          )
        } else {
          dismissBanner()
        }
        if (quickScanEnabled) confirmPendingRef.current(completedPending)
      },
      (error: unknown) => {
        if (ocrToken !== barcodeOcrTokenRef.current) return

        const message = error instanceof Error ? error.message : '未知错误'
        showBanner(`条码已识别，但净重 OCR 失败：${message}`, 60000, scanImage)
        const completedPending = { ...scanPending, netWeightRecognizing: false }
        setPending((current) =>
          current?.image === scanImage
            ? { ...current, netWeightRecognizing: false }
            : current,
        )
        if (quickScanEnabled) confirmPendingRef.current(completedPending)
      },
    )
  }, [dismissBanner, location, quickScanEnabled, scanner, showBanner])

  useEffect(() => {
    handleHitRef.current = handleHit
  }, [handleHit])

  // 弹窗打开时锁定背景页面滚动
  useEffect(() => {
    document.body.style.overflow = pending || selectedPhoto ? 'hidden' : ''
    return () => {
      document.body.style.overflow = ''
    }
  }, [pending, selectedPhoto])

  useEffect(() => {
    if (!selectedPhoto) return
    return () => URL.revokeObjectURL(selectedPhoto.url)
  }, [selectedPhoto])

  useEffect(() => {
    if (!selectedPhoto) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelectedPhoto(null)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [selectedPhoto])

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [])

  useEffect(() => () => {
    if (bannerImageUrlRef.current) {
      URL.revokeObjectURL(bannerImageUrlRef.current)
      bannerImageUrlRef.current = null
    }
    if (exportSuccessTimerRef.current != null) {
      window.clearTimeout(exportSuccessTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!recordsLoaded) return
    lockedRef.current = false
    const startupTimer = window.setTimeout(() => {
      void startScan()
    }, 0)
    return () => {
      window.clearTimeout(startupTimer)
      void scanner.stop()
      if (toastTimerRef.current != null) {
        window.clearTimeout(toastTimerRef.current)
      }
      if (bannerTimerRef.current != null) {
        window.clearTimeout(bannerTimerRef.current)
      }
      if (zoomIndicatorTimerRef.current != null) {
        window.clearTimeout(zoomIndicatorTimerRef.current)
      }
    }
  }, [recordsLoaded, startScan, scanner])

  function resumeScan() {
    lockedRef.current = false
    void startScan()
  }

  function handleManualEntry(image: Blob | null = null) {
    if (!recordsLoaded) return
    barcodeOcrTokenRef.current += 1
    lockedRef.current = true
    void scanner.stop()
    setPending({
      fields: parseBarcode('').fields,
      barcodeType: '一维码',
      collectionMethod: '手动录入',
      rawContent: '',
      autoFocusCoilNo: true,
      ocrCoilNo: null,
      netWeightInput: '',
      locationInput: getLocationInput(location),
      image,
      imageBounds: null,
      netWeightRecognizing: false,
    })
  }

  function handleViewPhoto(record: ScanRecord) {
    if (!record.image) return
    setSelectedPhoto({
      record,
      url: URL.createObjectURL(record.image),
    })
  }

  async function handlePhotoScan() {
    const video = videoRef.current
    if (!video || !cameraReady || photoScanning || pending) return
    if (!video.videoWidth || !video.videoHeight) {
      showBanner('摄像头画面尚未就绪，请稍后重试')
      return
    }

    playBeep(400, 4.0, 0.4, 'square')
    lockedRef.current = true
    setPhotoScanning(true)
    let ocrPhoto: Blob | undefined

    try {
      const canvas = document.createElement('canvas')
      const context = canvas.getContext('2d')
      if (!context) throw new Error('无法创建照片画布')

      const displayAspect = video.clientWidth / video.clientHeight
      const sourceAspect = video.videoWidth / video.videoHeight
      let sourceX = 0
      let sourceY = 0
      let sourceWidth = video.videoWidth
      let sourceHeight = video.videoHeight
      if (displayAspect > 0 && sourceAspect > displayAspect) {
        sourceWidth = video.videoHeight * displayAspect
        sourceX = (video.videoWidth - sourceWidth) / 2
      } else if (displayAspect > 0 && sourceAspect < displayAspect) {
        sourceHeight = video.videoWidth / displayAspect
        sourceY = (video.videoHeight - sourceHeight) / 2
      }

      const roiWidth = sourceWidth * OCR_CAPTURE_SCALE_X
      const roiHeight = sourceHeight * OCR_CAPTURE_SCALE_Y
      sourceX += (sourceWidth - roiWidth) / 2
      sourceY += (sourceHeight - roiHeight) / 2
      sourceWidth = roiWidth
      sourceHeight = roiHeight

      canvas.width = Math.round(sourceWidth)
      canvas.height = Math.round(sourceHeight)
      context.drawImage(
        video,
        sourceX,
        sourceY,
        sourceWidth,
        sourceHeight,
        0,
        0,
        canvas.width,
        canvas.height,
      )
      ocrPhoto = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob)
          else reject(new Error('拍照失败，请重试'))
        }, 'image/jpeg', 0.95)
      })

      showBanner('照片已拍摄，正在识别…', 60000, ocrPhoto, 'info')
      await scanner.stop()

      const result = await recognizeCoilNumber(ocrPhoto)
      if (!result.coilNo) {
        const validCandidates = result.candidates
          .filter((candidate) => candidate.validFormat)
          .map(
            (candidate) =>
              `${candidate.coilNo}（${Math.round(candidate.confidence)}%${candidate.nearbyWeightKg != null ? `，识别重量 ${candidate.nearbyWeightKg} KG` : ''}）`,
          )
        const invalidCandidates = result.candidates
          .filter((candidate) => !candidate.validFormat)
          .map((candidate) => `${candidate.coilNo}（${Math.round(candidate.confidence)}%）`)
        const reasons: string[] = []
        if (result.failureReasons.includes('ambiguous')) {
          reasons.push(`多个钢卷号候选无法区分：${validCandidates.slice(0, 4).join('、')}`)
        }
        if (result.failureReasons.includes('low-confidence')) {
          reasons.push(
            `格式正确但置信度不足（门槛 ${COIL_OCR_CONFIDENCE_THRESHOLD}%）：${validCandidates.slice(0, 4).join('、')}`,
          )
        }
        if (result.failureReasons.includes('invalid-format')) {
          reasons.push(
            `候选格式不符：${invalidCandidates.slice(0, 4).join('、')}`,
          )
        }
        if (result.failureReasons.includes('not-found')) {
          reasons.push('没有识别到钢卷号')
        }
        showBanner(
          `OCR识别失败：${reasons.join('；')}。请手动录入。`,
          60000,
          ocrPhoto,
        )
        handleManualEntry(ocrPhoto)
        return
      }

      const parsed = parseBarcode(result.coilNo)
      parsed.fields.netWeightKg = result.netWeightKg
      showBanner(
        `${result.source === 'barcode' ? '条码识别成功' : 'OCR识别成功'}：${result.coilNo}${result.netWeightKg == null ? '' : `，净重 ${result.netWeightKg} KG`}`,
        6000,
        ocrPhoto,
        'info',
      )
      setPending({
        fields: parsed.fields,
        barcodeType: '一维码',
        collectionMethod: 'OCR识别',
        rawContent: result.text.trim(),
        autoFocusCoilNo: false,
        ocrCoilNo: null,
        netWeightInput: result.netWeightKg == null ? '' : String(result.netWeightKg),
        locationInput: getLocationInput(location),
        image: ocrPhoto,
        imageBounds: null,
        netWeightRecognizing: false,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'OCR 识别失败'
      showBanner(`OCR 识别失败：${message}。已打开手动录入。`, 60000, ocrPhoto)
      handleManualEntry(ocrPhoto ?? null)
    } finally {
      setPhotoScanning(false)
    }
  }

  async function handleConfirm(pendingOverride?: PendingScan) {
    if (confirmingRef.current) return
    confirmingRef.current = true
    try {
      await handleConfirmPending(pendingOverride)
    } finally {
      confirmingRef.current = false
    }
  }

  async function handleConfirmPending(pendingOverride?: PendingScan) {
    let scan = pendingOverride ?? pending
    if (!scan) return
    let ocrStopError: string | null = null
    if (scan.netWeightRecognizing) {
      barcodeOcrTokenRef.current += 1
      try {
        await cancelNetWeightRecognition()
      } catch (error) {
        const message = error instanceof Error ? error.message : '未知错误'
        ocrStopError = message
      }
      setPending((current) =>
        current ? { ...current, netWeightRecognizing: false } : current,
      )
      scan = { ...scan, netWeightRecognizing: false }
    }
    dismissBanner()
    const requiresQuickScanReview =
      quickScanEnabled && scan.collectionMethod === '条码扫描'
    if (
      !/^\d+$/.test(scan.locationInput.row) ||
      !/^\d+$/.test(scan.locationInput.layer) ||
      !/^\d+$/.test(scan.locationInput.slot)
    ) {
      showBanner('库位不能为空且必须为纯数字')
      if (requiresQuickScanReview) setQuickScanNeedsReview(true)
      return
    }
    const pendingLocation: Location = {
      row: Number(scan.locationInput.row),
      layer: Number(scan.locationInput.layer),
      slot: Number(scan.locationInput.slot),
    }

    const coilNo = scan.fields.coilNo.trim()
    if (!isValidCoilNumber(coilNo)) {
      showBanner('钢卷号校验无效')
      if (requiresQuickScanReview) setQuickScanNeedsReview(true)
      return
    }
    if (scan.netWeightInput !== '' && !/^\d{4,5}$/.test(scan.netWeightInput)) {
      showBanner('净重不符合要求')
      if (requiresQuickScanReview) setQuickScanNeedsReview(true)
      return
    }
    const next: ScanRecord = {
      ...scan.fields,
      coilNo,
      netWeightKg: scan.netWeightInput === '' ? null : Number(scan.netWeightInput),
      row: pendingLocation.row,
      layer: pendingLocation.layer,
      slot: pendingLocation.slot,
      location: formatLocation(pendingLocation),
      image: scan.image,
      imageBounds: scan.imageBounds,
      collectionMethod: scan.collectionMethod,
      barcodeType: scan.barcodeType,
      rawContent: scan.rawContent || coilNo,
      scannedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
    }
    const hasLocationCollision = records.some(
      (item) =>
        item.row === next.row &&
        item.layer === next.layer &&
        item.slot === next.slot,
    )
    const duplicateCoilIndex = records.findIndex((item) => item.coilNo === next.coilNo)
    if (
      requiresQuickScanReview &&
      !quickScanNeedsReview &&
      (hasLocationCollision || duplicateCoilIndex >= 0)
    ) {
      setQuickScanNeedsReview(true)
      return
    }
    if (
      hasLocationCollision &&
      !requiresQuickScanReview &&
      !window.confirm(`库位 ${next.location} 重合，请检查是否正确。`)
    ) {
      return
    }

    const shouldOverwriteCoil = duplicateCoilIndex >= 0
    if (shouldOverwriteCoil && !requiresQuickScanReview) {
      const confirmed = window.confirm(`钢卷号 ${next.coilNo} 已存在，确定覆盖吗？`)
      if (!confirmed) {
        setPending(null)
        resumeScan()
        return
      }
    }
    // 移除同钢卷号的旧记录，再将本次记录追加到末尾
    let savedRecord: ScanRecord
    try {
      savedRecord = await saveRecord(next)
    } catch (error) {
      const message = error instanceof Error ? error.message : '未知错误'
      showBanner(`扫描记录保存失败：${message}`)
      if (requiresQuickScanReview) setQuickScanNeedsReview(true)
      return
    }
    const nextRecords = [...records.filter((item) => item.coilNo !== next.coilNo), savedRecord]
    setRecords(nextRecords)
    const followingLocation = autoLocationEnabled
      ? getNextAutomaticLocation(pendingLocation, reverseLocationEnabled)
      : pendingLocation
    setLocation(followingLocation)
    saveLastLocation(followingLocation)
    setPending(null)
    setQuickScanNeedsReview(false)
    dismissBanner()
    if (ocrStopError) {
      showBanner(`信息已保存，但停止净重 OCR 失败：${ocrStopError}`)
    }
    setToast('信息录入成功')
    if (toastTimerRef.current != null) {
      window.clearTimeout(toastTimerRef.current)
    }
    toastTimerRef.current = window.setTimeout(() => setToast(''), 2000)
    resumeScan()
  }

  useEffect(() => {
    confirmPendingRef.current = (scan) => {
      void handleConfirm(scan)
    }
  })

  function handleCancel() {
    barcodeOcrTokenRef.current += 1
    dismissBanner()
    setPending(null)
    setQuickScanNeedsReview(false)
    resumeScan()
  }

  async function handleClear() {
    if (!window.confirm('⚠️ 确认清空全部数据？此操作不可恢复！')) return
    try {
      await clearAllData()
    } catch (error) {
      const message = error instanceof Error ? error.message : '未知错误'
      showBanner(`清空扫描记录失败：${message}`)
      return
    }
    setRecords([])
    setLocation({ ...DEFAULT_LOCATION })
    setManagementOpen(false)
  }

  async function handleTorch() {
    const next: TorchMode =
      torchMode === 'off' ? 'on' : torchMode === 'on' ? 'auto' : 'off'
    const ok = await scanner.setTorchMode(next)
    if (ok) {
      setTorchMode(next)
    } else {
      showBanner('当前设备无法切换闪光灯')
    }
  }

  async function handleExport() {
    if (exportingRef.current) return
    if (exportSuccessTimerRef.current != null) {
      window.clearTimeout(exportSuccessTimerRef.current)
      exportSuccessTimerRef.current = null
    }
    setExportSuccess(false)
    if (records.length === 0) {
      window.alert('暂无记录可导出')
      return
    }
    exportingRef.current = true
    setExportProgress({ phase: 'preparing', completed: 0, total: records.length })
    try {
      await exportRecords(records, setExportProgress)
      if (exportSuccessTimerRef.current != null) {
        window.clearTimeout(exportSuccessTimerRef.current)
      }
      setExportSuccess(true)
      exportSuccessTimerRef.current = window.setTimeout(() => {
        setExportSuccess(false)
        exportSuccessTimerRef.current = null
      }, 5000)
    } catch (error) {
      const message = error instanceof Error ? error.message : '未知错误'
      showBanner(`Excel导出失败：${message}`)
    } finally {
      exportingRef.current = false
      setExportProgress(null)
    }
  }

  const preview = records.slice(-8).reverse()
  const formatTons = (tons: number) => Number(tons.toFixed(3))
  const recordsStorageSize = useMemo(
    () => getRecordsStorageSize(records),
    [records],
  )
  const hasOcrCoilMismatch = Boolean(
    pending?.collectionMethod === '条码扫描' &&
      pending.ocrCoilNo != null &&
      pending.fields.coilNo.trim().toUpperCase() !== pending.ocrCoilNo,
  )

  return (
    <div className="page">
      {banner ? (
        <div
          className={`scan-alert scan-alert--${bannerVariant}`}
          role={bannerVariant === 'warning' ? 'alert' : 'status'}
        >
          {banner}
          {bannerImageUrl ? (
            <img
              className="scan-alert-image"
              src={bannerImageUrl}
              alt="实际用于 OCR 识别的图片"
            />
          ) : null}
        </div>
      ) : null}
      <header className="page-header">
        <h1>{todayText()}仓库盘点采集</h1>
      </header>
      {!cameraReady ? (
        <button
          type="button"
          className="primary camera-btn"
          disabled={!recordsLoaded && !recordsLoadError}
          onClick={() => {
            if (recordsLoadError) void retryLoadRecords()
            else void startScan()
          }}
        >
          {recordsLoadError
            ? '重试加载扫描记录'
            : recordsLoaded
              ? '请开启摄像头'
              : '正在加载扫描记录...'}
        </button>
      ) : null}

      <div className="video-wrap">
        <video ref={videoRef} muted playsInline autoPlay />
        <div className="scan-mode-label">条形码自动扫描</div>
        <div className="ocr-guide" aria-hidden="true" />
        {cameraReady && !photoScanning ? (
          <button
            type="button"
            className="torch-btn"
            aria-label={`切换闪光灯，当前${torchMode === 'on' ? '开启' : torchMode === 'auto' ? '自动' : '关闭'}`}
            title={`闪光灯：${torchMode === 'on' ? '开启' : torchMode === 'auto' ? '自动' : '关闭'}`}
            onClick={() => void handleTorch()}
          >
            <img src={`/icons/flash_${torchMode}.png`} alt="" />
          </button>
        ) : null}
        {cameraReady && !photoScanning ? (
          <div className={`zoom-control${zoomControlActive ? ' is-active' : ''}`}>
            {cameraZoom ? (
              <input
                id="camera-zoom"
                type="range"
                min={cameraZoom.min}
                max={cameraZoom.max}
                step={cameraZoom.step}
                value={cameraZoom.current}
                aria-label="镜头放大倍率"
                onPointerDown={() => setZoomControlActive(true)}
                onPointerUp={() => setZoomControlActive(false)}
                onPointerCancel={() => setZoomControlActive(false)}
                onBlur={() => setZoomControlActive(false)}
                onKeyDown={() => setZoomControlActive(true)}
                onKeyUp={() => setZoomControlActive(false)}
                onChange={(event) => void handleZoomChange(Number(event.currentTarget.value))}
              />
            ) : (
              <span>当前设备不支持镜头变焦</span>
            )}
          </div>
        ) : null}
        {cameraReady && !photoScanning && zoomIndicator != null ? (
          <div className="zoom-indicator" role="status" aria-live="polite">
            x{zoomIndicator.toFixed(1)}
          </div>
        ) : null}
        {toast ? (
          <div className="toast" role="status">
            {toast}
          </div>
        ) : null}
      </div>
      <div className="photo-actions">
        <button
          type="button"
          className="add-btn"
          aria-label="手动添加钢卷号"
          title="手动添加钢卷号"
          disabled={!recordsLoaded || photoScanning || Boolean(pending)}
          onClick={() => handleManualEntry()}
        >
          +
        </button>
        <button
          type="button"
          className="primary photo-btn"
          disabled={!cameraReady || photoScanning || Boolean(pending)}
          onClick={() => void handlePhotoScan()}
        >
          {photoScanning ? '正在识别...' : 'OCR 拍照识别'}
        </button>
      </div>
      {photoScanning ? (
        <p className="photo-status" role="status">
          正在加载识别引擎并识别照片；首次使用可能需要一些时间，请保持页面打开。
        </p>
      ) : null}

      <section className="card">
        <LocationBoard location={location} onChange={updateLocation} />
      </section>

      <p className="count">
        已扫描数量：{records.length}件{records.length ? '（已存储数据：' + formatStorageSize(recordsStorageSize) + '）' : ''}
      </p>

      <section className="card">
        <div className="records-heading">
          <h2>最近扫描记录</h2>
          <button
            type="button"
            className="management-button"
            aria-expanded={managementOpen}
            aria-controls={managementOpen ? 'record-management-actions' : undefined}
            onClick={() => setManagementOpen((open) => !open)}
          >
            {managementOpen ? '收起' : '管理'}
          </button>
        </div>
        {preview.length === 0 ? (
          <p className="empty">暂无记录</p>
        ) : (
          <ul className="list">
            {preview.map((item) => (
              <li key={`${item.coilNo}-${item.scannedAt}`}>
                <div className="rec-main">
                  <strong>{item.coilNo}</strong>
                  <span className="rec-time">{item.scannedAt}</span>
                </div>
                <span className="rec-tons">
                  {item.netWeightKg != null ? `${formatTons(item.netWeightKg / 1000)} 吨` : '-'}
                </span>
                <span className="rec-loc">{item.location}</span>
                <button
                  type="button"
                  className="rec-photo-button"
                  disabled={!item.image}
                  onClick={() => handleViewPhoto(item)}
                >
                  {item.image ? '查看照片' : '无照片'}
                </button>
              </li>
            ))}
          </ul>
        )}
        {managementOpen ? (
          <div className="record-management-actions" id="record-management-actions">
            <button type="button" className="danger clear-all" onClick={handleClear}>
              清空全部记录
            </button>
          </div>
        ) : null}
      </section>

      {selectedPhoto ? (
        <div className="mask" onClick={() => setSelectedPhoto(null)}>
          <div
            className="photo-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="photo-dialog-title"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="dialog-close"
              aria-label="关闭照片"
              onClick={() => setSelectedPhoto(null)}
            >
              ×
            </button>
            <h2 id="photo-dialog-title">记录照片</h2>
            <p className="photo-dialog-record">
              {selectedPhoto.record.coilNo} · {selectedPhoto.record.scannedAt}
            </p>
            {selectedPhoto.record.imageBounds ? (
              <svg
                className="record-photo"
                viewBox={`0 0 ${selectedPhoto.record.imageBounds.imageWidth} ${selectedPhoto.record.imageBounds.imageHeight}`}
                role="img"
                aria-label={`${selectedPhoto.record.coilNo} 的扫描照片及定位框`}
              >
                <image
                  href={selectedPhoto.url}
                  width={selectedPhoto.record.imageBounds.imageWidth}
                  height={selectedPhoto.record.imageBounds.imageHeight}
                />
                {selectedPhoto.record.imageBounds.corners?.length ? (
                  <polygon
                    points={selectedPhoto.record.imageBounds.corners
                      .map(({ x, y }) => `${x},${y}`)
                      .join(' ')}
                    stroke="var(--primary)"
                    strokeWidth="3"
                    fill="none"
                    vectorEffect="non-scaling-stroke"
                  />
                ) : selectedPhoto.record.imageBounds.width === 0 ||
                  selectedPhoto.record.imageBounds.height === 0 ? (
                  <line
                    x1={selectedPhoto.record.imageBounds.x}
                    y1={selectedPhoto.record.imageBounds.y}
                    x2={selectedPhoto.record.imageBounds.x + selectedPhoto.record.imageBounds.width}
                    y2={selectedPhoto.record.imageBounds.y + selectedPhoto.record.imageBounds.height}
                    stroke="var(--primary)"
                    strokeWidth="3"
                    vectorEffect="non-scaling-stroke"
                  />
                ) : (
                  <rect
                    x={selectedPhoto.record.imageBounds.x}
                    y={selectedPhoto.record.imageBounds.y}
                    width={selectedPhoto.record.imageBounds.width}
                    height={selectedPhoto.record.imageBounds.height}
                    fill="none"
                    stroke="var(--primary)"
                    strokeWidth="3"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
              </svg>
            ) : (
              <img
                className="record-photo"
                src={selectedPhoto.url}
                alt={`${selectedPhoto.record.coilNo} 的扫描照片`}
              />
            )}
          </div>
        </div>
      ) : null}

      <div className="actions">
        <button
          type="button"
          className={`primary export-button${exportProgress ? ' is-exporting' : ''}`}
          disabled={exportProgress !== null}
          aria-label={
            exportProgress?.phase === 'preparing'
              ? `正在准备导出，已处理 ${Math.round(
                  (exportProgress.completed / exportProgress.total) * 100,
                )}%`
              : exportProgress?.phase === 'compressing'
                ? '正在压缩 Excel 文件'
                : undefined
          }
          onClick={() => void handleExport()}
        >
          {exportProgress ? (
            <>
              <span
                className={`export-progress-bar${
                  exportProgress.phase === 'compressing' ? ' is-indeterminate' : ''
                }`}
                style={
                  exportProgress.phase === 'preparing'
                    ? {
                        width: `${
                          (exportProgress.completed / exportProgress.total) * 100
                        }%`,
                      }
                    : undefined
                }
                aria-hidden="true"
              />
              <span className="export-button-label" aria-live="polite">
                {exportProgress.phase === 'preparing'
                  ? `正在准备导出 ${Math.round(
                      (exportProgress.completed / exportProgress.total) * 100,
                    )}%`
                  : '正在压缩 Excel…'}
              </span>
            </>
          ) : exportSuccess ? (
            '导出成功，请查看下载列表'
          ) : (
            '导出 Excel'
          )}
        </button>
      </div>
      <div className="settings-actions">
        <button
          type="button"
          className="settings-button"
          aria-expanded={settingsOpen}
          aria-controls="app-settings-menu"
          onClick={() => setSettingsOpen((open) => !open)}
        >
          {settingsOpen ? '收起设置' : '设置'}
        </button>
      </div>
      {settingsOpen ? (
        <section className="settings-menu card" id="app-settings-menu" aria-label="设置菜单">
          <div className="setting-item">
            <div className="setting-description">
              <strong>自动变换库位</strong>
              <span>每记录一条数据后自动变换到下一库位</span>
            </div>
            <button
              type="button"
              className={`setting-toggle${autoLocationEnabled ? ' is-enabled' : ''}`}
              aria-pressed={autoLocationEnabled}
              onClick={() => setAutoLocationEnabled((enabled) => !enabled)}
            >
              {autoLocationEnabled ? '开启' : '关闭'}
            </button>
          </div>
          <div className="setting-item">
            <div className="setting-description">
              <strong>反向采集顺序</strong>
              <span>交换奇数排和偶数排的采集方向</span>
            </div>
            <button
              type="button"
              className={`setting-toggle${reverseLocationEnabled ? ' is-enabled' : ''}`}
              aria-pressed={reverseLocationEnabled}
              onClick={() => setReverseLocationEnabled((enabled) => !enabled)}
            >
              {reverseLocationEnabled ? '开启' : '关闭'}
            </button>
          </div>
          <div className="setting-item">
            <div className="setting-description">
              <strong>快速扫描</strong>
              <span>有效条码自动保存；钢卷号重复或库位重合时需确认</span>
            </div>
            <button
              type="button"
              className={`setting-toggle${quickScanEnabled ? ' is-enabled' : ''}`}
              aria-pressed={quickScanEnabled}
              onClick={() => setQuickScanEnabled((enabled) => !enabled)}
            >
              {quickScanEnabled ? '开启' : '关闭'}
            </button>
          </div>
        </section>
      ) : null}

      {pending && (!quickScanEnabled || quickScanNeedsReview || pending.collectionMethod !== '条码扫描') ? (
        <div className="mask">
          <div className="dialog">
            <button
              type="button"
              className="dialog-close"
              aria-label="关闭"
              onClick={handleCancel}
            >
              ×
            </button>
            <h2>确认钢卷信息</h2>
            <dl>
              <div>
                <dt>钢卷号</dt>
                <dd>
                  <input
                    className={`coil-input${hasOcrCoilMismatch ? ' has-ocr-mismatch' : ''}`}
                    type="text"
                    lang="en"
                    inputMode="text"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    aria-label="钢卷号"
                    aria-invalid={hasOcrCoilMismatch}
                    title={
                      hasOcrCoilMismatch && pending
                        ? `OCR 识别结果：${pending.ocrCoilNo}`
                        : undefined
                    }
                    maxLength={10}
                    autoFocus={pending.autoFocusCoilNo}
                    value={pending.fields.coilNo}
                    onChange={(event) => {
                      setPending((current) =>
                        current
                          ? {
                              ...current,
                              fields: { ...current.fields, coilNo: event.target.value },
                            }
                          : current,
                      )
                    }}
                  />
                </dd>
              </div>
              <div>
                <dt>净重（KG）</dt>
                <dd>
                  <input
                    className="weight-input"
                    type="text"
                    inputMode="numeric"
                    maxLength={5}
                    minLength={4}
                    pattern="[0-9]{4,5}"
                    aria-label="净重（KG）"
                    value={pending.netWeightInput}
                    onChange={(event) => {
                      const input = event.target.value
                      if (!/^\d{0,5}$/.test(input)) return
                      const netWeightKg = input === '' ? null : Number(input)
                      setPending((current) =>
                        current
                          ? {
                              ...current,
                              netWeightInput: input,
                              fields: { ...current.fields, netWeightKg },
                            }
                          : current,
                      )
                    }}
                  />
                </dd>
              </div>
              <div>
                <dt>吨数</dt>
                <dd>
                  <span className="weight-conversion">
                    {pending.fields.netWeightKg != null
                      ? `${Number((pending.fields.netWeightKg / 1000).toFixed(3))} 吨`
                      : ''}
                  </span>
                </dd>
              </div>
            </dl>
            <h2>库位调整</h2>
            <LocationInputs
              locationInput={pending.locationInput}
              onChange={updateLocationValue}
            />
            <div className="dialog-actions">
              <button
                type="button"
                className="primary"
                onClick={() => void handleConfirm()}
              >
                确定
              </button>
            </div>
          </div>
        </div>
      ) : null}

    </div>
  )
}
