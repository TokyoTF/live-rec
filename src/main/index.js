import {
  app,
  shell,
  BrowserWindow,
  ipcMain,
  dialog,
  Tray,
  session,
  Notification,
  screen,
  protocol,
  net
} from 'electron'
import { fetch } from 'undici'
import { Parser as M3U8Parser } from 'm3u8-parser'
globalThis.m3u8Parser = M3U8Parser
import electronUpdater from 'electron-updater'
import { join, resolve, dirname } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import WarpClass from '../../lib/tools.class.js'
import {
  existsSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync
} from 'node:fs'
import { pathToFileURL } from 'url'
import SiteExtra from '../../lib/SiteExtra.js'
import {
  runtime,
  loadExtensions as coreLoadExtensions,
  trackModelStatus,
  statusResolutions,
  camsodaProxiedMasterUrl,
  applyWebDashboard as coreApplyWebDashboard,
  startRetentionTimers,
  loadCalendar,
  saveCalendar,
  closeCalendarEventFor,
  closeOpenCalendarEvents,
  trackCalendarEvent,
  CalendarFile
} from '../../lib/core.js'
import Logger from '../../lib/logger.class.js'

const FolderMain =
  process.env.LIVE_REC_HOME || resolve(process.env.USERPROFILE, 'Documents', 'live-rec')

// Release the socket when a response body is not going to be read,
// otherwise the connection stays open and leaks.
async function drainBody(res) {
  try {
    if (res?.body && !res.body.locked) await res.body.cancel()
  } catch {
    /* ignore */
  }
}
const UserExtensionsDir = join(FolderMain, 'extensions')
const tool = new WarpClass()
WarpClass.setWindowProvider(() => BrowserWindow.getAllWindows()[0] || null)

// Frontend: Electron GUI. The Web Dashboard (optional, from Settings)
// shares the same backend core (lib/core.js).

// (modelStatus / trackModelStatus / camsodaProxiedMasterUrl live in lib/core.js)

WarpClass.setErrorCallback((err) => {
  if (mainWindow) mainWindow.webContents.send('rec:error', err)
})

const autoUpdater = electronUpdater.autoUpdater
const url = require('node:url')

const LogFile = join(FolderMain, 'log.txt')

// Bundled extensions directory (used by the extension update handlers;
// loading itself lives in lib/core.js).
const sitesDir = join(
  dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')),
  '..',
  '..',
  'extensions'
)

const ListSites = runtime.ListSites

tool.loadProxyPool()

const loadExtensions = async () => {
  const config = tool.loadjson()
  const useUserExtensions = !is.dev || config.devmode
  await coreLoadExtensions({ useUserExtensions, force: true })
}

const setupRequestRules = () => {
  const patternsToSite = []
  Object.values(ListSites).forEach((instance) => {
    if (instance.config.patterns && instance.config.referer === true) {
      instance.config.patterns.forEach((p) => {
        patternsToSite.push({
          pattern: p,
          regex: new RegExp(
            p
              .split('*')
              .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
              .join('.*')
          ),
          site: instance
        })
      })
    }
  })

  const allUrls = patternsToSite.map((p) => p.pattern)
  if (allUrls.length === 0) return

  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: allUrls }, (details, callback) => {
    const config = tool.loadjson()
    const ua =
      config.useragent ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) Gecko/20100101 Firefox/147.0'

    if (details && details.requestHeaders) {
      //details.requestHeaders['Access-Control-Allow-Origin'] = '*'
      //details.requestHeaders['Origin'] = ''
      //details.requestHeaders['User-Agent'] = ua

      const matchedRule = patternsToSite.find((p) => p.regex.test(details.url))
      if (matchedRule) {
        details.requestHeaders['Referer'] = `https://${matchedRule.site.config.domain}/`
        details.requestHeaders['Origin'] = `https://${matchedRule.site.config.domain}`
      }

      callback({ requestHeaders: details.requestHeaders })
    } else {
      callback({ cancel: false })
    }
  })
}

let tray = null
let trayWindow = null
let mainWindow = null

