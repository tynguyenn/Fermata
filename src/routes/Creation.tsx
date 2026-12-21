import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type ReactNode,
} from 'react'
import {
  Check,
  ChevronsLeft,
  ChevronsRight,
  Crosshair,
  Download,
  Film,
  Activity,
  Music4,
  Pause,
  Play,
  RotateCcw,
  Eye,
  EyeOff,
  Maximize,
  Minimize,
  Sliders,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { db } from '../lib/db'
import {
  extractMidiFromAppleLoop,
  isBlackKey,
  midiToName,
  parseMidi,
  type MidiData,
} from '../lib/midi'
import { PianoRollOverlay } from '../components/PianoRollOverlay'
import { WaveformTimeline } from '../components/WaveformTimeline'
import {
  applyVideoTransform,
  videoCoverScale,
  ANCHOR_DEPTH_LABELS,
  anchorKeyboardPoint,
  buildKeySpans,
  contentRect,
  cornersFromAnchors,
  DEFAULT_SETTINGS,
  effectiveCorners,
  KEYBOARD_PRESETS,
  type KeyAnchor,
  type OverlaySettings,
} from '../lib/overlay'
import { analyzeAudio, type WaveformData } from '../lib/waveform'
import { cornersAt, type TrackSample } from '../lib/tracking'
import { applyHomography, homographyFromCorners } from '../lib/homography'
import { runTrackingPass, spliceTrack } from '../lib/videoTrack'

const PROJECT_ID = 'default'
const CORNER_LABELS = ['Front left', 'Front right', 'Back right', 'Back left']
const FRAME = 1 / 30

function formatTime(seconds: number) {
  if (!Number.isFinite(seconds)) return '0:00.00'
  const m = Math.floor(seconds / 60)
  const s = seconds - m * 60
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(2)}`
}

function formatSize(bytes: number) {
  if (bytes > 1e9) return `${(bytes / 1e9).toFixed(2)} GB`
  if (bytes > 1e6) return `${(bytes / 1e6).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`
}

/** apply one settings change; with linkOffsets on, MIDI and audio offsets move together */
function applySetting<K extends keyof OverlaySettings>(
  prev: OverlaySettings,
  key: K,
  value: OverlaySettings[K]
): OverlaySettings {
  const next = { ...prev, [key]: value }
  if (prev.linkOffsets && typeof value === 'number') {
    if (key === 'midiOffset') next.audioOffset = +(prev.audioOffset + value - prev.midiOffset).toFixed(3)
    if (key === 'audioOffset') next.midiOffset = +(prev.midiOffset + value - prev.audioOffset).toFixed(3)
  }
  return next
}

/* ---------------------------------------------------------------- upload UI */

interface FileSlotProps {
  icon: ReactNode
  label: string
  hint: string
  accept: string
  fileName?: string
  size?: number
  needsReattach?: boolean
  onFile: (file: File) => void
  onClear: () => void
}

function FileSlot({
  icon,
  label,
  hint,
  accept,
  fileName,
  size,
  needsReattach,
  onFile,
  onClear,
}: FileSlotProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)

  const handleDrop = (e: DragEvent) => {
    e.preventDefault()
    setDragging(false)
    const f = e.dataTransfer.files[0]
    if (f) onFile(f)
  }

  const handleChange = (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]
    if (f) onFile(f)
    e.target.value = ''
  }

  const filled = !!fileName && !needsReattach

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
      className={`relative rounded-xl border p-5 transition-colors ${
        dragging
          ? 'border-sky-500 bg-sky-500/10'
          : filled
            ? 'border-zinc-700 bg-zinc-900'
            : 'border-dashed border-zinc-700 bg-zinc-900/50 hover:border-zinc-600'
      }`}
    >
      <input ref={inputRef} type="file" accept={accept} onChange={handleChange} className="hidden" />

      <div className="flex items-start gap-3">
        <div
          className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${
            filled ? 'bg-sky-500/15 text-sky-400' : 'bg-zinc-800 text-zinc-400'
          }`}
        >
          {filled ? <Check size={20} /> : icon}
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="font-medium text-white">{label}</h3>
          {fileName ? (
            <>
              <p className="text-sm text-zinc-400 truncate" title={fileName}>
                {fileName}
                {size ? <span className="text-zinc-600"> · {formatSize(size)}</span> : null}
              </p>
              {needsReattach && (
                <p className="text-xs text-amber-400 mt-1">
                  Not stored in the browser — pick this file again to continue
                </p>
              )}
            </>
          ) : (
            <p className="text-sm text-zinc-500">{hint}</p>
          )}
        </div>
        {fileName && (
          <button
            onClick={onClear}
            className="p-1.5 rounded-md text-zinc-500 hover:text-white hover:bg-zinc-800"
            title="Remove"
          >
            <X size={16} />
          </button>
        )}
      </div>

      <button
        onClick={() => inputRef.current?.click()}
        className="mt-4 w-full flex items-center justify-center gap-2 py-2 rounded-lg bg-zinc-800 text-sm text-zinc-200 hover:bg-zinc-700 transition-colors"
      >
        <Upload size={15} />
        {fileName ? 'Replace file' : 'Choose file'}
      </button>
    </div>
  )
}

interface PairRow {
  label: string
  fileName?: string
  size?: number
  needsReattach?: boolean
  onClear: () => void
}

