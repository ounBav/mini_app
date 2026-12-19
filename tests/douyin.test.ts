// Douyin in the Mini App: link detection, preview with creator/description, download flow, errors.
// All network calls are mocked (fetch stub) with responses shaped like dlbot apps/bot/app/api.py.
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import MediaPreview from '@/components/MediaPreview.vue'
import PlatformBadge from '@/components/PlatformBadge.vue'
import { describeError } from '@/lib/errors'
import { checkLink, DEFAULT_PLATFORMS } from '@/lib/url'
import { useDownloadStore } from '@/stores/download'
import type { InfoResponse, Job, MeResponse } from '@/types/api'

const VID = '7298145681699622182'
const SHORT = 'https://v.douyin.com/iRNBho6u/'
const SHARE_TEXT = `7.43 复制打开抖音，看看【杨超越的作品】小小水手 ${SHORT} ABC:/ 08/16`

const ME: MeResponse = {
  user: { id: 42, first_name: 'Dev', username: 'dev' },
  usage_today: 0,
  limit_per_day: null,
  limit_per_minute: 5,
  max_upload_mb: 50,
  platforms: DEFAULT_PLATFORMS,
  terms_url: null,
  qualities: [360, 480, 720, 1080],
  file_ttl_min: 15,
}
const INFO: InfoResponse = {
  url: SHORT,
  platform: 'douyin',
  title: '#夏日 小小水手',
  uploader: '杨超越',
  duration: 19,
  thumbnail: 'https://p3-sign.douyinpic.com/x.jpeg',
  has_video: true,
  qualities: [360, 480, 720, 1080],
  video_id: VID,
  description: '#夏日 小小水手 带你去远航',
}
const job = (over: Partial<Job> = {}): Job => ({
  id: '22222222-2222-4222-8222-222222222222',
  url: SHORT,
  platform: 'douyin',
  format: 'video',
  status: 'queued',
  error_code: null,
  title: INFO.title,
  created_at: new Date().toISOString(),
  delivery: 'device',
  quality: 720,
  progress: null,
  file: null,
  ...over,
})

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
let routes: Record<string, (body: unknown) => Response>
const calls: { key: string; body: unknown }[] = []

