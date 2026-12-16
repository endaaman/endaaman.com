#!/usr/bin/env node
// endaaman.com の「反映」を受けて、~/Blog の差分（ハッシュで比べて変わったものだけ）を R2 に上げる。
//
//   node uploader/main.js serve   常駐（systemd の endaaman-com-uploader.service）。127.0.0.1 だけで待ち受け、
//                                 Worker から Cloudflare Tunnel（blog-publish.endaaman.com）経由で POST /publish が来る
//   node uploader/main.js once    その場で 1 回反映する
//
// 設定は ~/.config/endaaman.com/uploader.env（権限 600）:
//   ENDAAMAN_COM_URL=https://endaaman.com   上げ先（Worker の /_upload/*）
//   UPLOAD_TOKEN=...                       Worker の secret と同じ値。Worker → uploader の確認にも使う
//   BLOG_DIR=/home/ken/Blog                （省略可）
//   PORT=8795                              （省略可）
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import http from 'node:http'
import { buildIndex } from '../src/lib/loader.js'

const HOME = os.homedir()
const CONFIG = path.join(HOME, '.config/endaaman.com/uploader.env')
const STATE = path.join(HOME, '.cache/endaaman.com/hashes.json')
const LAST_INDEX = path.join(HOME, '.cache/endaaman.com/last-index.json')

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', ico: 'image/x-icon', avif: 'image/avif', bmp: 'image/bmp',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8',
  json: 'application/json', zip: 'application/zip', ttc: 'font/collection', ttf: 'font/ttf',
  otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2', html: 'text/plain; charset=utf-8',
  css: 'text/css', js: 'text/javascript',
}

const log = (...a) => console.log(new Date().toISOString(), ...a)

