import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Sites from './tools.class.js'
import SiteExtra from './SiteExtra.js'
import WebDashboard from './webDashboard.js'
import CamsodaProxy from './camsodaProxy.class.js'
import Logger from './logger.class.js'

const tool = new Sites()

export const FolderMain =
  process.env.LIVE_REC_HOME || path.join(os.homedir(), 'Documents', 'live-rec')
const UserExtensionsDir = path.join(FolderMain, 'extensions')
export const CalendarFile = path.join(FolderMain, 'calendar.json')

export const runtime = {
  ListSites: {},
  modelStatus: new Map(),
  camsodaProxy: null,
  webDash: null,
  extensionsLoaded: false,
  retentionStarted: false,
  onRecStatus: null,
  onCalendarNotify: null,
  onShutdownRequest: null
}

const ListSites = runtime.ListSites

// ---------- Extensions ----------
export async function loadExtensions({ useUserExtensions = true, force = false } = {}) {
  if (runtime.extensionsLoaded && !force) return ListSites
  const here = path.dirname(fileURLToPath(import.meta.url))
  const bundled = here.includes(`${path.sep}out${path.sep}main`)
  const sitesDir = bundled
    ? path.join(here, '..', '..', 'extensions')
    : path.join(here, '..', 'extensions')

  for (const key of Object.keys(ListSites)) delete ListSites[key]

  const loadFromDir = async (dir, isUser = false) => {
    if (!existsSync(dir)) return
    const extensionFiles = readdirSync(dir).filter((f) => f.endsWith('Extension.js'))
    for (const file of extensionFiles) {
      try {
        const filePath = path.join(dir, file)
        const mod = await import(pathToFileURL(filePath).href + '?t=' + Date.now())
        const instance = new mod.default(SiteExtra)
        ListSites[instance.config.name] = instance
        if (isUser) Logger.info(`Loaded user extension: ${instance.config.name}`)
      } catch (err) {
        Logger.error(`Error loading extension ${file} from ${dir}: ${err.message}`)
      }
    }
  }

  await loadFromDir(sitesDir)
  if (useUserExtensions) {
    if (!existsSync(UserExtensionsDir)) {
      mkdirSync(UserExtensionsDir, { recursive: true })
    }
    await loadFromDir(UserExtensionsDir, true)
  }
  runtime.extensionsLoaded = true
  return ListSites
}

// ---------- Live status ----------
export function trackModelStatus(provider, nametag, status, extra = {}) {
  if (!nametag || !provider || !status) return
  const key = `${provider}:${nametag}`
  const prev = runtime.modelStatus.get(key) || {}
  runtime.modelStatus.set(key, {
    ...prev,
    provider,
    nametag,
    status,
    thumb: extra.thumb ?? prev.thumb ?? '',
    resolutions: extra.resolutions ?? prev.resolutions ?? [],
    updatedAt: Date.now()
  })
}

export function statusResolutions(urlLike) {
  return (urlLike?.resolutions || []).map((r) => r?.resolution?.height).filter(Boolean)
}

// ---------- Camsoda master derivation ----------
export function toCamsodaMaster(u) {
  try {
    const x = new URL(u)
    x.pathname = x.pathname.replace(/\/tracks-v\d+\/index\.fmp4\.m3u8$/, '/index.m3u8')
    return x.href
  } catch {
    return u
  }
}

export async function camsodaProxiedMasterUrl(streamUrl, selresolution) {
  if (!runtime.camsodaProxy) runtime.camsodaProxy = new CamsodaProxy()
  await runtime.camsodaProxy.start()
  let pu = runtime.camsodaProxy.proxyUrl(toCamsodaMaster(streamUrl))
  if (selresolution)
    pu += `${pu.includes('?') ? '&' : '?'}selres=${parseInt(selresolution, 10) || selresolution}`
  return pu
}

// ---------- Calendar ----------
export function loadCalendar() {
  try {
    if (existsSync(CalendarFile)) {
      return JSON.parse(readFileSync(CalendarFile, 'utf-8'))
    }
  } catch (err) {
    Logger.error('Failed to load calendar.json:', err.message)
  }
  return { onlineEvents: [] }
}

export function saveCalendar(data) {
  try {
    if (!existsSync(FolderMain)) mkdirSync(FolderMain, { recursive: true })
    data.updatedAt = Date.now()
    writeFileSync(CalendarFile, JSON.stringify(data, null, 2))
  } catch (err) {
    Logger.error('Failed to save calendar.json:', err.message)
  }
}