beforeEach(() => {
  setActivePinia(createPinia())
  sessionStorage.clear()
  calls.length = 0
  routes = {
    'GET /api/me': () => json(200, ME),
    'GET /api/downloads': () => json(200, { items: [] }),
    'GET /health': () => json(200, { ok: true, status: 'ok' }),
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      const key = `${init.method} ${new URL(input, 'http://x').pathname}`
      const body = init.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ key, body })
      const handler = routes[key]
      if (!handler) throw new TypeError('Failed to fetch')
      return handler(body)
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('Douyin link detection', () => {
  it('finds the link inside Douyin share text', () => {
    expect(checkLink(SHARE_TEXT, DEFAULT_PLATFORMS)).toEqual({
      state: 'ok',
      url: SHORT,
      platform: 'douyin',
    })
    for (const url of [
      `https://www.douyin.com/video/${VID}`,
      `https://www.iesdouyin.com/share/video/${VID}/`,
      `https://www.douyin.com/discover?modal_id=${VID}`,
    ]) {
      expect(checkLink(url, DEFAULT_PLATFORMS)).toMatchObject({ state: 'ok', platform: 'douyin' })
    }
  })

  it('rejects look-alike hosts', () => {
    for (const url of [
      'https://douyin.com.evil.example/video/1',
      'https://evildouyin.com/video/1',
      'https://v.douyin.com.attacker.io/abc/',
    ]) {
      expect(checkLink(url, DEFAULT_PLATFORMS).state).toBe('unsupported')
    }
  })
})

describe('Douyin errors', () => {
  const ctx = { maxMb: 50, format: 'video' as const, quality: 720 as const }

  it('names the platform that blocks the server', () => {
    expect(describeError('E-BLOCKED', { ...ctx, platform: 'douyin' }).message).toBe(
      'Douyin is blocking our server right now. Please try again later.',
    )
    expect(describeError('E-BLOCKED', { ...ctx, platform: 'youtube' }).message).toContain(
      'YouTube is blocking',
    )
    expect(describeError('E-BLOCKED', ctx).message).toContain('The site is blocking')
  })

  it('lists Douyin among supported sites', () => {
    expect(describeError('E-UNSUPPORTED', ctx).message).toContain('Douyin')
  })
})

describe('Douyin download flow', () => {
  it('previews share text, downloads at the picked quality and finishes', async () => {
    routes['POST /api/info'] = () => json(200, INFO)
    routes['POST /api/downloads'] = () =>
      json(200, { id: job().id, status: 'queued', cached: false })
    const store = useDownloadStore()
    await store.boot()

    store.setInput(SHARE_TEXT)
    expect(store.link).toMatchObject({ state: 'ok', platform: 'douyin' })
    await store.submitLink()
    expect(calls.find((c) => c.key === 'POST /api/info')?.body).toEqual({ url: SHORT })
    expect(store.step).toBe('preview')
    expect(store.info?.uploader).toBe('杨超越')
    expect(store.qualities).toEqual([360, 480, 720, 1080])

    store.quality = 1080
    await store.startDownload()
    expect(calls.at(-1)).toMatchObject({
      key: 'POST /api/downloads',
      body: { url: SHORT, format: 'video', quality: 1080, delivery: 'device' },
    })
    expect(store.step).toBe('progress')
    expect(store.job?.platform).toBe('douyin')

    store.applyJob(job({ status: 'downloading', progress: 0.42 }))
    expect(store.job?.progress).toBe(0.42)

    store.applyJob(
      job({
        status: 'done',
        progress: 1,
        file: {
          name: 'clip.mp4',
          size: 1000,
          download_path: '/api/files/tok',
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        },
      }),
    )
    expect(store.step).toBe('done')
  })

  it('shows a Douyin-specific message when Douyin refuses the server', async () => {
    routes['POST /api/info'] = () => json(422, { detail: { code: 'E-BLOCKED' } })
    const store = useDownloadStore()
    await store.boot()
    store.setInput(SHORT)
    await store.submitLink()
    expect(store.step).toBe('error')
    expect(store.errorView?.message).toBe(
      'Douyin is blocking our server right now. Please try again later.',
    )
  })

  it('reports a failed Douyin job with its code', async () => {
    routes['POST /api/info'] = () => json(200, INFO)
    routes['POST /api/downloads'] = () =>
      json(200, { id: job().id, status: 'queued', cached: false })
    const store = useDownloadStore()
    await store.boot()
    store.setInput(SHORT)
    await store.submitLink()
    await store.startDownload()
    store.applyJob(job({ status: 'failed', error_code: 'E-PRIVATE' }))
    expect(store.step).toBe('error')
    expect(store.errorView?.title).toBe('Private video')
  })
})

function mount(component: unknown, props: Record<string, unknown>): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  createApp({ render: () => h(component as never, props) }).mount(el)
  return el
}

describe('Douyin preview card', () => {
  it('shows creator, duration, badge and a description that adds to the title', async () => {
    const el = mount(MediaPreview, { info: INFO, loading: false })
    await nextTick()
    expect(el.textContent).toContain('杨超越')
    expect(el.textContent).toContain('0:19')
    expect(el.textContent).toContain('Douyin')
    expect(el.querySelector('[data-testid="preview-description"]')?.textContent?.trim()).toBe(
      INFO.description,
    )
    expect(el.querySelector('img')?.getAttribute('src')).toBe(INFO.thumbnail)
  })

  it('hides the description when it is missing or repeats the title', async () => {
    for (const description of [null, undefined, INFO.title, '  ']) {
      const el = mount(MediaPreview, { info: { ...INFO, description }, loading: false })
      await nextTick()
      expect(el.querySelector('[data-testid="preview-description"]')).toBeNull()
    }
  })

  it('renders the Douyin badge', async () => {
    const el = mount(PlatformBadge, { platform: 'douyin', variant: 'solid' })
    await nextTick()
    expect(el.textContent?.trim()).toBe('Douyin')
    expect(el.querySelector('svg')).not.toBeNull()
  })
})
