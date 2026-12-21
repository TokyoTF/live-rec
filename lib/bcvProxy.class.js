import http from 'node:http'
import { URL } from 'node:url'
import { Agent, fetch as undiciFetch } from 'undici'
import { createRequire } from 'node:module'
import Logger from './Logger.class.js'

// Bongacams variant playlists (bcvcdn) keep only ~3 segments (~6s) in
// the window. When ffmpeg stalls at startup (slow first connect), the
// segments it wanted expire and it skips ahead, leaving a multi-second
// hole in both audio and video. This proxy fuses successive snapshots
// into a rolling 16-segment window and prefetches segments while they
// are still inside the upstream window, so the demuxer never sees an
// expiration. Upstream fetches go through impit/undici-family4, which
// also avoids ffmpeg's slow dual-stack connect to the CDN edge.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) Gecko/20100101 Firefox/147.0'

const require = createRequire(import.meta.url)
let ImpitCtor = null
try {
  ;({ Impit: ImpitCtor } = require('impit'))
} catch (err) {
  console.warn('impit unavailable in BCVProxy, falling back to undici:', err.message)
}
let impitClient = null
function getImpitClient() {
  if (!impitClient && ImpitCtor) {
    impitClient = new ImpitCtor({ browser: 'firefox', timeout: 15_000 })
  }
  return impitClient
}

const sharedAgent = new Agent({
  connections: 32,
  keepAliveTimeout: 10_000,
  keepAliveMaxTimeout: 60_000,
  connect: { family: 4, timeout: 10_000 }
})

async function drain(res) {
  try {
    if (res?.body && !res.body.locked && typeof res.body.cancel === 'function') {
      await res.body.cancel()
    }
  } catch {
    /* ignore */
  }
}

const TRUSTED_SUFFIXES = ['bcvcdn.com']

function isTrustedUrl(urlStr) {
  try {
    const u = new URL(urlStr)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    const host = (u.hostname || '').toLowerCase()
    return TRUSTED_SUFFIXES.some((s) => host === s || host.endsWith('.' + s))
  } catch {
    return false
  }
}

const WINDOW_SIZE = 16
const CACHE_MAX = 96
const PREFETCH_CONCURRENCY = 8

class BCVProxy {
  static #instances = new Map()

  static getProxy(nametag) {
    return BCVProxy.#instances.get(nametag) || null
  }

  static stopProxy(nametag) {
    const proxy = BCVProxy.#instances.get(nametag)
    if (proxy) {
      proxy.stop()
      BCVProxy.#instances.delete(nametag)
    }
  }

  #server = null
  #port = 0
  #nametag = ''
  #playlistUrl = ''
  #stopped = false
  #headerLines = []
  #segments = new Map()
  #segCache = new Map()
  #prefetchActive = 0
  #prefetchQueue = []

  constructor(nametag, playlistUrl) {
    this.#nametag = nametag
    this.#playlistUrl = playlistUrl
  }

  get port() {
    return this.#port
  }
  get url() {
    return `http://127.0.0.1:${this.#port}/playlist.m3u8`
  }
  get stopped() {
    return this.#stopped
  }

