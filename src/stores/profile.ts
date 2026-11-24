import { defineStore } from 'pinia'
import { computed, ref, shallowRef } from 'vue'
import { ApiError, isAbortError, toApiError } from '@/api/client'
import {
  cancelBatch,
  discardScan,
  getActiveBatch,
  getBatch,
  scanProfile,
  sendProfileVideos,
} from '@/api/media'
import { useTelegram } from '@/composables/useTelegram'
import { describeError, type ErrorView } from '@/lib/errors'
import { S } from '@/lib/strings'
import { parseUsername } from '@/lib/tiktok'
import type {
  BatchItem,
  BatchView,
  BulkItemStatus,
  ErrorCode,
  ProfileLimit,
  ProfileVideo,
  ScanResponse,
} from '@/types/api'
import { useDownloadStore } from './download'

/**
 * "TikTok profile" tab: list a profile once, pick videos, send them to the bot chat.
 *
 * The listing is one-time data. It lives only in this store (never in sessionStorage) and on the
 * server (one per user). Both forget it when the videos are sent, on a new search or Back, and when
 * the Mini App closes (pagehide → POST /api/tiktok/scan/discard, keepalive). The server also drops
 * it after PROFILE_SCAN_TTL_MIN and on restart.
 *
 * "Select all" selects every video of the listing held here (the whole server response), not just
 * the tiles on screen. Sending creates one bulk job on the server, processed in batches of
 * batch_size; this store follows it with GET /api/tiktok/batches/{id} and can cancel it. The job
 * survives the app closing and server restarts, so opening the tab again restores it.
 */
export type ProfileStep = 'search' | 'scanning' | 'results' | 'sent' | 'error'
export type ProfileOp = 'scan' | 'send'
export type BatchRowStatus = 'queued' | 'working' | 'done' | 'failed' | 'cancelled'

export interface BatchRow {
  videoId: string
  title: string
  thumbnail: string | null
  url: string | null
  status: BatchRowStatus
  errorCode: string | null
}

export interface ProfileError {
  code: ErrorCode
  op: ProfileOp
  retryAfter: number
  remaining: number | null
  max: number | null
  retryAt: number | null
}

interface VideoMeta {
  title: string
  thumbnail: string | null
  url: string | null
}

export const PROFILE_LIMITS: readonly ProfileLimit[] = [10, 50, 100, 'all']
const DEFAULT_MAX_SEND = 10
const BATCH_POLL_MS = 3_000
const BATCH_POLL_BACKOFF_MS = 10_000

export function rowStatus(status: BulkItemStatus): BatchRowStatus {
  switch (status) {
    case 'pending':
      return 'queued'
    case 'running':
      return 'working'
    case 'done':
      return 'done'
    case 'cancelled':
      return 'cancelled'
    default:
      return 'failed' // failed, toobig
  }
}

