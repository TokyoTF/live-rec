import http from 'node:http'
import zlib from 'node:zlib'
import { URL } from 'node:url'
import { createRequire } from 'node:module'
import Logger from './logger.class.js'

const requireCjs = createRequire(import.meta.url)
let ImpitCtor = null
try {
  ;({ Impit: ImpitCtor } = requireCjs('impit'))
} catch {
  /* undici fallback unavailable too */
}
let impitClient = null
function getImpitClient() {
  if (!impitClient && ImpitCtor) impitClient = new ImpitCtor({ browser: 'firefox', timeout: 20000 })
  return impitClient
}

async function decompressBody(buffer, headers) {
  const ce = (headers.get('content-encoding') || '').toLowerCase()
  if (ce === 'gzip' || (buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b)) {
    try {
      return await zlib.promises.gunzip(buffer)
    } catch {}
  } else if (ce === 'deflate') {
    try {
      return await zlib.promises.inflate(buffer)
    } catch {
      try {
        return await zlib.promises.inflate(buffer, { finishFlush: zlib.Z_SYNC_FLUSH })
      } catch {}
    }
  } else if (ce === 'br') {
    try {
      return await zlib.promises.brotliDecompress(buffer)
    } catch {}
  }
  return buffer
}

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
  let BrowserWindowCtor = null
  try {
    const mod = await import('electron')
    BrowserWindowCtor = mod.BrowserWindow || mod.default?.BrowserWindow || null
  } catch {
    /* plain Node: fall back to impit in the handler */
  }
  if (!BrowserWindowCtor) return null
  cfReady = false
  cfWindow = new BrowserWindowCtor({
    show: false,
    width: 1,
    height: 1,
    webPreferences: { webSecurity: false, contextIsolation: true, nodeIntegration: false }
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

function toProxyUrl(resolved, port) {
  const isCrossOrigin = resolved.hostname !== '127.0.0.1'
  const hostPart = isCrossOrigin ? resolved.host : ''
  return `http://127.0.0.1:${port}${hostPart}${resolved.pathname}${resolved.search}`
}

// Keep a single video variant in a master playlist: the one matching
// selHeight (highest BANDWIDTH among same-height variants), or the
// highest BANDWIDTH overall. Recording from a bare variant playlist
// loses the EXT-X-MEDIA audio rendition entirely (video-only files),
// because audio lives in a sibling track playlist referenced only by
// the master. Serving a one-variant master keeps audio + chosen video.
function filterMasterVariants(text, selHeight) {
  const lines = text.split('\n')
  const variants = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue
    const uriIdx = lines[i + 1] && !lines[i + 1].startsWith('#') ? i + 1 : -1
    const height = parseInt(lines[i].match(/RESOLUTION=\d+x(\d+)/)?.[1] || '0', 10)
    const bw = parseInt(lines[i].match(/BANDWIDTH=(\d+)/)?.[1] || '0', 10)
    variants.push({ infIdx: i, uriIdx, height, bw })
  }
  if (variants.length <= 1) return text
  let pool = selHeight ? variants.filter((v) => v.height === selHeight) : []
  if (!pool.length) pool = variants
  const keep = pool.reduce((a, b) => (b.bw > a.bw ? b : a))
  const drop = new Set()
  for (const v of variants) {
    if (v === keep) continue
    drop.add(v.infIdx)
    if (v.uriIdx >= 0) drop.add(v.uriIdx)
  }
  return lines.filter((_, i) => !drop.has(i)).join('\n')
}

function rewriteM3u8(content, port, baseProxyUrl) {
  const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  return lines
    .map((line) => {
      const trimmed = line.trim()
      if (!trimmed) return ''

      const mapMatch = trimmed.match(/^(#EXT-X-MAP:.*URI=")([^"]+)(")/)
      if (mapMatch) {
        const resolved = new URL(mapMatch[2], baseProxyUrl)
        return `${mapMatch[1]}${toProxyUrl(resolved, port)}${mapMatch[3]}`
      }

      const mediaMatch = trimmed.match(/^(#EXT-X-MEDIA:.*URI=")([^"]+)(")/)
      if (mediaMatch) {
        const resolved = new URL(mediaMatch[2], baseProxyUrl)
        return `${mediaMatch[1]}${toProxyUrl(resolved, port)}${mediaMatch[3]}`
      }

      const iFrameMatch = trimmed.match(/^(#EXT-X-I-FRAME-STREAM-INF:.*URI=")([^"]+)(")/)
      if (iFrameMatch) {
        const resolved = new URL(iFrameMatch[2], baseProxyUrl)
        return `${iFrameMatch[1]}${toProxyUrl(resolved, port)}${iFrameMatch[3]}`
      }

      const streamMatch = trimmed.match(/^(#EXT-X-STREAM-INF:.*)(,URI=")([^"]+)(")/)
      if (streamMatch) {
        const resolved = new URL(streamMatch[3], baseProxyUrl)
        return `${streamMatch[1]}${streamMatch[2]}${toProxyUrl(resolved, port)}${streamMatch[4]}`
      }

      if (!trimmed.startsWith('#')) {
        try {
          const resolved = new URL(trimmed, baseProxyUrl)
          return toProxyUrl(resolved, port)
        } catch {}
      }

      return trimmed
    })
    .join('\n')
    .replace(/\.hls\.fmp4/g, '.mp4')
}

export default class CamsodaProxy {
  #server = null
  #port = 0

  async start() {
    if (this.#server) return this.#port
    await getCfWindow()

    this.#server = http.createServer(async (req, res) => {
      try {
        const pathWithHost = req.url.substring(1)
        const firstSlash = pathWithHost.indexOf('/')
        if (firstSlash === -1) {
          res.writeHead(400)
          res.end('Bad Request')
          return
        }
        const hostname = pathWithHost.substring(0, firstSlash)
        let pathAndQuery = pathWithHost.substring(firstSlash)
        // selres=<height> is a proxy-local hint (chosen recording height),
        // never forwarded upstream.
        let selHeight = null
        try {
          const qIdx = pathAndQuery.indexOf('?')
          if (qIdx !== -1) {
            const q = new URLSearchParams(pathAndQuery.slice(qIdx + 1))
            if (q.has('selres')) {
              selHeight = parseInt(q.get('selres'), 10) || null
              q.delete('selres')
              const qs = q.toString()
              pathAndQuery = pathAndQuery.slice(0, qIdx) + (qs ? `?${qs}` : '')
            }
          }
        } catch {
          /* keep original path */
        }
        const origPathAndQuery = pathAndQuery.replace(/\.mp4(?=\?|$)/g, '.hls.fmp4')
        const targetUrl = `https://${hostname}${origPathAndQuery}`

        const win = await getCfWindow().catch(() => null)
        const upHeaders = {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) Gecko/20100101 Firefox/147.0',
          Referer: 'https://www.camsoda.com/',
          Accept: '*/*',
          'Accept-Encoding': 'gzip, deflate'
        }
        let fetchRes
        if (win && !win.isDestroyed()) {
          fetchRes = await win.webContents.session.fetch(targetUrl, {
            method: req.method,
            headers: upHeaders
          })
        } else {
          const client = getImpitClient()
          if (!client) {
            res.writeHead(503)
            res.end('Proxy unavailable')
            return
          }
          fetchRes = await client.fetch(targetUrl, { method: req.method, headers: upHeaders })
        }

        const contentType = fetchRes.headers.get('content-type') || ''
        const rawBody = Buffer.from(await fetchRes.arrayBuffer())
        const body = await decompressBody(rawBody, fetchRes.headers)

        const isM3u8 =
          contentType.includes('mpegurl') ||
          contentType.includes('x-mpegurl') ||
          targetUrl.includes('.m3u8')

        // Logger.info(`CamsodaProxy ${fetchRes.status} ${isM3u8 ? 'm3u8' : 'segment'} ${body.length}b ${targetUrl.substring(0, 100)}`)

        if (isM3u8) {
          let text = body.toString('utf-8')
          if (text.charCodeAt(0) === 0xfeff) text = text.substring(1)

          if (!text.trimStart().startsWith('#EXTM3U')) {
            // Logger.info(`CamsodaProxy m3u8 response not valid (status ${fetchRes.status}), first 200 chars: ${text.trimStart().substring(0, 200)}`)
            res.writeHead(fetchRes.status, {
              'Content-Type': contentType || 'text/plain',
              'Content-Length': body.length
            })
            res.end(body)
            return
          }

          if (text.includes('#EXT-X-STREAM-INF:')) {
            text = filterMasterVariants(text, selHeight)
          }
          const baseProxyUrl = `http://127.0.0.1:${this.#port}/${hostname}${pathAndQuery}`
          const rewritten = rewriteM3u8(text, this.#port, baseProxyUrl)
          // Logger.info(`CamsodaProxy m3u8 rewrite:\n${rewritten}`)
          const out = Buffer.from(rewritten, 'utf-8')
          res.writeHead(fetchRes.status, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Content-Length': out.length
          })
          res.end(out)
        } else {
          if (body.length < 2048) {
            // Logger.info(`CamsodaProxy segment hex (${body.length}b): ${body.subarray(0, Math.min(64, body.length)).toString('hex')}`)
          }
          const headers = {
            'Content-Type': contentType || 'application/octet-stream',
            'Content-Length': body.length
          }
          res.writeHead(fetchRes.status, headers)
          res.end(body)
        }
      } catch (err) {
        // Logger.error(`CamsodaProxy error: ${err.message}`)
        res.writeHead(502)
        res.end('Bad Gateway')
      }
    })

    return new Promise((resolve) => {
      this.#server.listen(0, '127.0.0.1', () => {
        this.#port = this.#server.address().port
        // Logger.info(`CamsodaProxy listening on port ${this.#port}`)
        resolve(this.#port)
      })
    })
  }

  getPort() {
    return this.#port
  }

  proxyUrl(originalUrl) {
    try {
      const u = new URL(originalUrl)
      return `http://127.0.0.1:${this.#port}/${u.host}${u.pathname}${u.search}`
    } catch {
      return originalUrl
    }
  }

  stop() {
    if (this.#server) {
      this.#server.close()
      this.#server = null
      this.#port = 0
    }
  }
}