  async start() {
    this.#server = http.createServer((req, res) => {
      this.#handle(req, res).catch((err) => {
        if (process.env.BCVPROXY_DEBUG)
          Logger.error(`BCVProxy error for ${this.#nametag}:`, err.message)
        if (!res.headersSent) {
          res.writeHead(500)
          res.end()
        }
      })
    })

    return new Promise((resolve, reject) => {
      this.#server.listen(0, '127.0.0.1', async () => {
        this.#port = this.#server.address().port
        try {
          await this.#refreshPlaylist()
        } catch (err) {
          this.#server.close()
          reject(new Error(`BCVProxy initial playlist fetch failed: ${err.message}`))
          return
        }
        BCVProxy.#instances.set(this.#nametag, this)
        resolve(this.#port)
      })
      this.#server.on('error', (err) => reject(err))
    })
  }

  stop() {
    if (this.#stopped) return
    this.#stopped = true
    this.#segCache.clear()
    this.#prefetchQueue = []
    this.#server?.close()
    BCVProxy.#instances.delete(this.#nametag)
  }

  #headers() {
    return {
      'User-Agent': UA,
      Accept: '*/*',
      Referer: 'https://bongacams.com/',
      Origin: 'https://bongacams.com'
    }
  }

  async #transport(urlStr) {
    const client = getImpitClient()
    if (client) {
      try {
        const res = await client.fetch(urlStr, { headers: this.#headers() })
        if (res.ok) return res
        await drain(res)
      } catch {
        /* fall through to undici */
      }
    }
    const res = await undiciFetch(urlStr, {
      headers: this.#headers(),
      dispatcher: sharedAgent,
      signal: AbortSignal.timeout(15000)
    })
    if (!res.ok) {
      await drain(res)
      throw new Error(`HTTP ${res.status} from ${urlStr.split('?')[0]}`)
    }
    return res
  }

  async #fetchText(urlStr) {
    const res = await this.#transport(urlStr)
    return await res.text()
  }

  async #fetchRaw(urlStr) {
    const res = await this.#transport(urlStr)
    const body = Buffer.from(await res.arrayBuffer())
    const ct = res.headers.get('content-type') || 'video/mp2t'
    return { body, ct }
  }

  // --- prefetch (same pattern as CBProxy) ---
  #enqueueSegmentFetch(urlStr) {
    return new Promise((resolve, reject) => {
      const run = async () => {
        if (this.#stopped) {
          reject(new Error('proxy stopped'))
          return
        }
        this.#prefetchActive++
        try {
          resolve(await this.#fetchRaw(urlStr))
        } catch (err) {
          reject(err)
        } finally {
          this.#prefetchActive--
          const next = this.#prefetchQueue.shift()
          if (next) next()
        }
      }
      if (this.#prefetchActive < PREFETCH_CONCURRENCY) run()
      else this.#prefetchQueue.push(run)
    })
  }

  #prefetchSegment(urlStr) {
    if (this.#stopped || !urlStr || !isTrustedUrl(urlStr)) return
    if (this.#segCache.has(urlStr)) return
    while (this.#segCache.size >= CACHE_MAX) {
      let evicted = false
      for (const [k, v] of this.#segCache) {
        if (v && v._settled) {
          this.#segCache.delete(k)
          evicted = true
          break
        }
      }
      if (!evicted) this.#segCache.delete(this.#segCache.keys().next().value)
    }
    const p = this.#enqueueSegmentFetch(urlStr)
    p._settled = false
    p.then(
      () => {
        p._settled = true
      },
      () => {
        p._settled = true
      }
    )
    this.#segCache.set(urlStr, p)
    p.catch(() => {
      if (this.#segCache.get(urlStr) === p) this.#segCache.delete(urlStr)
    })
  }

  // --- playlist merge ---
  async #refreshPlaylist() {
    const text = await this.#fetchText(this.#playlistUrl)
    if (!text.includes('#EXTINF')) throw new Error('playlist has no segments')
    const lines = text.replace(/\r/g, '').split('\n')
    const seqBase = parseInt(
      lines.find((l) => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'))?.split(':')[1] || '0',
      10
    )
    const headerPrefixes = [
      '#EXT-X-VERSION',
      '#EXT-X-TARGETDURATION',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      '#EXT-X-PLAYLIST-TYPE'
    ]
    const headerLines = lines.filter((l) => headerPrefixes.some((p) => l.startsWith(p)))
    if (headerLines.length) this.#headerLines = headerLines

    let pendingTags = []
    let pendingExtinf = null
    let idx = 0
    for (const raw of lines) {
      const line = raw.trim()
      if (!line) continue
      if (line.startsWith('#EXTINF:')) {
        pendingExtinf = line
      } else if (line.startsWith('#')) {
        if (
          line.startsWith('#EXT-X-DISCONTINUITY') ||
          line.startsWith('#EXT-X-PROGRAM-DATE-TIME:') ||
          line.startsWith('#EXT-X-DATERANGE:')
        ) {
          pendingTags.push(line)
        }
      } else {
        let abs = line
        if (!/^https?:/i.test(line)) {
          try {
            abs = new URL(line, this.#playlistUrl).href
          } catch {
            /* keep */
          }
        }
        this.#segments.set(seqBase + idx, { tags: pendingTags, extinf: pendingExtinf, uri: abs })
        idx++
        pendingTags = []
        pendingExtinf = null
      }
    }
    while (this.#segments.size > WINDOW_SIZE) {
      this.#segments.delete(this.#segments.keys().next().value)
    }
    for (const rec of this.#segments.values()) this.#prefetchSegment(rec.uri)
  }

  #mergedPlaylistText() {
    const seqs = [...this.#segments.keys()].sort((a, b) => a - b)
    if (!seqs.length) return null
    const out = ['#EXTM3U', ...this.#headerLines, `#EXT-X-MEDIA-SEQUENCE:${seqs[0]}`]
    for (const seq of seqs) {
      const rec = this.#segments.get(seq)
      out.push(...rec.tags)
      out.push(rec.extinf || '#EXTINF:2,')
      let fname = 'seg.ts'
      try {
        fname = new URL(rec.uri).pathname.split('/').pop() || fname
      } catch {
        /* keep */
      }
      out.push(`/segment/${fname}?u=${encodeURIComponent(rec.uri)}`)
    }
    // Trailing newline matters: ffmpeg's demuxer may append a reconnected
    // playlist response to the previous body at EOF, gluing "#EXTM3U" onto
    // the last segment URI without one.
    return out.join('\n') + '\n'
  }

  #sendHls(res, text) {
    const data = Buffer.from(text, 'utf-8')
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache'
    })
    res.end(data)
  }

  async #handle(req, res) {
    const parsedUrl = new URL(req.url, `http://127.0.0.1:${this.#port}`)
    if (parsedUrl.pathname === '/playlist.m3u8' || parsedUrl.pathname === '/') {
      try {
        await this.#refreshPlaylist()
      } catch {
        if (!this.#segments.size) {
          res.writeHead(502)
          res.end()
          return
        }
        // keep serving the last merged window
      }
      const text = this.#mergedPlaylistText()
      if (!text) {
        res.writeHead(502)
        res.end()
        return
      }
      this.#sendHls(res, text)
      return
    }
    if (parsedUrl.pathname.startsWith('/segment')) {
      const u = parsedUrl.searchParams.get('u')
      if (!u || !isTrustedUrl(u)) {
        res.writeHead(403)
        res.end()
        return
      }
      const cached = this.#segCache.get(u)
      if (cached) {
        this.#segCache.delete(u)
        this.#segCache.set(u, cached)
        try {
          const { body, ct } = await cached
          res.writeHead(200, { 'Content-Type': ct || 'video/mp2t', 'Content-Length': body.length })
          res.end(body)
          return
        } catch {
          /* fall through to live fetch */
        }
      }
      try {
        const { body, ct } = await this.#fetchRaw(u)
        res.writeHead(200, { 'Content-Type': ct || 'video/mp2t', 'Content-Length': body.length })
        res.end(body)
      } catch {
        res.writeHead(502)
        res.end()
      }
      return
    }
    res.writeHead(404)
    res.end()
  }
}

export default BCVProxy