export const useProfileStore = defineStore('profile', () => {
  const tg = useTelegram()
  const app = useDownloadStore()

  // ------------------------------------------------------------------ state
  const input = ref('')
  const touched = ref(false)
  const limit = ref<ProfileLimit>(10)
  const step = ref<ProfileStep>('search')
  const scan = shallowRef<ScanResponse | null>(null)
  const selected = ref<string[]>([])
  const sending = ref(false)
  /** The bulk job being followed (server view). */
  const job = shallowRef<BatchView | null>(null)
  const cancelling = ref(false)
  /** The server no longer knows the job (forgotten after 24 h, or lost in a restart without a
   * database). Shown as a final state instead of a progress screen that never moves. */
  const lost = ref(false)
  const error = shallowRef<ProfileError | null>(null)
  /** Username of the search in flight or on screen (for copy and errors). */
  const searched = ref('')

  /** Titles/thumbnails of the job's videos, from the listing or the full job view. */
  let meta = new Map<string, VideoMeta>()
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let scanCtrl: AbortController | null = null

  // ------------------------------------------------------------------ derived
  const check = computed(() => parseUsername(input.value))
  const maxSend = computed(
    () => scan.value?.max_send ?? app.me?.profile_max_send ?? DEFAULT_MAX_SEND,
  )
  const selectedSet = computed(() => new Set(selected.value))
  const atLimit = computed(() => selected.value.length >= maxSend.value)
  const canSend = computed(
    () => selected.value.length > 0 && selected.value.length <= maxSend.value && !sending.value,
  )
  /** What "Select all" will pick: the whole listing, up to what one job may send. */
  const selectAllCount = computed(() => Math.min(scan.value?.count ?? 0, maxSend.value))

  const batchUser = computed(() => job.value?.username ?? '')
  const batchFinished = computed(
    () => job.value !== null && (job.value.state !== 'running' || lost.value),
  )
  const batchCounts = computed(() => ({
    total: job.value?.total ?? 0,
    done: job.value?.done ?? 0,
    failed: job.value?.failed ?? 0,
  }))

  function toRow(item: BatchItem): BatchRow {
    const m = meta.get(item.video_id)
    return {
      videoId: item.video_id,
      title: item.title ?? m?.title ?? '',
      thumbnail: item.thumbnail ?? m?.thumbnail ?? null,
      url: item.url ?? m?.url ?? null,
      status: rowStatus(item.status),
      errorCode: item.error_code,
    }
  }

  /** The current batch only: a 500-video job must not render 500 rows. */
  const currentRows = computed<BatchRow[]>(() => {
    const j = job.value
    if (!j || j.state !== 'running' || lost.value) return []
    const start = (j.batch - 1) * j.batch_size
    return j.items.slice(start, start + j.batch_size).map(toRow)
  })
  const failedRows = computed<BatchRow[]>(() =>
    (job.value?.items ?? [])
      .filter((it) => it.status === 'failed' || it.status === 'toobig')
      .map(toRow),
  )

  const errorView = computed<ErrorView | null>(() =>
    error.value
      ? describeError(
          error.value.code,
          { maxMb: app.maxMb, format: 'video', quality: null, username: searched.value },
          {
            retryAfter: error.value.retryAfter,
            remaining: error.value.remaining,
            max: error.value.max,
          },
        )
      : null,
  )

  // ------------------------------------------------------------------ helpers
  function setError(err: ApiError, op: ProfileOp): void {
    if (app.handleAuthError(err.code)) return
    error.value = {
      code: err.code,
      op,
      retryAfter: err.retryAfter,
      remaining: err.remaining,
      max: err.max,
      retryAt:
        err.code === 'E-RATELIMIT' && err.retryAfter ? Date.now() + err.retryAfter * 1000 : null,
    }
    step.value = 'error'
    tg.haptic('error')
  }

  /** Forget the listing here, and on the server unless it is already gone there. */
  function clearScan(opts: { server?: boolean; keepalive?: boolean } = {}): void {
    const had = scan.value !== null
    scan.value = null
    selected.value = []
    if (had && opts.server !== false) void discardScan(opts.keepalive).catch(() => undefined)
  }

  // ------------------------------------------------------------------ search
  function setInput(value: string): void {
    input.value = value
    if (!value) touched.value = false
  }

  function setLimit(value: ProfileLimit): void {
    if (limit.value !== value) tg.haptic('selection')
    limit.value = value
  }

  async function search(): Promise<void> {
    touched.value = true
    const checked = check.value
    if (checked.state !== 'ok') {
      tg.haptic('error')
      return
    }
    scanCtrl?.abort()
    const ctrl = new AbortController()
    scanCtrl = ctrl
    clearScan({ server: false }) // the new scan replaces the old one on the server
    error.value = null
    searched.value = checked.username
    step.value = 'scanning'
    try {
      const res = await app.withWake(() =>
        scanProfile({ username: checked.username, limit: limit.value }, ctrl.signal),
      )
      if (ctrl.signal.aborted) return
      scan.value = res
      searched.value = res.username
      step.value = 'results'
      tg.haptic('light')
    } catch (err) {
      if (isAbortError(err) || ctrl.signal.aborted) return
      setError(toApiError(err), 'scan')
    } finally {
      if (scanCtrl === ctrl) scanCtrl = null
    }
  }

  // ------------------------------------------------------------------ select
  function toggle(video: ProfileVideo): void {
    const current = selected.value
    if (current.includes(video.id)) {
      selected.value = current.filter((id) => id !== video.id)
      tg.haptic('selection')
      return
    }
    if (current.length >= maxSend.value) {
      tg.haptic('warning')
      app.showToast(describeError('E-TOOMANY', errorCtx(), { max: maxSend.value }).message)
      return
    }
    selected.value = [...current, video.id]
    tg.haptic('selection')
  }

  /**
   * Select every video of the listing (the data in this store, whatever is rendered or scrolled).
   * Only when the listing is larger than one job may send are the newest max_send picked.
   */
  function selectAll(): void {
    const videos = scan.value?.videos ?? []
    selected.value = videos.slice(0, maxSend.value).map((v) => v.id)
    if (videos.length > maxSend.value) {
      app.showToast(describeError('E-TOOMANY', errorCtx(), { max: maxSend.value }).message)
    }
    tg.haptic('selection')
  }

  function clearSelection(): void {
    selected.value = []
    tg.haptic('selection')
  }

  // ------------------------------------------------------------------ send
  function rememberMeta(
    videos: { id: string; title: string; thumbnail: string | null; url: string }[],
  ) {
    meta = new Map(
      videos.map((v) => [v.id, { title: v.title, thumbnail: v.thumbnail, url: v.url }]),
    )
  }

  function follow(view: BatchView): void {
    job.value = view
    cancelling.value = view.cancelling
    lost.value = false
    step.value = 'sent'
    startBatchPolling()
  }

  async function send(): Promise<void> {
    const current = scan.value
    if (!current || !canSend.value) return
    const ids = [...selected.value]
    sending.value = true
    try {
      // Not wrapped in withWake: a repeated POST could create the job twice.
      const res = await sendProfileVideos(current.scan_id, ids)
      rememberMeta(current.videos)
      if (app.me) {
        app.me = { ...app.me, usage_today: app.me.usage_today + res.total }
      }
      clearScan({ server: false }) // the server dropped it when it created the job
      follow(res)
      tg.haptic('success')
    } catch (err) {
      const e = toApiError(err)
      if (e.code === 'E-BUSY' && e.jobId && (await showRunning(e.jobId))) return
      if (e.code === 'E-SCANGONE') clearScan({ server: false })
      setError(e, 'send')
    } finally {
      sending.value = false
    }
  }

  /** E-BUSY: one bulk job per user. Show the one that is running instead of a dead end. */
  async function showRunning(id: string): Promise<boolean> {
    try {
      const view = await getBatch(id, true)
      rememberMeta(view.items.map(itemMeta))
      clearScan()
      follow(view)
      app.showToast(S.batchBusy)
      tg.haptic('warning')
      return true
    } catch {
      return false
    }
  }

  function itemMeta(it: BatchItem) {
    return {
      id: it.video_id,
      title: it.title ?? '',
      thumbnail: it.thumbnail ?? null,
      url: it.url ?? '',
    }
  }

  /** Opening the tab: pick up a job that is still running (app closed, server restarted). */
  async function restore(): Promise<void> {
    if (step.value !== 'search' || job.value) return
    try {
      const { batch } = await getActiveBatch()
      if (!batch || step.value !== 'search') return
      rememberMeta(batch.items.map(itemMeta))
      follow(batch)
    } catch {
      // Nothing to restore, or the server is unreachable: stay on the search screen.
    }
  }

  async function cancel(): Promise<void> {
    const current = job.value
    if (!current || current.state !== 'running' || cancelling.value) return
    cancelling.value = true
    try {
      job.value = await cancelBatch(current.id)
      tg.haptic('warning')
    } catch (err) {
      cancelling.value = false
      const e = toApiError(err)
      if (!app.handleAuthError(e.code)) app.showToast(describeError(e.code, errorCtx()).message)
    }
  }

  // ------------------------------------------------------------------ follow the job
  async function refreshBatch(): Promise<void> {
    const current = job.value
    if (!current) return
    const view = await getBatch(current.id)
    if (job.value?.id === view.id) job.value = view
  }

  function stopBatchPolling(): void {
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = null
  }

  /** Poll until the job is over. Runs as long as the tab is open: a 500-video job takes hours. */
  function startBatchPolling(): void {
    stopBatchPolling()
    if (batchFinished.value) return
    const tick = async () => {
      pollTimer = null
      let delay = BATCH_POLL_MS
      try {
        await refreshBatch()
      } catch (err) {
        const e = toApiError(err)
        if (app.handleAuthError(e.code)) return
        if (e.code === 'E-NOTFOUND') {
          lost.value = true
          tg.haptic('warning')
          return
        }
        delay = BATCH_POLL_BACKOFF_MS // network blip or the server restarting
      }
      if (step.value !== 'sent') return
      if (batchFinished.value) {
        tg.haptic('success')
        return
      }
      pollTimer = setTimeout(() => void tick(), delay)
    }
    pollTimer = setTimeout(() => void tick(), BATCH_POLL_MS)
  }

  // ------------------------------------------------------------------ navigation
  function reset(): void {
    scanCtrl?.abort()
    scanCtrl = null
    stopBatchPolling()
    clearScan()
    job.value = null
    cancelling.value = false
    lost.value = false
    meta = new Map()
    error.value = null
    touched.value = false
    step.value = 'search'
  }

  function back(): void {
    switch (step.value) {
      case 'scanning':
        scanCtrl?.abort()
        scanCtrl = null
        step.value = 'search'
        return
      case 'results':
        clearScan() // leaving the list = done with it (one-time)
        step.value = 'search'
        return
      case 'error':
        error.value = null
        step.value = scan.value ? 'results' : 'search'
        return
      case 'sent':
        reset()
    }
  }

  function retry(): void {
    const current = error.value
    if (!current) return
    if (current.retryAt && current.retryAt > Date.now()) return
    if (current.op === 'send' && scan.value) {
      error.value = null
      step.value = 'results'
      void send()
    } else {
      void search()
    }
  }

  /** pagehide: the Mini App is closing, so drop the listing right away (keepalive request). */
  function discardOnClose(): void {
    stopBatchPolling()
    clearScan({ keepalive: true })
  }

  function errorCtx() {
    return { maxMb: app.maxMb, format: 'video' as const, quality: null, username: searched.value }
  }

  return {
    // state
    input,
    touched,
    limit,
    step,
    scan,
    selected,
    sending,
    job,
    cancelling,
    lost,
    error,
    searched,
    // derived
    check,
    maxSend,
    selectedSet,
    atLimit,
    canSend,
    selectAllCount,
    batchUser,
    batchCounts,
    batchFinished,
    currentRows,
    failedRows,
    errorView,
    // actions
    setInput,
    setLimit,
    search,
    toggle,
    selectAll,
    clearSelection,
    send,
    restore,
    cancel,
    refreshBatch,
    stopBatchPolling,
    reset,
    back,
    retry,
    discardOnClose,
  }
})
