import { execFile } from 'node:child_process'
import { existsSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import Logger from './logger.class.js'

function escXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function deriveFfprobePath(ffmpegPath) {
  if (!ffmpegPath) return 'ffprobe'
  const dir = path.dirname(ffmpegPath)
  const base = path.basename(ffmpegPath)
  const probeBase = base.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')
  const candidate = path.join(dir, probeBase)
  return existsSync(candidate) ? candidate : 'ffprobe'
}

let ffprobeAvailableCache = null

// ffprobe is optional everywhere it's used: chapters are skipped when
// durations can't be probed, and the remux fallback must not trigger
// on every recording just because the binary is missing. Cache the
// availability check (sibling of ffmpeg, or on PATH).
export function ffprobeAvailable(ffprobePath) {
  if (ffprobeAvailableCache) return ffprobeAvailableCache
  ffprobeAvailableCache = new Promise((resolve) => {
    execFile(ffprobePath, ['-version'], { windowsHide: true, timeout: 5000 }, (err) =>
      resolve(!err)
    )
  })
  return ffprobeAvailableCache
}

export function getFileDurationSec(ffprobePath, file) {
  return new Promise((resolve) => {
    execFile(
      ffprobePath,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      { windowsHide: true, timeout: 20000 },
      (err, stdout) => {
        if (err) {
          resolve(0)
          return
        }
        const v = parseFloat(String(stdout).trim().split('\n')[0])
        resolve(Number.isFinite(v) && v > 0 ? v : 0)
      }
    )
  })
}

function formatChapterTime(sec) {
  const totalMs = Math.round(sec * 1000)
  const h = String(Math.floor(totalMs / 3600000)).padStart(2, '0')
  const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, '0')
  const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, '0')
  const ms = String(totalMs % 1000).padStart(3, '0')
  return `${h}:${m}:${s}.${ms}`
}

// durations: seconds per segment file, in order. Segment 0 starts at 0;
// each later segment is a resume after a private pause.
export function buildChaptersXml(durations) {
  const atoms = []
  let acc = 0
  durations.forEach((d, i) => {
    if (!(d > 0)) return
    const label = i === 0 ? 'Public' : 'Public (resumed)'
    atoms.push(
      '  <ChapterAtom>' +
        `<ChapterTimeStart>${formatChapterTime(acc)}</ChapterTimeStart>` +
        `<ChapterDisplay><ChapterString>${escXml(label)}</ChapterString><ChapterLanguage>eng</ChapterLanguage></ChapterDisplay>` +
        '</ChapterAtom>'
    )
    acc += d
  })
  if (atoms.length <= 1) return null
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<Chapters>\n <EditionEntry>\n' +
    atoms.join('\n') +
    '\n </EditionEntry>\n</Chapters>\n'
  )
}

export function buildFfmetadataChapters(durations) {
  const lines = [';FFMETADATA1']
  let acc = 0
  let prevStart = 0
  durations.forEach((d, i) => {
    if (!(d > 0)) return
    const startMs = Math.round(acc * 1000)
    acc += d
    const endMs = Math.round(acc * 1000)
    const label = i === 0 ? 'Public' : 'Public (resumed)'
    lines.push('[CHAPTER]', 'TIMEBASE=1/1000', `START=${startMs}`, `END=${endMs}`, `title=${label}`)
    void prevStart
    prevStart = startMs
  })
  return lines.length > 1 ? lines.join('\n') + '\n' : null
}

export function buildNfo({ nametag, provider, filePath, durationSec, startedAt }) {
  const base = path.basename(filePath, path.extname(filePath))
  const date = startedAt ? new Date(startedAt) : new Date()
  const premiered = date.toISOString().slice(0, 10)
  const title = `${nametag} - ${provider} - ${premiered}`
  const runtime = durationSec > 0 ? Math.round(durationSec / 60) : null
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<movie>',
    `  <title>${escXml(title)}</title>`,
    `  <originaltitle>${escXml(base)}</originaltitle>`,
    `  <premiered>${premiered}</premiered>`,
    `  <studio>${escXml(provider)}</studio>`,
    runtime ? `  <runtime>${runtime}</runtime>` : null,
    '  <genre>Live Recording</genre>',
    `  <plot>Recorded from ${escXml(provider)} with Live Rec.</plot>`,
    '  <actor>',
    `    <name>${escXml(nametag)}</name>`,
    '    <role>Model</role>',
    '  </actor>',
    '</movie>',
    ''
  ]
    .filter(Boolean)
    .join('\n')
}

