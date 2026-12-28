#!/usr/bin/env node
// nexus-hub data updater — runs on GitHub Actions every 5 minutes + on push.
// Pulls live fleet health, Railway session diagnostics, bot commands, LUMINA
// endpoints and the repo changelog, and writes JSON snapshots into data/.
import fs from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'

const DATA = path.join(process.cwd(), 'data')
fs.mkdirSync(DATA, { recursive: true })
const write = (name, obj) => fs.writeFileSync(path.join(DATA, name), JSON.stringify(obj, null, 1))

const FLEET = [
  { id: 'nexus-v2',   name: 'NEXUS MINI V2',  url: 'https://nexusminiv2.com/health' },
  { id: 'nexus-md',   name: 'NEXUS MINI MD',  url: 'https://nexusminibot.tech/health' },
  { id: 'dreadfang',  name: 'DREADFANG MD',   url: 'https://dreadfang-md-production.up.railway.app/health' },
  { id: 'zuko-xmd',   name: 'ZUKO XMD',       url: 'https://zuko-xmd-production-3222.up.railway.app/health' },
  { id: 'zuko-xmd-v2',name: 'ZUKO XMD V2',    url: 'https://web-2-production-8f5f.up.railway.app/healthz' },
  { id: 'lumina',     name: 'LUMINA API',     url: 'https://api.zukoxmd.my.id/health' },
]

async function fetchJson(url, ms = 12000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { 'user-agent': 'nexus-hub-bot' } })
    const text = await res.text()
    try { return { status: res.status, ok: res.ok, body: JSON.parse(text) } }
    catch { return { status: res.status, ok: res.ok, body: text.slice(0, 200) } }
  } catch (e) {
    return { status: 0, ok: false, error: e.message }
  }
}

const pick = (b, ...keys) => {
  for (const k of keys) if (b && typeof b === 'object' && b[k] !== undefined) return b[k]
  return null
}

// ── 1. fleet health ──────────────────────────────────────────────
const fleet = []
for (const f of FLEET) {
  let r = await fetchJson(f.url)
  if (!r.ok) r = await fetchJson(f.url)
  const b = r.body
  fleet.push({
    id: f.id,
    name: f.name,
    online: r.ok && (b?.status === 'ok' || b?.status === 'healthy' || (typeof b === 'string' && b.includes('ok'))),
    status: r.ok ? (pick(b, 'status') || 'ok') : 'offline',
    linked: pick(b, 'linked', 'sessions', 'connected') ?? null,
    uptime: pick(b, 'uptime') ?? null,
    version: pick(b, 'version') ?? null,
    checkedAt: new Date().toISOString(),
  })
}
write('fleet.json', { updatedAt: new Date().toISOString(), fleet })
console.log('[fleet]', fleet.map(f => `${f.id}:${f.online ? 'up' : 'DOWN'}${f.linked != null ? `(${f.linked})` : ''}`).join(' '))

// ── 2. webpair stats (Nexus Mini V2) ─────────────────────────────
const stats = await fetchJson('https://nexusminiv2.com/api/webpair/stats')
write('pairstats.json', { updatedAt: new Date().toISOString(), stats: stats.ok ? stats.body : null })

