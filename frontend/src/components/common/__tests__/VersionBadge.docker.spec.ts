import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import VersionBadge from '../VersionBadge.vue'
import en from '@/i18n/locales/en/misc'
import type { UpdateResult, UpdateStatus, VersionInfo } from '@/api/admin/system'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('@/api/client', () => ({ apiClient: http }))
vi.mock('@/api/auth', () => ({ getPublicSettings: vi.fn() }))
vi.mock('@/i18n', () => ({ i18n: { global: { t: (key: string) => key } } }))
vi.mock('@/stores', async () => {
  const { useAppStore } = await import('@/stores/app')
  return { useAppStore, useAuthStore: () => ({ isAdmin: true }) }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

const idle: UpdateStatus = { version: '2.0.0', operation: '', in_progress: false, restart_required: false }
const docker: VersionInfo = {
  current_version: '2.0.0', latest_version: '2.1.0', has_update: true,
  build_type: 'release', deployment: 'docker', update_supported: true, cached: false
}
let status: UpdateStatus
let version: VersionInfo
let reload: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.resetAllMocks()
  sessionStorage.clear()
  status = { ...idle }
  version = { ...docker }
  reload = vi.fn()
  vi.stubGlobal('location', { ...window.location, reload })
  http.get.mockImplementation(async (url: string) => {
    if (url.endsWith('/check-updates')) return { data: { ...version } }
    if (url.endsWith('/rollback-versions')) return { data: { versions: [{ version: '0.9.0', published_at: '', html_url: '' }] } }
    if (url.endsWith('/version')) return { data: { ...status } }
    throw new Error(`Unexpected GET ${url}`)
  })
  http.post.mockResolvedValue({ data: { accepted: true, need_restart: false } })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function open(wrapper: VueWrapper) {
  await wrapper.get('button').trigger('click')
  await flushPromises()
}
async function mountBadge() {
  const wrapper = mount(VersionBadge, {
    global: { plugins: [createPinia(), createI18n({ legacy: false, locale: 'en', messages: { en } })] }
  })
  await flushPromises()
  await open(wrapper)
  return wrapper
}
function button(wrapper: VueWrapper, label: string) {
  return wrapper.findAll('button').find(item => item.text() === label)
}
async function click(wrapper: VueWrapper, label: string) {
  await button(wrapper, label)!.trigger('click')
  await flushPromises()
}
function updates() {
  return http.post.mock.calls.filter(call => call[0] === '/admin/system/update')
}

describe('VersionBadge Docker image updates', () => {
  it('triggers one image update, shows the waiting panel and leaves no recovery marker', async () => {
    const update = deferred<{ data: UpdateResult }>()
    http.post.mockReturnValueOnce(update.promise)
    const wrapper = await mountBadge()
    const trigger = button(wrapper, 'Update Image Now')!
    await Promise.all([trigger.trigger('click'), trigger.trigger('click')])
    await flushPromises()
    expect(updates()).toHaveLength(1)
    // The store's read-only panel takes precedence while the request is in flight.
    expect(wrapper.text()).toContain('Updating...')
    expect(wrapper.text()).not.toContain('Update Image Now')
    update.resolve({ data: { message: 'triggered', accepted: true, need_restart: false } })
    await flushPromises()
    expect(wrapper.text()).toContain('Image update triggered')
    expect(wrapper.text()).not.toContain('Update Image Now')
    expect(sessionStorage.getItem('system-update-recovery')).toBeNull()
  })

  it('explains the manual path when the Watchtower bridge is not configured', async () => {
    version.update_supported = false
    const wrapper = await mountBadge()
    expect(button(wrapper, 'Update Image Now')).toBeUndefined()
    expect(wrapper.text()).toContain('Docker deployments let Watchtower pull new images')
    expect(wrapper.text()).toContain('Set WATCHTOWER_HTTP_API_TOKEN')
    expect(http.post).not.toHaveBeenCalled()
  })

  it('shows a definite failure instead of the waiting panel and only reconciles read-only', async () => {
    http.post.mockRejectedValueOnce({
      status: 409, code: 409, reason: 'DOCKER_UPDATE_UNSUPPORTED',
      message: 'docker deployments must update by pulling a new image'
    })
    const wrapper = await mountBadge()
    await click(wrapper, 'Update Image Now')
    expect(wrapper.text()).toContain('Update Failed')
    expect(wrapper.text()).toContain('docker deployments must update by pulling a new image')
    expect(wrapper.text()).not.toContain('Image update triggered')
    await click(wrapper, 'Check status')
    expect(updates()).toHaveLength(1)
    expect(button(wrapper, 'Update Image Now')).toBeDefined()
  })

  it('offers the image command instead of an in-place rollback', async () => {
    version.has_update = false
    const wrapper = await mountBadge()
    await click(wrapper, 'Version Rollback')
    await click(wrapper, 'v0.9.0')
    expect(wrapper.text()).toContain('For Docker, roll back with the image command below')
    expect(wrapper.text()).toContain('image: ghcr.io/ericzhouyihe/sub2api-codex-guard:0.9.0')
    expect(button(wrapper, 'Roll back to v0.9.0')).toBeUndefined()
    expect(http.post).not.toHaveBeenCalled()
  })

  it('treats a lost response as triggered and clears the unknown outcome once the container is recreated', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const health = vi.fn()
    vi.stubGlobal('fetch', health)
    http.post.mockRejectedValueOnce({ status: 0, code: 'ERR_NETWORK', message: 'connection lost' })
    const wrapper = await mountBadge()
    await click(wrapper, 'Update Image Now')
    expect(updates()).toHaveLength(1)
    expect(wrapper.text()).toContain('Image update triggered')
    expect(wrapper.text()).not.toContain('Installation outcome unknown')
    expect(sessionStorage.getItem('system-update-recovery')).toBe('unknown')

    health.mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true })
    await vi.advanceTimersByTimeAsync(3000)
    expect(reload).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3000)
    expect(health).toHaveBeenCalledTimes(2)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem('system-update-recovery')).toBeNull()

    // A reloaded page starts from a clean recovery state.
    const reloaded = await mountBadge()
    expect(reloaded.text()).not.toContain('Installation outcome unknown')
    expect(updates()).toHaveLength(1)
  })

  it('stops waiting and reports an unknown outcome when the container is not recreated', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const health = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', health)
    http.post.mockRejectedValueOnce({ status: 0, code: 'ERR_NETWORK' })
    const wrapper = await mountBadge()
    await click(wrapper, 'Update Image Now')
    // The last health check of the third minute finds the container untouched.
    await vi.advanceTimersByTimeAsync(3 * 60 * 1000 + 3000)
    await flushPromises()
    expect(wrapper.text()).toContain('Installation outcome unknown')
    expect(wrapper.text()).not.toContain('Image update triggered')
    expect(reload).not.toHaveBeenCalled()
    // The watch has stopped: more time passes without further health checks.
    const checks = health.mock.calls.length
    await vi.advanceTimersByTimeAsync(3 * 60 * 1000)
    expect(health.mock.calls).toHaveLength(checks)
    expect(updates()).toHaveLength(1)
  })
})