/** One box for both GarageBand exports: drop them together and they get sorted. */
function GarageBandSlot({ rows, onFiles }: { rows: PairRow[]; onFiles: (files: File[]) => void }) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)

  const handleDrop = (e: DragEvent) => {
    e.preventDefault()
    setDragging(false)
    const files = Array.from(e.dataTransfer.files)
    if (files.length) onFiles(files)
  }

  const handleChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? [])
    if (files.length) onFiles(files)
    e.target.value = ''
  }

  const filled = rows.every((r) => r.fileName && !r.needsReattach)

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
      className={`relative rounded-xl border p-5 transition-colors ${
        dragging
          ? 'border-sky-500 bg-sky-500/10'
          : filled
            ? 'border-zinc-700 bg-zinc-900'
            : 'border-dashed border-zinc-700 bg-zinc-900/50 hover:border-zinc-600'
      }`}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        accept=".mid,.midi,.aif,.aiff,.aifc,audio/*,.wav,.mp3,.m4a,.flac"
        onChange={handleChange}
        className="hidden"
      />

      <div className="flex items-start gap-3">
        <div
          className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${
            filled ? 'bg-sky-500/15 text-sky-400' : 'bg-zinc-800 text-zinc-400'
          }`}
        >
          {filled ? <Check size={20} /> : <Music4 size={20} />}
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="font-medium text-white">GarageBand files</h3>
          <p className="text-sm text-zinc-500">
            Drop your Apple Loop (.aif, the MIDI) and your song export (the audio) together —
            they get sorted automatically
          </p>
          <div className="mt-3 space-y-1.5">
            {rows.map((r) => (
              <div key={r.label} className="flex items-center gap-2 text-sm">
                <span className="w-12 shrink-0 text-zinc-500">{r.label}</span>
                {r.fileName ? (
                  <>
                    <span className="min-w-0 flex-1 truncate text-zinc-300" title={r.fileName}>
                      {r.fileName}
                      {r.size ? <span className="text-zinc-600"> · {formatSize(r.size)}</span> : null}
                      {r.needsReattach && <span className="text-amber-400"> · pick again</span>}
                    </span>
                    <button
                      onClick={r.onClear}
                      className="p-1 rounded-md text-zinc-500 hover:text-white hover:bg-zinc-800"
                      title="Remove"
                    >
                      <X size={14} />
                    </button>
                  </>
                ) : (
                  <span className="flex-1 text-zinc-600">—</span>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      <button
        onClick={() => inputRef.current?.click()}
        className="mt-4 w-full flex items-center justify-center gap-2 py-2 rounded-lg bg-zinc-800 text-sm text-zinc-200 hover:bg-zinc-700 transition-colors"
      >
        <Upload size={15} />
        {rows.some((r) => r.fileName) ? 'Replace files' : 'Choose files'}
      </button>
    </div>
  )
}

/* -------------------------------------------------------------- control bits */

/** free typing (an empty box or "8" on the way to "85" is fine); applies once it's a real tempo */
function BpmInput({ value, onCommit }: { value: number; onCommit: (bpm: number) => void }) {
  const [draft, setDraft] = useState(String(value))
  const commit = (text: string) => {
    const bpm = Number(text)
    if (text.trim() !== '' && bpm >= 20 && bpm <= 300) onCommit(bpm)
  }
  return (
    <input
      type="text"
      inputMode="decimal"
      value={draft}
      onChange={(e) => {
        setDraft(e.target.value)
        commit(e.target.value)
      }}
      onBlur={() => {
        const bpm = Number(draft)
        if (!(draft.trim() !== '' && bpm >= 20 && bpm <= 300)) setDraft(String(value))
      }}
      onKeyDown={(e) => {
        // keep typing from triggering the player's shortcuts (space, arrows, [ ])
        e.stopPropagation()
        if (e.key === 'Enter') e.currentTarget.blur()
      }}
      className="w-20 px-2 py-1 rounded-md bg-zinc-900 border border-zinc-700 tabular-nums"
    />
  )
}

function Section({ title, show = true, children }: { title: string; show?: boolean; children: ReactNode }) {
  if (!show) return null
  return (
    <div className="border-b border-zinc-800 pb-4 mb-4 last:border-0">
      <h4 className="text-xs font-semibold uppercase tracking-wider text-zinc-500 mb-3">{title}</h4>
      <div className="space-y-3">{children}</div>
    </div>
  )
}

interface SliderRowProps {
  label: string
  value: number
  min: number
  max: number
  step: number
  onChange: (v: number) => void
  format?: (v: number) => string
}

function SliderRow({ label, value, min, max, step, onChange, format }: SliderRowProps) {
  return (
    <div>
      <div className="flex items-center justify-between text-sm mb-1">
        <span className="text-zinc-400">{label}</span>
        <span className="text-zinc-200 tabular-nums">{format ? format(value) : value}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-sky-500"
      />
    </div>
  )
}

function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string
  checked: boolean
  onChange: (v: boolean) => void
}) {
  return (
    <label className="flex items-center justify-between text-sm cursor-pointer">
      <span className="text-zinc-400">{label}</span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="accent-sky-500 w-4 h-4"
      />
    </label>
  )
}

/* ------------------------------------------------------------------- route */

export function Creation() {
  const videoRef = useRef<HTMLVideoElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)

  const videoBlobRef = useRef<Blob | null>(null)
  const audioBlobRef = useRef<Blob | null>(null)
  const midiBufferRef = useRef<ArrayBuffer | null>(null)
  const videoUrlRef = useRef<string | null>(null)
  const audioUrlRef = useRef<string | null>(null)

  const [videoUrl, setVideoUrl] = useState<string | null>(null)
  const [audioUrl, setAudioUrl] = useState<string | null>(null)
  const [videoName, setVideoName] = useState('')
  const [audioName, setAudioName] = useState('')
  const [midiName, setMidiName] = useState('')
  const [videoSize, setVideoSize] = useState(0)
  const [audioSize, setAudioSize] = useState(0)
  const [midiSize, setMidiSize] = useState(0)
  const [midiData, setMidiData] = useState<MidiData | null>(null)

  const [settings, setSettings] = useState<OverlaySettings>(DEFAULT_SETTINGS)
  const [keepMedia, setKeepMedia] = useState(false)
  const [mediaStatus, setMediaStatus] = useState<'idle' | 'saving' | 'saved'>('idle')
  // the blobs already sitting in creationMedia, so unchanged files are never rewritten
  const storedMediaRef = useRef<{ video: Blob | null; audio: Blob | null }>({ video: null, audio: null })
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [duration, setDuration] = useState(0)
  const [currentTime, setCurrentTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [rate, setRate] = useState(1)
  const [showPanel, setShowPanel] = useState(true)
  const [showUploads, setShowUploads] = useState(true)
  const [panelTab, setPanelTab] = useState<'sync' | 'keyboard' | 'style'>('sync')
  const [levelGrid, setLevelGrid] = useState(false)
  const [art, setArt] = useState<HTMLImageElement | null>(null)
  const artInputRef = useRef<HTMLInputElement>(null)
  const [hideMidi, setHideMidi] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)

  const stageRef = useRef<HTMLDivElement>(null)
  const draggingCornerRef = useRef<number | null>(null)
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 })
  const [videoDims, setVideoDims] = useState({ w: 0, h: 0 })
  const [calibrating, setCalibrating] = useState(false)
  const loupeRef = useRef<HTMLCanvasElement>(null)
  /* export: progress 0-1 while running, null when idle */
  const [exportProgress, setExportProgress] = useState<number | null>(null)
  const exportCancelRef = useRef(false)
  const audioGraphRef = useRef<{
    ctx: AudioContext
    out: MediaStreamAudioDestinationNode
    videoGain: GainNode
    audioGain: GainNode
  } | null>(null)
  const [loupeAt, setLoupeAt] = useState<{ x: number; y: number } | null>(null)
  /** click-to-place: walk key by key, clicking its back then front left corner */
  const [placing, setPlacing] = useState<{
    midi: number
    step: 'back' | 'front'
    pending: { x: number; y: number } | null
    placed: KeyAnchor[]
  } | null>(null)
  const [activeCorner, setActiveCorner] = useState<number | null>(null)

  const [track, setTrack] = useState<TrackSample[] | null>(null)
  const [tracking, setTracking] = useState(false)
  const [trackProgress, setTrackProgress] = useState(0)
  const [trackStats, setTrackStats] = useState<string | null>(null)
  const trackCancelRef = useRef<{ cancelled: boolean } | null>(null)

  const [recordedWave, setRecordedWave] = useState<WaveformData | null>(null)
  const [cameraWave, setCameraWave] = useState<WaveformData | null>(null)
  const [analyzing, setAnalyzing] = useState<'recorded' | 'camera' | null>(null)
  const [viewDuration, setViewDuration] = useState(30)

  const set = useCallback(
    <K extends keyof OverlaySettings>(key: K, value: OverlaySettings[K]) =>
      setSettings((prev) => applySetting(prev, key, value)),
    []
  )

  // flipping moves the real keyboard on screen, so mirror everything placed on it too
  const flipVideo = (axis: 'x' | 'y') => {
    const mirror = <P extends { x: number; y: number }>(p: P): P =>
      axis === 'x' ? { ...p, x: 100 - p.x } : { ...p, y: 100 - p.y }
    setSettings((prev) => ({
      ...prev,
      flipX: axis === 'x' ? !prev.flipX : prev.flipX,
      flipY: axis === 'y' ? !prev.flipY : prev.flipY,
      corners: prev.corners.map(mirror),
      anchors: prev.anchors.map(mirror),
    }))
    setTrack((prev) => prev?.map((sample) => ({ ...sample, corners: sample.corners.map(mirror) })) ?? null)
  }

  // levelling turns the picture, so turn everything placed on it by the same amount
  const rotateVideo = (deg: number) => {
    const vw = videoRef.current?.videoWidth || 16
    const vh = videoRef.current?.videoHeight || 9
    const delta = ((deg - settings.videoRotate) * Math.PI) / 180
    const grow = videoCoverScale(deg, vw, vh) / videoCoverScale(settings.videoRotate, vw, vh)
    const cos = Math.cos(delta) * grow
    const sin = Math.sin(delta) * grow
    // rotate in pixels (a % of width isn't a % of height), about the picture's centre
    const turn = <P extends { x: number; y: number }>(p: P): P => {
      const x = ((p.x - 50) / 100) * vw
      const y = ((p.y - 50) / 100) * vh
      return { ...p, x: 50 + ((x * cos - y * sin) / vw) * 100, y: 50 + ((x * sin + y * cos) / vh) * 100 }
    }
    setSettings((prev) => ({ ...prev, videoRotate: deg, corners: prev.corners.map(turn), anchors: prev.anchors.map(turn) }))
    setTrack((prev) => prev?.map((sample) => ({ ...sample, corners: sample.corners.map(turn) })) ?? null)
  }

  /* ---- your own art over the scene; small, so it's always kept ---- */
  const showArt = (blob: Blob) => {
    const img = new Image()
    img.onload = () => setArt(img)
    img.src = URL.createObjectURL(blob)
  }

  const pickArt = (file: File) => {
    if (!file.type.startsWith('image/')) {
      setError(`${file.name} isn't an image.`)
      return
    }
    showArt(file)
    void db.creationMedia.put({ id: 'art', blob: file })
  }

  const removeArt = () => {
    if (art) URL.revokeObjectURL(art.src)
    setArt(null)
    void db.creationMedia.delete('art')
  }

  /* ---- load saved project ---- */
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const row = await db.creations.get(PROJECT_ID)
        const [storedVideo, storedAudio, storedArt] = await db.creationMedia.bulkGet(['video', 'audio', 'art'])
        if (storedArt && !cancelled) showArt(storedArt.blob)
        if (row && !cancelled) {
          // older saves kept the media on the row itself; those get moved over on the next save
          const video = storedVideo?.blob ?? row.video
          const audio = storedAudio?.blob ?? row.audio
          storedMediaRef.current = { video: storedVideo?.blob ?? null, audio: storedAudio?.blob ?? null }
          if (video || audio) setMediaStatus('saved')
          setSettings({ ...DEFAULT_SETTINGS, ...(row.settings as Partial<OverlaySettings>) })
          setKeepMedia(row.keepMedia)
          setVideoName(row.videoName ?? '')
          setAudioName(row.audioName ?? '')
          setMidiName(row.midiName ?? '')
          if (Array.isArray(row.track) && row.track.length > 0) {
            setTrack(row.track as TrackSample[])
          }
          if (row.midiFile) {
            midiBufferRef.current = row.midiFile
            setMidiSize(row.midiFile.byteLength)
            try {
              setMidiData(parseMidi(row.midiFile))
            } catch {
              setMidiName('')
            }
          }
          if (video) {
            videoBlobRef.current = video
            setVideoSize(video.size)
            videoUrlRef.current = URL.createObjectURL(video)
            setVideoUrl(videoUrlRef.current)
            setShowUploads(false)
          }
          if (audio) {
            audioBlobRef.current = audio
            setAudioSize(audio.size)
            audioUrlRef.current = URL.createObjectURL(audio)
            setAudioUrl(audioUrlRef.current)
          }
        }
      } catch (e) {
        console.error('Failed to load creation project', e)
      } finally {
        if (!cancelled) setLoaded(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  /* ---- revoke object URLs on unmount ---- */
  useEffect(
    () => () => {
      if (videoUrlRef.current) URL.revokeObjectURL(videoUrlRef.current)
      if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current)
    },
    []
  )

  /* ---- autosave (debounced) ---- */
  useEffect(() => {
    if (!loaded) return
    const handle = setTimeout(() => {
      void (async () => {
        try {
          const existing = await db.creations.get(PROJECT_ID)
          await db.creations.put({
            id: PROJECT_ID,
            title: 'Untitled creation',
            videoName: videoName || undefined,
            audioName: audioName || undefined,
            midiName: midiName || undefined,
            midiFile: midiBufferRef.current ?? undefined,
            keepMedia,
            track: track ?? undefined,
            settings,
            createdAt: existing?.createdAt ?? new Date(),
            updatedAt: new Date(),
          })
        } catch (e) {
          console.error('Failed to save creation project', e)
        }
      })()
    }, 700)
    return () => clearTimeout(handle)
  }, [loaded, settings, keepMedia, videoName, audioName, midiName, track])

  /* ---- keep video & audio: written only when a file changes or the box is ticked ---- */
  useEffect(() => {
    if (!loaded) return
    void (async () => {
      try {
        if (!keepMedia) {
          await db.creationMedia.bulkDelete(['video', 'audio'])
          storedMediaRef.current = { video: null, audio: null }
          setMediaStatus('idle')
          return
        }

        const wanted = { video: videoBlobRef.current, audio: audioBlobRef.current }
        const stale = (['video', 'audio'] as const).filter((id) => wanted[id] !== storedMediaRef.current[id])
        if (stale.length === 0) return

        const bytes = stale.reduce((sum, id) => sum + (wanted[id]?.size ?? 0), 0)
        const estimate = await navigator.storage?.estimate?.()
        if (estimate?.quota != null && estimate.usage != null && estimate.quota - estimate.usage < bytes) {
          throw new Error(
            `the browser only has ${formatSize(estimate.quota - estimate.usage)} free for this site, and these files need ${formatSize(bytes)}`
          )
        }
        // ask the browser not to clear this storage when the disk gets tight
        await navigator.storage?.persist?.()

        setMediaStatus('saving')
        for (const id of stale) {
          const blob = wanted[id]
          if (blob) await db.creationMedia.put({ id, blob })
          else await db.creationMedia.delete(id)
          storedMediaRef.current[id] = blob
        }
        setMediaStatus('saved')
      } catch (e) {
        console.error('Failed to store creation media', e)
        setKeepMedia(false)
        setMediaStatus('idle')
        setError(
          `Could not keep the video & audio in this browser${e instanceof Error && e.message ? ` — ${e.message}` : ''}. Settings are still saved; re-pick the files after a reload.`
        )
      }
    })()
  }, [loaded, keepMedia, videoUrl, audioUrl])

  /* ---- file handlers ---- */
  const handleVideo = (file: File) => {
    if (videoUrlRef.current) URL.revokeObjectURL(videoUrlRef.current)
    videoBlobRef.current = file
    videoUrlRef.current = URL.createObjectURL(file)
    setVideoUrl(videoUrlRef.current)
    setVideoName(file.name)
    setVideoSize(file.size)
    setError(null)
  }

  const handleAudio = (file: File) => {
    if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current)
    audioBlobRef.current = file
    audioUrlRef.current = URL.createObjectURL(file)
    setAudioUrl(audioUrlRef.current)
    setAudioName(file.name)
    setAudioSize(file.size)
    setError(null)
  }

  const handleMidi = async (file: File) => {
    try {
      let buffer: ArrayBuffer
      if (/\.(aif|aiff|aifc)$/i.test(file.name)) {
        // GarageBand Apple Loop — the MIDI rides along inside the AIFF
        const extracted = await extractMidiFromAppleLoop(file)
        if (!extracted) {
          throw new Error(
            'No MIDI inside that AIFF. In GarageBand, drag the green software-instrument region into the loop browser (an audio region makes an audio-only loop).'
          )
        }
        buffer = extracted
      } else {
        buffer = await file.arrayBuffer()
      }
      const data = parseMidi(buffer)
      if (data.notes.length === 0) throw new Error('No notes found in this MIDI file')
      midiBufferRef.current = buffer
      setMidiData(data)
      setMidiName(file.name)
      setMidiSize(file.size)
      setError(null)

      // re-picking the same file after a reload keeps the tuned key range and colors
      if (file.name === midiName) return

      // fit the key range to the recording, snapped outward to octaves
      let low = 127
      let high = 0
      for (const n of data.notes) {
        low = Math.min(low, n.midi)
        high = Math.max(high, n.midi)
      }
      setSettings((prev) => ({
        ...prev,
        lowNote: Math.max(0, low - 2),
        highNote: Math.min(127, high + 2),
        colorMode: data.tracks.length >= 2 ? 'track' : 'pitch',
        hiddenTracks: [],
      }))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not read that MIDI file')
    }
  }

  const clearVideo = () => {
    if (videoUrlRef.current) URL.revokeObjectURL(videoUrlRef.current)
    videoUrlRef.current = null
    videoBlobRef.current = null
    setVideoUrl(null)
    setVideoName('')
    setVideoSize(0)
    setCameraWave(null)
    setTrack(null)
    setTrackStats(null)
    setShowUploads(true)
  }

  const clearAudio = () => {
    if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current)
    audioUrlRef.current = null
    audioBlobRef.current = null
    setAudioUrl(null)
    setAudioName('')
    setAudioSize(0)
    setRecordedWave(null)
  }

  const clearMidi = () => {
    midiBufferRef.current = null
    setMidiData(null)
    setMidiName('')
    setMidiSize(0)
  }

  /* ---- where the video image sits, so corners can be placed on it ---- */
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const update = () => setStageSize({ w: el.clientWidth, h: el.clientHeight })
    const observer = new ResizeObserver(update)
    observer.observe(el)
    update()
    return () => observer.disconnect()
    // remeasure when the stage mounts, which is gated on having both files
  }, [videoUrl, midiData])

  const frame = useMemo(
    () => contentRect(stageSize.w, stageSize.h, videoDims.w, videoDims.h, settings.videoShift),
    [stageSize, videoDims, settings.videoShift]
  )

  const spans = useMemo(
    () => buildKeySpans(settings.lowNote, settings.highNote),
    [settings.lowNote, settings.highNote]
  )
  /** the quad in force: dragged corners, or solved from the key anchors */
  const baseCorners = useMemo(() => effectiveCorners(settings, spans), [settings, spans])
  const anchorsSolvable = useMemo(
    () =>
      settings.calibrationMode !== 'anchors' ||
      cornersFromAnchors(settings.anchors, spans, settings.blackKeyDepth) !== null,
    [settings.calibrationMode, settings.anchors, settings.blackKeyDepth, spans]
  )
  const planePoints = useMemo(
    () =>
      settings.calibrationMode === 'anchors'
        ? settings.anchors
            .map((a) => anchorKeyboardPoint(a, spans, settings.blackKeyDepth))
            .filter((p): p is { u: number; w: number } => p !== null)
        : [],
    [settings.calibrationMode, settings.anchors, settings.blackKeyDepth, spans]
  )

  const anchoredKeys = useMemo(
    () =>
      settings.calibrationMode === 'anchors'
        ? [...new Set(settings.anchors.map((a) => a.midi))]
        : [],
    [settings.calibrationMode, settings.anchors]
  )

  /** the frame the user is looking at — calibration is only valid for this one */
  const stampFrame = useCallback(() => videoRef.current?.currentTime ?? 0, [])

  /** pointer position as a % of the video frame */
  const pointerToPercent = useCallback(
    (clientX: number, clientY: number) => {
      const el = stageRef.current
      if (!el || frame.w <= 0 || frame.h <= 0) return null
      const rect = el.getBoundingClientRect()
      return {
        x: ((clientX - rect.left - frame.x) / frame.w) * 100,
        y: ((clientY - rect.top - frame.y) / frame.h) * 100,
      }
    },
    [frame]
  )

  const moveAnchor = useCallback(
    (index: number, clientX: number, clientY: number) => {
      const point = pointerToPercent(clientX, clientY)
      if (!point) return
      setSettings((prev) => ({
        ...prev,
        calibratedAt: stampFrame(),
        anchors: prev.anchors.map((a, i) =>
          i === index
            ? { ...a, x: Math.max(-25, Math.min(125, point.x)), y: Math.max(-25, Math.min(125, point.y)) }
            : a
        ),
      }))
    },
    [pointerToPercent, stampFrame]
  )

  const updateAnchor = useCallback(
    (index: number, patch: Partial<KeyAnchor>) => {
      setSettings((prev) => ({
        ...prev,
        calibratedAt: stampFrame(),
        anchors: prev.anchors.map((a, i) => (i === index ? { ...a, ...patch } : a)),
      }))
    },
    [stampFrame]
  )

  const moveCorner = useCallback(
    (index: number, x: number, y: number) =>
      setSettings((prev) => {
        const corners = prev.corners.map((c, i) =>
          i === index
            ? { x: Math.max(-25, Math.min(125, x)), y: Math.max(-25, Math.min(125, y)) }
            : c
        )
        return { ...prev, corners, calibratedAt: stampFrame() }
      }),
    [stampFrame]
  )

  const moveCornerTo = useCallback(
    (index: number, clientX: number, clientY: number) => {
      const point = pointerToPercent(clientX, clientY)
      if (point) moveCorner(index, point.x, point.y)
    },
    [pointerToPercent, moveCorner]
  )

  const nudgeCorner = useCallback(
    (index: number, dx: number, dy: number) =>
      setSettings((prev) => {
        const corner = prev.corners[index]
        const corners = prev.corners.map((c, i) =>
          i === index
            ? { x: +(c.x + dx).toFixed(3), y: +(c.y + dy).toFixed(3) }
            : c
        )
        return corner ? { ...prev, corners, calibratedAt: stampFrame() } : prev
      }),
    [stampFrame]
  )

  /**
   * Move the calibration to the frame on screen now, starting from wherever the
   * track currently thinks the keyboard is. You are then correcting a near-miss
   * rather than placing everything from scratch, and the tracking pass that follows
   * keeps every frame before this one.
   */
  const realignHere = useCallback(() => {
    const video = videoRef.current
    if (!video) return
    const now = video.currentTime
    const quadNow =
      settings.useTrack && track && track.length > 0
        ? cornersAt(track, now, baseCorners)
        : baseCorners

    const h = homographyFromCorners(quadNow)
    setSettings((prev) => ({
      ...prev,
      calibratedAt: now,
      corners: quadNow,
      showKeyGuide: true,
      anchors: prev.anchors.map((anchor) => {
        const uw = anchorKeyboardPoint(anchor, spans, prev.blackKeyDepth)
        if (!uw || !h) return anchor
        const p = applyHomography(h, uw.u, uw.w)
        if (!(p.w > 1e-9) || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return anchor
        return { ...anchor, x: p.x, y: p.y }
      }),
    }))
    setCalibrating(true)
    setActiveCorner(0)
  }, [settings.useTrack, track, baseCorners, spans])

  /* ---- export: replay the take once, recording the stage and the mix ---- */
  const exportVideo = async () => {
    const video = videoRef.current
    const stage = stageRef.current
    const overlay = stage?.querySelector('canvas')
    if (!video || !stage || exportProgress !== null) return
    setCalibrating(false)
    setPlacing(null)

    // the picture: the stage as you see it, at the overlay's full pixel size
    const out = document.createElement('canvas')
    const scale = Math.max(1, Math.min(2, (video.videoWidth || 1920) / Math.max(1, stageSize.w)))
    out.width = Math.round((stageSize.w * scale) / 2) * 2
    out.height = Math.round((stageSize.h * scale) / 2) * 2
    const ctx = out.getContext('2d')
    if (!ctx) return

    // the sound: route both players through one graph (an element can only be routed once)
    if (!audioGraphRef.current) {
      const ac = new AudioContext()
      const dest = ac.createMediaStreamDestination()
      const videoGain = ac.createGain()
      const audioGain = ac.createGain()
      ac.createMediaElementSource(video).connect(videoGain)
      if (audioRef.current) ac.createMediaElementSource(audioRef.current).connect(audioGain)
      for (const g of [videoGain, audioGain]) {
        g.connect(ac.destination)
        g.connect(dest)
      }
      audioGraphRef.current = { ctx: ac, out: dest, videoGain, audioGain }
    }
    const graph = audioGraphRef.current
    await graph.ctx.resume()
    // volume lives on the gain nodes during export so it's applied exactly once
    const audioEl = audioRef.current
    graph.videoGain.gain.value = settings.videoVolume
    graph.audioGain.gain.value = settings.audioVolume
    video.volume = 1
    if (audioEl) audioEl.volume = 1

    const stream = out.captureStream(30)
    for (const track of graph.out.stream.getAudioTracks()) stream.addTrack(track)
    const mime =
      ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find(
        (m) => MediaRecorder.isTypeSupported(m)
      ) ?? ''
    const recorder = new MediaRecorder(stream, { mimeType: mime || undefined, videoBitsPerSecond: 16_000_000 })
    const chunks: Blob[] = []
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data)
    }
    const stopped = new Promise<void>((resolve) => (recorder.onstop = () => resolve()))

    const restoreRate = video.playbackRate
    video.playbackRate = 1
    video.pause()
    video.currentTime = 0
    await new Promise((r) => video.addEventListener('seeked', r, { once: true }))

    exportCancelRef.current = false
    setExportProgress(0)
    const draw = () => {
      ctx.fillStyle = '#000'
      ctx.fillRect(0, 0, out.width, out.height)
      const f = contentRect(out.width, out.height, video.videoWidth, video.videoHeight, settings.videoShift)
      ctx.save()
      ctx.beginPath()
      ctx.rect(f.x, f.y, f.w, f.h)
      ctx.clip()
      if (settings.dimVideo > 0) {
        ctx.filter = `brightness(${1 - settings.dimVideo}) saturate(${1 - settings.dimVideo * 0.7})`
      }
      applyVideoTransform(ctx, f, settings)
      ctx.drawImage(video, 0, 0, f.w, f.h)
      ctx.restore()
      if (overlay && !hideMidi) ctx.drawImage(overlay, 0, 0, out.width, out.height)
    }

    recorder.start(1000)
    await video.play().catch(() => setError('Could not start playback for the export — click Export again.'))
    await new Promise<void>((resolve) => {
      const tick = () => {
        draw()
        setExportProgress(video.duration ? video.currentTime / video.duration : 0)
        if (exportCancelRef.current || video.ended || video.paused) return resolve()
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    video.pause()
    recorder.stop()
    await stopped

    graph.videoGain.gain.value = 1
    graph.audioGain.gain.value = 1
    video.volume = settings.videoVolume
    if (audioEl) audioEl.volume = settings.audioVolume
    video.playbackRate = restoreRate
    setExportProgress(null)

    if (exportCancelRef.current || chunks.length === 0) return
    const blob = new Blob(chunks, { type: mime.split(';')[0] || 'video/webm' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${(videoName || 'fermata').replace(/\.[^.]+$/, '')}-overlay.${blob.type.includes('mp4') ? 'mp4' : 'webm'}`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }

  /* ---- click-to-place marked keys ---- */
  const clampKey = (midi: number) => Math.max(settings.lowNote, Math.min(settings.highNote, midi))

  const startPlacing = () => {
    videoRef.current?.pause()
    setPanelTab('keyboard')
    set('calibrationMode', 'anchors')
    set('showKeyGuide', true)
    setCalibrating(true)
    setActiveCorner(null)
    setPlacing({ midi: clampKey(settings.anchors[0]?.midi ?? 48), step: 'back', pending: null, placed: [] })
  }

  const confirmPlacement = () => {
    setPlacing((p) => {
      if (!p?.pending) return p
      const anchor: KeyAnchor = {
        id: `a${Date.now().toString(36)}${p.placed.length}`,
        midi: p.midi,
        side: 'left',
        depth: p.step === 'back' ? 'back' : isBlackKey(p.midi) ? 'blackFront' : 'front',
        ...p.pending,
      }
      const placed = [...p.placed, anchor]
      // after the front corner, suggest the same note an octave up
      return p.step === 'back'
        ? { ...p, step: 'front', pending: null, placed }
        : { midi: clampKey(p.midi + 12), step: 'back', pending: null, placed }
    })
  }

  const undoPlacement = () => {
    setPlacing((p) => {
      if (!p) return p
      if (p.pending) return { ...p, pending: null }
      const last = p.placed[p.placed.length - 1]
      if (!last) return p
      return { midi: last.midi, step: last.depth === 'back' ? 'back' : 'front', pending: null, placed: p.placed.slice(0, -1) }
    })
  }

  const placingSolvable =
    !!placing && placing.placed.length >= 4 && cornersFromAnchors(placing.placed, spans, settings.blackKeyDepth) !== null

  const finishPlacing = () => {
    if (!placing || !placingSolvable) return
    // straight to the finished look: no handles, no drawn keys
    setSettings((prev) => ({
      ...prev,
      calibrationMode: 'anchors',
      anchors: placing.placed,
      calibratedAt: stampFrame(),
      showKeyGuide: false,
    }))
    setPlacing(null)
    setCalibrating(false)
    setActiveCorner(null)
  }

  /* ---- keyboard motion tracking ---- */
  const startTracking = async () => {
    const video = videoRef.current
    if (!video || tracking) return
    // calibration describes the plane at one instant, so the pass must start there
    const from = Math.max(0, Math.min(settings.calibratedAt, (video.duration || 0) - 0.25))
    const signal = { cancelled: false }
    trackCancelRef.current = signal
    setTracking(true)
    setTrackProgress(0)
    setTrackStats(null)

    try {
      const result = await runTrackingPass({
        video,
        corners: baseCorners,
        startTime: from,
        planePoints,
        flipX: settings.flipX,
        flipY: settings.flipY,
        rotate: settings.videoRotate,
        onProgress: (progress) => setTrackProgress(progress.fraction),
        signal,
      })

      const merged = track ? spliceTrack(track, result.samples, from) : result.samples
      setTrack(merged)
      set('useTrack', true)

      const confidences = result.samples.map((sample) => sample.confidence).sort((a, b) => a - b)
      const median = confidences[Math.floor(confidences.length / 2)] ?? 0
      const weak = result.samples.filter((sample) => sample.confidence < 0.35).length

      // how far the keyboard actually moved: if this is ~0 while your head clearly
      // moved, the tracker held still rather than followed, and the numbers say so
      const start = result.samples[0].corners
      let travel = 0
      for (const sample of result.samples) {
        for (let i = 0; i < 4; i++) {
          travel = Math.max(
            travel,
            Math.hypot(sample.corners[i].x - start[i].x, sample.corners[i].y - start[i].y)
          )
        }
      }
      const travelPx = (travel / 100) * (videoRef.current?.videoWidth ?? 0)

      setTrackStats(
        `${result.samples.length} frames · moved ${travel.toFixed(1)}% of frame ` +
          `(~${Math.round(travelPx)}px) · ${Math.round(median * 100)}% median confidence · ` +
          `${result.reAnchors} re-anchors` +
          (weak > 0 ? ` · ${weak} weak` : '') +
          (result.heldFrames > 0 ? ` · ${result.heldFrames} held` : '')
      )
      if (result.samples.length < 5) {
        setError(
          'Tracking only captured a couple of frames — make sure the playhead is before the end of the take.'
        )
      } else if (travel < 0.3) {
        setError(
          'The tracker barely moved the keyboard (' +
            travel.toFixed(2) +
            '% of frame). If your head moves in this footage, tracking is not locking on — try widening the corners slightly so more of the piano body is inside them.'
        )
      }
    } catch (e) {
      setError(e instanceof Error ? `Tracking failed: ${e.message}` : 'Tracking failed')
    } finally {
      trackCancelRef.current = null
      setTracking(false)
    }
  }

  /* ---- waveform analysis ---- */

  // the separate recording is small enough to analyse the moment it lands
  useEffect(() => {
    const blob = audioBlobRef.current
    if (!audioUrl || !blob) {
      setRecordedWave(null)
      return
    }
    let cancelled = false
    setAnalyzing('recorded')
    void analyzeAudio(blob)
      .then((wave) => {
        if (!cancelled) setRecordedWave(wave)
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Could not analyse that audio')
      })
      .finally(() => {
        if (!cancelled) setAnalyzing(null)
      })
    return () => {
      cancelled = true
    }
  }, [audioUrl])

  // the video's own track has to be decoded whole, so it stays opt-in
  const analyzeCameraAudio = async () => {
    const blob = videoBlobRef.current
    if (!blob) return
    setAnalyzing('camera')
    try {
      setCameraWave(await analyzeAudio(blob))
    } catch (e) {
      setError(
        e instanceof Error
          ? `Camera audio: ${e.message}`
          : 'Could not decode the audio inside that video'
      )
    } finally {
      setAnalyzing(null)
    }
  }

  /* ---- playback + audio sync ---- */
  const syncAudio = useCallback(
    (force = false) => {
      const video = videoRef.current
      const audio = audioRef.current
      if (!video || !audio || !audioUrl) return

      if (!settings.useRecordedAudio) {
        if (!audio.paused) audio.pause()
        return
      }
      const target = video.currentTime + settings.audioOffset
      if (target < 0 || (audio.duration && target > audio.duration)) {
        if (!audio.paused) audio.pause()
        return
      }
      audio.playbackRate = video.playbackRate
      if (force || Math.abs(audio.currentTime - target) > 0.08) audio.currentTime = target
      if (!video.paused && audio.paused) void audio.play().catch(() => {})
      if (video.paused && !audio.paused) audio.pause()
    },
    [audioUrl, settings.useRecordedAudio, settings.audioOffset]
  )

  // keep the recorded audio locked to the video while playing
  useEffect(() => {
    if (!playing) return
    const id = setInterval(() => syncAudio(), 400)
    return () => clearInterval(id)
  }, [playing, syncAudio])

  useEffect(() => {
    syncAudio(true)
  }, [syncAudio])

  useEffect(() => {
    if (!playing) return
    const id = setInterval(() => {
      const video = videoRef.current
      if (video) setCurrentTime(video.currentTime)
    }, 100)
    return () => clearInterval(id)
  }, [playing])

  useEffect(() => {
    const video = videoRef.current
    if (video) video.playbackRate = rate
    const audio = audioRef.current
    if (audio) audio.playbackRate = rate
  }, [rate, videoUrl])

  useEffect(() => {
    const audio = audioRef.current
    if (audio) audio.volume = settings.audioVolume
    const video = videoRef.current
    if (video) video.volume = settings.videoVolume
  }, [settings.audioVolume, settings.videoVolume, videoUrl, audioUrl])

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === stageRef.current)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void stageRef.current?.requestFullscreen()
  }, [])

  const togglePlay = useCallback(() => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) {
      syncAudio(true)
      void video.play().catch(() => {})
    } else {
      video.pause()
    }
  }, [syncAudio])

  const seekTo = useCallback(
    (time: number) => {
      const video = videoRef.current
      if (!video) return
      video.currentTime = Math.max(0, Math.min(time, video.duration || time))
      setCurrentTime(video.currentTime)
      syncAudio(true)
    },
    [syncAudio]
  )

  const nudgeSeek = useCallback(
    (delta: number) => {
      const video = videoRef.current
      if (video) seekTo(video.currentTime + delta)
    },
    [seekTo]
  )

  /* ---- keyboard shortcuts ---- */
  useEffect(() => {
    if (!videoUrl) return
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return

      // while calibrating, the arrows drive the selected corner instead of seeking
      if (calibrating && activeCorner !== null && e.key.startsWith('Arrow')) {
        e.preventDefault()
        const step = e.shiftKey ? 0.05 : 0.25
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0
        if (settings.calibrationMode === 'anchors') {
          const anchor = settings.anchors[activeCorner]
          if (anchor) {
            updateAnchor(activeCorner, {
              x: +(anchor.x + dx).toFixed(3),
              y: +(anchor.y + dy).toFixed(3),
            })
          }
        } else {
          nudgeCorner(activeCorner, dx, dy)
        }
        return
      }

      if (e.key === ' ') {
        e.preventDefault()
        togglePlay()
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        nudgeSeek(e.shiftKey ? -FRAME : -1)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        nudgeSeek(e.shiftKey ? FRAME : 1)
      } else if (e.key === 'f') {
        toggleFullscreen()
      } else if (e.key === '[') {
        setSettings((p) => applySetting(p, 'midiOffset', +(p.midiOffset - (e.shiftKey ? 0.005 : 0.05)).toFixed(3)))
      } else if (e.key === ']') {
        setSettings((p) => applySetting(p, 'midiOffset', +(p.midiOffset + (e.shiftKey ? 0.005 : 0.05)).toFixed(3)))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    videoUrl,
    togglePlay,
    toggleFullscreen,
    nudgeSeek,
    calibrating,
    activeCorner,
    nudgeCorner,
    updateAnchor,
    settings.calibrationMode,
    settings.anchors,
  ])

  /* ---- derived ---- */
  // a tempo-less file was read at 120 BPM; stretch it to the song's real tempo
  const tempoScale = midiData && !midiData.hasTempo && settings.midiBpm > 0 ? 120 / settings.midiBpm : 1
  const notes = useMemo(
    () =>
      tempoScale === 1
        ? (midiData?.notes ?? [])
        : (midiData?.notes ?? []).map((n) => ({ ...n, time: n.time * tempoScale, duration: n.duration * tempoScale })),
    [midiData, tempoScale]
  )
  const firstNoteTime = notes.length ? notes[0].time : 0
  const videoMissing = !!videoName && !videoUrl
  const audioMissing = !!audioName && !audioUrl
  const midiMissing = !!midiName && !midiData
  const ready = !!videoUrl && notes.length > 0

  /* ---- what the track says at the playhead, for the diagnostics readout ---- */
  const trackAtPlayhead = useMemo(() => {
    if (!track || track.length === 0) return { confidence: 0, offset: 0 }
    const here = cornersAt(track, currentTime, settings.corners)
    let offset = 0
    for (let i = 0; i < 4; i++) {
      offset = Math.max(
        offset,
        Math.hypot(here[i].x - settings.corners[i].x, here[i].y - settings.corners[i].y)
      )
    }
    // nearest sample's confidence
    let nearest = track[0]
    for (const sample of track) {
      if (Math.abs(sample.time - currentTime) < Math.abs(nearest.time - currentTime)) nearest = sample
    }
    return { confidence: nearest.confidence, offset }
  }, [track, currentTime, settings.corners])

  /* ---- alignment helper: put the first MIDI note at the playhead ---- */
  const alignFirstNote = () => {
    const video = videoRef.current
    if (!video || !notes.length) return
    set('midiOffset', +(firstNoteTime - video.currentTime).toFixed(3))
  }

  // sort a mixed drop: an AIFF carrying a MIDI chunk is the Apple Loop, other audio is the mix
  const handleGarageBandFiles = async (files: File[]) => {
    let midi: File | null = null
    const audio: File[] = []
    const skipped: string[] = []
    for (const f of files) {
      if (/\.(mid|midi)$/i.test(f.name)) midi = f
      else if (/\.(aif|aiff|aifc)$/i.test(f.name) && (await extractMidiFromAppleLoop(f))) midi = f
      else if (f.type.startsWith('audio/') || /\.(wav|mp3|m4a|aif|aiff|aifc|flac)$/i.test(f.name))
        audio.push(f)
      else skipped.push(f.name)
    }

    if (audio.length) handleAudio(audio[audio.length - 1])
    if (midi) await handleMidi(midi)

    const problems: string[] = []
    if (skipped.length) problems.push(`Skipped ${skipped.join(', ')} — not an audio or MIDI file.`)
    if (audio.length > 1 && !midi)
      problems.push(
        'None of those files has MIDI in it, so the last one was used as audio. Make the MIDI by dragging the green region into the loop browser.'
      )
    if (problems.length) setError(problems.join(' '))
  }

  const uploads = (
    <div className="grid gap-4 md:grid-cols-2">
      <FileSlot
        icon={<Film size={20} />}
        label="Video"
        hint="Your Meta glasses recording (mp4, mov, webm)"
        accept="video/*,.mp4,.mov,.webm,.mkv"
        fileName={videoName || undefined}
        size={videoSize}
        needsReattach={videoMissing}
        onFile={handleVideo}
        onClear={clearVideo}
      />
      <GarageBandSlot
        rows={[
          {
            label: 'MIDI',
            fileName: midiName || undefined,
            size: midiSize,
            needsReattach: midiMissing,
            onClear: clearMidi,
          },
          {
            label: 'Audio',
            fileName: audioName || undefined,
            size: audioSize,
            needsReattach: audioMissing,
            onClear: clearAudio,
          },
        ]}
        onFiles={(files) => void handleGarageBandFiles(files)}
      />
    </div>
  )

  return (
    <div>
      <div className="flex items-center justify-between mb-6 gap-4">
        <div>
          <h2 className="text-2xl font-semibold">Creation</h2>
          <p className="text-sm text-zinc-500 mt-1">
            Overlay a piano roll on your performance video and tweak it until it lines up.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {ready && (
            <button
              onClick={() => setShowUploads((v) => !v)}
              className="px-3 py-2 rounded-lg text-sm bg-zinc-900 border border-zinc-800 text-zinc-300 hover:bg-zinc-800 transition-colors"
            >
              {showUploads ? 'Hide files' : 'Files'}
            </button>
          )}
          {ready &&
            (exportProgress === null ? (
              <button
                onClick={() => void exportVideo()}
                className="px-3 py-2 rounded-lg text-sm bg-emerald-600 border border-emerald-500 text-white hover:bg-emerald-500 transition-colors flex items-center gap-2"
                title="Plays the take once and downloads it with the notes and your audio baked in"
              >
                <Download size={15} />
                Export
              </button>
            ) : (
              <button
                onClick={() => (exportCancelRef.current = true)}
                className="px-3 py-2 rounded-lg text-sm bg-zinc-800 border border-zinc-700 text-zinc-200 hover:bg-zinc-700 flex items-center gap-2"
                title="Stop exporting"
              >
                Exporting {Math.round(exportProgress * 100)}% — keep this tab visible · Cancel
              </button>
            ))}
          {ready && (
            <button
              onClick={() => setHideMidi((v) => !v)}
              className={`px-3 py-2 rounded-lg text-sm border transition-colors flex items-center gap-2 ${
                hideMidi
                  ? 'bg-sky-600 border-sky-500 text-white hover:bg-sky-500'
                  : 'bg-zinc-900 border-zinc-800 text-zinc-300 hover:bg-zinc-800'
              }`}
              title={hideMidi ? 'Draw the MIDI overlay again' : 'Hide the MIDI overlay and watch just the video'}
            >
              <Music4 size={15} />
              {hideMidi ? 'Show MIDI' : 'Hide MIDI'}
            </button>
          )}
          {ready && settings.mode === 'perspective' && (
            <button
              onClick={() => {
                if (settings.showKeyGuide) {
                  // previewing: drop the guide and stop positioning
                  setCalibrating(false)
                  setActiveCorner(null)
                }
                set('showKeyGuide', !settings.showKeyGuide)
              }}
              className={`px-3 py-2 rounded-lg text-sm border transition-colors flex items-center gap-2 ${
                settings.showKeyGuide
                  ? 'bg-zinc-900 border-zinc-800 text-zinc-300 hover:bg-zinc-800'
                  : 'bg-sky-600 border-sky-500 text-white hover:bg-sky-500'
              }`}
              title={
                settings.showKeyGuide
                  ? 'Hide the drawn keys and watch just the falling notes'
                  : 'Show the drawn keys again'
              }
            >
              {settings.showKeyGuide ? <EyeOff size={15} /> : <Eye size={15} />}
              {settings.showKeyGuide ? 'Notes only' : 'Show keys'}
            </button>
          )}
          <button
            onClick={() => setShowPanel((v) => !v)}
            className={`px-3 py-2 rounded-lg text-sm border transition-colors flex items-center gap-2 ${
              showPanel
                ? 'bg-zinc-800 border-zinc-700 text-white'
                : 'bg-zinc-900 border-zinc-800 text-zinc-300 hover:bg-zinc-800'
            }`}
          >
            <Sliders size={15} />
            Tweaks
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-4 flex items-start gap-3 p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-sm text-amber-300">
          <span className="flex-1">{error}</span>
          <button onClick={() => setError(null)} className="text-amber-400 hover:text-amber-200">
            <X size={16} />
          </button>
        </div>
      )}

      {(showUploads || !ready) && <div className="mb-6">{uploads}</div>}

      {(videoUrl || audioUrl) && (
        <label className="flex items-center gap-2 text-sm text-zinc-400 mb-6 cursor-pointer">
          <input
            type="checkbox"
            checked={keepMedia}
            onChange={(e) => setKeepMedia(e.target.checked)}
            className="accent-sky-500 w-4 h-4"
          />
          Keep video &amp; audio in this browser so the project reopens after a reload
          <span className="text-zinc-600">
            ({formatSize(videoSize + audioSize)})
          </span>
          {keepMedia && mediaStatus === 'saving' && (
            <span className="text-amber-400">saving — keep this tab open…</span>
          )}
          {keepMedia && mediaStatus === 'saved' && <span className="text-emerald-400">saved</span>}
        </label>
      )}

      {!ready ? (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-10 text-center text-zinc-500">
          {videoUrl
            ? 'Add the MIDI file to draw the piano roll.'
            : 'Upload your video and MIDI file to get started.'}
        </div>
      ) : (
        <div className={`grid gap-6 ${showPanel ? 'xl:grid-cols-[1fr_20rem]' : ''}`}>
          {/* ---------------- stage ---------------- */}
          <div className="min-w-0">
            <div ref={stageRef} className="relative bg-black rounded-xl overflow-hidden aspect-video">
              <video
                ref={videoRef}
                src={videoUrl ?? undefined}
                className="w-full h-full object-contain"
                style={{
                  filter:
                    settings.dimVideo > 0 && !placing
                      ? `brightness(${1 - settings.dimVideo}) saturate(${1 - settings.dimVideo * 0.7})`
                      : undefined,
                  transform: (() => {
                    const k = videoCoverScale(settings.videoRotate, frame.w, frame.h)
                    return (
                      `translateY(${settings.videoShift * 100}%) rotate(${settings.videoRotate}deg) ` +
                      `scale(${k * (settings.flipX ? -1 : 1)}, ${k * (settings.flipY ? -1 : 1)})`
                    )
                  })(),
                }}
                playsInline
                muted={settings.useRecordedAudio && !!audioUrl}
                onLoadedMetadata={(e) => {
                  const d = e.currentTarget.duration || 0
                  setDuration(d)
                  if (d > 0) setViewDuration(d) // start zoomed out to the whole take
                  setVideoDims({ w: e.currentTarget.videoWidth, h: e.currentTarget.videoHeight })
                  e.currentTarget.playbackRate = rate
                  e.currentTarget.volume = settings.videoVolume
                }}
                onPlay={() => {
                  setPlaying(true)
                  syncAudio(true)
                }}
                onPause={() => {
                  setPlaying(false)
                  audioRef.current?.pause()
                }}
                onSeeked={() => {
                  setCurrentTime(videoRef.current?.currentTime ?? 0)
                  syncAudio(true)
                }}
                onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                onClick={calibrating ? undefined : togglePlay}
              />
              {(!hideMidi || calibrating) && !placing && (
              <PianoRollOverlay
                videoRef={videoRef}
                notes={notes}
                settings={settings}
                track={track}
                calibrating={calibrating}
                activeCorner={settings.calibrationMode === 'corners' ? activeCorner : null}
                corners={baseCorners}
                anchoredKeys={anchoredKeys}
                art={art}
              />
              )}

              {/* straight reference lines for levelling the shot */}
              {levelGrid && frame.w > 0 && (
                <div
                  className="absolute z-[5] pointer-events-none"
                  style={{ left: frame.x, top: frame.y, width: frame.w, height: frame.h }}
                >
                  {Array.from({ length: 11 }, (_, i) => (i + 1) / 12).map((f) => (
                    <div
                      key={`h${f}`}
                      className={`absolute left-0 right-0 h-px ${Math.abs(f - 0.5) < 1e-6 ? 'bg-amber-400/90' : 'bg-amber-300/45'}`}
                      style={{ top: `${f * 100}%` }}
                    />
                  ))}
                  {Array.from({ length: 15 }, (_, i) => (i + 1) / 16).map((f) => (
                    <div
                      key={`v${f}`}
                      className={`absolute top-0 bottom-0 w-px ${Math.abs(f - 0.5) < 1e-6 ? 'bg-amber-400/90' : 'bg-amber-300/35'}`}
                      style={{ left: `${f * 100}%` }}
                    />
                  ))}
                </div>
              )}

              {/* click-to-place: catch clicks on the picture and walk through each key */}
              {placing && frame.w > 0 && (
                <>
                  <div
                    className="absolute inset-0 z-10 cursor-crosshair"
                    onPointerMove={(e) => {
                      const stage = stageRef.current
                      const video = videoRef.current
                      const loupe = loupeRef.current
                      const point = pointerToPercent(e.clientX, e.clientY)
                      if (!stage || !video || !loupe || !point || !video.videoWidth) return
                      const rect = stage.getBoundingClientRect()
                      setLoupeAt({ x: e.clientX - rect.left, y: e.clientY - rect.top })
                      // zoom in on the spot exactly as the player shows it (flipped, levelled)
                      const zoom = 4
                      const size = loupe.width
                      const ctx = loupe.getContext('2d')
                      if (!ctx) return
                      ctx.setTransform(1, 0, 0, 1, 0, 0)
                      ctx.fillStyle = '#000'
                      ctx.fillRect(0, 0, size, size)
                      const px = (point.x / 100) * frame.w
                      const py = (point.y / 100) * frame.h
                      ctx.setTransform(zoom, 0, 0, zoom, size / 2 - zoom * px, size / 2 - zoom * py)
                      applyVideoTransform(ctx, { x: 0, y: 0, w: frame.w, h: frame.h }, settings)
                      ctx.drawImage(video, 0, 0, frame.w, frame.h)
                      ctx.setTransform(1, 0, 0, 1, 0, 0)
                      ctx.strokeStyle = 'rgba(251, 191, 36, 0.95)'
                      ctx.lineWidth = 1
                      ctx.beginPath()
                      ctx.moveTo(size / 2, 0)
                      ctx.lineTo(size / 2, size)
                      ctx.moveTo(0, size / 2)
                      ctx.lineTo(size, size / 2)
                      ctx.stroke()
                    }}
                    onPointerLeave={() => setLoupeAt(null)}
                    onClick={(e) => {
                      const point = pointerToPercent(e.clientX, e.clientY)
                      if (point) setPlacing((p) => (p ? { ...p, pending: point } : p))
                    }}
                  />
                  <canvas
                    ref={loupeRef}
                    width={160}
                    height={160}
                    style={{
                      // keep the loupe inside the stage: hop to the other side near an edge
                      left: (loupeAt?.x ?? 0) + ((loupeAt?.x ?? 0) > stageSize.w - 200 ? -184 : 24),
                      top: (loupeAt?.y ?? 0) + ((loupeAt?.y ?? 0) > stageSize.h - 200 ? -184 : 24),
                      visibility: loupeAt ? 'visible' : 'hidden',
                    }}
                    className="absolute z-30 pointer-events-none w-40 h-40 rounded-full border-2 border-amber-400 shadow-xl"
                  />
                  {[...placing.placed, ...(placing.pending ? [{ id: 'pending', ...placing.pending }] : [])].map(
                    (pt) => (
                      <div
                        key={pt.id}
                        style={{ left: frame.x + (frame.w * pt.x) / 100, top: frame.y + (frame.h * pt.y) / 100 }}
                        className={`absolute z-10 pointer-events-none -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white ${
                          pt.id === 'pending' ? 'w-4 h-4 bg-amber-400 animate-pulse' : 'w-3 h-3 bg-lime-400'
                        }`}
                      />
                    )
                  )}
                  <div className="absolute z-20 top-3 left-1/2 -translate-x-1/2 w-[min(32rem,calc(100%-1.5rem))] rounded-lg bg-zinc-950/90 border border-zinc-700 p-3 space-y-2 text-sm">
                    <div className="flex items-center gap-2">
                      <span className="text-zinc-400">Key {Math.floor(placing.placed.length / 2) + 1}:</span>
                      {placing.step === 'back' && !placing.pending ? (
                        <>
                          <button
                            onClick={() => setPlacing((p) => (p ? { ...p, midi: clampKey(p.midi - 1) } : p))}
                            className="px-2 rounded bg-zinc-800 hover:bg-zinc-700"
                          >
                            ◀
                          </button>
                          <span className="font-semibold text-white w-10 text-center">{midiToName(placing.midi)}</span>
                          <button
                            onClick={() => setPlacing((p) => (p ? { ...p, midi: clampKey(p.midi + 1) } : p))}
                            className="px-2 rounded bg-zinc-800 hover:bg-zinc-700"
                          >
                            ▶
                          </button>
                        </>
                      ) : (
                        <span className="font-semibold text-white">{midiToName(placing.midi)}</span>
                      )}
                    </div>
                    <p className="text-zinc-300">
                      {placing.pending
                        ? 'Is that spot right?'
                        : placing.step === 'back'
                          ? `Click the top-left corner of ${midiToName(placing.midi)}, where it meets the back of the keys.`
                          : `Now click the bottom-left corner of ${midiToName(placing.midi)}, at its front edge.`}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {placing.pending && (
                        <button
                          onClick={confirmPlacement}
                          className="px-3 py-1.5 rounded-md bg-sky-600 text-white hover:bg-sky-500"
                        >
                          Confirm
                        </button>
                      )}
                      {(placing.pending || placing.placed.length > 0) && (
                        <button
                          onClick={undoPlacement}
                          className="px-3 py-1.5 rounded-md bg-zinc-800 text-zinc-200 hover:bg-zinc-700"
                        >
                          {placing.pending ? 'Redo' : 'Undo'}
                        </button>
                      )}
                      <div className="flex-1" />
                      <button
                        onClick={finishPlacing}
                        disabled={!placingSolvable || !!placing.pending || placing.step === 'front'}
                        className="px-3 py-1.5 rounded-md bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-40"
                        title="Needs at least two keys, ideally an octave or more apart"
                      >
                        Done
                      </button>
                      <button
                        onClick={() => setPlacing(null)}
                        className="px-3 py-1.5 rounded-md bg-zinc-800 text-zinc-400 hover:bg-zinc-700"
                      >
                        Cancel
                      </button>
                    </div>
                    {!placingSolvable && placing.placed.length < 4 && (
                      <p className="text-xs text-zinc-500">
                        Do at least 2 keys, an octave or more apart. Add more for a tighter fit.
                      </p>
                    )}
                    {placingSolvable && placing.step === 'back' && !placing.pending && (
                      <p className="text-xs text-zinc-500">
                        {midiToName(placing.midi)} not in the shot? Click Done — or pick another key with ◀ ▶.
                      </p>
                    )}
                  </div>
                </>
              )}

              {/* keyboard corner handles — drag these onto the real keys */}
              {calibrating &&
                !placing &&
                frame.w > 0 &&
                settings.calibrationMode === 'anchors' &&
                settings.anchors.map((anchor, index) => (
                  <button
                    key={anchor.id}
                    onPointerDown={(e) => {
                      e.preventDefault()
                      e.currentTarget.setPointerCapture(e.pointerId)
                      setActiveCorner(index)
                      draggingCornerRef.current = index
                    }}
                    onPointerMove={(e) => {
                      if (draggingCornerRef.current !== index) return
                      moveAnchor(index, e.clientX, e.clientY)
                    }}
                    onPointerUp={(e) => {
                      draggingCornerRef.current = null
                      e.currentTarget.releasePointerCapture(e.pointerId)
                    }}
                    style={{
                      left: frame.x + (frame.w * anchor.x) / 100,
                      top: frame.y + (frame.h * anchor.y) / 100,
                    }}
                    className={`absolute -translate-x-1/2 -translate-y-1/2 w-5 h-5 rounded-sm border-2 rotate-45 touch-none cursor-grab active:cursor-grabbing transition-colors ${
                      activeCorner === index
                        ? 'bg-lime-400/90 border-white'
                        : 'bg-lime-400/40 border-lime-300 hover:bg-lime-400/70'
                    }`}
                    title={`${midiToName(anchor.midi)} ${anchor.side} · ${ANCHOR_DEPTH_LABELS[anchor.depth]}`}
                  >
                    <span className="absolute left-full ml-2 top-1/2 -translate-y-1/2 -rotate-45 text-[10px] whitespace-nowrap text-lime-200 pointer-events-none">
                      {midiToName(anchor.midi)}
                      {anchor.side === 'left' ? '◀' : '▶'}
                    </span>
                  </button>
                ))}

              {calibrating &&
                frame.w > 0 &&
                settings.calibrationMode === 'corners' &&
                settings.corners.map((corner, index) => (
                  <button
                    key={CORNER_LABELS[index]}
                    onPointerDown={(e) => {
                      e.preventDefault()
                      e.currentTarget.setPointerCapture(e.pointerId)
                      setActiveCorner(index)
                      draggingCornerRef.current = index
                    }}
                    onPointerMove={(e) => {
                      if (draggingCornerRef.current !== index) return
                      moveCornerTo(index, e.clientX, e.clientY)
                    }}
                    onPointerUp={(e) => {
                      draggingCornerRef.current = null
                      e.currentTarget.releasePointerCapture(e.pointerId)
                    }}
                    style={{
                      left: frame.x + (frame.w * corner.x) / 100,
                      top: frame.y + (frame.h * corner.y) / 100,
                    }}
                    className={`absolute -translate-x-1/2 -translate-y-1/2 w-6 h-6 rounded-full border-2 touch-none cursor-grab active:cursor-grabbing transition-colors ${
                      activeCorner === index
                        ? 'bg-amber-400/90 border-white'
                        : 'bg-amber-400/40 border-amber-300 hover:bg-amber-400/70'
                    }`}
                    title={`${CORNER_LABELS[index]} — drag, or select and nudge with arrow keys`}
                  >
                    <span className="absolute left-full ml-1 top-1/2 -translate-y-1/2 text-[10px] whitespace-nowrap text-amber-200 pointer-events-none">
                      {CORNER_LABELS[index]}
                    </span>
                  </button>
                ))}
            </div>

            {audioUrl && <audio ref={audioRef} src={audioUrl} preload="auto" />}

            {/* transport */}
            <div className="mt-3 space-y-3">
              <input
                type="range"
                min={0}
                max={duration || 0}
                step={0.01}
                value={Math.min(currentTime, duration || 0)}
                onChange={(e) => seekTo(Number(e.target.value))}
                className="w-full accent-sky-500"
              />
              <div className="flex flex-wrap items-center gap-3">
                <button
                  onClick={togglePlay}
                  className="w-10 h-10 rounded-full bg-white text-black flex items-center justify-center hover:bg-zinc-200 transition-colors"
                >
                  {playing ? <Pause size={18} /> : <Play size={18} className="ml-0.5" />}
                </button>
                <button
                  onClick={() => nudgeSeek(-FRAME)}
                  className="p-2 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-300 hover:bg-zinc-800"
                  title="Back one frame (Shift+←)"
                >
                  <ChevronsLeft size={16} />
                </button>
                <button
                  onClick={() => nudgeSeek(FRAME)}
                  className="p-2 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-300 hover:bg-zinc-800"
                  title="Forward one frame (Shift+→)"
                >
                  <ChevronsRight size={16} />
                </button>
                <span className="text-sm text-zinc-400 tabular-nums">
                  {formatTime(currentTime)} / {formatTime(duration)}
                </span>

                <div className="flex-1" />

                <div className="flex items-center gap-1">
                  {[0.25, 0.5, 0.75, 1].map((r) => (
                    <button
                      key={r}
                      onClick={() => setRate(r)}
                      className={`px-2 py-1 rounded-md text-xs transition-colors ${
                        rate === r
                          ? 'bg-zinc-700 text-white'
                          : 'bg-zinc-900 border border-zinc-800 text-zinc-400 hover:bg-zinc-800'
                      }`}
                    >
                      {r}×
                    </button>
                  ))}
                </div>
                <button
                  onClick={toggleFullscreen}
                  className="p-2 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-300 hover:bg-zinc-800"
                  title={fullscreen ? 'Exit full screen (F or Esc)' : 'Full screen (F)'}
                >
                  {fullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
                </button>
              </div>

              <p className="text-xs text-zinc-600">
                Space play/pause · F full screen · ←/→ seek 1s (hold Shift for one frame) · [ / ] shift the MIDI by
                50ms (Shift for 5ms)
              </p>
            </div>

            {/* ---------------- alignment timeline ---------------- */}
            <div className="mt-4 bg-zinc-900 border border-zinc-800 rounded-xl overflow-hidden">
              <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-zinc-800">
                <span className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
                  Alignment
                </span>

                {analyzing && (
                  <span className="text-xs text-sky-400">
                    Analysing {analyzing === 'camera' ? 'camera audio' : 'recording'}…
                  </span>
                )}
                {recordedWave?.onset != null && (
                  <span className="text-xs text-zinc-500">
                    recording starts {recordedWave.onset.toFixed(3)}s in
                  </span>
                )}
                {cameraWave?.onset != null && (
                  <span className="text-xs text-zinc-500">
                    · camera hears sound at {cameraWave.onset.toFixed(3)}s
                  </span>
                )}

                <div className="flex-1" />

                {!cameraWave && videoUrl && (
                  <button
                    onClick={() => void analyzeCameraAudio()}
                    disabled={analyzing !== null}
                    className="px-2 py-1 rounded-md bg-zinc-800 text-xs text-zinc-300 hover:bg-zinc-700 disabled:opacity-50"
                    title="Decodes the whole video to read its audio track"
                  >
                    Show camera audio ({formatSize(videoSize)})
                  </button>
                )}
                <div className="flex items-center gap-1">
                  <span className="text-xs text-zinc-600 mr-1">Zoom</span>
                  {[
                    { label: 'Fit', value: duration || 30 },
                    { label: '10s', value: 10 },
                    { label: '2s', value: 2 },
                    { label: '0.5s', value: 0.5 },
                  ].map((z) => (
                    <button
                      key={z.label}
                      onClick={() => setViewDuration(z.value)}
                      className={`px-2 py-1 rounded-md text-xs transition-colors ${
                        Math.abs(viewDuration - z.value) < 0.001
                          ? 'bg-zinc-700 text-white'
                          : 'bg-zinc-800 text-zinc-400 hover:bg-zinc-700'
                      }`}
                    >
                      {z.label}
                    </button>
                  ))}
                </div>
              </div>

              <WaveformTimeline
                videoRef={videoRef}
                duration={duration}
                recorded={recordedWave}
                camera={cameraWave}
                notes={notes}
                settings={settings}
                viewDuration={viewDuration}
                onSeek={seekTo}
                height={18 + (cameraWave ? 50 : 0) + 30 + (recordedWave ? 46 : 0)}
              />

              <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-t border-zinc-800">
                <input
                  type="range"
                  min={Math.log10(0.2)}
                  max={Math.log10(Math.max(duration, 1))}
                  step={0.01}
                  value={Math.log10(Math.max(0.2, Math.min(viewDuration, Math.max(duration, 1))))}
                  onChange={(e) => setViewDuration(10 ** Number(e.target.value))}
                  className="w-40 accent-sky-500"
                  title="Zoom"
                />
                <span className="text-xs text-zinc-600 tabular-nums w-20">
                  {viewDuration < 1 ? `${(viewDuration * 1000).toFixed(0)}ms` : `${viewDuration.toFixed(1)}s`} wide
                </span>

                <div className="flex-1" />

                {cameraWave?.onset != null && notes.length > 0 && (
                  <button
                    onClick={() =>
                      set('midiOffset', +(firstNoteTime - (cameraWave.onset ?? 0)).toFixed(3))
                    }
                    className="px-2 py-1 rounded-md bg-sky-600 text-xs text-white hover:bg-sky-500"
                    title="Line the first MIDI note up with the first sound the camera picked up"
                  >
                    MIDI → camera sound
                  </button>
                )}
                {recordedWave?.onset != null && notes.length > 0 && (
                  <button
                    onClick={() =>
                      // this is what lines the two up, so it moves the audio alone even when locked
                      setSettings((p) => ({
                        ...p,
                        audioOffset: +((recordedWave.onset ?? 0) - firstNoteTime + p.midiOffset).toFixed(3),
                      }))
                    }
                    className="px-2 py-1 rounded-md bg-sky-600 text-xs text-white hover:bg-sky-500"
                    title="Line the recording's first sound up with the first MIDI note"
                  >
                    Recording → MIDI
                  </button>
                )}
                {recordedWave?.onset != null && cameraWave?.onset != null && (
                  <button
                    onClick={() =>
                      set(
                        'audioOffset',
                        +((recordedWave.onset ?? 0) - (cameraWave.onset ?? 0)).toFixed(3)
                      )
                    }
                    className="px-2 py-1 rounded-md bg-zinc-800 text-xs text-zinc-300 hover:bg-zinc-700"
                    title="Line the recording's first sound up with the camera's"
                  >
                    Recording → camera
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* ---------------- tweak panel ---------------- */}
          {showPanel && (
            <div className="xl:sticky xl:top-20 xl:self-start bg-zinc-900 border border-zinc-800 rounded-xl p-4 max-h-[80vh] overflow-y-auto">
              <div className="sticky -top-4 -mx-4 -mt-4 mb-4 px-4 pt-4 pb-3 bg-zinc-900 border-b border-zinc-800 z-10">
                <div className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-zinc-950">
                  {(
                    [
                      { id: 'sync', label: '1 · Timing' },
                      { id: 'keyboard', label: '2 · Keyboard' },
                      { id: 'style', label: '3 · Style' },
                    ] as const
                  ).map((t) => (
                    <button
                      key={t.id}
                      onClick={() => setPanelTab(t.id)}
                      className={`py-1.5 rounded-md text-xs font-medium transition-colors ${
                        panelTab === t.id ? 'bg-zinc-700 text-white' : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-zinc-500 mt-2">
                  {panelTab === 'sync'
                    ? 'Line the notes and your audio up with the video.'
                    : panelTab === 'keyboard'
                      ? 'Tell the app where your real keys are, so notes land on them.'
                      : 'How the notes and the scene look.'}
                </p>
              </div>
              <Section title="Sync" show={panelTab === 'sync'}>
                <SliderRow
                  label="MIDI offset"
                  value={settings.midiOffset}
                  min={-10}
                  max={10}
                  step={0.005}
                  onChange={(v) => set('midiOffset', +v.toFixed(3))}
                  format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(3)}s`}
                />
                <div className="flex gap-2">
                  {[-0.1, -0.01, 0.01, 0.1].map((d) => (
                    <button
                      key={d}
                      onClick={() => set('midiOffset', +(settings.midiOffset + d).toFixed(3))}
                      className="flex-1 py-1 rounded-md bg-zinc-800 text-xs text-zinc-300 hover:bg-zinc-700"
                    >
                      {d > 0 ? '+' : ''}
                      {d}
                    </button>
                  ))}
                </div>
                <button
                  onClick={alignFirstNote}
                  className="w-full py-2 rounded-lg bg-sky-600 text-sm text-white hover:bg-sky-500 transition-colors"
                  title={`First note is at ${firstNoteTime.toFixed(2)}s in the MIDI file`}
                >
                  First note lands here
                </button>
                {midiData && !midiData.hasTempo && (
                  <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 space-y-1.5">
                    <p className="text-xs text-amber-200">
                      This MIDI file has no tempo in it (Ableton clip exports leave it out), so it's
                      read at 120 BPM. Enter your song's tempo:
                    </p>
                    <label className="flex items-center gap-2 text-sm text-zinc-200">
                      <BpmInput value={settings.midiBpm || 120} onCommit={(bpm) => set('midiBpm', bpm)} />
                      BPM
                    </label>
                  </div>
                )}
                <p className="text-xs text-zinc-600">
                  Pause on the frame where your first note sounds, then press the button.
                </p>
              </Section>

              {audioUrl && (
                <Section title="Recorded audio" show={panelTab === 'sync'}>
                  <Toggle
                    label="Use recorded audio"
                    checked={settings.useRecordedAudio}
                    onChange={(v) => set('useRecordedAudio', v)}
                  />
                  <Toggle
                    label="Lock audio to MIDI"
                    checked={settings.linkOffsets}
                    onChange={(v) => set('linkOffsets', v)}
                  />
                  <p className="text-xs text-zinc-600">
                    {settings.linkOffsets
                      ? 'Moving either offset moves both. Recording → MIDI still lines them up with each other.'
                      : 'Each offset moves on its own.'}
                  </p>
                  <SliderRow
                    label="Audio offset"
                    value={settings.audioOffset}
                    min={-10}
                    max={10}
                    step={0.005}
                    onChange={(v) => set('audioOffset', +v.toFixed(3))}
                    format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(3)}s`}
                  />
                  <div className="flex gap-2">
                    {[-0.1, -0.01, 0.01, 0.1].map((d) => (
                      <button
                        key={d}
                        onClick={() => set('audioOffset', +(settings.audioOffset + d).toFixed(3))}
                        className="flex-1 py-1 rounded-md bg-zinc-800 text-xs text-zinc-300 hover:bg-zinc-700"
                      >
                        {d > 0 ? '+' : ''}
                        {d}
                      </button>
                    ))}
                  </div>
                  <SliderRow
                    label="Audio volume"
                    value={settings.audioVolume}
                    min={0}
                    max={1}
                    step={0.05}
                    onChange={(v) => set('audioVolume', v)}
                    format={(v) => `${Math.round(v * 100)}%`}
                  />
                  <SliderRow
                    label="Camera volume"
                    value={settings.videoVolume}
                    min={0}
                    max={1}
                    step={0.05}
                    onChange={(v) => set('videoVolume', v)}
                    format={(v) => `${Math.round(v * 100)}%`}
                  />
                </Section>
              )}

              <Section title="Look" show={panelTab === 'keyboard'}>
                <div className="flex gap-2">
                  {(
                    [
                      { value: 'flat', label: 'Flat' },
                      { value: 'perspective', label: 'On the piano' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.value}
                      onClick={() => {
                        set('mode', m.value)
                        // jump straight into calibration — the default quad won't match
                        if (m.value === 'perspective') {
                          setCalibrating(true)
                          setActiveCorner(0)
                        } else {
                          setCalibrating(false)
                        }
                      }}
                      className={`flex-1 py-1.5 rounded-md text-xs transition-colors ${
                        settings.mode === m.value
                          ? 'bg-zinc-700 text-white'
                          : 'bg-zinc-800 text-zinc-400 hover:bg-zinc-700'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                {settings.mode === 'perspective' && (
                  <p className="text-xs text-zinc-600">
                    Notes land on the real keys and the real keys light up. No drawn keyboard —
                    the outlines are only a calibration aid.
                  </p>
                )}
              </Section>

              {settings.mode === 'perspective' && (
                <>
                  <Section title="Calibration" show={panelTab === 'keyboard'}>
                    <div className="flex gap-2">
                      {(
                        [
                          { value: 'corners', label: 'Whole keyboard' },
                          { value: 'anchors', label: 'Marked keys' },
                        ] as const
                      ).map((m) => (
                        <button
                          key={m.value}
                          onClick={() => {
                            set('calibrationMode', m.value)
                            setActiveCorner(0)
                            setCalibrating(true)
                            set('showKeyGuide', true)
                          }}
                          className={`flex-1 py-1.5 rounded-md text-xs transition-colors ${
                            settings.calibrationMode === m.value
                              ? 'bg-zinc-700 text-white'
                              : 'bg-zinc-800 text-zinc-400 hover:bg-zinc-700'
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                    <p className="text-xs text-zinc-600">
                      {settings.calibrationMode === 'corners'
                        ? 'Needs all four corners of the piano in frame.'
                        : 'For shots that crop the ends: pin edges of keys you can identify (tape on C4 helps) and the rest of the keyboard is worked out from them.'}
                    </p>
                    {!anchorsSolvable && (
                      <p className="text-xs text-amber-400">
                        These anchors don&apos;t define a plane yet — you need at least four, and
                        they can&apos;t all sit on one line. Pin two different keys at both the
                        front and the back.
                      </p>
                    )}
                  </Section>

                  {settings.calibrationMode === 'anchors' && (
                    <Section title="Marked keys" show={panelTab === 'keyboard'}>
                      <button
                        onClick={startPlacing}
                        disabled={!!placing}
                        className="w-full flex items-center justify-center gap-2 py-2 rounded-lg bg-sky-600 text-sm text-white hover:bg-sky-500 disabled:opacity-50 transition-colors"
                      >
                        <Crosshair size={15} />
                        {placing ? 'Placing keys — follow the prompts on the video' : 'Click to place keys'}
                      </button>
                      <p className="text-xs text-zinc-600">
                        Pause on a clear frame, then click the top-left and bottom-left corner of each key
                        you pick. The fine-tune list below still works afterwards.
                      </p>
                      <div className="space-y-2">
                        {settings.anchors.map((anchor, index) => (
                          <div
                            key={anchor.id}
                            onClick={() => setActiveCorner(index)}
                            className={`rounded-md border p-2 space-y-1.5 cursor-pointer transition-colors ${
                              activeCorner === index
                                ? 'border-lime-500/60 bg-lime-500/10'
                                : 'border-zinc-800 bg-zinc-800/40 hover:border-zinc-700'
                            }`}
                          >
                            <div className="flex items-center gap-1.5">
                              <select
                                value={anchor.midi}
                                onChange={(e) =>
                                  updateAnchor(index, { midi: Number(e.target.value) })
                                }
                                className="flex-1 bg-zinc-900 border border-zinc-700 rounded px-1.5 py-1 text-xs text-white"
                              >
                                {spans
                                  .slice()
                                  .sort((a, b) => a.midi - b.midi)
                                  .map((k) => (
                                    <option key={k.midi} value={k.midi}>
                                      {midiToName(k.midi)}
                                      {isBlackKey(k.midi) ? ' (black)' : ''}
                                    </option>
                                  ))}
                              </select>
                              {(['left', 'right'] as const).map((side) => (
                                <button
                                  key={side}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    updateAnchor(index, { side })
                                  }}
                                  className={`px-2 py-1 rounded text-xs ${
                                    anchor.side === side
                                      ? 'bg-zinc-600 text-white'
                                      : 'bg-zinc-900 text-zinc-400 hover:bg-zinc-700'
                                  }`}
                                  title={`${side} edge of the key`}
                                >
                                  {side === 'left' ? '◀' : '▶'}
                                </button>
                              ))}
                              {settings.anchors.length > 4 && (
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setSettings((prev) => ({
                                      ...prev,
                                      anchors: prev.anchors.filter((_, i) => i !== index),
                                    }))
                                    setActiveCorner(null)
                                  }}
                                  className="px-1.5 py-1 rounded text-xs text-red-400 hover:bg-red-500/15"
                                  title="Remove this anchor"
                                >
                                  <X size={12} />
                                </button>
                              )}
                            </div>
                            <select
                              value={anchor.depth}
                              onChange={(e) =>
                                updateAnchor(index, {
                                  depth: e.target.value as KeyAnchor['depth'],
                                })
                              }
                              className="w-full bg-zinc-900 border border-zinc-700 rounded px-1.5 py-1 text-xs text-white"
                            >
                              {(
                                Object.keys(ANCHOR_DEPTH_LABELS) as KeyAnchor['depth'][]
                              ).map((depth) => (
                                <option key={depth} value={depth}>
                                  {ANCHOR_DEPTH_LABELS[depth]}
                                </option>
                              ))}
                            </select>
                          </div>
                        ))}
                      </div>

                      <button
                        onClick={() =>
                          setSettings((prev) => ({
                            ...prev,
                            anchors: [
                              ...prev.anchors,
                              {
                                ...prev.anchors[prev.anchors.length - 1],
                                id: `a${Date.now().toString(36)}`,
                                y: Math.min(120, prev.anchors[prev.anchors.length - 1].y + 4),
                              },
                            ],
                          }))
                        }
                        className="w-full py-1.5 rounded-md bg-zinc-800 text-xs text-zinc-300 hover:bg-zinc-700"
                      >
                        Add another anchor
                      </button>
                      <p className="text-xs text-zinc-600">
                        Spread them as wide as the shot allows. Two keys an octave or more apart is
                        solid; anchors on neighbouring keys are about 8× less accurate, because the
                        rest of the keyboard has to be extrapolated from a very short baseline.
                      </p>
                    </Section>
                  )}

                  <Section
                    title={settings.calibrationMode === 'anchors' ? 'Positioning' : 'Keyboard corners'}
                    show={panelTab === 'keyboard'}
                  >
                    <div className="flex gap-2">
                      <button
                        onClick={() => {
                          const next = !calibrating
                          setCalibrating(next)
                          setActiveCorner(next ? 0 : null)
                          // the keys have to be visible to position against them
                          if (next) set('showKeyGuide', true)
                        }}
                        className={`flex-1 flex items-center justify-center gap-2 py-2 rounded-lg text-sm transition-colors ${
                          calibrating
                            ? 'bg-amber-500 text-black hover:bg-amber-400'
                            : 'bg-zinc-800 text-zinc-200 hover:bg-zinc-700'
                        }`}
                      >
                        <Crosshair size={15} />
                        {calibrating
                          ? 'Done'
                          : settings.calibrationMode === 'anchors'
                            ? 'Move anchors'
                            : 'Move corners'}
                      </button>
                      <button
                        onClick={() => {
                          setCalibrating(false)
                          setActiveCorner(null)
                          set('showKeyGuide', false)
                        }}
                        disabled={!settings.showKeyGuide && !calibrating}
                        className="flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-sm bg-zinc-800 text-zinc-200 hover:bg-zinc-700 disabled:opacity-40 transition-colors"
                        title="Hide the drawn keys and watch just the falling notes"
                      >
                        <EyeOff size={15} />
                        Preview
                      </button>
                    </div>
                    {calibrating && (
                      <p className="text-xs text-amber-300/80">
                        Keys are drawn solid while positioning, and follow your{' '}
                        {settings.calibrationMode === 'anchors' ? 'anchors' : 'corners'} as you move
                        them.
                        {track && settings.useTrack
                          ? ' The dashed grey outline is where the motion track had the keyboard.'
                          : ''}
                      </p>
                    )}

                    {calibrating && settings.calibrationMode === 'anchors' && (
                      <>
                        <p className="text-xs text-zinc-500">
                          Drag each lime marker onto the edge it names. Arrow keys nudge the selected
                          one (Shift for fine).
                        </p>
                        <div className="rounded-md bg-zinc-800/60 px-2 py-1.5">
                          <p className="text-[11px] text-zinc-500">
                            Keyboard solved from anchors
                          </p>
                          <p className="text-[11px] text-zinc-300 tabular-nums break-all">
                            {baseCorners
                              .map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`)
                              .join('  ')}
                          </p>
                          <p className="text-[11px] text-zinc-600 mt-1">
                            These must change as you drag. If they don&apos;t, the anchors aren&apos;t
                            solving — check the warning above.
                          </p>
                        </div>
                      </>
                    )}
                    {calibrating && settings.calibrationMode === 'corners' && (
                      <>
                        <p className="text-xs text-zinc-500">
                          Drag each handle onto that corner of your piano. Pause on a frame where
                          the whole keyboard is visible first.
                        </p>
                        <div className="grid grid-cols-2 gap-1">
                          {CORNER_LABELS.map((label, index) => (
                            <button
                              key={label}
                              onClick={() => setActiveCorner(index)}
                              className={`px-2 py-1 rounded-md text-[11px] text-left transition-colors ${
                                activeCorner === index
                                  ? 'bg-amber-500/20 text-amber-200 border border-amber-500/50'
                                  : 'bg-zinc-800 text-zinc-400 border border-transparent hover:bg-zinc-700'
                              }`}
                            >
                              {label}
                              <span className="block text-zinc-600 tabular-nums">
                                {settings.corners[index].x.toFixed(1)},{' '}
                                {settings.corners[index].y.toFixed(1)}
                              </span>
                            </button>
                          ))}
                        </div>
                        <p className="text-xs text-zinc-600">
                          Arrow keys nudge the selected corner (Shift for fine).
                        </p>
                      </>
                    )}

                    <button
                      onClick={() => {
                        // back to a known layout, positioning on, keys visible, and
                        // showing the calibration rather than the track — otherwise
                        // the reset is invisible and looks like nothing happened
                        setSettings((prev) => ({
                          ...prev,
                          anchors: DEFAULT_SETTINGS.anchors,
                          corners: DEFAULT_SETTINGS.corners,
                          showKeyGuide: true,
                          calibratedAt: stampFrame(),
                        }))
                        setCalibrating(true)
                        setActiveCorner(0)
                      }}
                      className="w-full py-1.5 rounded-md bg-zinc-800 text-xs text-zinc-300 hover:bg-zinc-700"
                    >
                      Reset {settings.calibrationMode === 'anchors' ? 'anchors' : 'corners'} to default layout
                    </button>
                  </Section>

                  <Section title="Motion tracking" show={panelTab === 'keyboard'}>
                    {tracking ? (
                      <>
                        <div className="h-1.5 rounded-full bg-zinc-800 overflow-hidden">
                          <div
                            className="h-full bg-sky-500 transition-[width] duration-200"
                            style={{ width: `${Math.round(trackProgress * 100)}%` }}
                          />
                        </div>
                        <p className="text-xs text-zinc-500">
                          Watching the footage and following the keyboard —
                          {' '}{Math.round(trackProgress * 100)}%
                        </p>
                        <button
                          onClick={() => {
                            if (trackCancelRef.current) trackCancelRef.current.cancelled = true
                          }}
                          className="w-full py-2 rounded-lg bg-zinc-800 text-sm text-zinc-200 hover:bg-zinc-700"
                        >
                          Stop and keep what's tracked
                        </button>
                      </>
                    ) : (
                      <button
                        onClick={() => void startTracking()}
                        className="w-full flex items-center justify-center gap-2 py-2 rounded-lg bg-sky-600 text-sm text-white hover:bg-sky-500 transition-colors"
                      >
                        <Activity size={15} />
                        {track
                          ? `Continue tracking from ${formatTime(settings.calibratedAt)}`
                          : 'Track keyboard motion'}
                      </button>
                    )}

                    {!tracking && track && Math.abs(currentTime - settings.calibratedAt) > 0.1 && (
                      <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 space-y-1.5">
                        <p className="text-xs text-amber-200">
                          Overlay drifted off by {formatTime(currentTime)}? Re-align on this frame —
                          the part before it is kept.
                        </p>
                        <button
                          onClick={realignHere}
                          className="w-full py-1.5 rounded-md bg-amber-500 text-xs font-medium text-black hover:bg-amber-400"
                        >
                          Re-align at {formatTime(currentTime)}
                        </button>
                        <p className="text-xs text-amber-200/70">
                          Brings the handles back where the track currently puts them, so you only
                          nudge what&apos;s off.
                        </p>
                      </div>
                    )}

                    {!tracking && (
                      <>
                        {!track && (
                          <p className="text-xs text-amber-400/90">
                            Until you track, the overlay is fixed to the frame you calibrated on — it
                            will not follow your head.
                          </p>
                        )}
                        <p className="text-xs text-zinc-600">
                          Starts at {settings.calibratedAt.toFixed(2)}s — the frame your
                          {settings.calibrationMode === 'anchors' ? ' anchors' : ' corners'} were
                          placed on, not wherever the playhead is.
                        </p>
                        {track && (
                          <p className="text-xs text-zinc-500">
                            Keeps the track from{' '}
                            {formatTime(track[0]?.time ?? 0)}–{formatTime(settings.calibratedAt)},
                            replaces {formatTime(settings.calibratedAt)} onward.
                          </p>
                        )}
                        {settings.calibrationMode === 'anchors' && planePoints.length > 0 && (
                          <p className="text-xs text-zinc-600">
                            Your {planePoints.length} marked spots are tracked as fixed features
                            alongside the automatic ones.
                          </p>
                        )}
                      </>
                    )}

                    {track && track.length > 0 && (
                      <>
                        <Toggle
                          label="Follow the track"
                          checked={settings.useTrack}
                          onChange={(v) => set('useTrack', v)}
                        />
                        <p className="text-xs text-zinc-500">
                          {trackStats ??
                            `${track.length} frames tracked (${track[0].time.toFixed(1)}s–${track[track.length - 1].time.toFixed(1)}s)`}
                        </p>
                        <div className="rounded-md bg-zinc-800/60 px-2 py-1.5 text-xs">
                          <div className="flex items-center justify-between">
                            <span className="text-zinc-500">At playhead</span>
                            <span className="text-zinc-300 tabular-nums">
                              {(trackAtPlayhead.confidence * 100).toFixed(0)}% conf ·{' '}
                              {trackAtPlayhead.offset.toFixed(2)}% off start
                            </span>
                          </div>
                          <p className="text-zinc-600 mt-1">
                            Scrub the video: this should change as your head moves. The dashed grey
                            outline shows where the corners started.
                          </p>
                        </div>
                        <button
                          onClick={() => {
                            setTrack(null)
                            setTrackStats(null)
                          }}
                          className="w-full py-1.5 rounded-md bg-zinc-800 text-xs text-red-400 hover:bg-red-500/15"
                        >
                          Clear track
                        </button>
                      </>
                    )}
                  </Section>

                  <Section title="Your piano" show={panelTab === 'keyboard'}>
                    <p className="text-xs text-zinc-600">
                      Must match the real instrument, or the keys won&apos;t line up.
                    </p>
                    <div className="grid grid-cols-2 gap-1">
                      {KEYBOARD_PRESETS.map((preset) => (
                        <button
                          key={preset.label}
                          onClick={() =>
                            setSettings((p) => ({ ...p, lowNote: preset.low, highNote: preset.high }))
                          }
                          className={`px-2 py-1 rounded-md text-[11px] transition-colors ${
                            settings.lowNote === preset.low && settings.highNote === preset.high
                              ? 'bg-zinc-700 text-white'
                              : 'bg-zinc-800 text-zinc-400 hover:bg-zinc-700'
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </Section>

                  <Section title="Note highway" show={panelTab === 'style'}>
                    <SliderRow
                      label="Angle"
                      value={settings.highwayTilt}
                      min={0}
                      max={1}
                      step={0.02}
                      onChange={(v) => set('highwayTilt', v)}
                      format={(v) =>
                        v < 0.02 ? 'along piano' : v > 0.98 ? 'upright' : `${Math.round(v * 100)}% up`
                      }
                    />
                    {settings.highwayTilt < 0.98 && (
                      <SliderRow
                        label="Depth into scene"
                        value={settings.highwayDepth}
                        min={1}
                        max={14}
                        step={0.2}
                        onChange={(v) => set('highwayDepth', v)}
                        format={(v) => `${v.toFixed(1)}× keys`}
                      />
                    )}
                    {settings.highwayTilt > 0.02 && (
                      <>
                        <SliderRow
                          label="Wall height"
                          value={settings.riseHeight}
                          min={5}
                          max={100}
                          step={1}
                          onChange={(v) => set('riseHeight', v)}
                          format={(v) => `${v}%`}
                        />
                        <SliderRow
                          label="Wall spread"
                          value={settings.riseSpread}
                          min={0.5}
                          max={1.6}
                          step={0.01}
                          onChange={(v) => set('riseSpread', v)}
                          format={(v) => `${v.toFixed(2)}×`}
                        />
                      </>
                    )}
                    <SliderRow
                      label="Fade with distance"
                      value={settings.fadeFar}
                      min={0}
                      max={1}
                      step={0.05}
                      onChange={(v) => set('fadeFar', v)}
                      format={(v) => `${Math.round(v * 100)}%`}
                    />
                  </Section>

                  <Section title="Real keys" show={panelTab === 'style'}>
                    <Toggle
                      label="Light up keys"
                      checked={settings.keyHighlight}
                      onChange={(v) => set('keyHighlight', v)}
                    />
                    {settings.keyHighlight && (
                      <SliderRow
                        label="Highlight strength"
                        value={settings.highlightAlpha}
                        min={0.1}
                        max={1}
                        step={0.05}
                        onChange={(v) => set('highlightAlpha', v)}
                        format={(v) => `${Math.round(v * 100)}%`}
                      />
                    )}
                    <Toggle
                      label="Flash on hit"
                      checked={settings.hitFlash}
                      onChange={(v) => set('hitFlash', v)}
                    />
                    <Toggle
                      label="Strike flare"
                      checked={settings.strikeFlare}
                      onChange={(v) => set('strikeFlare', v)}
                    />
                    {settings.strikeFlare && (
                      <SliderRow
                        label="Flare size"
                        value={settings.flareSize}
                        min={0.3}
                        max={2.5}
                        step={0.05}
                        onChange={(v) => set('flareSize', v)}
                        format={(v) => `${Math.round(v * 100)}%`}
                      />
                    )}
                    <Toggle
                      label="Key outlines (guide)"
                      checked={settings.showKeyGuide}
                      onChange={(v) => set('showKeyGuide', v)}
                    />
                    {settings.showKeyGuide && (
                      <SliderRow
                        label="Guide opacity"
                        value={settings.guideOpacity}
                        min={0.1}
                        max={1}
                        step={0.05}
                        onChange={(v) => set('guideOpacity', v)}
                        format={(v) => `${Math.round(v * 100)}%`}
                      />
                    )}
                    <SliderRow
                      label="Black key start"
                      value={settings.blackKeyDepth}
                      min={0.2}
                      max={0.7}
                      step={0.01}
                      onChange={(v) => set('blackKeyDepth', v)}
                      format={(v) => `${Math.round(v * 100)}%`}
                    />
                  </Section>
                </>
              )}

              {settings.mode === 'flat' && (
              <Section title="Placement" show={panelTab === 'keyboard'}>
                <SliderRow
                  label="Left"
                  value={settings.x}
                  min={-20}
                  max={100}
                  step={0.5}
                  onChange={(v) => set('x', v)}
                  format={(v) => `${v}%`}
                />
                <SliderRow
                  label="Top"
                  value={settings.y}
                  min={-20}
                  max={100}
                  step={0.5}
                  onChange={(v) => set('y', v)}
                  format={(v) => `${v}%`}
                />
                <SliderRow
                  label="Width"
                  value={settings.width}
                  min={10}
                  max={150}
                  step={0.5}
                  onChange={(v) => set('width', v)}
                  format={(v) => `${v}%`}
                />
                <SliderRow
                  label="Height"
                  value={settings.height}
                  min={10}
                  max={100}
                  step={0.5}
                  onChange={(v) => set('height', v)}
                  format={(v) => `${v}%`}
                />
                <div className="flex gap-2">
                  <button
                    onClick={() => setSettings((p) => ({ ...p, x: 0, y: 0, width: 100, height: 55 }))}
                    className="flex-1 py-1.5 rounded-md bg-zinc-800 text-xs text-zinc-300 hover:bg-zinc-700"
                  >
                    Top half
                  </button>
                  <button
                    onClick={() =>
                      setSettings((p) => ({ ...p, x: 0, y: 45, width: 100, height: 55 }))
                    }
                    className="flex-1 py-1.5 rounded-md bg-zinc-800 text-xs text-zinc-300 hover:bg-zinc-700"
                  >
                    Bottom half
                  </button>
                  <button
                    onClick={() =>
                      setSettings((p) => ({ ...p, x: 0, y: 0, width: 100, height: 100 }))
                    }
                    className="flex-1 py-1.5 rounded-md bg-zinc-800 text-xs text-zinc-300 hover:bg-zinc-700"
                  >
                    Full
                  </button>
                </div>
              </Section>
              )}

              <Section title="Falling notes" show={panelTab === 'style'}>
                {settings.mode === 'flat' && (
                <div className="flex gap-2">
                  {(['down', 'up'] as const).map((d) => (
                    <button
                      key={d}
                      onClick={() => set('direction', d)}
                      className={`flex-1 py-1.5 rounded-md text-xs capitalize transition-colors ${
                        settings.direction === d
                          ? 'bg-zinc-700 text-white'
                          : 'bg-zinc-800 text-zinc-400 hover:bg-zinc-700'
                      }`}
                    >
                      Falls {d}
                    </button>
                  ))}
                </div>
                )}
                <SliderRow
                  label="Seconds visible"
                  value={settings.lookAhead}
                  min={0.5}
                  max={10}
                  step={0.1}
                  onChange={(v) => set('lookAhead', v)}
                  format={(v) => `${v.toFixed(1)}s`}
                />
                <SliderRow
                  label="Opacity"
                  value={settings.opacity}
                  min={0.1}
                  max={1}
                  step={0.05}
                  onChange={(v) => set('opacity', v)}
                  format={(v) => `${Math.round(v * 100)}%`}
                />
              </Section>

              <Section title="Scene" show={panelTab === 'style'}>
                <SliderRow
                  label="Backdrop"
                  value={settings.bgOpacity}
                  min={0}
                  max={2}
                  step={0.05}
                  onChange={(v) => set('bgOpacity', v)}
                  format={(v) => `${Math.round(v * 100)}%`}
                />
                <SliderRow
                  label="Move video down"
                  value={settings.videoShift}
                  min={0}
                  max={0.6}
                  step={0.01}
                  onChange={(v) => set('videoShift', v)}
                  format={(v) => `${Math.round(v * 100)}%`}
                />
                <div className="flex gap-2">
                  {(['x', 'y'] as const).map((axis) => {
                    const on = axis === 'x' ? settings.flipX : settings.flipY
                    return (
                      <button
                        key={axis}
                        onClick={() => flipVideo(axis)}
                        className={`flex-1 py-1.5 rounded-md text-xs transition-colors ${
                          on ? 'bg-sky-600 text-white hover:bg-sky-500' : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                        }`}
                      >
                        {axis === 'x' ? 'Flip left ↔ right' : 'Flip upside down'}
                      </button>
                    )
                  })}
                </div>
                <SliderRow
                  label="Level (tilt)"
                  value={settings.videoRotate}
                  min={-8}
                  max={8}
                  step={0.1}
                  onChange={(v) => rotateVideo(+v.toFixed(1))}
                  format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}°`}
                />
                <Toggle label="Show level grid" checked={levelGrid} onChange={setLevelGrid} />
                {settings.mode === 'perspective' && (
                  <SliderRow
                    label="Dim above keys"
                    value={settings.blackoutAbove}
                    min={0}
                    max={1}
                    step={0.05}
                    onChange={(v) => set('blackoutAbove', v)}
                    format={(v) => `${Math.round(v * 100)}%`}
                  />
                )}
                <SliderRow
                  label="Dim whole video"
                  value={settings.dimVideo}
                  min={0}
                  max={0.95}
                  step={0.05}
                  onChange={(v) => set('dimVideo', v)}
                  format={(v) => `${Math.round(v * 100)}%`}
                />
              </Section>

              {settings.mode === 'perspective' && (
                <Section title="Reflection & cutoff" show={panelTab === 'style'}>
                  <SliderRow
                    label="Gap behind keys"
                    value={settings.keysGap}
                    min={0}
                    max={1}
                    step={0.01}
                    onChange={(v) => set('keysGap', v)}
                    format={(v) => `${Math.round(v * 100)}% of a key`}
                  />
                  <p className="text-xs text-zinc-600">
                    Moves the backdrop, dimming and reflection back from the keys, so fingertips
                    reaching past them stay in view.
                  </p>
                  {settings.keysGap > 0 && (
                    <SliderRow
                      label="Dim the gap"
                      value={settings.gapDim}
                      min={0}
                      max={1}
                      step={0.05}
                      onChange={(v) => set('gapDim', v)}
                      format={(v) => `${Math.round(v * 100)}%`}
                    />
                  )}
                  <SliderRow
                    label="Reflection"
                    value={settings.reflection}
                    min={0}
                    max={0.6}
                    step={0.01}
                    onChange={(v) => set('reflection', v)}
                    format={(v) => (v === 0 ? 'off' : `${Math.round(v * 100)}%`)}
                  />
                  {settings.reflection > 0 && (
                    <SliderRow
                      label="Reflection reach"
                      value={settings.reflectionLength}
                      min={0.2}
                      max={3}
                      step={0.05}
                      onChange={(v) => set('reflectionLength', v)}
                      format={(v) => `${v.toFixed(1)} keys`}
                    />
                  )}
                  {settings.reflection > 0 && settings.keysGap > 0 && (
                    <Toggle
                      label="Reflect the gap too"
                      checked={settings.reflectGap}
                      onChange={(v) => set('reflectGap', v)}
                    />
                  )}
                  <p className="text-xs text-zinc-600">
                    A faint mirror of your hands and keys, like a glossy piano. Looks best with Dim
                    above keys near 100%.
                  </p>
                </Section>
              )}

              <Section title="Art" show={panelTab === 'style'}>
                <input
                  ref={artInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) pickArt(f)
                    e.target.value = ''
                  }}
                />
                <div className="flex gap-2">
                  <button
                    onClick={() => artInputRef.current?.click()}
                    className="flex-1 flex items-center justify-center gap-2 py-2 rounded-lg bg-zinc-800 text-sm text-zinc-200 hover:bg-zinc-700"
                  >
                    <Upload size={15} />
                    {art ? 'Replace image' : 'Add an image'}
                  </button>
                  {art && (
                    <button
                      onClick={removeArt}
                      className="px-3 rounded-lg bg-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-700"
                      title="Remove the image"
                    >
                      <X size={15} />
                    </button>
                  )}
                </div>
                {art ? (
                  <>
                    <SliderRow
                      label="Size"
                      value={settings.artSize}
                      min={0.05}
                      max={0.6}
                      step={0.01}
                      onChange={(v) => set('artSize', v)}
                      format={(v) => `${Math.round(v * 100)}% wide`}
                    />
                    <SliderRow
                      label="Left ↔ right"
                      value={settings.artX}
                      min={0}
                      max={100}
                      step={0.5}
                      onChange={(v) => set('artX', v)}
                      format={(v) => `${v.toFixed(0)}%`}
                    />
                    <SliderRow
                      label="Up ↕ down"
                      value={settings.artY}
                      min={-40}
                      max={100}
                      step={0.5}
                      onChange={(v) => set('artY', v)}
                      format={(v) => `${v.toFixed(0)}%`}
                    />
                    <SliderRow
                      label="Opacity"
                      value={settings.artOpacity}
                      min={0.1}
                      max={1}
                      step={0.05}
                      onChange={(v) => set('artOpacity', v)}
                      format={(v) => `${Math.round(v * 100)}%`}
                    />
                    <SliderRow
                      label="Fade the bottom"
                      value={settings.artFade}
                      min={0}
                      max={1}
                      step={0.05}
                      onChange={(v) => set('artFade', v)}
                      format={(v) => (v === 0 ? 'off' : `${Math.round(v * 100)}% of it`)}
                    />
                    <Toggle
                      label="Pulse when notes land"
                      checked={settings.artPulse}
                      onChange={(v) => set('artPulse', v)}
                    />
                    {settings.artPulse && (
                      <SliderRow
                        label="Pulse strength"
                        value={settings.artPulseAmount}
                        min={0.005}
                        max={0.08}
                        step={0.005}
                        onChange={(v) => set('artPulseAmount', v)}
                        format={(v) => `${(v * 100).toFixed(1)}%`}
                      />
                    )}
                    {settings.artPulse && (
                      <SliderRow
                        label="Only on hits louder than"
                        value={settings.artPulseThreshold}
                        min={0}
                        max={1}
                        step={0.05}
                        onChange={(v) => set('artPulseThreshold', v)}
                        format={(v) => `${Math.round(v * 100)}%`}
                      />
                    )}
                  </>
                ) : (
                  <p className="text-xs text-zinc-600">
                    A PNG with a see-through background looks best. It sits behind the falling notes
                    and is kept with the project.
                  </p>
                )}
              </Section>

              <Section title="Note shape" show={panelTab === 'style'}>
                {settings.mode === 'flat' && (
                  <>
                    <Toggle
                      label="Keyboard strip"
                      checked={settings.showKeyboard}
                      onChange={(v) => set('showKeyboard', v)}
                    />
                    {settings.showKeyboard && (
                      <SliderRow
                        label="Keyboard height"
                        value={settings.keyboardHeight}
                        min={0.05}
                        max={0.5}
                        step={0.01}
                        onChange={(v) => set('keyboardHeight', v)}
                        format={(v) => `${Math.round(v * 100)}%`}
                      />
                    )}
                    <Toggle
                      label="Hit line"
                      checked={settings.showHitLine}
                      onChange={(v) => set('showHitLine', v)}
                    />
                  </>
                )}
                <Toggle
                  label="Octave lines"
                  checked={settings.showOctaveLines}
                  onChange={(v) => set('showOctaveLines', v)}
                />
                <Toggle label="Glow" checked={settings.glow} onChange={(v) => set('glow', v)} />
                <SliderRow
                  label="Note width"
                  value={settings.noteWidth}
                  min={0.2}
                  max={1}
                  step={0.05}
                  onChange={(v) => set('noteWidth', v)}
                  format={(v) => `${Math.round(v * 100)}%`}
                />
                <SliderRow
                  label="Corner radius"
                  value={settings.noteRadius}
                  min={0}
                  max={20}
                  step={1}
                  onChange={(v) => set('noteRadius', v)}
                  format={(v) => `${v}px`}
                />
                {settings.mode === 'flat' && (
                  <>
                    <SliderRow
                      label="Note gap"
                      value={settings.noteGap}
                      min={0}
                      max={6}
                      step={0.5}
                      onChange={(v) => set('noteGap', v)}
                      format={(v) => `${v}px`}
                    />
                  </>
                )}
              </Section>

              <Section title="Key range" show={panelTab === 'keyboard'}>
                <SliderRow
                  label="Lowest key"
                  value={settings.lowNote}
                  min={12}
                  max={108}
                  step={1}
                  onChange={(v) => set('lowNote', Math.min(v, settings.highNote - 11))}
                  format={midiToName}
                />
                <SliderRow
                  label="Highest key"
                  value={settings.highNote}
                  min={24}
                  max={120}
                  step={1}
                  onChange={(v) => set('highNote', Math.max(v, settings.lowNote + 11))}
                  format={midiToName}
                />
                <button
                  onClick={() => setSettings((p) => ({ ...p, lowNote: 21, highNote: 108 }))}
                  className="w-full py-1.5 rounded-md bg-zinc-800 text-xs text-zinc-300 hover:bg-zinc-700"
                >
                  Full 88 keys (A0–C8)
                </button>
              </Section>

              <Section title="Colors" show={panelTab === 'style'}>
                <div className="flex gap-2">
                  {(['pitch', 'track'] as const).map((m) => (
                    <button
                      key={m}
                      onClick={() => set('colorMode', m)}
                      className={`flex-1 py-1.5 rounded-md text-xs capitalize transition-colors ${
                        settings.colorMode === m
                          ? 'bg-zinc-700 text-white'
                          : 'bg-zinc-800 text-zinc-400 hover:bg-zinc-700'
                      }`}
                    >
                      By {m}
                    </button>
                  ))}
                </div>
                {settings.colorMode === 'pitch' && (
                  <SliderRow
                    label="Hand split"
                    value={settings.splitNote}
                    min={36}
                    max={84}
                    step={1}
                    onChange={(v) => set('splitNote', v)}
                    format={midiToName}
                  />
                )}
                <div className="flex items-center justify-between text-sm">
                  <span className="text-zinc-400">
                    {settings.colorMode === 'pitch' ? 'Upper' : 'Track 1'}
                  </span>
                  <input
                    type="color"
                    value={settings.rightColor}
                    onChange={(e) => set('rightColor', e.target.value)}
                    className="w-10 h-7 bg-transparent rounded cursor-pointer"
                  />
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-zinc-400">
                    {settings.colorMode === 'pitch' ? 'Lower' : 'Track 2'}
                  </span>
                  <input
                    type="color"
                    value={settings.leftColor}
                    onChange={(e) => set('leftColor', e.target.value)}
                    className="w-10 h-7 bg-transparent rounded cursor-pointer"
                  />
                </div>
              </Section>

              {midiData && midiData.tracks.length > 1 && (
                <Section title="Tracks" show={panelTab === 'style'}>
                  {midiData.tracks.map((t) => {
                    const hidden = settings.hiddenTracks.includes(t.index)
                    return (
                      <label
                        key={t.index}
                        className="flex items-center gap-2 text-sm cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={!hidden}
                          onChange={(e) =>
                            set(
                              'hiddenTracks',
                              e.target.checked
                                ? settings.hiddenTracks.filter((i) => i !== t.index)
                                : [...settings.hiddenTracks, t.index]
                            )
                          }
                          className="accent-sky-500 w-4 h-4"
                        />
                        <span className="flex-1 truncate text-zinc-300">
                          {t.name || `Track ${t.index + 1}`}
                        </span>
                        <span className="text-xs text-zinc-600">
                          {t.noteCount} · {midiToName(t.lowNote)}–{midiToName(t.highNote)}
                        </span>
                      </label>
                    )
                  })}
                </Section>
              )}

              <Section title="MIDI" show={panelTab === 'sync'}>
                <div className="text-xs text-zinc-500 space-y-1">
                  <p>{notes.length} notes</p>
                  <p>Length {formatTime(midiData?.duration ?? 0)}</p>
                  <p>First note at {firstNoteTime.toFixed(2)}s</p>
                </div>
              </Section>

              <div className="flex gap-2 pt-1">
                <button
                  onClick={() =>
                    setSettings((p) => ({
                      ...DEFAULT_SETTINGS,
                      lowNote: p.lowNote,
                      highNote: p.highNote,
                    }))
                  }
                  className="flex-1 flex items-center justify-center gap-2 py-2 rounded-lg bg-zinc-800 text-xs text-zinc-300 hover:bg-zinc-700"
                >
                  <RotateCcw size={14} />
                  Reset tweaks
                </button>
                <button
                  onClick={() => {
                    if (!confirm('Clear this creation project?')) return
                    clearVideo()
                    clearAudio()
                    clearMidi()
                    setSettings(DEFAULT_SETTINGS)
                    setKeepMedia(false)
                    void db.creations.delete(PROJECT_ID)
                    void db.creationMedia.clear()
                  }}
                  className="flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-zinc-800 text-xs text-red-400 hover:bg-red-500/15"
                >
                  <Trash2 size={14} />
                  Clear
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