// ── 3. session doctor (Railway logs → drop streak diagnostics) ───
const RAILWAY_TOKEN = process.env.RAILWAY_TOKEN || ''
let doctor = { updatedAt: new Date().toISOString(), sessions: [], summary: null, error: null }
if (RAILWAY_TOKEN) {
  // legacy path (Railway logs parsing) — kept for private hub deployments
  try {
    const q = { query: '{ service(id: "13ac0b79-d04d-47fd-b62a-7a8952276fa7") { deployments(last: 1) { edges { node { id status } } } } }' }
    const res = await fetch('https://backboard.railway.com/graphql/v2', {
      method: 'POST',
      headers: { authorization: `Bearer ${RAILWAY_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(q),
    })
    const j = await res.json()
    const dep = j?.data?.service?.deployments?.edges?.[0]?.node
    if (!dep) throw new Error('no deployment found')
    const logsQ = { query: `{ deploymentLogs(deploymentId: "${dep.id}", limit: 1200) { message timestamp } }` }
    const res2 = await fetch('https://backboard.railway.com/graphql/v2', {
      method: 'POST',
      headers: { authorization: `Bearer ${RAILWAY_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(logsQ),
    })
    const j2 = await res2.json()
    const logs = j2?.data?.deploymentLogs || []
    const now = Date.now()
    const drops = new Map() // number -> { last, count, codes }
    for (const l of logs) {
      if (!/(408|515|Connection (?:was lost|Closed)|connection closed|stale|stuck|dropped|disconnected|stream error)/i.test(l.message || '')) continue
      const m = /(\d{8,15})/.exec((l.message || '').replace(/^\[[^\]]*\]\s*/, ''))
      if (!m || /^(1[0-9]{9}|[0-9]{15,})$/.test('0')) continue
      const num = m[1]
      const d = drops.get(num) || { count: 0, last: 0, codes: new Set() }
      d.count++; d.last = Math.max(d.last, Date.parse(l.timestamp) || 0)
      const code = /(\d{3}):/.exec(l.message || '')
      if (code) d.codes.add(code[1])
      drops.set(num, d)
    }
    const sessions = [...drops.entries()]
      .map(([number, d]) => ({
        number,
        drops: d.count,
        codes: [...d.codes],
        minutesSinceLast: d.last ? Math.round((now - d.last) / 60000) : null,
        health: d.count >= 5 ? '🔴 critical' : d.count >= 3 ? '🟠 unstable' : '🟡 watch',
        advice: d.count >= 5 ? 'auto-heal will reset — owner must re-pair' : d.count >= 3 ? 'watching — likely NAT drop loop' : 'minor',
      }))
      .sort((a, b) => b.drops - a.drops)
      .slice(0, 30)
    doctor = {
      updatedAt: new Date().toISOString(),
      deployment: dep.id,
      deploymentStatus: dep.status,
      summary: `${sessions.filter(s => s.health.startsWith('🔴')).length} critical / ${sessions.length} dropping sessions in last 1200 log lines`,
      sessions,
      error: null,
    }
    console.log('[doctor]', doctor.summary)
  } catch (e) {
    doctor.error = e.message
    console.error('[doctor] failed:', e.message)
  }
}
// preferred path: the bot's own diagnostics endpoint (no token needed)
if (!doctor.sessions.length) {
  try {
    const diag = await fetchJson('https://nexusminiv2.com/api/fleet/diagnostics')
    const b = diag.body
    if (diag.ok && b?.sessions) {
      const sessions = b.sessions
        .filter((s) => s.dropStreak >= 1)
        .map((s) => ({
          number: s.number,
          drops: s.dropStreak,
          codes: [],
          minutesSinceLast: null,
          stableMins: s.stableMins,
          health: s.health === 'critical' ? '🔴 critical' : s.health === 'unstable' ? '🟠 unstable' : '🟡 watch',
          advice: s.health === 'critical' ? 'auto-heal will reset — owner must re-pair' : s.health === 'unstable' ? 'watching — likely NAT drop loop' : 'minor',
          connected: s.connected,
        }))
        .sort((a, b) => b.drops - a.drops)
        .slice(0, 40)
      doctor = {
        updatedAt: b.updatedAt || new Date().toISOString(),
        summary: `${sessions.filter((s) => s.health.startsWith('🔴')).length} critical / ${sessions.length} dropping sessions · ${b.connected} connected`,
        sessions,
        error: null,
      }
      console.log('[doctor]', doctor.summary)
    }
  } catch (e) { doctor.error = e.message; console.error('[doctor] endpoint failed:', e.message) }
}
write('doctor.json', doctor)

// ── 4. commands (from bot repo) ──────────────────────────────────
let commands = { updatedAt: new Date().toISOString(), total: 0, list: [], error: null }
try {
  const GH = process.env.GITHUB_TOKEN || ''
  const treeRes = await fetch('https://api.github.com/repos/Neggy5/NEXUS-MD-v2-vv/git/trees/main?recursive=0', { headers: { 'user-agent': 'nexus-hub-bot', ...(GH ? { authorization: `Bearer ${GH}` } : {}) } })
  const tree = await treeRes.json()
  const cmdFiles = (tree.tree || []).filter(t => t.path.startsWith('commands/') && t.path.endsWith('.js')).map(t => t.path)
  const list = []
  for (const p of cmdFiles) {
    const raw = await fetch(`https://raw.githubusercontent.com/Neggy5/NEXUS-MD-v2-vv/main/${p}`, { headers: { 'user-agent': 'nexus-hub-bot', ...(GH ? { authorization: `Bearer ${GH}` } : {}) } })
    const src = await raw.text()
    const name = /name:\s*['"`]([^'"`]+)['"`]/.exec(src)?.[1]
    const desc = /desc:\s*['"`]([^'"`]+)['"`]/.exec(src)?.[1] || ''
    const aliases = [...src.matchAll(/aliases:\s*\[([^\]]*)\]/g)].flatMap(m => [...m[1].matchAll(/['"`]([^'"`]+)['"`]/g)].map(x => x[1]))
    const cat = /category:\s*['"`]([^'"`]+)['"`]/.exec(src)?.[1] || 'General'
    if (name) list.push({ name: name.toLowerCase(), desc: desc.slice(0, 140), aliases, category: cat, file: path.basename(p) })
  }
  // dedupe by name
  const clean = (n) => /^[a-z][a-z0-9]{1,20}$/.test(String(n)) && !String(n).includes('$')
  commands.list = list.filter(c => clean(c.name))
  const seen = new Set()
  commands.list = commands.list.filter(c => !seen.has(c.name) && seen.add(c.name)).sort((a, b) => a.name.localeCompare(b.name))
  commands.total = commands.list.length
  commands.categories = [...new Set(commands.list.map(c => c.category))].sort()
  console.log('[commands]', commands.total, 'from', cmdFiles.length, 'files')
} catch (e) {
  commands.error = e.message
  console.error('[commands] failed:', e.message)
}
write('commands.json', commands)

// ── 5. LUMINA endpoints snapshot ─────────────────────────────────
let lumina = { updatedAt: new Date().toISOString(), count: null, note: null }
try {
  const r = await fetchJson('https://api.zukoxmd.my.id/health')
  lumina.count = r.body?.endpoints ?? null
  lumina.note = r.body ? `${r.body.api} v${r.body.version}` : null
  const docs = await fetchJson('https://api.zukoxmd.my.id/docs')
  if (docs.ok && typeof docs.body === 'string') lumina.docsPreview = docs.body.slice(0, 4000)
} catch (e) { lumina.note = e.message }
write('lumina.json', lumina)

// ── 6. changelog (git history of the BOT repo) ───────────────────
let changelog = { updatedAt: new Date().toISOString(), commits: [] }
try {
  const tmp = '/tmp/botrepo'
  if (!fs.existsSync(tmp)) execSync(`git clone --quiet https://${process.env.GITHUB_TOKEN || 'x-access-token'}@github.com/Neggy5/NEXUS-MD-v2-vv ${tmp} --depth 40`, { stdio: 'pipe', timeout: 120000 })
  else execSync(`cd ${tmp} && git fetch --quiet origin main && git reset --quiet --hard origin/main`, { timeout: 60000 })
  const raw = execSync(`cd ${tmp} && git log -30 --pretty=format:"%h|%cI|%s"`, { timeout: 30000 }).toString()
  changelog.commits = raw.split('\n').filter(Boolean).map(line => {
    const [hash, date, ...rest] = line.split('|')
    return { hash, date, message: rest.join('|') }
  })
} catch (e) {
  // fall back to this repo's own log so the page still works
  try {
    const raw = execSync(`git log -30 --pretty=format:"%h|%cI|%s"`, { timeout: 30000 }).toString()
    changelog.commits = raw.split('\n').filter(Boolean).map(line => { const [hash, date, ...rest] = line.split('|'); return { hash, date, message: rest.join('|') } })
    changelog.fallback = true
  } catch {}
}
write('changelog.json', changelog)

// ── 7. history (fleet totals over time, for sparklines) ──────────
let history = { points: [] }
try { history = JSON.parse(fs.readFileSync(path.join(DATA, 'history.json'), 'utf8')) } catch {}
const total = fleet.filter(f => f.online).reduce((s, f) => s + (Number(f.linked) || 0), 0)
history.points = [
  ...(history.points || []),
  { t: new Date().toISOString(), total, up: fleet.filter(f => f.online).length },
].slice(-288) // 24h at 5-min intervals
write('history.json', history)

console.log('[done]', new Date().toISOString())
