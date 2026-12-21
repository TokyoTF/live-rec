import http from 'node:http'
import Logger from './logger.class.js'

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Live Rec Web</title>
<style>
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,sans-serif;background:#111;color:#eee}
.layout{display:flex;min-height:100vh}
aside{width:200px;background:#1b1b1f;border-right:1px solid #2a2a30;padding:12px 10px;display:flex;flex-direction:column;gap:6px;transition:width .2s;position:sticky;top:0;height:100vh;flex-shrink:0}
aside.collapsed{width:64px}
aside .brand{display:flex;align-items:center;gap:8px;padding:4px 6px 12px;color:#fff}
aside.collapsed .lbl,aside.collapsed .brand-name{display:none}
.navbtn{display:flex;align-items:center;gap:10px;width:100%;padding:9px 10px;border-radius:8px;background:transparent;border:1px solid transparent;color:#9ca3af;cursor:pointer;font-size:14px;text-align:left}
.navbtn:hover{background:#26262c;color:#eee}
.navbtn.active{background:#2563eb;color:#fff}
.navbtn svg{flex-shrink:0}
.side-toggle{margin-top:auto;justify-content:center;color:#9ca3af}
.side-toggle svg{transition:transform .2s}
aside.collapsed .side-toggle svg{transform:rotate(180deg)}
main{flex:1;min-width:0}
header{padding:14px 18px;background:#1b1b1f;display:flex;justify-content:space-between;align-items:center;position:sticky;top:0;z-index:5}
h1{font-size:16px;margin:0}
.stats{display:flex;gap:10px;padding:12px 14px;flex-wrap:wrap}
.stat{background:#1b1b1f;border:1px solid #2a2a30;border-radius:10px;padding:10px 14px;min-width:110px}
.stat b{display:block;font-size:20px}
.stat span{color:#9ca3af;font-size:11px;text-transform:uppercase;letter-spacing:.05em}
.controls{display:flex;gap:8px;padding:0 14px 10px;flex-wrap:wrap;align-items:center}
.controls input[type=search]{background:#1b1b1f;border:1px solid #2a2a30;color:#eee;border-radius:8px;padding:7px 10px;min-width:180px}
.chip{background:#1b1b1f;border:1px solid #2a2a30;color:#9ca3af;border-radius:999px;padding:6px 12px;cursor:pointer;font-size:12px}
.chip.active{background:#374151;color:#fff;border-color:#4b5563}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px;padding:0 14px 18px}
.card{background:#1b1b1f;border:1px solid #2a2a30;border-radius:10px;overflow:hidden}
.card .thumb{aspect-ratio:16/9;background:#000 center/cover no-repeat;display:flex;align-items:flex-end;justify-content:flex-end;padding:6px}
.card .body{padding:10px 12px}
.dot{width:9px;height:9px;border-radius:50%;background:#555;display:inline-block;margin-right:7px}
.dot.online{background:#4ade80}.dot.rec{background:#ef4444;animation:pulse 1.2s infinite}.dot.private{background:#f59e0b}.dot.offline{background:#6b7280}
@keyframes pulse{50%{opacity:.35}}
.badge{font-size:10px;padding:2px 7px;border-radius:999px;background:#000a;color:#fff}
button.act{border-radius:8px;padding:7px 12px;cursor:pointer;border:1px solid #3a3a42;background:#2a2a30;color:#eee;font-size:12px}
button.rec{background:#b91c1c;border-color:#991b1b}
button.stop{background:#374151}
a.site{color:#60a5fa;text-decoration:none;font-size:12px}
.meta{color:#9ca3af;font-size:12px}
.row{display:flex;justify-content:space-between;align-items:center;gap:8px}
.empty{color:#9ca3af;padding:18px}
@media (max-width:640px){
  aside{width:64px;padding:12px 6px}
  aside .lbl,aside .brand-name{display:none}
  .navbtn{justify-content:center}
}
</style></head><body>
<div class="layout">
  <aside id="sidebar">
    <div class="brand">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 8-6 4 6 4V8Z"/><rect width="14" height="12" x="2" y="6" rx="2"/></svg>
      <span class="brand-name" style="font-weight:600">Live Rec</span>
    </div>
    <button class="navbtn active" id="nav-models">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
      <span class="lbl">Models</span>
    </button>
    <button class="navbtn" id="nav-stats">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/></svg>
      <span class="lbl">Stats</span>
    </button>
    <button class="navbtn side-toggle" id="sideToggle" title="Collapse menu">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m11 17-5-5 5-5"/><path d="m18 17-5-5 5-5"/></svg>
    </button>
  </aside>

  <main>
    <header><h1 id="pageTitle">Models</h1><span id="clock" class="meta"></span></header>

    <section id="view-models">
      <div class="stats" id="statsRow"></div>
      <div class="controls">
        <input type="search" id="search" placeholder="Search model or provider…">
        <button class="chip active" data-f="all">All</button>
        <button class="chip" data-f="online">Online</button>
        <button class="chip" data-f="recording">Recording</button>
        <button class="chip" data-f="private">Private</button>
        <button class="chip" data-f="offline">Offline</button>
      </div>
      <div class="grid" id="list"></div>
    </section>

    <section id="view-stats" style="display:none">
      <div class="stats" id="statsBig"></div>
      <div id="statsDetail" style="padding:0 14px 18px"></div>
    </section>
  </main>
</div>

<script>
const token = new URLSearchParams(location.search).get('token') || localStorage.getItem('lr-token') || '';
if (token) localStorage.setItem('lr-token', token);
const sidebar = document.getElementById('sidebar');
if (localStorage.getItem('lr-sidebar-collapsed') === '1') sidebar.classList.add('collapsed');
document.getElementById('sideToggle').onclick = () => {
  const c = sidebar.classList.toggle('collapsed');
  localStorage.setItem('lr-sidebar-collapsed', c ? '1' : '0');
};
let filter = 'all', query = ''; let allRecs = [];
function fmt(ms){const s=Math.floor((ms||0)/1000);const h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;return h?h+'h '+m+'m':(m?m+'m '+x+'s':x+'s')}
function fmtBytes(b){if(!b)return '0 B';const u=['B','KB','MB','GB','TB'];let i=0;while(b>=1024&&i<4){b/=1024;i++}return b.toFixed(1)+' '+u[i]}
async function api(path, opts={}) {
  const r = await fetch(path, {...opts, headers:{'Content-Type':'application/json', ...(token?{'x-token':token}:{})}});
  if (!r.ok) throw new Error('HTTP '+r.status);
  return r.json().catch(()=>({}));
}
function esc(s){return String(s||'').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function statusRank(r){
  if (r.recording || r.statusRec) return 0;
  if (r.status === 'online') return 1;
  if (r.status === 'private') return 2;
  if (!r.status || r.status === 'unknown') return 3;
  if (r.status === 'offline') return 4;
  return 5;
}
function sortModels(list){
  return [...list].sort((a,b) => (statusRank(a)-statusRank(b)) || String(a.nametag).localeCompare(String(b.nametag)));
}
function matches(r) {
  const q = query.toLowerCase();
  if (q && !(r.nametag+' '+r.provider).toLowerCase().includes(q)) return false;
  if (filter === 'all') return true;
  if (filter === 'recording') return !!r.statusRec;
  return r.status === filter;
}
function render() {
  const list = document.getElementById('list');
  const recs = sortModels(allRecs.filter(matches));
  if (!recs.length) { list.innerHTML = '<div class="empty">No models match.</div>'; return; }
  list.innerHTML = recs.map(r => {
    const dotCls = r.recording ? 'rec' : (r.status === 'online' ? 'online' : (r.status === 'private' ? 'private' : 'offline'));
    const btn = r.statusRec
      ? '<button class="act stop" data-stop="'+esc(r.nametag)+'|'+esc(r.provider)+'">STOP</button>'
      : '<button class="act rec" data-start="'+esc(r.nametag)+'|'+esc(r.provider)+'">REC</button>';
    const thumb = r.thumb ? '<div class="thumb" style="background-image:url('+esc(r.thumb)+')"><span class="badge">'+esc(r.status||'')+'</span></div>' : '<div class="thumb"><span class="badge">'+esc(r.status||'')+'</span></div>';
    const res = (r.resolutions||[]).length ? '<div class="meta">'+[...new Set(r.resolutions)].sort((a,b)=>b-a).map(h=>h+'p').join(' · ')+'</div>' : '';
    const site = r.domain ? '<a class="site" target="_blank" rel="noreferrer" href="https://'+esc(r.domain)+'/'+esc(r.nametag)+'">Site ↗</a>' : '';
    const time = r.statusRec ? '<div class="meta">'+fmt(r.timeRec)+(r.paused?' (paused)':'')+' · '+fmtBytes(r.fileSize)+'</div>' : '';
    return '<div class="card">'+thumb+'<div class="body"><div class="row"><div><span class="dot '+dotCls+'"></span><b>'+esc(r.nametag)+'</b> <span class="meta">'+esc(r.provider)+'</span>'+res+time+'</div></div><div class="row" style="margin-top:8px">'+btn+site+'</div></div></div>';
  }).join('');
  list.querySelectorAll('[data-start]').forEach(b => b.onclick = async () => { const [n,p]=b.dataset.start.split('|'); await api('/api/start',{method:'POST',body:JSON.stringify({nametag:n,provider:p})}); load(); });
  list.querySelectorAll('[data-stop]').forEach(b => b.onclick = async () => { const [n,p]=b.dataset.stop.split('|'); await api('/api/stop',{method:'POST',body:JSON.stringify({nametag:n,provider:p})}); load(); });
}
function statCard(v, label) { return '<div class="stat"><b>'+v+'</b><span>'+label+'</span></div>'; }
async function loadStats() {
  try {
    const s = await api('/api/stats');
    document.getElementById('statsRow').innerHTML =
      statCard(s.online ?? 0, 'Online') + statCard(s.recording ?? 0, 'Recording') +
      statCard(s.private ?? 0, 'Private') + statCard(s.models ?? 0, 'Models') +
      statCard(fmtBytes(s.totalSizeBytes || 0), 'Active size');
    document.getElementById('statsBig').innerHTML =
      statCard(s.models ?? 0, 'Models') + statCard(s.online ?? 0, 'Online') +
      statCard(s.recording ?? 0, 'Recording') + statCard(s.paused ?? 0, 'Paused') +
      statCard(s.private ?? 0, 'Private') + statCard(s.offline ?? 0, 'Offline') +
      statCard(s.notExist ?? 0, 'Not exist') + statCard(fmt((s.uptimeSec || 0) * 1000), 'App uptime') +
      statCard(fmtBytes(s.totalSizeBytes || 0), 'Active recording size');
    const byProvider = {};
    allRecs.forEach(r => { byProvider[r.provider] = byProvider[r.provider] || {n:0,on:0,rec:0}; byProvider[r.provider].n++; if (r.status==='online') byProvider[r.provider].on++; if (r.recording) byProvider[r.provider].rec++; });
    document.getElementById('statsDetail').innerHTML = '<h3 style="margin:4px 0 8px">By provider</h3>' +
      Object.entries(byProvider).map(([p,v]) => '<div class="card" style="margin:0 0 8px"><div class="body row"><b>'+esc(p)+'</b><span class="meta">'+v.n+' models · '+v.on+' online · '+v.rec+' recording</span></div></div>').join('');
  } catch(e) {}
}
async function load() {
  try {
    const d = await api('/api/state');
    allRecs = d.recordings || [];
    render();
  } catch(e) { document.getElementById('list').innerHTML = '<div class="empty">Error: '+esc(e.message)+'</div>'; }
  loadStats();
}
document.querySelectorAll('.chip').forEach(c => c.onclick = () => {
  document.querySelectorAll('.chip').forEach(x => x.classList.remove('active'));
  c.classList.add('active'); filter = c.dataset.f; render();
});
document.getElementById('search').addEventListener('input', e => { query = e.target.value; render(); });
function showView(v) {
  document.getElementById('view-models').style.display = v === 'models' ? '' : 'none';
  document.getElementById('view-stats').style.display = v === 'stats' ? '' : 'none';
  document.getElementById('nav-models').classList.toggle('active', v === 'models');
  document.getElementById('nav-stats').classList.toggle('active', v === 'stats');
  document.getElementById('pageTitle').textContent = v === 'models' ? 'Models' : 'Stats';
}
document.getElementById('nav-models').onclick = () => showView('models');
document.getElementById('nav-stats').onclick = () => showView('stats');
setInterval(load, 3000); load();
setInterval(() => { document.getElementById('clock').textContent = new Date().toLocaleTimeString(); }, 1000);
</script></body></html>`

function statusRank(r) {
  if (r.recording || r.statusRec) return 0
  if (r.status === 'online') return 1
  if (r.status === 'private') return 2
  if (!r.status || r.status === 'unknown') return 3
  if (r.status === 'offline') return 4
  return 5
}

export default class WebDashboard {
  #server = null
  #port = 8787
  #token = ''
  #getState = null
  #getStats = null
  #onStart = null
  #onStop = null
  #onAdd = null
  #onRemove = null
  #onShutdown = null

  constructor({ port, token, getState, getStats, onStart, onStop, onAdd, onRemove, onShutdown }) {
    this.#port = port || 8787
    this.#token = token || ''
    this.#getState = getState
    this.#getStats = getStats || null
    this.#onStart = onStart
    this.#onStop = onStop
    this.#onAdd = onAdd || null
    this.#onRemove = onRemove || null
    this.#onShutdown = onShutdown || null
  }

  get port() {
    return this.#port
  }
  get running() {
    return !!this.#server
  }

  start() {
    if (this.#server) return Promise.resolve(this.#port)
    this.#server = http.createServer((req, res) => {
      this.#handle(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500)
          res.end()
        }
      })
    })
    return new Promise((resolve, reject) => {
      this.#server.on('error', reject)
      this.#server.listen(this.#port, '0.0.0.0', () => {
        Logger.info(`Web dashboard listening on http://0.0.0.0:${this.#port}`)
        resolve(this.#port)
      })
    })
  }

  stop() {
    if (this.#server) {
      this.#server.close()
      this.#server = null
    }
  }

  #authorized(req, parsedUrl) {
    if (!this.#token) return true
    return (
      req.headers['x-token'] === this.#token || parsedUrl.searchParams.get('token') === this.#token
    )
  }

  #json(res, code, obj) {
    const body = JSON.stringify(obj)
    res.writeHead(code, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body)
    })
    res.end(body)
  }

  // Online/recording models first, then alphabetical — the API contract
  // the dashboard UI also applies when rendering.
  #state() {
    const recs = this.#getState ? this.#getState() : []
    return [...recs].sort(
      (a, b) => statusRank(a) - statusRank(b) || String(a.nametag).localeCompare(String(b.nametag))
    )
  }

  #stats() {
    if (this.#getStats) {
      try {
        return this.#getStats()
      } catch {
        /* fall through */
      }
    }
    const recs = this.#state()
    return {
      models: recs.length,
      online: recs.filter((r) => r.status === 'online').length,
      recording: recs.filter((r) => r.recording).length,
      paused: recs.filter((r) => r.paused).length,
      private: recs.filter((r) => r.status === 'private').length,
      offline: recs.filter((r) => r.status === 'offline').length,
      notExist: recs.filter((r) => r.status === 'not exist').length,
      totalSizeBytes: recs.reduce((a, r) => a + (r.fileSize || 0), 0),
      uptimeSec: Math.floor(process.uptime()),
      updatedAt: Date.now()
    }
  }

  async #handle(req, res) {
    const parsedUrl = new URL(req.url, `http://127.0.0.1:${this.#port}`)
    if (parsedUrl.pathname === '/' || parsedUrl.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(PAGE)
      return
    }
    if (!parsedUrl.pathname.startsWith('/api/')) {
      res.writeHead(404)
      res.end()
      return
    }
    if (!this.#authorized(req, parsedUrl)) {
      this.#json(res, 401, { ok: false, error: 'unauthorized' })
      return
    }
    if (parsedUrl.pathname === '/api/state' && req.method === 'GET') {
      this.#json(res, 200, { ok: true, recordings: this.#state() })
      return
    }
    if (parsedUrl.pathname === '/api/models' && req.method === 'GET') {
      const f = (parsedUrl.searchParams.get('status') || 'all').toLowerCase()
      let recs = this.#state()
      if (f === 'recording') recs = recs.filter((r) => r.statusRec)
      else if (f !== 'all') recs = recs.filter((r) => (r.status || '') === f)
      this.#json(res, 200, { ok: true, filter: f, count: recs.length, models: recs })
      return
    }
    if (parsedUrl.pathname === '/api/stats' && req.method === 'GET') {
      this.#json(res, 200, { ok: true, stats: this.#stats() })
      return
    }
    if (
      ['/api/start', '/api/stop', '/api/add', '/api/remove', '/api/shutdown'].includes(
        parsedUrl.pathname
      ) &&
      req.method === 'POST'
    ) {
      let body = ''
      req.on('data', (c) => {
        body += c
      })
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}')
          if (parsedUrl.pathname === '/api/shutdown') {
            this.#json(res, 200, { ok: true })
            await this.#onShutdown?.()
            return
          }
          const { nametag, provider } = payload
          if (!nametag || !provider) {
            this.#json(res, 400, { ok: false, error: 'nametag/provider required' })
            return
          }
          if (parsedUrl.pathname === '/api/start') await this.#onStart?.(nametag, provider)
          else if (parsedUrl.pathname === '/api/stop') await this.#onStop?.(nametag, provider)
          else if (parsedUrl.pathname === '/api/add') await this.#onAdd?.(nametag, provider)
          else if (parsedUrl.pathname === '/api/remove') await this.#onRemove?.(nametag, provider)
          this.#json(res, 200, { ok: true })
        } catch (err) {
          this.#json(res, 500, { ok: false, error: err.message })
        }
      })
      return
    }
    this.#json(res, 404, { ok: false, error: 'not found' })
  }
}