export function calendarClosePoint(ev, fallback) {
  const point = Number.isFinite(ev.lastSeen) ? ev.lastSeen : fallback
  return Math.max(ev.onlineAt || point, Math.min(Date.now(), point))
}

function notifyCalendar(data) {
  try {
    runtime.onCalendarNotify?.(data)
  } catch {}
}

export function closeCalendarEventFor(nametag, provider, timestamp = Date.now()) {
  try {
    const data = loadCalendar()
    const openEvent = (data.onlineEvents || []).find(
      (e) => e.nametag === nametag && e.provider === provider && !e.offlineAt
    )
    if (!openEvent) return
    openEvent.offlineAt = calendarClosePoint(openEvent, timestamp)
    saveCalendar(data)
    notifyCalendar(data)
  } catch (err) {
    Logger.error(`Failed to close calendar event for ${nametag}:`, err.message)
  }
}

export function closeOpenCalendarEvents(timestamp = Date.now()) {
  try {
    const data = loadCalendar()
    const openEvents = (data.onlineEvents || []).filter((e) => !e.offlineAt)
    if (openEvents.length === 0) return
    for (const ev of openEvents) {
      ev.offlineAt = calendarClosePoint(ev, timestamp)
    }
    saveCalendar(data)
    notifyCalendar(data)
    Logger.info(`Closed ${openEvents.length} open calendar event(s)`)
  } catch (err) {
    Logger.error('Failed to close open calendar events:', err.message)
  }
}

export function trackCalendarEvent(nametag, provider, status, timestamp) {
  const data = loadCalendar()

  if (status === 'online') {
    const openEvent = data.onlineEvents.find(
      (e) => e.nametag === nametag && e.provider === provider && !e.offlineAt
    )
    if (openEvent) {
      openEvent.lastSeen = timestamp
    } else {
      data.onlineEvents.push({
        nametag,
        provider,
        onlineAt: timestamp,
        offlineAt: null,
        lastSeen: timestamp
      })
    }
  } else if (status === 'offline' || status === 'private') {
    const openEvent = data.onlineEvents.find(
      (e) => e.nametag === nametag && e.provider === provider && !e.offlineAt
    )
    if (openEvent) {
      openEvent.lastSeen = timestamp
      openEvent.offlineAt = Math.max(openEvent.onlineAt || timestamp, timestamp)
    }
  }

  if (data.onlineEvents.length > 5000) {
    data.onlineEvents = data.onlineEvents.slice(-5000)
  }

  saveCalendar(data)
  notifyCalendar(data)
}

// ---------- Recording control ----------
function webRefererFor(provider) {
  const inst = ListSites[provider]
  return inst?.config?.domain ? `https://${inst.config.domain}/` : ''
}

function pickForRules(resolutions, rules, quality) {
  if (!resolutions?.length) return null
  let list = resolutions
  const cap = rules?.maxHeight > 0 ? rules.maxHeight : 0
  if (cap) {
    const under = list.filter((r) => (r.resolution?.height || 0) <= cap)
    list = under.length ? under : [list[list.length - 1]]
  }
  if (quality === 'lowest') return list[list.length - 1]
  if (quality === 'optimal') return list[Math.floor(list.length / 2)]
  return list[0]
}

export async function startRecordingViaApi(nametag, provider) {
  const instance = ListSites[provider]
  if (!instance) throw new Error(`unknown provider ${provider}`)
  const cfg = tool.loadjson()
  const rules =
    (cfg.reclist || []).find((r) => r.nametag === nametag && r.provider === provider)?.rules || {}
  const info = await instance.getInfo(nametag)
  trackModelStatus(provider, nametag, info.status, { thumb: info.thumb })
  if (info.status !== instance.status_types.ONLINE) throw new Error('model is not online')
  let url = null
  let selres = null
  if (instance.getStreamUrlForRec) {
    const r =
      provider === 'chaturbate'
        ? await instance.getStreamUrlForRec(
            nametag,
            tool.assignProxyToStream(nametag, provider),
            rules.maxHeight || null
          )
        : await instance.getStreamUrlForRec(nametag, rules.maxHeight || null)
    url = r?.url || null
  } else {
    const ex = await instance.extract(nametag, info)
    trackModelStatus(provider, nametag, ex.status, {
      thumb: ex.thumb,
      resolutions: statusResolutions(ex)
    })
    const picked = pickForRules(ex.resolutions, rules, cfg.recquality || 'best')
    url = picked?.url || ex.url || null
    selres = picked?.resolution?.height ?? null
  }
  if (provider === 'camsoda' && url) url = await camsodaProxiedMasterUrl(url, selres)
  if (!url) throw new Error('no stream URL')
  await tool.rec(
    nametag,
    'startRec',
    url,
    'online',
    provider,
    cfg.dateformat || '',
    null,
    selres,
    cfg.ffmpegparams || '',
    webRefererFor(provider),
    true,
    ''
  )
  trackModelStatus(provider, nametag, 'online', { thumb: info.thumb })
  try {
    runtime.onRecStatus?.(nametag, provider)
  } catch {}
}