function loadConfig() {
  const env = {}
  if (fs.existsSync(CONFIG)) {
    for (const line of fs.readFileSync(CONFIG, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/)
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  }
  const c = {
    url: (process.env.ENDAAMAN_COM_URL || env.ENDAAMAN_COM_URL || '').replace(/\/$/, ''),
    token: process.env.UPLOAD_TOKEN || env.UPLOAD_TOKEN,
    blogDir: process.env.BLOG_DIR || env.BLOG_DIR || path.join(HOME, 'Blog'),
    port: Number(process.env.PORT || env.PORT || 8795),
  }
  if (!c.url || !c.token) throw new Error(`ENDAAMAN_COM_URL / UPLOAD_TOKEN が無い（${CONFIG}）`)
  return c
}

// Syncthing の .stignore と同じ考え方で、同期の作業ファイル・個人メモを上げない
function ignored(name) {
  return name.startsWith('.') || name.startsWith('~') || name.startsWith(',') ||
    /\.(tmp|temp|swp|crdownload|part)$/i.test(name) || name === 'Thumbs.db' || name === 'desktop.ini'
}

async function walk(dir, rel = '') {
  const out = []
  let ents
  try {
    ents = await fsp.readdir(path.join(dir, rel), { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of ents) {
    if (ignored(e.name)) continue
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...(await walk(dir, r)))
    else if (e.isFile()) out.push(r)
  }
  return out.sort()
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

class Uploader {
  constructor(cfg) {
    this.cfg = cfg
    this.cache = {}
    try {
      this.cache = JSON.parse(fs.readFileSync(STATE, 'utf8'))
    } catch {}
    this.remote = null
  }

  async api(method, p, body, headers = {}) {
    const res = await fetch(`${this.cfg.url}${p}`, {
      method,
      body,
      headers: { authorization: `Bearer ${this.cfg.token}`, ...headers },
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${text.slice(0, 200)}`)
    return text ? JSON.parse(text) : null
  }

  // static のハッシュは mtime と size が同じなら前回の値を使う
  async hashFile(abs) {
    const st = await fsp.stat(abs)
    const c = this.cache[abs]
    if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return { h: c.h, size: st.size }
    const h = sha256(await fsp.readFile(abs))
    this.cache[abs] = { size: st.size, mtimeMs: st.mtimeMs, h }
    return { h, size: st.size }
  }

  async scan() {
    const articlesDir = path.join(this.cfg.blogDir, 'articles')
    const staticDir = path.join(this.cfg.blogDir, 'static')
    const blobs = new Map() // sha → { abs } | { text }

    let metaText = null
    try {
      metaText = await fsp.readFile(path.join(articlesDir, 'meta.toml'), 'utf8')
    } catch {}

    // 記事は articles/<カテゴリ>/*.md だけ（旧 backend と同じ）
    const entries = []
    const dirs = (await fsp.readdir(articlesDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && !ignored(e.name))
      .map((e) => e.name)
      .sort()
    for (const dir of dirs) {
      const files = (await fsp.readdir(path.join(articlesDir, dir), { withFileTypes: true }))
        .filter((e) => e.isFile() && e.name.endsWith('.md') && !ignored(e.name))
        .map((e) => e.name)
        .sort()
      for (const filename of files) {
        const text = await fsp.readFile(path.join(articlesDir, dir, filename), 'utf8')
        entries.push({
          dir,
          filename,
          text,
          ref: (body) => {
            const h = sha256(Buffer.from(body, 'utf8'))
            blobs.set(h, { text: body, type: MIME.md })
            return h
          },
        })
      }
    }
    const index = buildIndex(metaText, entries)

    index.static = {}
    for (const rel of await walk(staticDir)) {
      const abs = path.join(staticDir, rel)
      const { h, size } = await this.hashFile(abs)
      const ext = rel.split('.').pop().toLowerCase()
      const type = MIME[ext] || 'application/octet-stream'
      index.static[rel] = { h, size, type }
      blobs.set(h, { abs, type })
    }
    return { index, blobs }
  }

  // 前回反映した索引と比べて、追加・変更された記事のパス（/<category>/<slug>）
  changedArticles(prev, index) {
    const key = (a) => `${a.category.slug}/${a.slug}`
    const pm = new Map((prev?.articles || []).map((a) => [key(a), JSON.stringify(a)]))
    return index.articles.filter((a) => pm.get(key(a)) !== JSON.stringify(a)).map(key)
  }

  async publish() {
    const t0 = Date.now()
    const { index, blobs } = await this.scan()
    if (!this.remote) this.remote = new Set((await this.api('GET', '/_upload/blobs')).hashes)
    let uploaded = 0
    for (const [h, b] of blobs) {
      if (this.remote.has(h)) continue
      const body = b.text !== undefined ? Buffer.from(b.text, 'utf8') : await fsp.readFile(b.abs)
      // SvelteKit の CSRF 検査は text/plain などの PUT を弾くので、型は別のヘッダーで送る
      await this.api('PUT', `/_upload/blob/${h}`, body, {
        'content-type': 'application/octet-stream',
        'x-blob-type': b.type,
      })
      this.remote.add(h)
      uploaded++
      log('uploaded', b.abs ? path.relative(this.cfg.blogDir, b.abs) : `body ${h.slice(0, 12)}`)
    }
    const indexText = JSON.stringify(index)
    const r = await this.api('PUT', '/_upload/index', indexText, { 'content-type': 'application/json' })
    this.remote = new Set(blobs.keys()) // 索引から外れた blob は Worker が消した

    let prev = null
    try {
      prev = JSON.parse(await fsp.readFile(LAST_INDEX, 'utf8'))
    } catch {}
    const articles = prev ? this.changedArticles(prev, index) : []
    await fsp.mkdir(path.dirname(STATE), { recursive: true })
    await fsp.writeFile(STATE, JSON.stringify(this.cache))
    await fsp.writeFile(LAST_INDEX, indexText)

    const result = {
      ok: true,
      changed: r.changed,
      uploaded,
      deleted: r.deleted,
      articles,
      total: index.articles.length,
      errors: Object.keys(index.errors).length,
      ms: Date.now() - t0,
    }
    log('published', JSON.stringify({ ...result, articles: articles.length }))
    return result
  }

  serve() {
    let running = Promise.resolve()
    const server = http.createServer((req, res) => {
      const send = (status, v) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(v))
      }
      const auth = req.headers.authorization || ''
      const ok = auth.length === this.cfg.token.length + 7 &&
        crypto.timingSafeEqual(Buffer.from(auth), Buffer.from(`Bearer ${this.cfg.token}`))
      if (!ok) return send(401, { ok: false, message: 'unauthorized' })
      if (req.method !== 'POST' || req.url !== '/publish') return send(404, { ok: false, message: 'not found' })
      // 同時に押されても 1 本ずつ
      running = running.then(async () => {
        try {
          send(200, await this.publish())
        } catch (e) {
          log('publish failed:', e.message)
          this.remote = null
          send(500, { ok: false, message: e.message })
        }
      })
    })
    server.listen(this.cfg.port, '127.0.0.1', () => log('listening 127.0.0.1:' + this.cfg.port, '→', this.cfg.url))
  }
}

const cmd = process.argv[2] || 'serve'
const cfg = loadConfig()
const u = new Uploader(cfg)
if (cmd === 'serve') u.serve()
else if (cmd === 'once') console.log(JSON.stringify(await u.publish()))
else {
  console.error('usage: main.js [serve|once]')
  process.exit(2)
}