function createTrayWindow() {
  trayWindow = new BrowserWindow({
    width: 210,
    height: 250,
    show: false,
    frame: false,
    fullscreenable: false,
    resizable: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      sandbox: false
    }
  })

  trayWindow.on('blur', () => {
    if (!trayWindow.webContents.isDevToolsOpened()) {
      trayWindow.hide()
    }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    trayWindow.loadURL(process.env['ELECTRON_RENDERER_URL'] + '#tray')
  } else {
    trayWindow.loadFile(join(__dirname, '../renderer/index.html'), { hash: 'tray' })
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1000,
    height: 670,
    show: false,
    autoHideMenuBar: true,
    frame: false,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      sandbox: false
    }
  })

  protocol.handle('liverec', (request) => {
    if (request.url.includes('.jpg')) {
      const filePath = request.url.slice('liverec://'.length).split('/')[6]
      return net.fetch(url.pathToFileURL(join(FolderMain, 'temp', filePath)).toString())
    } else {
      Logger.error('One or more thumbnails failed to load')
      return
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.on('minimize', () => {
    mainWindow.webContents.send('window:minimized')
  })

  mainWindow.on('close', (event) => {
    if (!app.isQuitting) {
      const config = tool.loadjson()
      if (config.minimizetotray) {
        event.preventDefault()
        mainWindow.hide()
        mainWindow.webContents.send('window:minimized')
        if (Notification.isSupported()) {
          new Notification({
            title: 'Live Rec',
            body: 'App is in background and in tray',
            icon: icon
          }).show()
        }
      } else {
        app.quit()
      }
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  if (!existsSync(FolderMain)) {
    mkdirSync(FolderMain, { recursive: true })
  }

  const tempFolder = join(FolderMain, 'temp')
  if (!existsSync(tempFolder)) {
    mkdirSync(tempFolder, { recursive: true })
  }

  if (!existsSync(LogFile)) {
    writeFileSync(LogFile, '')
  }

  if (!existsSync(FolderMain + '/config.json')) {
    const data = {
      savefolder: '',
      ffmpegselect: '',
      mkvmergepath: '',
      mkvmergenable: true,
      naspath: '',
      autorec: false,
      autocreatefolder: false,
      autocreatefolderby: 'nametag',
      orderby: 'status',
      dateformat: 'model-site-dd-MM-yyyy_hh-mm-ss',
      updatetime: 25,
      reclist: [],
      extbranch: 'main',
      maxproxytry: 3,
      concatonresume: true
    }
    writeFileSync(FolderMain + '/config.json', JSON.stringify(data, null, ' '))
  }

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  if (!existsSync(UserExtensionsDir)) {
    mkdirSync(UserExtensionsDir, { recursive: true })
  }
}

app.commandLine.appendSwitch('log-level', '3')

app.whenReady().then(async () => {
  await loadExtensions()
  setupRequestRules()
  electronApp.setAppUserModelId('com.electron')

  tray = new Tray(icon)
  tray.setToolTip('Live Rec')

  createTrayWindow()

  // Toggle main window on left click
  tray.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.hide()
        mainWindow.webContents.send('window:minimized')
      } else {
        mainWindow.show()
      }
    } else {
      createWindow()
    }
  })

  // Show custom context menu on right click
  tray.on('right-click', () => {
    if (trayWindow && trayWindow.isVisible()) return
    const trayBounds = tray.getBounds()
    const { width: menuWidth, height: menuHeight } = trayWindow.getBounds()

    // Get the display where the tray icon lives
    const display = screen.getDisplayNearestPoint({ x: trayBounds.x, y: trayBounds.y })
    const workArea = display.workArea

    // Center the menu horizontally over the tray icon
    let xPos = Math.round(trayBounds.x + trayBounds.width / 2 - menuWidth / 2)
    // Position above the tray icon (taskbar at bottom) or below (taskbar at top)
    let yPos
    if (trayBounds.y > workArea.y + workArea.height / 2) {
      // Tray is in the bottom half → show menu above
      yPos = Math.round(trayBounds.y - menuHeight - 4)
    } else {
      // Tray is in the top half → show menu below
      yPos = Math.round(trayBounds.y + trayBounds.height + 4)
    }

    // Clamp to work area so the menu never goes off-screen
    xPos = Math.max(workArea.x, Math.min(xPos, workArea.x + workArea.width - menuWidth))
    yPos = Math.max(workArea.y, Math.min(yPos, workArea.y + workArea.height - menuHeight))

    trayWindow.setPosition(xPos, yPos, false)
    trayWindow.show()
    trayWindow.focus()
  })

  let dateformat = ''
  let ffmpegparams = ''

  // ---- Web dashboard (optional, settings) ----
  // Push current recording state to the desktop UI immediately after a
  // web-initiated start/stop (otherwise it only appears at the next poll).
  const broadcastRecStatus = (nametag, provider) => {
    try {
      const rec = tool.getRecording(nametag, provider)
      if (!rec || !mainWindow || mainWindow.isDestroyed()) return
      mainWindow.webContents.send('rec:live:status', {
        nametag,
        provider,
        status: rec.statusRec || false,
        paused: rec.paused || false,
        realtime: rec.realtime || false,
        codec: rec.codec || null,
        stats: rec.stats || null,
        timeRec: rec.timeRec || 0,
        outputPath: rec.outputPath || null,
        url: rec.url || null,
        selresolution: rec.selresolution || null,
        provider_: provider,
        files: rec.files || [],
        fileSize: rec.fileSize || 0,
        startTime: rec.startTime || null,
        retryCount: null,
        retryMax: null
      })
    } catch {}
  }

  runtime.onRecStatus = broadcastRecStatus
  runtime.onCalendarNotify = (data) => {
    const w = BrowserWindow.getAllWindows()[0]
    if (w && !w.isDestroyed()) w.webContents.send('calendar:load', data)
  }
  runtime.onShutdownRequest = async () => {
    Logger.info('Shutdown requested via web dashboard')
    app.isQuitting = true
    closeOpenCalendarEvents()
    setTimeout(() => app.quit(), 50)
  }
  const applyWebDashboard = () => coreApplyWebDashboard()
  applyWebDashboard()
  ipcMain.on('web:reload', () => applyWebDashboard())
  ipcMain.on('open:external', (_event, url) => {
    if (url && typeof url === 'string') shell.openExternal(url).catch(() => {})
  })

  startRetentionTimers()

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  app.on('before-quit', () => {
    app.isQuitting = true
    closeOpenCalendarEvents()
  })

  ipcMain.on('rec:add', async (event, args) => {
    try {
      Logger.success(`Add Model ${args.name} - ${args.provider}`)
      const instance = ListSites[args.provider]
      let info
      try {
        info = await instance.getInfo(args.name)
      } catch (infoErr) {
        Logger.warn(`rec:add getInfo failed for ${args.name}, retrying in 2s:`, infoErr.message)
        await new Promise((r) => setTimeout(r, 2000))
        info = await instance.getInfo(args.name)
      }

      let url
      if (
        info.status !== instance.status_types.OFFLINE &&
        info.status !== instance.status_types.NOT_EXIST
      ) {
        url = await instance.extract(args.name, info)
        url.force_type = instance.config.force_type
      } else {
        url = instance.extension.createResponse({
          nametag: args.name,
          status: info.status,
          thumb: info.thumb,
          force_type: instance.config.force_type
        })
      }

      trackModelStatus(args.provider, args.name, url.status, {
        thumb: url.thumb,
        resolutions: statusResolutions(url)
      })

      if (url.status == 'online' || url.status == 'offline' || url.status == 'private') {
        await tool.recInit({ nametag: args.name, provider: args.provider, dateformat })
        setTimeout(() => {
          const recStatus = tool.getRecording(args.name, args.provider)
          if (recStatus) {
            url.statusRec = recStatus.statusRec
            url.paused = recStatus.paused
            url.timeRec = recStatus.statusRec ? recStatus.timeRec : 0
            url.realtime = recStatus.realtime
            url.codec = recStatus.codec
            url.stats = recStatus.stats
            url.force_type = instance.config.force_type
          }
          event.reply('rec:add', { data: url, provider: args.provider })
        }, 500)
      } else {
        event.reply('rec:add', { data: url, provider: args.provider })
      }
    } catch (err) {
      Logger.error(`rec:add error (${args.name}):`, err.message)
      event.reply('rec:add', {
        data: {
          nametag: args.name,
          status: 'offline',
          url: '',
          resolutions: [],
          thumb: '',
          statusRec: false,
          timeRec: 0
        },
        provider: args.provider
      })
    }
  })

  ipcMain.on('rec:recovery', async (event, args) => {
    try {
      Logger.info(`Recovery Model ${args.name} - ${args.provider}`)

      const instance = ListSites[args.provider]
      const info = await instance.getInfo(args.name)
      const referer = instance && instance.config.domain ? `https://${instance.config.domain}/` : ''

      let url
      if (
        info.status !== instance.status_types.OFFLINE &&
        info.status !== instance.status_types.NOT_EXIST &&
        info.status !== instance.status_types.PRIVATE
      ) {
        url = await instance.extract(args.name, info)
        url.force_type = instance.config.force_type
      } else {
        url = instance.extension.createResponse({
          nametag: args.name,
          status: info.status,
          thumb: info.thumb,
          force_type: instance.config.force_type
        })
      }

      Logger.info(`Recovery URL: instance - ${info.status}/${url.status}/${url.nametag}`)
      trackModelStatus(args.provider, args.name, url.status, {
        thumb: url.thumb,
        resolutions: statusResolutions(url)
      })

      if (url.status == 'online' || url.status == 'offline' || url.status == 'private') {
        const existingRec = tool.getRecording(args.name, args.provider)
        if (existingRec && existingRec.startTime && url.status === 'online') {
          let streamUrl = url.resolutions?.length > 0 ? url.resolutions[0].url : null
          if (args.provider === 'stripchat' && instance.getStreamUrlForRec) {
            const proxyRes = await instance.getStreamUrlForRec(args.name, null)
            if (proxyRes?.url) streamUrl = proxyRes.url
          }
          if (args.provider === 'bongacams' && instance.getStreamUrlForRec) {
            const proxyRes = await instance.getStreamUrlForRec(args.name, existingRec.selresolution)
            if (proxyRes?.url) streamUrl = proxyRes.url
          }
          if (args.provider === 'camsoda' && streamUrl) {
            streamUrl = await camsodaProxiedMasterUrl(streamUrl, existingRec.selresolution)
          }
          if (streamUrl) {
            Logger.info(`Recovery: starting recording for ${args.name} with fresh URL`)
            await tool.rec(
              args.name,
              'startRec',
              streamUrl,
              'online',
              args.provider,
              dateformat,
              null,
              null,
              ffmpegparams,
              referer,
              true,
              ''
            )
          }
          const recStatus = tool.getRecording(args.name, args.provider)
          url.statusRec = recStatus?.statusRec || false
          url.paused = recStatus?.paused || false
          url.timeRec = recStatus?.statusRec ? recStatus.timeRec : 0
          url.realtime = recStatus?.realtime || false
          url.codec = recStatus?.codec || null
          url.stats = recStatus?.stats || null
          url.force_type = instance.config.force_type
          event.reply('rec:recovery', { data: url, provider: args.provider })
        } else {
          await tool.recInit({ nametag: args.name, provider: args.provider, dateformat, referer })
          setTimeout(() => {
            const recStatus = tool.getRecording(args.name, args.provider)
            if (recStatus) {
              url.statusRec = recStatus.statusRec
              url.paused = recStatus.paused
              url.timeRec = recStatus.statusRec ? recStatus.timeRec : 0
              url.realtime = recStatus.realtime
              url.codec = recStatus.codec
              url.stats = recStatus.stats
              url.force_type = instance.config.force_type
            }
            event.reply('rec:recovery', { data: url, provider: args.provider })
          }, 500)
        }
      } else {
        event.reply('rec:recovery', { data: url, provider: args.provider })
      }
    } catch (err) {
      Logger.error(`rec:recovery error (${args.name}):`, err.message)
      event.reply('rec:recovery', {
        data: {
          nametag: args.name,
          status: 'offline',
          url: '',
          resolutions: [],
          thumb: '',
          statusRec: false,
          timeRec: 0
        },
        provider: args.provider
      })
    }
  })

  ipcMain.on('rec:live:remove', async (event, args) => {
    Logger.remove(`Remove Model ${args.nametag}`)
    runtime.modelStatus.delete(`${args.provider}:${args.nametag}`)
    tool.removeRec(args.nametag, args.provider)
    closeCalendarEventFor(args.nametag, args.provider, Date.now())
  })

  ipcMain.handle('res:fresh-url', async (_event, args) => {
    try {
      const instance = ListSites[args.provider]
      if (!instance) return null
      const info = await instance.getInfo(args.nametag)
      if (
        info.status === instance.status_types.OFFLINE ||
        info.status === instance.status_types.NOT_EXIST
      ) {
        return null
      }
      const data = await instance.extract(args.nametag, info)
      return data?.url || null
    } catch (err) {
      Logger.warn(`res:fresh-url error (${args.nametag}):`, err.message)
      return null
    }
  })

  ipcMain.on('res:status', async (event, args) => {
    try {
      const instance = ListSites[args.provider]
      const referer = instance && instance.config.domain ? `https://${instance.config.domain}/` : ''
      const statusData = await ListSites[args.provider].update(args.nametag)
      trackModelStatus(args.provider, args.nametag, statusData.status, { thumb: statusData.thumb })

      const rec = await tool.rec(
        args.nametag,
        'checkRec',
        statusData.url ? statusData.url : '',
        statusData.status,
        args.provider,
        dateformat,
        null,
        null,
        ffmpegparams,
        referer
      )

      if (rec) {
        const recFileSize = tool.getRecording(args.nametag, args.provider)?.fileSize || 0
        event.reply('rec:live:status', {
          nametag: args.nametag,
          provider: args.provider,
          status: rec.recording || rec.paused || false,
          paused: rec.paused || false,
          realtime: rec.realtime || false,
          codec: rec.codec || null,
          stats: rec.stats || null,
          timeRec: tool.getRecTime(rec),
          outputPath: rec.outputPath || null,
          url: rec.url || null,
          selresolution: rec.selresolution || null,
          provider_: rec.provider || args.provider,
          files: rec.files || [],
          fileSize: recFileSize,
          startTime: rec.startTime || null
        })
      }

      event.reply('res:status', {
        nametag: args.nametag,
        provider: args.provider,
        data: statusData
      })
    } catch (err) {
      Logger.error(`res:status error (${args.nametag}):`, err.message)
      // Transient network failure: tell the renderer it was an error, NOT that
      // the model went offline, so the UI/calendar don't flip to offline.
      event.reply('res:status', {
        nametag: args.nametag,
        provider: args.provider,
        data: { error: true, message: err.message }
      })
    }
  })

  ipcMain.on('rec:live:status', async (event, args) => {
    try {
      let url = args.url
      let referer = ''
      if (args.type === 'startRec') {
        const instance = ListSites[args.provider]
        if (instance && instance.config.get_url_new) {
          if (args.provider === 'chaturbate' && instance.getStreamUrlForRec) {
            const proxy = tool.assignProxyToStream(args.nametag, args.provider)
            const result = await instance.getStreamUrlForRec(
              args.nametag,
              proxy,
              args.selresolution
            )
            if (result.url) url = result.url
          } else if (args.provider === 'chaturbate' && instance.getStreamUrl) {
            const proxy = tool.assignProxyToStream(args.nametag, args.provider)
            const freshUrl = await instance.getStreamUrl(args.nametag, proxy, args.selresolution)
            if (freshUrl) url = freshUrl
          } else if (args.provider === 'stripchat' && instance.getStreamUrl) {
            const freshUrl = await instance.getStreamUrl(args.nametag, args.selresolution)
            if (freshUrl) url = freshUrl
          } else if (args.provider === 'bongacams' && instance.getStreamUrlForRec) {
            const result = await instance.getStreamUrlForRec(args.nametag, args.selresolution)
            if (result?.url) url = result.url
          } else {
            if (!url) {
              const fresh = await instance.extract(args.nametag)
              url = fresh.url
            }
          }
        }
        if (args.provider === 'camsoda' && url) {
          url = await camsodaProxiedMasterUrl(url, args.selresolution)
          Logger.info('camsoda proxied url', url)
        }
        // Get referer and cookies from site config
        if (instance && instance.config.domain) {
          referer = `https://${instance.config.domain}/`
        }
      }
      Logger.info('url', url)
      Logger.info('url2', args.url)

      const fileSizeBeforeStop =
        args.type === 'stopRec' ? tool.getRecording(args.nametag, args.provider)?.fileSize || 0 : 0

      const rec = await tool.rec(
        args.nametag,
        args.type,
        url ? url : '',
        args.status,
        args.provider,
        dateformat,
        args.resolution,
        args.selresolution,
        ffmpegparams,
        referer,
        true,
        args.cookies
      )
      const recFileSize =
        args.type === 'stopRec'
          ? fileSizeBeforeStop
          : rec
            ? tool.getRecording(args.nametag, args.provider)?.fileSize || 0
            : 0
      event.reply('rec:live:status', {
        nametag: args.nametag,
        provider: args.provider,
        status: rec?.recording || rec?.paused || false,
        paused: rec?.paused || false,
        realtime: rec?.realtime || false,
        codec: rec?.codec || null,
        stats: rec?.stats || null,
        timeRec: rec ? tool.getRecTime(rec) : 0,
        outputPath: rec?.outputPath || null,
        url: rec?.url || null,
        selresolution: rec?.selresolution || null,
        provider_: rec?.provider || args.provider,
        files: rec?.files || [],
        fileSize: recFileSize,
        totalSize: tool.getTotalRecordingSize(),
        startTime: rec?.startTime || null
      })
    } catch (err) {
      Logger.error(`rec:live:status error (${args.nametag}):`, err.message)
      event.reply('rec:live:status', {
        nametag: args.nametag,
        provider: args.provider,
        status: false,
        paused: false,
        realtime: false,
        codec: null,
        stats: null,
        timeRec: 0
      })
    }
  })

  ipcMain.on('rec:auto', (event) => {
    event.reply('rec:auto')
  })

  const calendarMtime = existsSync(CalendarFile) ? statSync(CalendarFile).mtimeMs : 0
  const startupCal = loadCalendar()
  const startupOpenEvents = (startupCal.onlineEvents || []).filter((e) => !e.offlineAt)
  if (startupOpenEvents.length > 0) {
    // Use the last write time as the best estimate of when the app stopped,
    // falling back to now when the file has no usable timestamp.
    closeOpenCalendarEvents(calendarMtime || Date.now())
  }

  ipcMain.on('calendar:load', (event) => {
    event.reply('calendar:load', loadCalendar())
  })

  ipcMain.on('calendar:clear', () => {
    saveCalendar({ onlineEvents: [] })
    runtime.onCalendarNotify?.({ onlineEvents: [] })
    Logger.info('Calendar cleared')
  })

  ipcMain.on('calendar:track', (event, args) => {
    trackCalendarEvent(args.nametag, args.provider, args.status, args.timestamp)
  })

  ipcMain.on('log:open', () => {
    if (existsSync(LogFile)) {
      shell.openPath(LogFile)
    }
  })

  ipcMain.on('window:minimize', () => {
    const window = BrowserWindow.getFocusedWindow()
    if (window) window.minimize()
  })

  ipcMain.on('window:maximize', () => {
    const window = BrowserWindow.getFocusedWindow()
    if (window) {
      if (window.isMaximized()) window.unmaximize()
      else window.maximize()
    }
  })

  ipcMain.on('window:close', () => {
    const window = BrowserWindow.getFocusedWindow()
    if (window) window.close()
  })

  ipcMain.on('window:reload', (event) => {
    event.sender.reload()
  })

  ipcMain.on('Load:config', (event) => {
    const load = tool.loadjson()
    dateformat = load.dateformat
    ffmpegparams = load.ffmpegparams || ''
    load.providers = Object.values(ListSites).map((ext) => ext.config)
    load.isDev = is.dev
    event.reply('Load:config', load)
  })

  ipcMain.on('Modify:config', (event, args) => {
    if (args.name == 'dateformat') dateformat = args.value
    if (args.name == 'ffmpegparams') ffmpegparams = args.value

    if (args.name == 'raw') {
      args.value.map((n) => {
        tool.modifyjson({ raw: { name: n.name, value: n.value } })
      })
      const config = tool.loadjson()
      event.reply('Modify:config', config)
    } else {
      tool.modifyjson({ raw: { name: args.name, value: args.value } })
      if (
        args.name === 'reclist' ||
        args.name === 'reclistremove' ||
        args.name === 'reclistupdate'
      ) {
        const config = tool.loadjson()
        event.reply('Modify:config', config)
      }
    }
  })

  ipcMain.on('tray:show-app', () => {
    if (mainWindow) {
      mainWindow.show()
      mainWindow.focus()
      if (trayWindow) trayWindow.hide()
    } else {
      createWindow()
    }
  })

  ipcMain.on('tray:quit-app', () => {
    app.isQuitting = true
    app.quit()
  })

  // Bridge stats from main window to tray window
  ipcMain.on('tray:get-stats', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('tray:get-stats')
    }
  })

  ipcMain.on('tray:stats-reply', (_event, data) => {
    if (trayWindow && !trayWindow.isDestroyed()) {
      trayWindow.webContents.send('tray:stats-reply', data)
    }
  })

  ipcMain.on('Select:Folder', (event, args) => {
    let localselffmpeg = ''
    let localselmkvmerge = ''
    let localsavefolder = ''
    let localselproxylist = ''
    try {
      const typeOpen = dialog.showOpenDialogSync({
        properties: [
          args.type == 'file' || args.type == 'proxylist' || args.type == 'mkvmerge'
            ? 'openFile'
            : args.type == 'folder'
              ? 'openDirectory'
              : 'openFile'
        ],
        filters: [
          args.type == 'proxylist'
            ? { name: 'Text Files', extensions: ['txt'] }
            : { name: 'Executable', extensions: ['exe'] }
        ]
      })
      if (typeOpen) {
        const selectedPath = typeOpen[0].replace(/\\/g, '/')
        if (args.type == 'file') {
          localselffmpeg = selectedPath
          tool.modifyjson({ raw: { name: 'ffmpegselect', value: selectedPath } })
        } else if (args.type == 'mkvmerge') {
          localselmkvmerge = selectedPath
          tool.modifyjson({ raw: { name: 'mkvmergepath', value: selectedPath } })
        } else if (args.type == 'folder') {
          localsavefolder = selectedPath
          tool.modifyjson({ raw: { name: 'savefolder', value: selectedPath } })
        } else if (args.type == 'proxylist') {
          localselproxylist = selectedPath
          tool.modifyjson({ raw: { name: 'proxylist', value: selectedPath } })
        }
        event.reply('Select:Folder', {
          ffmpeg: localselffmpeg,
          mkvmerge: localselmkvmerge,
          svfolder: localsavefolder,
          proxylist: localselproxylist
        })
      } else {
        console.log('select canceled')
      }
    } catch (error) {
      console.log(error)
    }
  })

  ipcMain.on('Folder:open', (event, args) => {
    if (args.path) shell.openPath(args.path)
  })

  ipcMain.handle('download:thumbnail', async (event, { url, filename }) => {
    if (!url) return null
    try {
      const response = await fetch(url)
      if (!response.ok) {
        await drainBody(response)
        return null
      }
      const buffer = await response.arrayBuffer()
      const filepath = join(FolderMain, 'temp', `${filename}.jpg`)
      writeFileSync(filepath, Buffer.from(buffer))
      return filepath
    } catch (e) {
      Logger.error('download:thumbnail error:', e.message)
      return null
    }
  })

  ipcMain.handle('thumbnails:clear', async () => {
    try {
      const tempDir = join(FolderMain, 'temp')
      if (existsSync(tempDir)) {
        const files = readdirSync(tempDir).filter((f) => f.endsWith('.jpg'))
        files.forEach((f) => unlinkSync(join(tempDir, f)))
      }
      return true
    } catch (e) {
      Logger.error('thumbnails:clear error:', e.message)
      return false
    }
  })

  ipcMain.on('Config:export', (event) => {
    try {
      const config = tool.loadjson()
      const calPath = join(FolderMain, 'calendar.json')
      let calendar = null
      try {
        if (existsSync(calPath)) calendar = JSON.parse(readFileSync(calPath, 'utf8'))
      } catch {}
      const bundle = {
        app: 'live-rec',
        format: 1,
        exportedAt: new Date().toISOString(),
        config,
        calendar
      }
      const dest = dialog.showSaveDialogSync({
        title: 'Export Backup',
        defaultPath: resolve('live-rec-backup.json'),
        filters: [{ name: 'JSON', extensions: ['json'] }]
      })
      if (dest) writeFileSync(dest, JSON.stringify(bundle, null, 2))
    } catch (e) {
      console.error(e)
    }
  })

  ipcMain.on('Config:import', (event) => {
    try {
      const src = dialog.showOpenDialogSync({
        title: 'Import Backup',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }]
      })
      if (src && src.length) {
        const parsed = JSON.parse(readFileSync(src[0], 'utf8'))
        const isBundle = parsed && parsed.app === 'live-rec' && parsed.config
        const config = isBundle ? parsed.config : parsed
        writeFileSync(join(FolderMain, 'config.json'), JSON.stringify(config, null, 2))
        if (isBundle && parsed.calendar) {
          writeFileSync(join(FolderMain, 'calendar.json'), JSON.stringify(parsed.calendar, null, 2))
        }
        dateformat = config.dateformat || ''
        ffmpegparams = config.ffmpegparams || ''
        applyWebDashboard()
        event.reply('Load:config', config)
      }
    } catch (e) {
      console.error(e)
    }
  })

  ipcMain.handle('jellyfin:test', async (_event, args) => {
    const cfg = tool.loadjson()
    const base = String(args?.url || cfg.jellyfinurl || '').replace(/\/+$/, '')
    const key = args?.apiKey || cfg.jellyfinapikey || ''
    if (!base) return { ok: false, error: 'Missing Jellyfin URL' }
    try {
      const res = await fetch(`${base}/System/Info/Public`, { signal: AbortSignal.timeout(10000) })
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
      const info = await res.json().catch(() => ({}))
      if (key) {
        const auth = await fetch(`${base}/System/Info`, {
          headers: { 'X-Emby-Token': key, 'X-MediaBrowser-Token': key },
          signal: AbortSignal.timeout(10000)
        })
        if (!auth.ok)
          return { ok: false, error: `Auth check failed (HTTP ${auth.status}) — check API key` }
      }
      return { ok: true, version: info.Version || '', serverName: info.ServerName || '' }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.on('Models:importFile', (event) => {
    try {
      const src = dialog.showOpenDialogSync({
        title: 'Import Models List',
        properties: ['openFile'],
        filters: [{ name: 'Text file', extensions: ['txt'] }]
      })
      if (src && src.length) {
        const text = readFileSync(src[0], 'utf8')
        const lines = text
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'))
        event.reply('Models:imported', lines)
      }
    } catch (e) {
      console.error(e)
    }
  })

  // Auto Updater
  autoUpdater.autoDownload = false

  ipcMain.on('updater:check', () => {
    autoUpdater.checkForUpdates().catch((err) => {
      const window = BrowserWindow.getFocusedWindow()
      if (window)
        window.webContents.send('updater:error', err.message || 'Error checking for updates')
    })
  })

  ipcMain.on('updater:download', () => {
    autoUpdater.downloadUpdate()
  })

  ipcMain.on('updater:install', () => {
    autoUpdater.quitAndInstall()
  })

  autoUpdater.on('update-available', (info) => {
    if (mainWindow) mainWindow.webContents.send('updater:available', info)
  })

  autoUpdater.on('update-not-available', (info) => {
    if (mainWindow) mainWindow.webContents.send('updater:not-available', info)
  })

  autoUpdater.on('error', (err) => {
    if (mainWindow) mainWindow.webContents.send('updater:error', err.message)
  })

  autoUpdater.on('download-progress', (progressObj) => {
    if (mainWindow) mainWindow.webContents.send('updater:progress', progressObj)
  })

  autoUpdater.on('update-downloaded', (info) => {
    if (mainWindow) mainWindow.webContents.send('updater:downloaded', info)
  })

  ipcMain.on('extensions:list', (event) => {
    const extensions = Object.entries(ListSites).map(([key, ext]) => ({
      name: ext.config.name,
      version: ext.config.version || '1.0.0'
    }))
    event.reply('extensions:list', extensions)
  })

  // ── Extension Update System ──
  function compareVersions(v1, v2) {
    const v1Parts = v1.split('.').map(Number)
    const v2Parts = v2.split('.').map(Number)
    for (let i = 0; i < Math.max(v1Parts.length, v2Parts.length); i++) {
      const p1 = v1Parts[i] || 0
      const p2 = v2Parts[i] || 0
      if (p1 > p2) return 1
      if (p1 < p2) return -1
    }
    return 0
  }

  ipcMain.on('extensions:check-updates', async (event) => {
    try {
      const config = tool.loadjson()
      const branch = config.extbranch || 'main'
      const updates = []
      for (const [name, ext] of Object.entries(ListSites)) {
        try {
          const className = name.charAt(0).toUpperCase() + name.slice(1)
          const url = `https://raw.githubusercontent.com/TokyoTF/live-rec/refs/heads/${branch}/extensions/${className}Extension.js`
          const response = await fetch(url)
          if (!response.ok) {
            await drainBody(response)
            continue
          }

          const remoteCode = await response.text()
          const versionMatch = remoteCode.match(/version:\s*'([^']+)'/)
          if (versionMatch) {
            const remoteVersion = versionMatch[1]
            const currentVersion = ext.config.version || '0.0.0'
            if (compareVersions(remoteVersion, currentVersion) > 0) {
              updates.push({ name, currentVersion, newVersion: remoteVersion })
            }
          }
        } catch (error) {
          console.error(`Error checking update for ${name}:`, error)
        }
      }
      event.reply('extensions:check-updates', { updates })
    } catch (error) {
      event.reply('extensions:check-updates', { updates: [], error: error.message })
    }
  })

  ipcMain.on('extensions:update', async (event, args) => {
    try {
      const config = tool.loadjson()
      const branch = config.extbranch || 'main'
      const className = args.name.charAt(0).toUpperCase() + args.name.slice(1)
      const url = `https://raw.githubusercontent.com/TokyoTF/live-rec/refs/heads/${branch}/extensions/${className}Extension.js`
      const response = await fetch(url)
      if (!response.ok) {
        await drainBody(response)
        throw new Error('Failed to download extension')
      }

      const code = await response.text()

      const useUserExtensions = !is.dev || config.devmode
      const targetDir = useUserExtensions ? UserExtensionsDir : sitesDir

      if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true })

      const filePath = join(targetDir, `${className}Extension.js`)
      writeFileSync(filePath, code)

      await loadExtensions()
      setupRequestRules()

      const extensions = Object.entries(ListSites).map(([key, ext]) => ({
        name: ext.config.name,
        version: ext.config.version || '1.0.0'
      }))
      event.reply('extensions:update', { success: true, name: args.name, extensions })
    } catch (error) {
      Logger.error(`Failed to update extension ${args.name}: ${error.message}`)
      event.reply('extensions:update', { success: false, name: args.name, error: error.message })
    }
  })

  ipcMain.on('extensions:sync-dev', async (event) => {
    try {
      if (!is.dev) throw new Error('Sync only available in dev mode')
      if (!existsSync(UserExtensionsDir)) mkdirSync(UserExtensionsDir, { recursive: true })

      const files = readdirSync(sitesDir).filter((f) => f.endsWith('Extension.js'))
      for (const file of files) {
        const src = join(sitesDir, file)
        const dest = join(UserExtensionsDir, file)
        writeFileSync(dest, readFileSync(src))
      }

      for (const key of Object.keys(ListSites)) delete ListSites[key]
      await loadExtensions()
      setupRequestRules()

      const extensions = Object.entries(ListSites).map(([key, ext]) => ({
        name: ext.config.name,
        version: ext.config.version || '1.0.0'
      }))
      event.reply('extensions:sync-dev', { success: true, extensions })
    } catch (error) {
      event.reply('extensions:sync-dev', { success: false, error: error.message })
    }
  })

  ipcMain.on('extensions:get-github-list', async (event) => {
    try {
      const config = tool.loadjson()
      const branch = config.extbranch || 'main'
      const url = `https://api.github.com/repos/TokyoTF/live-rec/contents/extensions?ref=${branch}`
      const response = await fetch(url)
      if (!response.ok) {
        await drainBody(response)
        throw new Error('Failed to fetch extensions from GitHub')
      }

      const files = await response.json()
      const extFiles = files
        .filter((f) => f.name.endsWith('Extension.js'))
        .map((f) => ({
          name: f.name.replace('Extension.js', '').toLowerCase(),
          fileName: f.name,
          downloadUrl: `https://raw.githubusercontent.com/TokyoTF/live-rec/refs/heads/${branch}/extensions/${f.name}`
        }))

      event.reply('extensions:get-github-list', { success: true, extensions: extFiles })
    } catch (error) {
      event.reply('extensions:get-github-list', { success: false, error: error.message })
    }
  })

  ipcMain.on('app:version', (event) => {
    event.returnValue = app.getVersion()
  })

  createWindow()

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