export async function stopRecordingViaApi(nametag, provider) {
  const cfg = tool.loadjson()
  await tool.rec(
    nametag,
    'stopRec',
    '',
    'online',
    provider,
    cfg.dateformat || '',
    null,
    null,
    cfg.ffmpegparams || '',
    webRefererFor(provider),
    true,
    ''
  )
  try {
    runtime.onRecStatus?.(nametag, provider)
  } catch {}
}

// ---------- Web dashboard ----------
export function applyWebDashboard({ force = false } = {}) {
  const cfg = tool.loadjson()
  if (runtime.webDash) {
    runtime.webDash.stop()
    runtime.webDash = null
  }
  if (!cfg.webenabled && !force) return null
  runtime.webDash = new WebDashboard({
    port: parseInt(cfg.webport, 10) || 8787,
    token: cfg.webtoken || '',
    getState: () =>
      tool.getAllRecordings().map((r) => {
        const st = runtime.modelStatus.get(`${r.provider}:${r.nametag}`) || {}
        return {
          ...r,
          status: st.status || 'unknown',
          thumb: st.thumb || '',
          resolutions: st.resolutions || [],
          domain: ListSites[r.provider]?.config?.domain || ''
        }
      }),
    getStats: () => {
      const recs = tool.getAllRecordings()
      const statuses = recs.map(
        (r) => runtime.modelStatus.get(`${r.provider}:${r.nametag}`)?.status || 'unknown'
      )
      return {
        models: recs.length,
        online: statuses.filter((s) => s === 'online').length,
        recording: recs.filter((r) => r.recording).length,
        paused: recs.filter((r) => r.paused).length,
        private: statuses.filter((s) => s === 'private').length,
        offline: statuses.filter((s) => s === 'offline').length,
        notExist: statuses.filter((s) => s === 'not exist').length,
        totalSizeBytes: tool.getTotalRecordingSize(),
        uptimeSec: Math.floor(process.uptime()),
        updatedAt: Date.now()
      }
    },
    onStart: (nametag, provider) => startRecordingViaApi(nametag, provider),
    onStop: (nametag, provider) => stopRecordingViaApi(nametag, provider),
    onAdd: async (nametag, provider) => {
      const instance = ListSites[provider]
      if (!instance) throw new Error(`unknown provider ${provider}`)
      const cfgNow = tool.loadjson()
      const list = cfgNow.reclist || []
      if (!list.some((r) => r.nametag === nametag && r.provider === provider)) {
        tool.modifyjson({
          raw: {
            name: 'reclist',
            value: { nametag, provider, group: '', favorite: false, tags: [] }
          }
        })
      }
      await tool.recInit({ nametag, provider, dateformat: cfgNow.dateformat || '' })
      try {
        const info = await instance.getInfo(nametag)
        trackModelStatus(provider, nametag, info.status, { thumb: info.thumb })
      } catch {}
    },
    onRemove: async (nametag, provider) => {
      runtime.modelStatus.delete(`${provider}:${nametag}`)
      await tool.removeRec(nametag, provider)
      closeCalendarEventFor(nametag, provider, Date.now())
    },
    onShutdown: async () => {
      await runtime.onShutdownRequest?.()
    }
  })
  runtime.webDash
    .start()
    .catch((err) => Logger.error('Web dashboard failed to start:', err.message))
  return runtime.webDash
}

// ---------- Retention timers ----------
export function startRetentionTimers() {
  if (runtime.retentionStarted) return
  runtime.retentionStarted = true
  setTimeout(() => {
    tool.cleanupOldRecordings().catch(() => {})
  }, 15000)
  const timer = setInterval(
    () => {
      tool.cleanupOldRecordings().catch(() => {})
    },
    6 * 3600 * 1000
  )
  timer.unref?.()
}
