import { Parser } from 'm3u8-parser'
import ffmpeg from 'fluent-ffmpeg'
import dateFormat from 'date-format'
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  unlinkSync,
  statSync,
  renameSync,
  readdirSync
} from 'node:fs'
import { execFile } from 'node:child_process'
import path from 'path'
import os from 'os'
import Logger from './logger.class.js'
import CBProxy from './cbProxy.class.js'
import StripchatProxy from './stripchatProxy.class.js'
import BCVProxy from './bcvProxy.class.js'
import {
  finalizeRecordingFile,
  deriveFfprobePath,
  getFileDurationSec,
  buildChaptersXml,
  buildFfmetadataChapters
} from './finalize.js'

export default class Sites {
  static #recordings = []
  // Window provider injected by the Electron host; null in plain Node
  // (CLI/TUI/daemon), where progress notifications are simply skipped.
  static #windowProvider = null
  static setWindowProvider(fn) {
    Sites.#windowProvider = fn
  }
  static #mainWindow() {
    try {
      return Sites.#windowProvider?.() || null
    } catch {
      return null
    }
  }
  static #onError = null
  static #proxyPool = []
  static #proxyIndex = 0
  static #assignedProxies = new Map()
  static #reconnectTimers = new Map()

  // Ask ffmpeg to quit gracefully ('q' on stdin) so the Matroska muxer
  // writes the Duration element and Cues index on shutdown. SIGKILL
  // (the previous behavior) leaves recordings without duration/seek
  // support in players like Jellyfin. Falls back to SIGKILL after 3s.
  // WebM cannot stream-copy the sources' H.264/AAC (its muxer rejects
  // those codecs), so WebM recordings transcode live to VP9 + Opus with
  // realtime settings. Everything else stays a cheap stream copy.
  static #outputOptionsForFormat(format, extraParams = []) {
    const f = String(format || 'mkv')
      .toLowerCase()
      .replace(/^\./, '')
    if (f === 'webm') {
      return [
        '-c:v',
        'libvpx-vp9',
        '-b:v',
        '0',
        '-crf',
        '32',
        '-deadline',
        'realtime',
        '-cpu-used',
        '5',
        '-row-mt',
        '1',
        '-c:a',
        'libopus',
        '-b:a',
        '128k',
        '-map',
        '0:v?',
        '-map',
        '0:a?',
        ...extraParams
      ]
    }
    return ['-c', 'copy', '-map', '0:v?', '-map', '0:a?', ...extraParams]
  }

  static async #stopFfmpegGracefully(command, timeoutMs = 8000) {
    if (!command) return
    const proc = command.ffmpegProc
    if (!proc || proc.exitCode !== null) {
      try {
        command.kill()
      } catch {
        /* already dead */
      }
      return
    }
    await new Promise((resolve) => {
      let done = false
      let killer = null
      const finish = () => {
        if (done) return
        done = true
        if (killer) clearInterval(killer)
        resolve()
      }
      proc.once('exit', finish)
      try {
        proc.stdin?.on?.('error', () => {})
      } catch {
        /* ignore */
      }
      const writeQ = () => {
        try {
          proc.stdin?.write('q')
        } catch {
          /* stdin unavailable */
        }
      }
      writeQ()
      // Re-send periodically: a single early 'q' can be missed while
      // ffmpeg is still initializing its stdin handling. Extra 'q's
      // after exit are harmless.
      killer = setInterval(writeQ, 700)
      setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        setTimeout(finish, 500)
      }, timeoutMs)
    })
  }

  static #cancelReconnect(nametag, provider) {
    const key = `${nametag}-${provider}`
    const timer = Sites.#reconnectTimers.get(key)
    if (timer) {
      clearTimeout(timer)
      Sites.#reconnectTimers.delete(key)
    }
  }
  static setErrorCallback(cb) {
    this.#onError = cb
  }

  constructor() {}

  loadProxyPool() {
    const config = this.loadjson()
    if (config.proxylist && existsSync(config.proxylist)) {
      try {
        const list = readFileSync(config.proxylist, 'utf8')
          .split('\n')
          .map((p) => p.trim())
          .filter((p) => p && !p.startsWith('#'))
        Sites.#proxyPool = list
        Sites.#proxyIndex = 0
      } catch (err) {
        Logger.error('Error reading proxylist:', err.message)
      }
    }
  }

  getNextProxy() {
    if (Sites.#proxyPool.length === 0) return ''
    const proxy = Sites.#proxyPool[Sites.#proxyIndex % Sites.#proxyPool.length]
    Sites.#proxyIndex++
    return proxy
  }

  assignProxyToStream(nametag, provider) {
    const key = `${nametag}-${provider}`
    if (!Sites.#assignedProxies.has(key)) {
      const proxy = this.getNextProxy()
      Sites.#assignedProxies.set(key, proxy)
      Logger.info(`Assigned proxy ${proxy} to ${key}`)
    }
    return Sites.#assignedProxies.get(key)
  }

  getProxyForStream(nametag, provider) {
    const key = `${nametag}-${provider}`
    return Sites.#assignedProxies.get(key) || ''
  }

  releaseProxy(nametag, provider) {
    const key = `${nametag}-${provider}`
    Sites.#assignedProxies.delete(key)
  }

  FileDate(nametag, provider, dateformat = '') {
    const originalformat = String(dateformat).replace('model-', '').replace('site-', '').trim()
    const prefix = [
      dateformat.includes('model-') ? nametag : '',
      dateformat.includes('site-') ? provider : ''
    ]
      .filter(Boolean)
      .join('-')

    const dateStr = dateFormat(originalformat || 'yyyy-MM-dd_hh-mm-ss', new Date())
    return prefix ? `${prefix}-${dateStr}` : dateStr
  }

  static #FolderMain = process.env.LIVE_REC_HOME || path.join(os.homedir(), 'Documents', 'live-rec')

  getProxy() {
    const config = this.loadjson()
    if (config.proxylist && existsSync(config.proxylist)) {
      try {
        const list = readFileSync(config.proxylist, 'utf8')
          .split('\n')
          .map((p) => p.trim())
          .filter((p) => p && !p.startsWith('#'))
        if (list.length > 0) {
          return list[Math.floor(Math.random() * list.length)]
        }
      } catch (err) {
        Logger.error('Error reading proxylist:', err.message)
      }
    }
    return ''
  }

  async recInit(info) {
    const config = this.loadjson()
    const ua =
      config.useragent ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) Gecko/20100101 Firefox/147.0'
    const extraParams = info.ffmpegparams ? info.ffmpegparams.trim().split(/\s+/) : []
    const isLocalProxy =
      info.provider === 'chaturbate' ||
      info.provider === 'stripchat' ||
      info.provider === 'bongacams'
    const isProxy = info.provider === 'camsoda'
    const options =
      isLocalProxy || isProxy
        ? ['-live_start_index', '-1', '-user_agent', ua]
        : [
            '-reconnect',
            '1',
            '-reconnect_at_eof',
            '1',
            '-reconnect_streamed',
            '1',
            '-reconnect_on_network_error',
            '1',
            '-reconnect_delay_max',
            '3',
            '-live_start_index',
            '-1',
            '-user_agent',
            ua
          ]

    if (info.cookies) {
      options.push('-headers', `Cookie: ${info.cookies}\r\n`)
    }

    // Public proxy pool disabled — Chaturbate uses local CBProxy, others connect directly.
    // if (!isCBProxy && info.useProxy) {
    //   const proxy = this.assignProxyToStream(info.nametag, info.provider)
    //   if (proxy) {
    //     const proxyUrl = proxy.includes('://') ? proxy : `http://${proxy}`
    //     options.push('-http_proxy', proxyUrl)
    //   }
    // }

    let saveFolderPath = config.savefolder

    if (config.autocreatefolder) {
      const dateStr = dateFormat('yyyy-MM-dd', new Date())
      const folderName = `${info.provider} - ${info.nametag}`
      saveFolderPath = path.join(config.savefolder, dateStr, folderName)
    }

    if (!existsSync(saveFolderPath)) {
      mkdirSync(saveFolderPath, { recursive: true })
    }

    let recFormat = (config.recformat || 'mkv').trim()
    let outputPath =
      info.outputPath ||
      path.join(
        saveFolderPath,
        `${this.FileDate(info.nametag, info.provider, info.dateformat)}.${recFormat}`
      )

    const outputOpts = Sites.#outputOptionsForFormat(recFormat, extraParams)

    const command = new ffmpeg()
      .setFfmpegPath(config.ffmpegselect)
      .outputOptions(outputOpts)
      .output(outputPath)

    const recObj = {
      nametag: info.nametag,
      provider: info.provider,
      objectFFmpeg: command,
      outputPath: outputPath,
      inputOptions: options,
      recording: false,
      paused: false,
      realtime: false,
      codec: null,
      stats: null,
      startTime: null,
      pausedAccumulator: 0,
      pausedAt: null,
      keepAlive: info.keepAlive ?? true,
      retryCount: 0,
      retryMax: 6,
      retryDelay: 4000,
      reconnectTimer: null,
      url: info.url || null,
      thumb: info.thumb || '',
      recFormat,
      referer: info.referer || '',
      cookies: info.cookies || '',
      dateformat: info.dateformat || '',
      resolutions: info.resolutions || null,
      selresolution: info.selresolution || null,
      ffmpegparams: info.ffmpegparams || '',
      files: info.files || [],
      maxFileSizeMB: (config.maxrecfilesize || 0) * 1024
    }

    const handleError = (err) => {
      Logger.error(`ffmpeg error (${info.nametag}):`, err.message)
      try {
        const exists = existsSync(outputPath)
        const size = exists ? statSync(outputPath).size : 0
        Logger.error(`output=${outputPath} exists=${exists} size=${size}`)
      } catch {}
      const r = Sites.#recordings.find(
        (n) => n.nametag === info.nametag && n.provider === info.provider
      )
      const isUserStop = err.message.includes('SIGKILL') || err.message.includes('killed')
      const isRecoverable = Sites.#isRecoverableError(err.message)
      if (!isRecoverable && Sites.#onError) {
        Sites.#onError({
          nametag: info.nametag,
          provider: info.provider,
          error: this.errorFormat(info.nametag, info.provider, err.message)
        })
      }
      if (isUserStop || !isRecoverable) {
        if (r && !r.paused) {
          r.recording = false
          r.keepAlive = false
          r.startTime = null
          r.pausedAccumulator = 0
          r.pausedAt = null
          if (!isUserStop && r.outputPath && !r.files.includes(r.outputPath)) {
            r.files.push(r.outputPath)
          }
          if (!isUserStop && r.files.length > 1) {
            const errCfg = this.loadjson()
            if (errCfg.concatonresume !== false) {
              Sites.#concatFiles(info.nametag, info.provider, [...r.files], r.outputPath)
            }
          }
        }
        return
      }
      if (r && r.paused) {
        Logger.info(`ffmpeg error while paused (${info.nametag}), not reconnecting.`)
        return
      }
      Sites.#attemptReconnect(info.nametag, info.provider)
    }

    const handleEnd = () => {
      try {
        const exists = existsSync(outputPath)
        const size = exists ? statSync(outputPath).size : 0
        Logger.ffmpeg(
          `ffmpeg end (${info.nametag}): output=${outputPath} exists=${exists} size=${size}`
        )
      } catch {}
      const r = Sites.#recordings.find(
        (n) => n.nametag === info.nametag && n.provider === info.provider
      )
      if (r && r.paused) {
        // Graceful pause (private): the segment file is finalized.
        // Concatenation is deferred to resume/stop — do not concat here
        // and do not report a status change (still paused).
        r.recording = false
        if (outputPath && !r.files.includes(outputPath)) {
          r.files.push(outputPath)
        }
        return
      }
      if (r && !r.keepAlive) {
        Logger.ffmpeg(`Stream ended (stopped), skipping reconnect for ${info.nametag}`)
        r.recording = false
        if (outputPath && !r.files.includes(outputPath)) {
          r.files.push(outputPath)
        }
        // Concatenation is handled by the stop/offline branches after
        // the graceful stop completes; concatenating here as well
        // would race two concat jobs writing the same output.
        const mainWin = Sites.#mainWindow()
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send('rec:live:status', {
            nametag: info.nametag,
            provider: info.provider,
            status: false,
            paused: false,
            realtime: false,
            codec: null,
            stats: null,
            timeRec: this.getRecTime(r),
            outputPath: r.outputPath || null,
            url: r.url || null,
            selresolution: r.selresolution || null,
            provider_: r.provider || info.provider,
            files: r.files || [],
            fileSize: this.#getFilesSize([...(r.files || []), r.outputPath].filter(Boolean)),
            startTime: r.startTime || null
          })
        }
        // Session finished: clear timing state so a later checkRec
        // "private" can't mistake this stale startTime for an active
        // recording and fabricate a pause (which then resumes with an
        // ancient clock).
        r.startTime = null
        r.pausedAccumulator = 0
        r.pausedAt = null
        return
      }
      Sites.#attemptReconnect(info.nametag, info.provider)
    }

    command.on('codecData', (data) => {
      recObj.codec = data
      //Logger.info(`codecData (${info.nametag}): ${JSON.stringify(data)}`)
    })

    command.on('stderr', (line) => {
      //Logger.info(`ffmpeg stderr (${info.nametag}): ${line}`)
    })

    command.on('progress', (progress) => {
      recObj.stats = progress
      const totalSize = this.getTotalRecordingSize()
      const mainWin = Sites.#mainWindow()
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('rec:totalSize', totalSize)
      }
      const maxFileSizeMB = recObj.maxFileSizeMB
      if (maxFileSizeMB > 0) {
        if (!recObj._lastSizeCheck) recObj._lastSizeCheck = 0
        const now = Date.now()
        if (now - recObj._lastSizeCheck < 5000) return
        recObj._lastSizeCheck = now
        try {
          const sizeMB = statSync(recObj.outputPath).size / (1024 * 1024)
          if (sizeMB >= maxFileSizeMB) {
            Logger.info(
              `File size limit reached for ${info.nametag} (${sizeMB.toFixed(1)}MB >= ${maxFileSizeMB}MB), splitting...`
            )
            if (recObj.outputPath && !recObj.files.includes(recObj.outputPath)) {
              recObj.files.push(recObj.outputPath)
            }
            try {
              recObj.objectFFmpeg.kill()
            } catch {}
            const ext = path.extname(recObj.outputPath)
            const base = recObj.outputPath.slice(0, -ext.length)
            const segNum = recObj.files.length
            const newPath = `${base}.part${segNum}${ext}`
            recObj.outputPath = newPath
            const newCmd = new ffmpeg()
              .setFfmpegPath(config.ffmpegselect)
              .outputOptions(
                Sites.#outputOptionsForFormat(
                  recObj.recFormat || path.extname(recObj.outputPath).slice(1),
                  recObj.ffmpegparams ? recObj.ffmpegparams.trim().split(/\s+/) : []
                )
              )
              .output(newPath)
            recObj.objectFFmpeg = newCmd
            newCmd.on('codecData', (data) => {
              recObj.codec = data
            })
            newCmd.on('progress', (p) => {
              recObj.stats = p
            })
            newCmd.on('error', handleError)
            newCmd.on('end', handleEnd)
            newCmd.input(info.url)
            newCmd.inputOptions([...recObj.inputOptions, '-referer', info.referer])
            setTimeout(() => newCmd.run(), 1000)
          }
        } catch {}
      }
    })

    command.on('error', handleError)
    command.on('end', handleEnd)

    const index = Sites.#recordings.findIndex(
      (r) => r.nametag === info.nametag && r.provider === info.provider
    )
    if (index !== -1) {
      if (Sites.#recordings[index].recording) {
        Logger.info(`Recording already active for ${info.nametag}, skipping re-initialization.`)
        return Sites.#recordings[index]
      }
      const existing = Sites.#recordings[index]
      recObj.startTime = existing.startTime
      recObj.pausedAccumulator = existing.pausedAccumulator
      recObj.pausedAt = existing.pausedAt
      recObj.paused = existing.paused
      recObj.retryCount = existing.retryCount
      recObj.keepAlive = info.keepAlive ?? existing.keepAlive ?? true
      recObj.files =
        info.files !== undefined
          ? recObj.files
          : existing.files.length > 0
            ? existing.files
            : recObj.outputPath
              ? [recObj.outputPath]
              : []
      Sites.#recordings[index] = recObj
    } else {
      Sites.#recordings.push(recObj)
    }

    return command
  }

  async rec(
    nametag,
    type,
    url,
    status,
    provider,
    dateformat,
    resolutions,
    selresolution,
    ffmpegparams,
    referer = '',
    keepAlive = true,
    cookies = ''
  ) {
    try {
      let recording = Sites.#recordings.find(
        (r) => r.nametag === nametag && r.provider === provider
      )

      if (!recording) {
        if (type === 'startRec') {
          await this.recInit({
            nametag,
            provider,
            dateformat,
            resolutions,
            selresolution,
            ffmpegparams,
            referer,
            keepAlive,
            cookies
          })
          return this.rec(
            nametag,
            type,
            url,
            status,
            provider,
            dateformat,
            null,
            null,
            ffmpegparams,
            referer,
            keepAlive,
            cookies
          )
        }
        return false
      }

      if (
        type === 'startRec' &&
        !recording.recording &&
        !recording.paused &&
        url &&
        status === 'online'
      ) {
        // Fresh start (not paused): never inherit stale timing/file state
        // from a previous session. The paused-resume path is the branch
        // below; treating stale startTime/pausedAccumulator as "resume"
        // here made the clock show hours since a long-dead session.
        const isResume = false
        // Always re-initialize to ensure a fresh FFmpeg instance
        await this.recInit({
          nametag,
          provider,
          dateformat,
          resolutions,
          selresolution,
          ffmpegparams,
          referer,
          keepAlive,
          url,
          files: [],
          cookies
        })
        recording = Sites.#recordings.find((r) => r.nametag === nametag && r.provider === provider)

        const { objectFFmpeg: command } = recording
        Logger.ffmpeg(`Starting process for ${nametag}: ${url}`)
        recording.recording = true
        recording.paused = false
        recording.url = url
        recording.startTime = Date.now()
        recording.pausedAccumulator = 0
        recording.pausedAt = null
        // preserve retryCount across reconnects (do not reset here)
        command.input(url)
        command
          .inputOptions([...recording.inputOptions, '-referer', referer])
          .on('start', (cmdline) => {
            Logger.info(`ffmpeg cmd: ${cmdline}`)
            Logger.success(`Process started: ${nametag}-${provider}`)
            recording.realtime = true
            if (!recording.startTime) {
              recording.startTime = Date.now()
            }
            void isResume
            recording.pausedAt = null
          })

        // Delay to ensure stream is ready
        setTimeout(() => command.run(), 2000)
      } else if (type === 'startRec' && recording.paused && url && status === 'online') {
        // Resume from paused (private) state: preserve timings and create new file
        Logger.info(`Resuming recording for ${nametag} after private: ${url}`)

        // Calculate new accumulator
        recording.pausedAccumulator += recording.pausedAt ? Date.now() - recording.pausedAt : 0
        recording.pausedAt = null
        recording.paused = false
        recording.recording = true
        recording.url = url
        // preserve retryCount across reconnects (do not reset here)

        // Re-initialize with new file, passing existing files for concat later
        await this.recInit({
          nametag,
          provider,
          dateformat,
          resolutions,
          selresolution,
          ffmpegparams,
          referer,
          keepAlive: true,
          url,
          files: recording.files,
          cookies
        })
        recording = Sites.#recordings.find((r) => r.nametag === nametag && r.provider === provider)
        const { objectFFmpeg: command } = recording

        command.input(url)
        command.inputOptions([...recording.inputOptions, '-referer', referer])
        recording.realtime = true

        setTimeout(() => command.run(), 2000)
      } else if (
        type === 'stopRec' &&
        (recording.recording || recording.paused || recording.keepAlive)
      ) {
        const finMeta = {
          durationSec: this.getRecTime(recording),
          startedAt: recording.startTime,
          thumbUrl: recording.thumb || ''
        }
        recording.recording = false
        recording.paused = false
        recording.pausedAt = null
        recording.startTime = null
        recording.keepAlive = false
        Sites.#cancelReconnect(nametag, provider)
        if (recording.outputPath && !recording.files.includes(recording.outputPath)) {
          recording.files.push(recording.outputPath)
        }
        await Sites.#stopFfmpegGracefully(recording.objectFFmpeg)
        if (provider === 'chaturbate') CBProxy.stopProxy(nametag)
        if (provider === 'bongacams') BCVProxy.stopProxy(nametag)
        if (provider === 'stripchat') StripchatProxy.stopProxy(nametag)
        const filesToConcat = [...recording.files]
        const finalOutput = recording.outputPath
        const config = this.loadjson()
        const wasResumed = (recording.pausedAccumulator || 0) > 0
        const willConcat =
          filesToConcat.length > 1 && (config.concatonresume !== false || !wasResumed)
        this.#finalizeAfterStop(nametag, provider, filesToConcat, finalOutput, finMeta, willConcat)
      } else if (type === 'checkRec') {
        if (status === 'offline') {
          const finMeta = {
            durationSec: this.getRecTime(recording),
            startedAt: recording.startTime,
            thumbUrl: recording.thumb || ''
          }
          if (recording.recording) {
            Logger.info(`Model ${nametag} went offline, stopping recording.`)
            recording.recording = false
            recording.keepAlive = false
            Sites.#cancelReconnect(nametag, provider)
            await Sites.#stopFfmpegGracefully(recording.objectFFmpeg)
            if (provider === 'stripchat') StripchatProxy.stopProxy(nametag)
            if (provider === 'bongacams') BCVProxy.stopProxy(nametag)
          }
          if (recording.paused) {
            Logger.info(`Model ${nametag} confirmed offline (was paused).`)
            recording.paused = false
            recording.pausedAt = null
            recording.startTime = null
          }
          if (recording.outputPath && !recording.files.includes(recording.outputPath)) {
            recording.files.push(recording.outputPath)
          }
          const filesToConcat = [...recording.files]
          const finalOutput = recording.outputPath
          const wasResumed = (recording.pausedAccumulator || 0) > 0
          const offCfg = this.loadjson()
          recording.startTime = null
          recording.files = []
          const willConcat =
            filesToConcat.length > 1 && (offCfg.concatonresume !== false || !wasResumed)
          this.#finalizeAfterStop(
            nametag,
            provider,
            filesToConcat,
            finalOutput,
            finMeta,
            willConcat
          )
          try {
            const calPath = path.join(Sites.#FolderMain, 'calendar.json')
            if (existsSync(calPath)) {
              const calData = JSON.parse(readFileSync(calPath, 'utf-8'))
              const openEv = (calData.onlineEvents || []).find(
                (e) => e.nametag === nametag && e.provider === provider && !e.offlineAt
              )
              if (openEv) {
                openEv.offlineAt = Date.now()
                writeFileSync(calPath, JSON.stringify(calData, null, 2))
                const mainWin = Sites.#mainWindow()
                if (mainWin && !mainWin.isDestroyed()) {
                  mainWin.webContents.send('calendar:load', calData)
                }
              }
            }
          } catch (e) {}
          const mainWin = Sites.#mainWindow()
          if (mainWin && !mainWin.isDestroyed()) {
            mainWin.webContents.send('rec:live:status', {
              nametag,
              provider,
              status: false,
              paused: false,
              realtime: false,
              codec: null,
              stats: null,
              timeRec: 0,
              outputPath: recording.outputPath || null,
              url: recording.url || null,
              selresolution: recording.selresolution || null,
              provider_: recording.provider || provider,
              files: recording.files || [],
              fileSize: 0,
              startTime: null
            })
          }
        } else if (status === 'private') {
          const config = this.loadjson()
          if (config.pauseforprivate !== false) {
            if (
              !recording.paused &&
              (recording.recording || (recording.startTime && recording.keepAlive))
            ) {
              Logger.info(`Model ${nametag} went private, pausing recording.`)
              recording.paused = true
              recording.pausedAt = Date.now()
              recording.recording = false
              Sites.#cancelReconnect(nametag, provider)
              if (recording.outputPath && !recording.files.includes(recording.outputPath)) {
                recording.files.push(recording.outputPath)
              }
              await Sites.#stopFfmpegGracefully(recording.objectFFmpeg)
              if (provider === 'stripchat') StripchatProxy.stopProxy(nametag)
              if (provider === 'bongacams') BCVProxy.stopProxy(nametag)
            }
          } else {
            Logger.info(`Model ${nametag} went private (pause disabled), stopping recording.`)
            recording.recording = false
            recording.paused = false
            recording.pausedAt = null
            recording.keepAlive = false
            if (recording.outputPath && !recording.files.includes(recording.outputPath)) {
              recording.files.push(recording.outputPath)
            }
            const filesToStop = [...recording.files]
            const finMeta = {
              durationSec: this.getRecTime(recording),
              startedAt: recording.startTime,
              thumbUrl: recording.thumb || ''
            }
            recording.startTime = null
            recording.files = []
            await Sites.#stopFfmpegGracefully(recording.objectFFmpeg)
            const privCfg = this.loadjson()
            const willConcat = filesToStop.length > 1 && privCfg.concatonresume !== false
            this.#finalizeAfterStop(
              nametag,
              provider,
              filesToStop,
              recording.outputPath,
              finMeta,
              willConcat
            )
          }
        } else if (status === 'online') {
          if (recording.paused && recording.pausedAt) {
            Logger.info(`Model ${nametag} went online, resuming time.`)
            recording.pausedAccumulator += Date.now() - recording.pausedAt
            recording.pausedAt = null
            recording.paused = false
          }
        }
      }

      return recording
    } catch (error) {
      Logger.error(`Error in rec (${nametag}):`, error)
      const recording = Sites.#recordings.find(
        (r) => r.nametag === nametag && r.provider === provider
      )
      if (recording) {
        recording.recording = false
        recording.paused = false
        try {
          recording.objectFFmpeg.kill()
        } catch (e) {
          /* already dead */
        }
      }
      return false
    }
  }

  async removeRec(nametag, provider) {
    const index = Sites.#recordings.findIndex(
      (r) => r.nametag === nametag && r.provider === provider
    )
    if (index !== -1) {
      const recording = Sites.#recordings[index]
      if (recording.recording) {
        recording.recording = false
        recording.keepAlive = false
        Sites.#cancelReconnect(nametag, provider)
        await Sites.#stopFfmpegGracefully(recording.objectFFmpeg)
      }
      if (recording.outputPath && !recording.files.includes(recording.outputPath)) {
        recording.files.push(recording.outputPath)
      }
      const filesToConcat = [...recording.files]
      const finalOutput = recording.outputPath
      const finMeta = {
        durationSec: this.getRecTime(recording),
        startedAt: recording.startTime,
        thumbUrl: recording.thumb || ''
      }
      Sites.#recordings.splice(index, 1)
      const rmCfg = this.loadjson()
      const willConcat = filesToConcat.length > 1 && rmCfg.concatonresume !== false
      this.#finalizeAfterStop(nametag, provider, filesToConcat, finalOutput, finMeta, willConcat)
    }
    Sites.#cancelReconnect(nametag, provider)
    if (provider === 'chaturbate') CBProxy.stopProxy(nametag)
    if (provider === 'stripchat') StripchatProxy.stopProxy(nametag)
    if (provider === 'bongacams') BCVProxy.stopProxy(nametag)
    this.modifyjson({ raw: { name: 'reclistremove', value: { nametag, provider } } })
  }

  getRecording(nametag, provider) {
    const rec = Sites.#recordings.find((r) => r.nametag === nametag && r.provider === provider)

    return rec
      ? {
          statusRec: rec.recording || rec.paused,
          paused: rec.paused,
          realtime: rec.realtime,
          codec: rec.codec,
          stats: rec.stats,
          startTime: rec.startTime,
          timeRec: this.getRecTime(rec),
          outputPath: rec.outputPath,
          url: rec.url,
          selresolution: rec.selresolution,
          provider: rec.provider,
          files: rec.files || [],
          fileSize: this.#getFilesSize([...(rec.files || []), rec.outputPath].filter(Boolean))
        }
      : null
  }

  getAllRecordings() {
    return Sites.#recordings.map((rec) => ({
      nametag: rec.nametag,
      provider: rec.provider,
      statusRec: rec.recording || rec.paused,
      recording: !!rec.recording,
      paused: !!rec.paused,
      timeRec: this.getRecTime(rec),
      outputPath: rec.outputPath || null,
      selresolution: rec.selresolution || null,
      startTime: rec.startTime || null,
      fileSize: this.#getFilesSize([...(rec.files || []), rec.outputPath].filter(Boolean))
    }))
  }

  // Write .nfo + poster next to the finished file and ask Jellyfin to
  // refresh (debounced inside finalize.js). When a concat is pending,
  // finalize runs after it completes.
  #finalizeAfterStop(nametag, provider, filesToConcat, finalOutput, finMeta, willConcat) {
    const config = this.loadjson()
    const doFinalize = () =>
      finalizeRecordingFile({
        nametag,
        provider,
        filePath: finalOutput,
        config,
        thumbUrl: finMeta?.thumbUrl || '',
        durationSec: finMeta?.durationSec || 0,
        startedAt: finMeta?.startedAt || null
      }).catch(() => {})
    if (willConcat) {
      Sites.#concatFiles(nametag, provider, filesToConcat, finalOutput).then(doFinalize, doFinalize)
    } else {
      doFinalize()
    }
  }

  // Delete recordings past their retention window. Global default from
  // config.retentiondays; per-model rules (reclist[].rules.retentionDays
  // / keepLast) override. opts overrides exist for testing.
  async cleanupOldRecordings(opts = {}) {
    const config = opts.config || this.loadjson()
    const base = opts.baseFolder || config.savefolder
    if (!base || !existsSync(base)) return { deleted: 0, scanned: 0 }
    const globalDays = opts.retentionDays ?? config.retentiondays ?? 0
    const reclist = opts.reclist || config.reclist || []
    const providers = new Set([
      'chaturbate',
      'stripchat',
      'bongacams',
      'camsoda',
      'cam4',
      'dreamcam'
    ])
    for (const r of reclist) if (r?.provider) providers.add(r.provider)
    const rulesFor = (n, p) =>
      reclist.find((r) => r?.nametag === n && r?.provider === p)?.rules || {}

    const hasAnyRule =
      globalDays > 0 || reclist.some((r) => r?.rules?.retentionDays > 0 || r?.rules?.keepLast > 0)
    if (!hasAnyRule) return { deleted: 0, scanned: 0 }

    const activeFiles = new Set()
    for (const rec of Sites.#recordings) {
      if (rec.outputPath) activeFiles.add(path.resolve(rec.outputPath))
      for (const f of rec.files || []) activeFiles.add(path.resolve(f))
    }

    const MEDIA_RE = /\.(mkv|mp4|mov|webm|ts|m4v)$/i
    const files = []
    const walk = (dir, depth) => {
      if (depth > 4) return
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) walk(full, depth + 1)
        else if (MEDIA_RE.test(e.name)) files.push(full)
      }
    }
    walk(base, 0)

    const byModel = new Map()
    // Anchor on a known provider segment: a greedy generic regex would
    // swallow "<nametag>-<provider>" into group 1 and capture a date
    // fragment as the "provider".
    const nameRe = new RegExp(
      `^(.+)-(${[...providers].map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})-\\d`
    )
    for (const f of files) {
      const m = path.basename(f).match(nameRe)
      if (!m) continue
      const key = `${m[1]}|${m[2]}`
      if (!byModel.has(key)) byModel.set(key, { nametag: m[1], provider: m[2], files: [] })
      byModel.get(key).files.push(f)
    }

    let deleted = 0
    const now = Date.now()
    for (const { nametag, provider, files: modelFiles } of byModel.values()) {
      const rules = rulesFor(nametag, provider)
      const effDays = rules.retentionDays > 0 ? rules.retentionDays : globalDays
      const keepLast = rules.keepLast > 0 ? rules.keepLast : 0
      if (!(effDays > 0) && !(keepLast > 0)) continue
      const sorted = modelFiles
        .map((f) => {
          try {
            return { f, mtime: statSync(f).mtimeMs }
          } catch {
            return { f, mtime: 0 }
          }
        })
        .sort((a, b) => b.mtime - a.mtime)
      sorted.forEach((entry, rank) => {
        const ageOk = effDays > 0 ? now - entry.mtime > effDays * 86400000 : true
        const rankOk = rank >= keepLast
        if (ageOk && rankOk && !activeFiles.has(path.resolve(entry.f))) {
          if (opts.dryRun) {
            Logger.info(`[retention dry-run] would delete ${entry.f}`)
          } else {
            try {
              unlinkSync(entry.f)
              deleted++
              Logger.info(`Retention deleted old recording ${entry.f}`)
            } catch {}
          }
        }
      })
    }
    return { deleted, scanned: files.length }
  }

  #getFilesSize(files) {
    let total = 0
    for (const f of files) {
      try {
        if (existsSync(f)) total += statSync(f).size
      } catch {}
    }
    return total
  }

  getTotalRecordingSize() {
    let totalBytes = 0
    for (const rec of Sites.#recordings) {
      if (!rec.recording && !rec.paused) continue
      const files = [...(rec.files || []), rec.outputPath].filter(Boolean)
      for (const f of files) {
        try {
          if (existsSync(f)) totalBytes += statSync(f).size
        } catch {}
      }
    }
    return totalBytes
  }

  getRecTime(rec) {
    if (!rec || (!rec.recording && !rec.paused) || !rec.startTime) return 0
    let time = Date.now() - rec.startTime - (rec.pausedAccumulator || 0)
    if (rec.pausedAt) {
      time -= Date.now() - rec.pausedAt
    }
    return Math.max(0, time)
  }

  /**
   * @param {object} m3u8
   */

  resolutions(m3u8) {
    if (!m3u8.active || !m3u8.data) return []

    const parser = new Parser()
    parser.push(m3u8.data)
    parser.end()

    const playlists = parser.manifest.playlists || []
    const resolutions = playlists
      .map((el) => {
        let url = !m3u8.prefixUrl.directurl ? m3u8.prefixUrl + el.uri : m3u8.prefixUrl.directurl
        if (url.includes('#')) {
          url = url.replace('#', '')
        }

        let fps = el.attributes['FRAME-RATE'] || ''
        if (!fps && el.attributes.NAME) {
          const fpsMatch = el.attributes.NAME.match(/FPS:(\d+)/)
          if (fpsMatch) fps = fpsMatch[1]
        }

        return {
          resolution: el.attributes.RESOLUTION,
          url: url,
          fps: fps ? Number(fps).toFixed(0) : ''
        }
      })
      .sort((a, b) => (b.resolution?.height || 0) - (a.resolution?.height || 0))

    return resolutions
  }

  errorFormat(nametag, provider, error) {
    if (error.includes('ffmpeg was killed with signal SIGKILL')) {
      return `Rec ${nametag} - ${provider}: stopped`
    }
    return `Error ${nametag} - ${provider}: ${error}`
  }

  static #RECOVERABLE_ERRORS = [
    'End of file',
    'end of file',
    'EOF',
    'Connection reset',
    'connection reset',
    'Timed out',
    'timed out',
    'Connection refused',
    'connection refused',
    'Connection failed',
    'connection failed',
    'Network is unreachable',
    'network is unreachable',
    'No route to host',
    'no route to host',
    'I/O error',
    'i/o error',
    'Error number -138',
    'error number -138',
    'Server returned 5',
    'exit signal',
    'Input/output error'
  ]

  static #concatFiles(nametag, provider, files, finalOutput) {
    if (!files || files.length <= 1) return Promise.resolve()
    finalOutput = finalOutput.trim()

    return new Promise((resolve) => {
      const config = new Sites().loadjson()
      if (config.concatonresume === false) {
        resolve()
        return
      }
      const ffmpegPath = config.ffmpegselect
      const mkvmergePath = config.mkvmergepath || 'mkvmerge'

      const existingFiles = files.filter((f) => existsSync(f)).map((f) => f.trim())
      if (existingFiles.length <= 1) {
        resolve()
        return
      }

      const ext = path.extname(finalOutput)
      const tempOutput = finalOutput.slice(0, -ext.length) + '.tmp' + ext
      const isMKV = ext.toLowerCase() === '.mkv'

      const mainWin = Sites.#mainWindow()
      const notifyStart = () => {
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send('rec:concat', {
            nametag,
            provider,
            status: 'start',
            fileCount: existingFiles.length
          })
        }
      }
      const notifyDone = () => {
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send('rec:concat', { nametag, provider, status: 'done' })
        }
      }

      const cleanupSources = () => {
        for (const f of existingFiles) {
          if (f !== finalOutput) {
            try {
              unlinkSync(f)
            } catch {}
          }
        }
      }

      Logger.info(`Concatenating ${existingFiles.length} files for ${nametag}...`)
      Logger.info(`Concat output: ${tempOutput}`)

      notifyStart()

      // Chapters at segment boundaries: each resumed segment (after a
      // private pause) becomes a chapter in the merged file.
      const ffprobePath = deriveFfprobePath(ffmpegPath)
      Promise.all(existingFiles.map((f) => getFileDurationSec(ffprobePath, f)))
        .then((durations) => {
          const chaptersXmlText = isMKV ? buildChaptersXml(durations) : null
          const ffmetaText = buildFfmetadataChapters(durations)
          let chaptersPath = null
          let ffmetaPath = null
          if (chaptersXmlText) {
            chaptersPath = finalOutput + '.chapters.xml'
            try {
              writeFileSync(chaptersPath, chaptersXmlText, 'utf-8')
            } catch {
              chaptersPath = null
            }
          }
          if (ffmetaText) {
            ffmetaPath = finalOutput + '.chapters.ffmeta'
            try {
              writeFileSync(ffmetaPath, ffmetaText, 'utf-8')
            } catch {
              ffmetaPath = null
            }
          }
          const cleanupChapters = () => {
            if (chaptersPath)
              try {
                unlinkSync(chaptersPath)
              } catch {}
            if (ffmetaPath)
              try {
                unlinkSync(ffmetaPath)
              } catch {}
          }

          if (isMKV && config.mkvmergenable !== false) {
            const args = ['-o', tempOutput]
            if (chaptersPath) args.push('--chapters', chaptersPath)
            args.push(...existingFiles)
            Logger.info(`Using mkvmerge: ${mkvmergePath} ${args.join(' ')}`)
            setTimeout(() => {
              execFile(mkvmergePath, args, { windowsHide: true }, (err) => {
                cleanupChapters()
                if (err) {
                  Logger.error(
                    `mkvmerge concat failed for ${nametag}: ${err.message}, falling back to ffmpeg`
                  )
                  Sites.#concatWithFfmpeg(
                    ffmpegPath,
                    existingFiles,
                    tempOutput,
                    finalOutput,
                    nametag,
                    notifyDone,
                    cleanupSources,
                    resolve,
                    ffmetaPath
                  )
                } else {
                  Logger.info(`mkvmerge concat done: ${finalOutput}`)
                  notifyDone()
                  try {
                    renameSync(tempOutput, finalOutput)
                  } catch {}
                  cleanupSources()
                  resolve()
                }
              })
            }, 1000)
          } else {
            Sites.#concatWithFfmpeg(
              ffmpegPath,
              existingFiles,
              tempOutput,
              finalOutput,
              nametag,
              notifyDone,
              cleanupSources,
              resolve,
              ffmetaPath
            )
          }
        })
        .catch(() => {
          Sites.#concatWithFfmpeg(
            ffmpegPath,
            existingFiles,
            tempOutput,
            finalOutput,
            nametag,
            notifyDone,
            cleanupSources,
            resolve,
            null
          )
        })
    })
  }

  static #concatWithFfmpeg(
    ffmpegPath,
    existingFiles,
    tempOutput,
    finalOutput,
    nametag,
    notifyDone,
    cleanupSources,
    resolve,
    ffmetaPath = null
  ) {
    const ext = path.extname(finalOutput)
    const listPath = finalOutput + '.concat.txt'
    const listContent = existingFiles
      .map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
      .join('\n')
    writeFileSync(listPath, listContent)

    Logger.info(`Using ffmpeg concat: ${existingFiles.length} files`)
    Logger.info(`Concat list: ${listPath}`)

    setTimeout(() => {
      const cmd = ffmpeg()
        .setFfmpegPath(ffmpegPath)
        .input(listPath)
        .inputOptions(['-f', 'concat', '-safe', '0'])
      if (ffmetaPath) {
        cmd.input(ffmetaPath).inputOptions(['-f', 'ffmetadata'])
        cmd.outputOptions(['-c', 'copy', '-map_chapters', '1'])
      } else {
        cmd.outputOptions(['-c', 'copy'])
      }
      cmd
        .output(tempOutput)
        .on('end', () => {
          Logger.info(`ffmpeg concat done: ${finalOutput}`)
          notifyDone()
          try {
            renameSync(tempOutput, finalOutput)
          } catch {}
          cleanupSources()
          try {
            unlinkSync(listPath)
          } catch {}
          if (ffmetaPath)
            try {
              unlinkSync(ffmetaPath)
            } catch {}
          resolve()
        })
        .on('error', (err) => {
          Logger.error(`ffmpeg concat failed for ${nametag}: ${err.message}`)
          notifyDone()
          try {
            unlinkSync(tempOutput)
          } catch {}
          try {
            unlinkSync(listPath)
          } catch {}
          if (ffmetaPath)
            try {
              unlinkSync(ffmetaPath)
            } catch {}
          resolve()
        })
        .run()
    }, 1000)
  }

  static #isRecoverableError(errMessage) {
    return Sites.#RECOVERABLE_ERRORS.some((e) => errMessage.includes(e))
  }

  static #attemptReconnect(nametag, provider) {
    const r = Sites.#recordings.find((n) => n.nametag === nametag && n.provider === provider)
    if (!r || r.paused || !r.keepAlive || r.retryCount >= r.retryMax) {
      if (r && !r.paused) {
        Logger.stop(`Recording finished: ${nametag} (retries exhausted or keepAlive off)`)
        r.recording = false
        r.keepAlive = false
        r.startTime = null
        r.pausedAccumulator = 0
        r.pausedAt = null
        if (r.outputPath && !r.files.includes(r.outputPath)) {
          r.files.push(r.outputPath)
        }
        {
          const reCfg = new Sites().loadjson()
          const wasResumed = (r.pausedAccumulator || 0) > 0
          const willConcat = r.files.length > 1 && (reCfg.concatonresume !== false || !wasResumed)
          const finMeta = { durationSec: 0, startedAt: r.startTime, thumbUrl: r.thumb || '' }
          new Sites().#finalizeAfterStop(
            nametag,
            provider,
            [...r.files],
            r.outputPath,
            finMeta,
            willConcat
          )
        }
        if (Sites.#onError)
          Sites.#onError({
            nametag,
            provider,
            error: `Recording stopped: ${nametag} - ${provider}: reconnect failed after retries`
          })
      } else if (r && r.paused) {
        Logger.info(`Reconnect skipped for ${nametag}: recording is paused (private).`)
      }
      return
    }

    // Cancel any previously scheduled reconnect timer for this recording
    Sites.#cancelReconnect(nametag, provider)

    r.retryCount++
    r.recording = false
    const retryDelay = Math.min(r.retryDelay * r.retryCount, 15000)
    Logger.info(
      `Attempting reconnect ${r.retryCount}/${r.retryMax} for ${nametag} (delay ${retryDelay}ms)...`
    )

    const mainWin = Sites.#mainWindow()
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send('rec:live:status', {
        nametag,
        provider,
        status: 'waiting',
        paused: false,
        realtime: false,
        codec: null,
        stats: null,
        timeRec: (() => {
          if (!r || (!r.recording && !r.paused) || !r.startTime) return 0
          let time = Date.now() - r.startTime - (r.pausedAccumulator || 0)
          if (r.pausedAt) time -= Date.now() - r.pausedAt
          return Math.max(0, time)
        })(),
        outputPath: r.outputPath || null,
        url: r.url || null,
        selresolution: r.selresolution || null,
        provider_: r.provider || provider,
        files: r.files || [],
        fileSize: (() => {
          const files = [...(r.files || []), r.outputPath].filter(Boolean)
          let totalBytes = 0
          for (const f of files) {
            try {
              if (existsSync(f)) totalBytes += statSync(f).size
            } catch {}
          }
          return totalBytes
        })(),
        startTime: r.startTime || null,
        retryCount: r.retryCount,
        retryMax: r.retryMax
      })
    }

    const key = `${nametag}-${provider}`
    const timer = setTimeout(async () => {
      Sites.#reconnectTimers.delete(key)
      try {
        const recObj = Sites.#recordings.find(
          (n) => n.nametag === nametag && n.provider === provider
        )
        if (!recObj || recObj.recording || recObj.keepAlive === false || recObj.paused) {
          if (recObj?.paused)
            Logger.info(`Reconnect skipped for ${nametag}: recording is paused (private).`)
          return
        }

        const savedRetryCount = recObj.retryCount
        const savedKeepAlive = recObj.keepAlive

        if (recObj.outputPath && !recObj.files.includes(recObj.outputPath)) {
          recObj.files.push(recObj.outputPath)
        }
        const savedFiles = [...recObj.files]

        const sites = new Sites()
        await sites.recInit({
          nametag,
          provider,
          dateformat: recObj.dateformat,
          resolutions: recObj.resolutions,
          selresolution: recObj.selresolution,
          ffmpegparams: recObj.ffmpegparams,
          referer: recObj.referer,
          keepAlive: true,
          url: recObj.url,
          cookies: recObj.cookies,
          files: savedFiles
        })

        // Re-check after await: the model may have gone private in the meantime
        const afterInit = Sites.#recordings.find(
          (n) => n.nametag === nametag && n.provider === provider
        )
        if (!afterInit || afterInit.paused || afterInit.keepAlive === false) {
          Logger.info(`Reconnect aborted for ${nametag}: recording is paused (private).`)
          return
        }

        const fresh = Sites.#recordings.find(
          (n) => n.nametag === nametag && n.provider === provider
        )
        if (fresh) {
          fresh.retryCount = savedRetryCount
          fresh.keepAlive = savedKeepAlive
        }

        if (recObj.url) {
          try {
            await sites.rec(
              nametag,
              'startRec',
              recObj.url,
              'online',
              provider,
              recObj.dateformat,
              recObj.resolutions,
              recObj.selresolution,
              recObj.ffmpegparams,
              recObj.referer,
              true
            )
          } catch (recErr) {
            const failedRec = Sites.#recordings.find(
              (n) => n.nametag === nametag && n.provider === provider
            )
            if (failedRec) {
              failedRec.retryCount = savedRetryCount
              failedRec.keepAlive = savedKeepAlive
            }
          }
          const afterRec = Sites.#recordings.find(
            (n) => n.nametag === nametag && n.provider === provider
          )
          if (afterRec) {
            afterRec.keepAlive = savedKeepAlive
            if (savedFiles.length > 0 && (!afterRec.files || afterRec.files.length === 0)) {
              afterRec.files = savedFiles
            }
          }
        }
      } catch (err) {
        Logger.error(`Reconnect failed for ${nametag}:`, err.message)
      }
    }, retryDelay)
    Sites.#reconnectTimers.set(key, timer)
  }

  headersDefault(extra = {}) {
    return JSON.stringify({
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      ...extra
    })
  }

  loadjson() {
    try {
      const configPath = path.join(Sites.#FolderMain, 'config.json')
      const config = readFileSync(configPath, 'utf8')
      return JSON.parse(config)
    } catch (error) {
      Logger.config('Error loading config:', error.message)
      return { reclist: [] }
    }
  }

  modifyjson(args) {
    try {
      const configPath = path.join(Sites.#FolderMain, 'config.json')
      const config = this.loadjson()

      const handlers = {
        reclist: (c, v) => {
          if (Array.isArray(v)) {
            c.reclist = v
          } else {
            c.reclist = c.reclist || []
            c.reclist.push(v)
          }
        },
        reclistremove: (c, v) => {
          c.reclist = (c.reclist || []).filter(
            (n) => !(n.nametag === v.nametag && n.provider === v.provider)
          )
        },
        reclistupdate: (c, v) => {
          const idx = (c.reclist || []).findIndex(
            (r) => r.nametag === v.nametag && r.provider === v.provider
          )
          if (idx !== -1) c.reclist[idx] = v
        }
      }

      if (handlers[args.raw.name]) {
        handlers[args.raw.name](config, args.raw.value)
      } else {
        config[args.raw.name] = args.raw.value
      }

      writeFileSync(configPath, JSON.stringify(config, null, 2))
    } catch (error) {
      Logger.config('Error modifying config:', error.message)
    }
  }
}