async function writePoster({ filePath, config, thumbUrl }) {
  const posterPath = path.join(path.dirname(filePath), 'poster.jpg')
  try {
    if (thumbUrl) {
      const res = await fetch(thumbUrl, {
        headers: { 'User-Agent': config?.useragent || 'Mozilla/5.0' },
        signal: AbortSignal.timeout(10000)
      })
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer())
        if (buf.length > 1024) {
          writeFileSync(posterPath, buf)
          return posterPath
        }
      }
    }
  } catch {
    /* fall through to frame grab */
  }

  const ffmpegPath = config?.ffmpegselect
  if (!ffmpegPath || !existsSync(filePath)) return null
  const attempts = [
    ['-y', '-ss', '5', '-i', filePath, '-frames:v', '1', '-q:v', '3', posterPath],
    ['-y', '-i', filePath, '-frames:v', '1', '-q:v', '3', posterPath]
  ]
  for (const args of attempts) {
    const ok = await new Promise((resolve) => {
      execFile(ffmpegPath, args, { windowsHide: true, timeout: 30000 }, (err) => resolve(!err))
    })
    if (ok && existsSync(posterPath) && statSync(posterPath).size > 1024) return posterPath
  }
  return null
}

let lastJellyfinRefresh = 0

export async function refreshJellyfin(config, { force = false } = {}) {
  if (!config?.jellyfinenabled || !config?.jellyfinurl || !config?.jellyfinapikey) return false
  const now = Date.now()
  if (!force && now - lastJellyfinRefresh < 60_000) return false
  lastJellyfinRefresh = now
  const base = String(config.jellyfinurl).replace(/\/+$/, '')
  try {
    const res = await fetch(`${base}/Library/Refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Emby-Token': config.jellyfinapikey,
        'X-MediaBrowser-Token': config.jellyfinapikey
      },
      body: '{}',
      signal: AbortSignal.timeout(15000)
    })
    if (!res.ok) {
      try {
        await res.body?.cancel()
      } catch {}
      Logger.warn(`Jellyfin library refresh failed: HTTP ${res.status}`)
      return false
    }
    Logger.info('Jellyfin library refresh requested')
    return true
  } catch (err) {
    Logger.warn('Jellyfin library refresh failed:', err.message)
    return false
  }
}

// If ffmpeg died hard (SIGKILL fallback, crash), the container may be
// missing its Duration element / Cues index — players like Jellyfin
// then show no duration and cannot seek. A stream-copy remux rewrites
// the container metadata without re-encoding.
async function remuxIfNoDuration(filePath, config) {
  const ffmpegPath = config?.ffmpegselect
  if (!ffmpegPath) return false
  try {
    if (statSync(filePath).size < 1024) return false
  } catch {
    return false
  }
  const ffprobePath = deriveFfprobePath(ffmpegPath)
  if (!(await ffprobeAvailable(ffprobePath))) return false
  const dur = await getFileDurationSec(ffprobePath, filePath)
  if (dur > 0) return false
  const ext = path.extname(filePath)
  const tmpPath = filePath.slice(0, -ext.length) + '.remux' + ext
  const ok = await new Promise((resolve) => {
    execFile(
      ffmpegPath,
      ['-y', '-i', filePath, '-c', 'copy', tmpPath],
      { windowsHide: true, timeout: 600000 },
      (err) => resolve(!err)
    )
  })
  if (ok && existsSync(tmpPath) && statSync(tmpPath).size > 0) {
    try {
      renameSync(tmpPath, filePath)
      Logger.info(`Remuxed ${filePath} to restore container duration/cues`)
      return true
    } catch {
      /* fall through */
    }
  }
  try {
    if (existsSync(tmpPath)) unlinkSync(tmpPath)
  } catch {}
  return false
}

export async function finalizeRecordingFile({
  nametag,
  provider,
  filePath,
  config,
  thumbUrl,
  durationSec,
  startedAt
}) {
  if (!filePath || !existsSync(filePath)) return { nfo: null, poster: null }
  const ext = path.extname(filePath).toLowerCase()
  const isVideo = ['.mkv', '.mp4', '.mov', '.webm', '.ts', '.m4v'].includes(ext)
  if (!isVideo) return { nfo: null, poster: null }

  await remuxIfNoDuration(filePath, config)

  // .nfo/poster are Jellyfin-facing metadata: only write them when the
  // Jellyfin integration is enabled (as the Settings toggle promises).
  if (!config?.jellyfinenabled) return { nfo: null, poster: null }

  const nfoPath = filePath.slice(0, -path.extname(filePath).length) + '.nfo'
  let nfo = null
  try {
    writeFileSync(
      nfoPath,
      buildNfo({ nametag, provider, filePath, durationSec, startedAt }),
      'utf-8'
    )
    nfo = nfoPath
  } catch (err) {
    Logger.warn(`Failed to write NFO for ${nametag}:`, err.message)
  }

  const poster = await writePoster({ filePath, config, thumbUrl })
  if (poster) Logger.info(`Poster written for ${nametag}: ${poster}`)

  await refreshJellyfin(config)
  return { nfo, poster }
}
