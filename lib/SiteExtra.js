import { fetchWithAgent, getResolutions, formatExtract, formatUpdate } from './scraperUtils.js'
import WarpClass from './tools.class.js'
import CBProxy from './cbProxy.class.js'
import StripchatProxy from './stripchatProxy.class.js'
import BCVProxy from './bcvProxy.class.js'

const tool = new WarpClass()

let cfWindow = null
let cfReady = false

async function getCfWindow() {
  if (cfWindow && !cfWindow.isDestroyed() && cfReady) return cfWindow

  if (cfWindow && !cfWindow.isDestroyed()) {
    try {
      await cfWindow.loadURL('https://www.camsoda.com/')
    } catch {}
    await new Promise((r) => setTimeout(r, 3000))
    cfReady = true
    return cfWindow
  }

  // Plain-Node hosts (standalone daemon/CLI) have no BrowserWindow:
  // degrade to null and let callers fall back to impit fetching.
  let BrowserWindowCtor = null
  try {
    const mod = await import('electron')
    BrowserWindowCtor = mod.BrowserWindow || mod.default?.BrowserWindow || null
  } catch {
    /* not running under Electron */
  }
  if (!BrowserWindowCtor) return null

  cfReady = false
  cfWindow = new BrowserWindowCtor({
    show: false,
    width: 1,
    height: 1,
    webPreferences: {
      webSecurity: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  cfWindow.on('closed', () => {
    cfWindow = null
    cfReady = false
  })

  try {
    await cfWindow.loadURL('https://www.camsoda.com/')
  } catch {}
  await new Promise((r) => setTimeout(r, 5000))
  cfReady = true
  return cfWindow
}

/**
 * Base class for all site extensions
 */
export default class SiteExtra {
  constructor(config) {
    this.config = config
  }

  status_types = {
    ONLINE: 'online',
    OFFLINE: 'offline',
    PRIVATE: 'private',
    NOT_EXIST: 'not exist',
    ERROR: 'error'
  }

  getCBProxy() {
    return CBProxy
  }

  getStripchatProxy() {
    return StripchatProxy
  }

  getBCVProxy() {
    return BCVProxy
  }

  async fetch(url, options) {
    if (this.config.use_net) {
      const win = await getCfWindow().catch(() => null)
      if (win && !win.isDestroyed()) {
        return this.#cfFetch(url, options)
      }
      // No Chromium session available (plain Node daemon): impersonate
      // a browser via impit instead.
      return fetchWithAgent(url, { ...(options || {}), impit: true, browser: 'firefox' })
    }
    const opts = { ...(options || {}) }
    if (this.config.use_impit && opts.impit === undefined) {
      opts.impit = true
      if (!opts.browser) opts.browser = this.config.impit_browser || 'firefox'
    }
    return fetchWithAgent(url, opts)
  }

  async #cfFetch(url, options = {}) {
    const win = await getCfWindow()
    if (!win || win.isDestroyed()) throw new Error('CF window not available')

    const init = {
      method: options.method || 'GET',
      headers: options.headers || {}
    }
    if (options.body !== undefined) init.body = options.body
    if (options.redirect) init.redirect = options.redirect

    const res = await win.webContents.session.fetch(url, init)
    const body = await res.text()
    return {
      ok: res.status >= 200 && res.status < 400,
      status: res.status,
      headers: res.headers,
      text: () => Promise.resolve(body),
      json: () => Promise.resolve(JSON.parse(body))
    }
  }

  async getResolutions(url, prefix, getData) {
    if (this.config.use_net) {
      try {
        const res = await this.fetch(url)
        if (!res.ok) return getData ? { resolutions: [], streamdata: '' } : []
        const data = await res.text()
        return getData
          ? {
              resolutions: tool.resolutions({
                active: true,
                data,
                prefixUrl:
                  prefix ||
                  (url.includes('playlist.m3u8')
                    ? url.replace('playlist.m3u8', '')
                    : { directurl: url })
              }),
              streamdata: data
            }
          : tool.resolutions({
              active: true,
              data,
              prefixUrl:
                prefix ||
                (url.includes('playlist.m3u8')
                  ? url.replace('playlist.m3u8', '')
                  : { directurl: url })
            })
      } catch (err) {
        console.error('getResolutions (use_net) error:', err.message)
        return getData ? { resolutions: [], streamdata: '' } : []
      }
    }
    return getResolutions(url, prefix, getData)
  }

  async getCookies(domain) {
    if (!this.config.use_net) return ''
    const win = await getCfWindow()
    if (!win || win.isDestroyed()) return ''
    const filter = domain ? { domain } : {}
    const cookies = await win.webContents.session.cookies.get(filter)
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ')
  }

  async getStreamUrl(url) {
    if (!this.config.use_net) return url
    const win = await getCfWindow()
    if (!win || win.isDestroyed()) return url
    try {
      const content = await win.webContents.session.fetch(url).then((r) => r.text())
      return content
    } catch {
      return url
    }
  }

  createResponse(data) {
    return formatExtract({
      nametag: data.nametag,
      status: data.status,
      url: data.url,
      resolutions: data.resolutions,
      thumb: data.thumb
    })
  }

  createUpdate(data) {
    return formatUpdate({
      status: data.status,
      thumb: data.thumb,
      url: data.url
    })
  }
}
