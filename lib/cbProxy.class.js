import http from 'node:http'
import zlib from 'node:zlib'
import { URL } from 'node:url'
import { fetch as undiciFetch, Agent, ProxyAgent } from 'undici'
import { createRequire } from 'node:module'
import Logger from './Logger.class.js'

// mmcdn edge rejects undici's TLS fingerprint (403 "w3: Forbidden") on
// playlist/chunklist/segment requests, so upstream fetches go through
// impit (browser impersonation). Falls back to undici if unavailable.
const require = createRequire(import.meta.url)
let ImpitCtor = null
try {
  ;({ Impit: ImpitCtor } = require('impit'))
} catch (err) {
  console.warn('impit unavailable in CBProxy, falling back to undici:', err.message)
}
const impitClients = new Map()
function getImpitClient(proxyUrl) {
  const key = proxyUrl || ''
  if (!impitClients.has(key)) {
    impitClients.set(
      key,
      new ImpitCtor({ browser: 'firefox', proxyUrl: proxyUrl || undefined, timeout: 15_000 })
    )
  }
  return impitClients.get(key)
}

const IPAD_UA =
  'Mozilla/5.0 (iPad; CPU OS 16_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.5 Mobile/15E148 Safari/604.1'

const CB_DEBUG = !!process.env.CBPROXY_DEBUG
function dbg(...args) {
  if (CB_DEBUG) Logger.info('[CBProxy]', ...args)
}

// Shared pools: creating a new Agent/ProxyAgent per request leaks sockets.
const sharedAgent = new Agent({
  connections: 64,
  keepAliveTimeout: 10_000,
  keepAliveMaxTimeout: 60_000,
  connect: { timeout: 10_000 }
})
const proxyAgents = new Map()
function getProxyAgent(proxyUrl) {
  if (!proxyAgents.has(proxyUrl)) {
    proxyAgents.set(proxyUrl, new ProxyAgent(proxyUrl, { connect: { timeout: 5000 } }))
  }
  return proxyAgents.get(proxyUrl)
}

async function drain(res) {
  try {
    if (res?.body && !res.body.locked) await res.body.cancel()
  } catch {
    /* ignore */
  }
}

const CHUNKLIST_NAME_RE = /((?:chunklist|audio)_\w+)/

const TRUSTED_SUFFIXES = ['chaturbate.com', 'mmcdn.com', 'highwebmedia.com']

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

function baseUrlOf(url) {
  const idx = url.lastIndexOf('/')
  return idx !== -1 ? url.substring(0, idx + 1) : url + '/'
}

function fileNameOf(url) {
  const afterSlash = url.substring(url.lastIndexOf('/') + 1)
  return afterSlash.split('?')[0]
}

function harvestChunklistMap(absolutized) {
  const out = {}
  for (const line of absolutized.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('chunklist_')) continue
    const m = CHUNKLIST_NAME_RE.exec(trimmed)
    if (m) out[m[1]] = trimmed
  }
  for (const mi of absolutized.matchAll(/URI="(https?:\/\/[^"]*chunklist_[^"]*)"/gi)) {
    const m = CHUNKLIST_NAME_RE.exec(mi[1])
    if (m) out[m[1]] = mi[1]
  }
  return out
}

async function decompressBody(buffer, res) {
  const ce = (res.headers.get('content-encoding') || '').toLowerCase()
  if (ce === 'gzip' || (buffer[0] === 0x1f && buffer[1] === 0x8b)) {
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
  }
  return buffer
}

const ENDLIST_BODY = Buffer.from(
  '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n' +
    '#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n' +
    '#EXTINF:0.001,\nabout:blank\n#EXT-X-ENDLIST\n',
  'utf-8'
)

class CBProxy {
  static #instances = new Map()

  static getProxy(nametag) {
    return CBProxy.#instances.get(nametag) || null
  }

  static stopProxy(nametag) {
    const proxy = CBProxy.#instances.get(nametag)
    if (proxy) {
      proxy.stop()
      CBProxy.#instances.delete(nametag)
    }
  }

  #server = null
  #port = 0
  #nametag = ''
  #state = {}
  #monitorTimer = null
  #reconnectTimer = null
  #stopped = false
  #proxyDead = false
  #onRefreshUrl = null
  #selectedResolution = null
  #lastMasterTime = 0
  #segCache = new Map()
  #prefetchActive = 0
  #prefetchQueue = []
  createdAt = 0

  constructor(
    nametag,
    streamUrl,
    roomUrl,
    proxy = '',
    onRefreshUrl = null,
    selectedResolution = null
  ) {
    this.#nametag = nametag
    this.#onRefreshUrl = onRefreshUrl
    this.#selectedResolution = selectedResolution
    this.createdAt = Date.now()
    this.#state = {
      streamUrl,
      headers: {
        'User-Agent': IPAD_UA,
        Referer: roomUrl
      },
      proxy,
      urlMap: {},
      windows: {},
      chunklistCache: {},
      segCdnUrls: {},
      latestSeg: {},
      lastRefresh: 0,
      lastRequest: Date.now(),
      requestCount: 0,
      reconnecting: false,
      stopping: false,
      terminal: false,
      masterBody: Buffer.from('#EXTM3U\n#EXT-X-VERSION:3\n', 'utf-8')
    }
  }

  get port() {
    return this.#port
  }
  get url() {
    return `http://127.0.0.1:${this.#port}/master.m3u8`
  }
  get stopped() {
    return this.#stopped
  }

  async start() {
    this.#server = http.createServer((req, res) => {
      this.#handle(req, res).catch((err) => {
        // Logger.error(`CBProxy unhandled error for ${this.#nametag}:`, err.message)
        if (!res.headersSent) {
          res.writeHead(500)
          res.end()
        }
      })
    })

    return new Promise((resolve, reject) => {
      this.#server.listen(0, '127.0.0.1', async () => {
        this.#port = this.#server.address().port
        // Logger.info(`CBProxy started for ${this.#nametag} on port ${this.#port}`)

        for (let i = 1; i <= 5; i++) {
          try {
            await this.#buildInitialState()
            // Logger.info(`CBProxy initial build OK for ${this.#nametag}`)
            break
          } catch (err) {
            // Logger.error(`CBProxy initial build attempt ${i}/5 failed for ${this.#nametag}: ${err.message}`)
            if (i < 5) await new Promise((r) => setTimeout(r, 2000))
            else {
              this.#server.close()
              reject(new Error(`CBProxy initial build failed after 5 attempts: ${err.message}`))
              return
            }
          }
        }

        this.#startMonitor()
        CBProxy.#instances.set(this.#nametag, this)
        resolve(this.#port)
      })

      this.#server.on('error', (err) => {
        // Logger.error(`CBProxy server error for ${this.#nametag}:`, err.message)
        reject(err)
      })
    })
  }

  stop() {
    if (this.#stopped) return
    this.#stopped = true
    this.#state.stopping = true
    this.#segCache.clear()
    this.#prefetchQueue = []
    // Logger.info(`CBProxy stopping for ${this.#nametag}`)
    if (this.#monitorTimer) {
      clearInterval(this.#monitorTimer)
      this.#monitorTimer = null
    }
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    this.#server?.close()
    CBProxy.#instances.delete(this.#nametag)
  }

  async #transport(urlStr, headers, proxyUrl) {
    if (ImpitCtor) {
      return getImpitClient(proxyUrl).fetch(urlStr, { headers })
    }
    if (proxyUrl) {
      return undiciFetch(urlStr, {
        headers,
        dispatcher: getProxyAgent(proxyUrl),
        signal: AbortSignal.timeout(8000)
      })
    }
    return undiciFetch(urlStr, {
      headers,
      dispatcher: sharedAgent,
      signal: AbortSignal.timeout(10000)
    })
  }

  async #fetchUpstream(urlStr) {
    const proxy = this.#state.proxy
    const headers = { ...this.#state.headers }
    const proxyUrl = proxy ? (proxy.includes('://') ? proxy : `http://${proxy}`) : null

    if (proxyUrl && !this.#proxyDead) {
      try {
        const res = await this.#transport(urlStr, headers, proxyUrl)
        if (res.ok) return res
        await drain(res)
        this.#proxyDead = true
      } catch (err) {
        this.#proxyDead = true
      }
    }

    const res = await this.#transport(urlStr, headers, null)
    if (!res.ok) {
      await drain(res)
      throw new Error(`HTTP ${res.status} from ${urlStr.split('?')[0]}`)
    }
    return res
  }

  async #fetchBody(urlStr) {
    const res = await this.#fetchUpstream(urlStr)
    const raw = Buffer.from(await res.arrayBuffer())
    const body = await decompressBody(raw, res)
    return body.toString('utf-8').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  }

  async #fetchRaw(urlStr) {
    const res = await this.#fetchUpstream(urlStr)
    const raw = Buffer.from(await res.arrayBuffer())
    const body = await decompressBody(raw, res)
    const ct = res.headers.get('content-type') || 'video/mp4'
    return { body, ct }
  }

  // The mmcdn edge paces each connection to ~2-3 Mbps: a single 0.8s part
  // takes ~0.9s to arrive, so a purely sequential demuxer falls behind the
  // ~6.4s live window and segments expire ("skipping segments ahead").
  // Aggregate throughput scales with parallelism (~9 Mbps at 5 streams),
  // so every chunklist snapshot speculatively prefetches its parts and
  // segments (max 6 concurrent) into a small URL-keyed cache. Demuxer
  // requests then hit memory instead of the network.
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
      if (this.#prefetchActive < 8) run()
      else this.#prefetchQueue.push(run)
    })
  }

  #prefetchSegment(urlStr) {
    if (this.#stopped || !urlStr || !isTrustedUrl(urlStr)) return
    if (this.#segCache.has(urlStr)) return
    // Each snapshot carries ~20 media URLs across both renditions and the
    // demuxer consumes them over several seconds while new snapshots keep
    // arriving; a small cap evicts parts before the demuxer asks for them,
    // forcing slow live fetches and expired-segment skips. Keep a larger
    // working set and evict the oldest *resolved* entries first.
    while (this.#segCache.size >= 96) {
      let evicted = false
      for (const [k, v] of this.#segCache) {
        if (!v || typeof v.then !== 'function') continue
        // Only evict entries whose fetch already settled: track via flag
        if (v._settled) {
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
    p.catch((e) => {
      dbg(`prefetch FAIL ${urlStr.split('/').pop().split('?')[0]}: ${e.message}`)
      if (this.#segCache.get(urlStr) === p) this.#segCache.delete(urlStr)
    })
  }

  #prefetchFromChunklist(absolutized) {
    // Only segment lines and the MAP (init) URI: the demuxer consumes
    // complete segments from the window; EXT-X-PART / PRELOAD-HINT parts
    // are fetched live on demand if ever requested. Prefetching parts
    // burned most of the upstream bandwidth on media never used.
    for (const line of absolutized.split('\n')) {
      const t = line.trim()
      if (!t) continue
      if (!t.startsWith('#') && t.includes('.m4s')) {
        this.#prefetchSegment(t)
      } else if (t.startsWith('#EXT-X-MAP:')) {
        for (const m of t.matchAll(/URI="(https?:\/\/[^"]+\.m4s[^"]*)"/gi)) {
          this.#prefetchSegment(m[1])
        }
      }
    }
  }

  // The upstream LL-HLS window is only ~4 segments (~6.4s). The demuxer
  // polls at its own pace; whenever it falls behind that window the next
  // segments have "expired" and it skips them, leaving holes in the
  // recording. Fuse successive snapshots into a rolling 16-segment
  // window per rendition so the demuxer never sees an expiration.
  // Segments are prefetched while still inside the upstream window, so
  // upstream retention limits don't matter.
  #mergeSnapshot(name, absolutized) {
    const lines = absolutized.split('\n')
    const seqBase = parseInt(
      lines.find((l) => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'))?.split(':')[1] || '0',
      10
    )
    const headerPrefixes = [
      '#EXT-X-VERSION',
      '#EXT-X-TARGETDURATION',
      '#EXT-X-PART-INF',
      '#EXT-X-SERVER-CONTROL',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      '#EXT-X-MAP',
      '#EXT-X-PLAYLIST-TYPE'
    ]
    const headerLines = lines.filter((l) => headerPrefixes.some((p) => l.startsWith(p)))
    const tailParts = []
    let tailPreload = null
    const parsed = []
    let pendingPdt = null
    let pendingExtinf = null
    let idx = 0
    for (const raw of lines) {
      const line = raw.trim()
      if (!line) continue
      if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) pendingPdt = line
      else if (line.startsWith('#EXTINF:')) pendingExtinf = line
      else if (line.startsWith('#EXT-X-PART:')) tailParts.push(line)
      else if (line.startsWith('#EXT-X-PRELOAD-HINT:')) tailPreload = line
      else if (!line.startsWith('#')) {
        parsed.push({ seq: seqBase + idx, pdt: pendingPdt, extinf: pendingExtinf, uri: line })
        idx++
        pendingPdt = null
        pendingExtinf = null
      }
    }
    if (!parsed.length) return absolutized

    let win = this.#state.windows[name]
    if (!win) {
      win = { segments: new Map() }
      this.#state.windows[name] = win
    }
    for (const rec of parsed) win.segments.set(rec.seq, rec)
    while (win.segments.size > 16) {
      win.segments.delete(win.segments.keys().next().value)
    }

    const seqs = [...win.segments.keys()].sort((a, b) => a - b)
    const out = ['#EXTM3U', ...headerLines, `#EXT-X-MEDIA-SEQUENCE:${seqs[0]}`]
    for (const seq of seqs) {
      const rec = win.segments.get(seq)
      if (rec.pdt) out.push(rec.pdt)
      out.push(rec.extinf || '#EXTINF:1.600000,')
      out.push(rec.uri)
    }
    out.push(...tailParts)
    if (tailPreload) out.push(tailPreload)
    return out.join('\n')
  }

  #absolutize(text, baseUrl) {
    let result = text
    result = result.replace(/^(?!https?:\/\/)(?!#)(.+)$/gm, (m, p1) => {
      try {
        return new URL(p1, baseUrl).href
      } catch {
        return p1
      }
    })
    result = result.replace(/URI="(?!https?:\/\/)(.*?)"/gi, (m, p1) => {
      try {
        return `URI="${new URL(p1, baseUrl).href}"`
      } catch {
        return m
      }
    })
    return result
  }

  // The upstream master carries separate AUDIO groups per rendition family
  // (e.g. audio_aac_128 only on 1080p, audio_aac_96 on the rest). ffmpeg's
  // HLS demuxer exposes every EXT-X-MEDIA rendition as its own stream but
  // only downloads segments for the selected variant's group, leaving an
  // empty audio track in the recording and doubling parallel segment load.
  // Collapse to a single audio group (the one the best kept variant uses).
  #normalizeSingleAudioGroup(lines) {
    let chosenGroup = null
    let bestBw = -1
    for (const line of lines) {
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue
      const audio = line.match(/AUDIO="([^"]+)"/)?.[1]
      if (!audio) continue
      const bw = parseInt(line.match(/BANDWIDTH=(\d+)/)?.[1] || '0', 10)
      if (bw > bestBw) {
        bestBw = bw
        chosenGroup = audio
      }
    }
    if (!chosenGroup) return lines

    const mediaLines = lines.filter(
      (l) =>
        l.startsWith('#EXT-X-MEDIA:') &&
        /TYPE=AUDIO\b/.test(l) &&
        l.includes(`GROUP-ID="${chosenGroup}"`)
    )
    const chosenRendition =
      mediaLines.find((l) => /\bDEFAULT=YES\b/.test(l)) || mediaLines[0] || null
    if (!chosenRendition) return lines

    return lines
      .filter((line) => {
        if (line.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO\b/.test(line)) {
          return line === chosenRendition
        }
        if (line.startsWith('#EXT-X-STREAM-INF:') && line.includes('AUDIO="')) {
          return line.replace(/AUDIO="[^"]+"/, `AUDIO="${chosenGroup}"`)
        }
        return line
      })
      .map((line) =>
        line.startsWith('#EXT-X-STREAM-INF:')
          ? line.replace(/AUDIO="[^"]+"/, `AUDIO="${chosenGroup}"`)
          : line
      )
  }

  // Some streams offer the same resolution at two frame rates (720p30 and
  // 720p60). Keeping both makes ffmpeg's demuxer flip between variants
  // mid-recording (extra init/segments, second video stream, lag). After
  // bandwidth sorting the first block per RESOLUTION is the best one.
  #dedupeVariantsByResolution(lines) {
    const seen = new Set()
    const out = []
    let skipNextUri = false
    for (const line of lines) {
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const resKey = line.match(/RESOLUTION=(\d+x\d+)/)?.[1]
        if (resKey && seen.has(resKey)) {
          skipNextUri = true
          continue
        }
        if (resKey) seen.add(resKey)
        skipNextUri = false
        out.push(line)
        continue
      }
      if (skipNextUri) {
        skipNextUri = false
        continue
      }
      out.push(line)
    }
    return out
  }

  #rewriteMasterForClient(absolutized) {
    const lines = absolutized.split('\n')
    const inputStreamInfCount = lines.filter((l) => l.startsWith('#EXT-X-STREAM-INF:')).length
    const filtered = this.#selectedResolution
      ? this.#filterByResolution(lines, this.#selectedResolution)
      : lines
    const sorted = this.#normalizeSingleAudioGroup(
      this.#dedupeVariantsByResolution(this.#sortByBandwidthDescending(filtered))
    )

    let result = sorted.join('\n')
    result = result.replace(/^(https?:\/\/[^\s]+\.m3u8[^\s]*)$/gm, (m, url) => {
      const nm = CHUNKLIST_NAME_RE.exec(url)
      if (!nm) return url
      return `http://127.0.0.1:${this.#port}/chunklist?name=${nm[1]}`
    })
    result = result.replace(/URI="(https?:\/\/[^"]+\.m3u8[^"]*)"/gi, (m, url) => {
      const nm = CHUNKLIST_NAME_RE.exec(url)
      if (!nm) return m
      return `URI="http://127.0.0.1:${this.#port}/chunklist?name=${nm[1]}"`
    })
    const outputStreamInfCount = result
      .split('\n')
      .filter((l) => l.startsWith('#EXT-X-STREAM-INF:')).length
    if (inputStreamInfCount !== outputStreamInfCount) {
      // Logger.warn(`CBProxy rewriteMaster: stream-inf count changed ${inputStreamInfCount} → ${outputStreamInfCount} for ${this.#nametag}`)
    }
    return result
  }

  #filterByResolution(lines, targetRes) {
    const target = targetRes.toString().trim()
    const targetHeight = parseInt(target) || 0
    const targetFull = target.includes('x') ? target : null

    const streamBlocks = []
    let current = []
    for (const line of lines) {
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        if (current.length > 0) streamBlocks.push(current)
        current = [line]
      } else if (current.length > 0 && !line.startsWith('#EXT')) {
        current.push(line)
      } else {
        if (current.length > 0) {
          streamBlocks.push(current)
          current = []
        }
        streamBlocks.push([line])
      }
    }
    if (current.length > 0) streamBlocks.push(current)

    const matched = streamBlocks.filter((block) => {
      if (!block[0].startsWith('#EXT-X-STREAM-INF:')) return true
      const resMatch = block[0].match(/RESOLUTION=(\d+x\d+)/)
      if (!resMatch) return false
      const [, res] = resMatch
      if (targetFull) return res === targetFull
      const height = parseInt(res.split('x')[1])
      return height === targetHeight
    })

    const streamMatchCount = matched.filter((block) =>
      block[0].startsWith('#EXT-X-STREAM-INF:')
    ).length
    if (streamMatchCount === 0) {
      // Logger.warn(`CBProxy resolution ${targetRes} not found, using all variants`)
      return lines
    }
    return matched.flat()
  }

  #sortByBandwidthDescending(lines) {
    const streamBlocks = []
    let current = []
    for (const line of lines) {
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        if (current.length > 0) streamBlocks.push(current)
        current = [line]
      } else if (current.length > 0 && !line.startsWith('#EXT')) {
        current.push(line)
      } else {
        if (current.length > 0) {
          streamBlocks.push(current)
          current = []
        }
        streamBlocks.push([line])
      }
    }
    if (current.length > 0) streamBlocks.push(current)

    streamBlocks.sort((a, b) => {
      const bwA = parseInt((a[0].match(/BANDWIDTH=(\d+)/) || [])[1] || '0')
      const bwB = parseInt((b[0].match(/BANDWIDTH=(\d+)/) || [])[1] || '0')
      return bwB - bwA
    })

    const result = []
    const nonStream = []
    for (const block of streamBlocks) {
      if (block[0].startsWith('#EXT-X-STREAM-INF:')) {
        result.push(...block)
      } else {
        nonStream.push(...block)
      }
    }
    return [...nonStream, ...result]
  }

  #rewriteChunklistForClient(absolutized) {
    let result = absolutized
    result = result.replace(/^(https?:\/\/[^\s]+\.m4s[^\s]*)$/gm, (m, url) => {
      const fname = fileNameOf(url)
      return `http://127.0.0.1:${this.#port}/segment/${fname}?url=${encodeURIComponent(url)}`
    })
    result = result.replace(/URI="(https?:\/\/[^"]+\.m4s[^"]*)"/gi, (m, url) => {
      const fname = fileNameOf(url)
      return `URI="http://127.0.0.1:${this.#port}/segment/${fname}?url=${encodeURIComponent(url)}"`
    })
    result = result.replace(/URI="(https?:\/\/[^"]+\.m3u8[^"]*)"/gi, (m, url) => {
      const nm = CHUNKLIST_NAME_RE.exec(url)
      if (!nm) return m
      return `URI="http://127.0.0.1:${this.#port}/chunklist?name=${nm[1]}"`
    })
    return result
  }

  #harvestSegmentMaps(absolutized, typeKey) {
    for (const line of absolutized.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('.m4s')) continue
      const segName = fileNameOf(trimmed)
      this.#state.segCdnUrls[segName] = trimmed
      if (typeKey) this.#state.latestSeg[typeKey] = trimmed
    }
  }

  async #buildInitialState() {
    const text = await this.#fetchBody(this.#state.streamUrl)
    // Logger.info(`CBProxy raw upstream (${text.length}B) for ${this.#nametag}: ${text.substring(0, 600)}`)
    if (
      !text.includes('#EXTINF') &&
      !text.includes('chunklist') &&
      !text.includes('#EXT-X-STREAM-INF')
    ) {
      throw new Error('master playlist has no valid content')
    }
    const base = baseUrlOf(this.#state.streamUrl)
    const absolutized = this.#absolutize(text, base)
    this.#state.urlMap = harvestChunklistMap(absolutized)
    const rewritten = this.#rewriteMasterForClient(absolutized)
    const hasStreamInf = rewritten.includes('#EXT-X-STREAM-INF')
    // Logger.info(`CBProxy build initial: urlMap keys=${Object.keys(this.#state.urlMap).join(',')} hasStreamInf=${hasStreamInf}`)
    this.#state.masterBody = Buffer.from(rewritten, 'utf-8')
  }

  async #refreshStreamUrl() {
    if (!this.#onRefreshUrl) return null
    try {
      // Logger.info(`CBProxy requesting new stream URL for ${this.#nametag} (proxy dead=${this.#proxyDead})`)
      const newUrl = await this.#onRefreshUrl(this.#nametag, '')
      if (newUrl && newUrl !== this.#state.streamUrl) {
        // Logger.info(`CBProxy got new stream URL for ${this.#nametag}: ${newUrl.split('?')[0]}`)
        this.#state.streamUrl = newUrl
        this.#proxyDead = false
        return newUrl
      }
      if (newUrl) {
        this.#state.streamUrl = newUrl
        this.#proxyDead = false
        return newUrl
      }
    } catch (err) {
      // Logger.error(`CBProxy refreshStreamUrl failed for ${this.#nametag}: ${err.message}`)
    }
    return null
  }

  async #refreshSession() {
    const now = Date.now()
    if (now - this.#state.lastRefresh < 2000) return false
    this.#state.lastRefresh = now

    try {
      let text = await this.#fetchBody(this.#state.streamUrl)
      if (
        !text.includes('#EXTINF') &&
        !text.includes('chunklist') &&
        !text.includes('#EXT-X-STREAM-INF')
      ) {
        if (this.#proxyDead) {
          const newUrl = await this.#refreshStreamUrl()
          if (newUrl) text = await this.#fetchBody(newUrl)
        }
        if (
          !text.includes('#EXTINF') &&
          !text.includes('chunklist') &&
          !text.includes('#EXT-X-STREAM-INF')
        ) {
          throw new Error('refresh got invalid content')
        }
      }

      const base = baseUrlOf(this.#state.streamUrl)
      const absolutized = this.#absolutize(text, base)
      const newMap = harvestChunklistMap(absolutized)

      Object.assign(this.#state.urlMap, newMap)
      this.#state.chunklistCache = {}
      // NOTE: merged windows intentionally survive a session refresh.
      // Clearing them shrinks the served playlist back to the upstream
      // 4-segment window, and the demuxer then skips the segments that
      // fell out — exactly the holes this proxy exists to prevent.
      // Records are keyed by media sequence, so a rotated session only
      // overwrites/adds newer entries.
      this.#state.segCdnUrls = {}
      this.#state.latestSeg = {}
      this.#state.masterBody = Buffer.from(this.#rewriteMasterForClient(absolutized), 'utf-8')

      // Logger.info(`CBProxy session refreshed for ${this.#nametag} keys=${Object.keys(newMap).join(',')}`)
      return true
    } catch (err) {
      if (this.#proxyDead) {
        const newUrl = await this.#refreshStreamUrl()
        if (newUrl) {
          try {
            const text = await this.#fetchBody(newUrl)
            const base = baseUrlOf(newUrl)
            const absolutized = this.#absolutize(text, base)
            const newMap = harvestChunklistMap(absolutized)

            Object.assign(this.#state.urlMap, newMap)
            this.#state.chunklistCache = {}
            // NOTE: merged windows intentionally survive a session refresh.
            // Clearing them shrinks the served playlist back to the upstream
            // 4-segment window, and the demuxer then skips the segments that
            // fell out — exactly the holes this proxy exists to prevent.
            // Records are keyed by media sequence, so a rotated session only
            // overwrites/adds newer entries.
            this.#state.segCdnUrls = {}
            this.#state.latestSeg = {}
            this.#state.masterBody = Buffer.from(this.#rewriteMasterForClient(absolutized), 'utf-8')

            // Logger.info(`CBProxy session refreshed (new URL) for ${this.#nametag} keys=${Object.keys(newMap).join(',')}`)
            return true
          } catch (err2) {
            // Logger.error(`CBProxy refresh with new URL failed for ${this.#nametag}: ${err2.message}`)
          }
        }
      }
      // Logger.error(`CBProxy refresh failed for ${this.#nametag}: ${err.message}`)
      return false
    }
  }

  #triggerReconnect(reason) {
    if (this.#state.reconnecting || this.#state.stopping || this.#state.terminal) return
    this.#state.reconnecting = true
    // Logger.info(`CBProxy reconnect triggered for ${this.#nametag}: ${reason}`)

    let attempt = 0
    const tryReconnect = async () => {
      if (this.#state.stopping || this.#state.terminal) {
        this.#state.reconnecting = false
        return
      }
      attempt++
      if (attempt > 5) {
        // Logger.error(`CBProxy reconnect exhausted for ${this.#nametag}`)
        this.#state.reconnecting = false
        this.#state.terminal = true
        return
      }

      const ok = await this.#refreshSession()
      if (ok) {
        // Logger.info(`CBProxy reconnect OK for ${this.#nametag} attempt ${attempt}`)
        this.#state.reconnecting = false
        return
      }

      this.#reconnectTimer = setTimeout(tryReconnect, 2000)
    }

    tryReconnect()
  }

  async #handle(req, res) {
    const parsedUrl = new URL(req.url, `http://127.0.0.1:${this.#port}`)
    const pathname = parsedUrl.pathname

    this.#state.lastRequest = Date.now()
    this.#state.requestCount++

    if (pathname === '/chunklist') {
      // Logger.info(`CBProxy req #${this.#state.requestCount} ${pathname}${parsedUrl.search} for ${this.#nametag}`)
      await this.#handleChunklist(parsedUrl, res)
    } else if (pathname.startsWith('/segment')) {
      // Logger.info(`CBProxy req #${this.#state.requestCount} ${pathname}${parsedUrl.search} for ${this.#nametag}`)
      await this.#handleSegment(parsedUrl, res, req)
    } else {
      const now = Date.now()
      const sinceLast = now - this.#lastMasterTime
      if (sinceLast < 500) {
        this.#sendHls(res, this.#state.masterBody)
        return
      }
      this.#lastMasterTime = now
      // Logger.info(`CBProxy master body (${this.#state.masterBody.length}B) for ${this.#nametag}: ${this.#state.masterBody.toString('utf-8').substring(0, 600)}`)
      this.#sendHls(res, this.#state.masterBody)
    }
  }

  async #handleChunklist(parsedUrl, res) {
    if (this.#state.terminal) {
      this.#sendHls(res, ENDLIST_BODY)
      return
    }

    const name = parsedUrl.searchParams.get('name')
    if (!name) {
      res.writeHead(400)
      res.end()
      return
    }

    let cdnUrl = this.#state.urlMap[name]
    if (!cdnUrl) {
      // The map may be stale (session rotated): refresh once before giving up.
      // Never serve ENDLIST here — to ffmpeg's live demuxer that means the
      // stream ended (VOD), which cuts the rendition for good.
      await this.#refreshSession()
      cdnUrl = this.#state.urlMap[name]
      if (!cdnUrl) {
        const cached = this.#state.chunklistCache[name]
        if (cached) {
          this.#sendHls(res, cached)
          return
        }
        res.writeHead(502)
        res.end()
        return
      }
    }

    try {
      const text = await this.#fetchBody(cdnUrl)
      const base = baseUrlOf(cdnUrl)
      const absolutized = this.#absolutize(text, base)
      this.#harvestSegmentMaps(absolutized, name)
      const merged = this.#mergeSnapshot(name, absolutized)
      const rewritten = this.#rewriteChunklistForClient(merged)
      const payload = Buffer.from(rewritten, 'utf-8')
      this.#state.chunklistCache[name] = payload
      this.#prefetchFromChunklist(merged)
      dbg(
        `chunklist OK ${name} cache=${this.#segCache.size} active=${this.#prefetchActive} queued=${this.#prefetchQueue.length}`
      )
      this.#sendHls(res, payload)
    } catch (err) {
      dbg(`chunklist FAIL ${name}: ${err.message} cache=${this.#segCache.size}`)
      this.#triggerReconnect(`chunklist fail name=${name}: ${err.message}`)

      if (this.#state.stopping || this.#state.terminal) {
        // Only a genuinely finished proxy may signal ENDLIST so ffmpeg
        // finalizes the file cleanly instead of error-looping.
        if (this.#state.terminal) this.#sendHls(res, ENDLIST_BODY)
        else {
          res.writeHead(502)
          res.end()
        }
        return
      }

      const cached = this.#state.chunklistCache[name]
      if (cached) {
        dbg(`chunklist serving STALE cache ${name} after error`)
        this.#sendHls(res, cached)
        return
      }

      // Transient upstream failure with nothing cached: 502 lets the
      // demuxer retry this playlist instead of treating it as finished.
      res.writeHead(502)
      res.end()
    }
  }

  // Stream the upstream body instead of buffering the whole segment first:
  // buffering makes time-to-first-byte equal the full download time of
  // every ~0.8s LL-HLS part, which starves ffmpeg at the live edge
  // (freeze for a second or two, then a jump). No Content-Length is sent
  // because the transport may transparently decompress.
  async #streamSegment(urlStr, res, req) {
    const upstream = await this.#fetchUpstream(urlStr)
    res.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') || 'video/mp4',
      'Cache-Control': 'no-cache'
    })
    if (!upstream.body || typeof upstream.body.getReader !== 'function') {
      const buf = Buffer.from(await upstream.arrayBuffer())
      res.end(buf)
      return
    }
    const reader = upstream.body.getReader()
    const onClose = () => {
      reader.cancel().catch(() => {})
    }
    req?.once('close', onClose)
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!res.write(Buffer.from(value))) {
          await new Promise((r) => res.once('drain', r))
        }
      }
    } finally {
      req?.off?.('close', onClose)
    }
    res.end()
  }

  async #handleSegment(parsedUrl, res, req) {
    if (this.#state.terminal) {
      res.writeHead(410)
      res.end()
      return
    }

    const segUrl = parsedUrl.searchParams.get('url')
    if (!segUrl) {
      res.writeHead(400)
      res.end()
      return
    }
    if (!isTrustedUrl(segUrl)) {
      // Logger.warn(`CBProxy segment SSRF blocked: ${segUrl}`)
      res.writeHead(403)
      res.end()
      return
    }

    const segName = fileNameOf(segUrl)

    const cached = this.#segCache.get(segUrl)
    if (cached) {
      // LRU refresh: recently used entries survive eviction longest
      this.#segCache.delete(segUrl)
      this.#segCache.set(segUrl, cached)
      try {
        const { body, ct } = await cached
        dbg(`seg CACHE HIT ${segName}`)
        res.writeHead(200, { 'Content-Type': ct || 'video/mp4', 'Content-Length': body.length })
        res.end(body)
        return
      } catch (e) {
        dbg(`seg cache REJECTED ${segName}: ${e.message}`)
        /* fall through to live stream */
      }
    } else {
      dbg(
        `seg CACHE MISS ${segName} cache=${this.#segCache.size} active=${this.#prefetchActive} queued=${this.#prefetchQueue.length}`
      )
    }

    try {
      await this.#streamSegment(segUrl, res, req)
      return
    } catch (err) {
      dbg(`seg STREAM FAIL ${segName}: ${err.message}`)
      this.#triggerReconnect(`segment fail: ${segName}`)
      if (res.headersSent) {
        res.end()
        return
      }
    }

    // Same segment (same filename) harvested from a fresher chunklist
    // snapshot may carry a valid session token — retrying it is safe
    // because the content is identical.
    const fallback = this.#state.segCdnUrls[segName]
    if (fallback && fallback !== segUrl && isTrustedUrl(fallback)) {
      try {
        await this.#streamSegment(fallback, res, req)
        return
      } catch {
        if (res.headersSent) {
          res.end()
          return
        }
      }
    }

    // NOTE: previously a tier-3 fallback substituted the *latest* segment
    // for the requested one. That splices media with different timestamps
    // into the requested slot, producing exactly the audible cuts and
    // A/V jumps seen in recordings. Removed on purpose.
    if (!res.headersSent) {
      res.writeHead(502)
      res.end()
    }
  }

  #sendHls(res, data) {
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache'
    })
    res.end(data)
  }

  #startMonitor() {
    this.#monitorTimer = setInterval(() => {
      if (this.#state.stopping) {
        this.stop()
        return
      }
      const idle = Date.now() - this.#state.lastRequest
      if (idle > 30000 && this.#state.requestCount > 0) {
        // Logger.info(`CBProxy idle 30s, stopping for ${this.#nametag}`)
        this.stop()
      }
    }, 5000)
  }
}

export default CBProxy
