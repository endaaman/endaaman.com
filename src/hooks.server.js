import { error } from '@sveltejs/kit'
import { version } from '$app/environment'
import { getIndex } from '$lib/server/store.js'
import {
  verifyAccess, hasSession, hasUploadToken, sessionCookie, clearSessionCookie,
} from '$lib/server/auth.js'

// 閲覧者に返す Cache-Control。エッジ（Cache API）には中身ごとの鍵で長く置き、外へは毎回確かめさせる
// （max-age を付けると Worker の前段やブラウザに残り、反映がすぐ見えなくなる）
const BROWSER_HTML_CACHE = 'no-cache'
const BROWSER_STATIC_CACHE = 'public, no-cache'
const EDGE_CACHE = 'public, max-age=31536000'

const json = (v, status = 200) =>
  new Response(JSON.stringify(v), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })

const redirect = (location, cookie) => {
  const headers = { location, 'cache-control': 'no-store' }
  if (cookie) headers['set-cookie'] = cookie
  return new Response(null, { status: 303, headers })
}

async function sha256Hex(buf) {
  const d = await crypto.subtle.digest('SHA-256', buf)
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function listBlobs(B) {
  const hashes = []
  let cursor
  do {
    const r = await B.list({ prefix: 'blobs/', cursor, limit: 1000 })
    r.objects.forEach((o) => hashes.push(o.key.slice(6)))
    cursor = r.truncated ? r.cursor : undefined
  } while (cursor)
  return hashes
}

function referenced(index) {
  const s = new Set(index.articles.map((a) => a.body))
  Object.values(index.static || {}).forEach((e) => s.add(e.h))
  return s
}

// uploader（enda-bot）からだけ呼ばれる。UPLOAD_TOKEN で確かめる
async function handleUpload(request, env, path) {
  if (!hasUploadToken(request, env)) return json({ message: 'unauthorized' }, 401)
  const B = env.BUCKET

  if (path === '/_upload/blobs' && request.method === 'GET') {
    return json({ hashes: await listBlobs(B) })
  }

  const m = path.match(/^\/_upload\/blob\/([0-9a-f]{64})$/)
  if (m && request.method === 'PUT') {
    try {
      await B.put(`blobs/${m[1]}`, request.body, {
        sha256: m[1],
        httpMetadata: { contentType: request.headers.get('x-blob-type') || 'application/octet-stream' },
      })
    } catch (e) {
      return json({ message: String(e) }, 400)
    }
    return json({ ok: true })
  }

  // 索引を差し替え、どこからも指されなくなった blob を消す。索引が同じなら何も書かない
  if (path === '/_upload/index' && request.method === 'PUT') {
    const buf = await request.arrayBuffer()
    let index
    try {
      index = JSON.parse(new TextDecoder().decode(buf))
      if (!Array.isArray(index.articles)) throw new Error('articles missing')
    } catch (e) {
      return json({ message: `invalid index: ${e}` }, 400)
    }
    const sha = await sha256Hex(buf)
    const cur = await B.head('index.json')
    if (cur?.customMetadata?.sha256 === sha) return json({ ok: true, changed: false, deleted: 0 })
    const refs = referenced(index)
    const missing = [...refs].filter((h) => !h)
    if (missing.length) return json({ message: 'index refers to empty hash' }, 400)
    await B.put('index.json', buf, {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { sha256: sha },
    })
    const stale = (await listBlobs(B)).filter((h) => !refs.has(h))
    for (let i = 0; i < stale.length; i += 1000) {
      await B.delete(stale.slice(i, i + 1000).map((h) => `blobs/${h}`))
    }
    return json({ ok: true, changed: true, deleted: stale.length })
  }

  return json({ message: 'not found' }, 404)
}

// enda-bot の uploader を呼んで、~/Blog の差分をその場で R2 に上げさせる。
// 経路は Cloudflare Tunnel（blog-publish.endaaman.com）で、Access のサービストークンで守ってある
async function runPublish(env) {
  const res = await fetch(`${env.PUBLISH_URL}/publish`, {
    method: 'POST',
    headers: {
      'cf-access-client-id': env.PUBLISH_CLIENT_ID,
      'cf-access-client-secret': env.PUBLISH_CLIENT_SECRET,
      'authorization': `Bearer ${env.UPLOAD_TOKEN}`,
    },
    redirect: 'manual',
  })
  const text = await res.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {}
  if (!res.ok || !body) {
    return { ok: false, message: body?.message || `uploader: ${res.status} ${text.slice(0, 120)}` }
  }
  return body
}

async function handleAdmin(request, env, url) {
  const path = url.pathname
  if (path === '/_admin/login') {
    if (!(await verifyAccess(request, env))) return new Response('forbidden', { status: 403 })
    return redirect('/', await sessionCookie(env))
  }
  if (path === '/_admin/logout') return redirect('/', clearSessionCookie())
  return new Response('not found', { status: 404 })
}

// 「反映」ボタンの送り先。Access の外に置く（Access のセッションが切れていても、ken の cookie があれば押せる）
async function handlePublish(request, env, url) {
  if (request.method === 'POST') {
    const origin = request.headers.get('origin')
    if (origin && origin !== url.origin) return new Response('bad origin', { status: 403 })
    const ok = (await hasSession(request, env)) || (await verifyAccess(request, env))
    if (!ok) return new Response('forbidden', { status: 403 })
    const r = await runPublish(env)
    if (!r.ok) return redirect(`/?publish_error=${encodeURIComponent(r.message || 'failed')}`)
    // 変わった記事が 1 本ならそこへ、ほかは一覧へ
    const one = r.articles?.length === 1 ? r.articles[0] : null
    const q = `published=${encodeURIComponent(`${r.uploaded}/${r.deleted}/${r.ms}`)}`
    return redirect(one ? `/${one}` : `/?${q}`)
  }
  return new Response('method not allowed', { status: 405 })
}

function parseRange(header, size) {
  const m = header && header.match(/^bytes=(\d*)-(\d*)$/)
  if (!m) return null
  let start, end
  if (m[1] === '') {
    const n = Number(m[2])
    start = Math.max(0, size - n)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (start > end || start >= size) return 'invalid'
  return { offset: start, length: end - start + 1 }
}

async function serveStatic(request, env, ctx, index, rel) {
  let entry
  try {
    entry = index.static[decodeURIComponent(rel)]
  } catch {
    entry = null
  }
  if (!entry) return new Response('Not found', { status: 404 })
  const headers = {
    'content-type': entry.type,
    'cache-control': BROWSER_STATIC_CACHE,
    'etag': `"${entry.h}"`,
    'accept-ranges': 'bytes',
    'x-content-type-options': 'nosniff',
  }
  if (request.headers.get('if-none-match') === `"${entry.h}"`) {
    return new Response(null, { status: 304, headers })
  }
  const range = parseRange(request.headers.get('range'), entry.size)
  if (range === 'invalid') {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${entry.size}` } })
  }
  if (range) {
    const obj = await env.BUCKET.get(`blobs/${entry.h}`, { range })
    if (!obj) return new Response('Not found', { status: 404 })
    return new Response(obj.body, {
      status: 206,
      headers: {
        ...headers,
        'content-length': String(range.length),
        'content-range': `bytes ${range.offset}-${range.offset + range.length - 1}/${entry.size}`,
      },
    })
  }
  const cache = caches.default
  const key = new Request(`${new URL(request.url).origin}/__blob/${entry.h}`)
  const hit = await cache.match(key)
  if (hit) return new Response(hit.body, { status: 200, headers: { ...headers, 'x-edge-cache': 'HIT' } })
  const obj = await env.BUCKET.get(`blobs/${entry.h}`)
  if (!obj) return new Response('Not found', { status: 404 })
  const [a, b] = obj.body.tee()
  ctx.waitUntil(cache.put(key, new Response(b, {
    headers: { ...headers, 'content-length': String(entry.size), 'cache-control': EDGE_CACHE },
  })))
  return new Response(a, {
    status: 200,
    headers: { ...headers, 'content-length': String(entry.size), 'x-edge-cache': 'MISS' },
  })
}

export async function handle({ event, resolve }) {
  const env = event.platform?.env
  const ctx = event.platform?.ctx
  if (!env?.BUCKET) error(500, { message: 'BUCKET binding is missing' })
  const { request, url } = event
  const path = url.pathname

  if (path.startsWith('/_upload/')) return handleUpload(request, env, path)
  if (path.startsWith('/_admin/')) return handleAdmin(request, env, url)
  if (path === '/_publish') return handlePublish(request, env, url)

  const { etag, index } = await getIndex(env)
  if (!index) return new Response('No content has been published yet.', { status: 503 })
  const admin = await hasSession(request, env)
  event.locals.admin = admin
  event.locals.index = index

  if (path.startsWith('/static/')) {
    return serveStatic(request, env, ctx, index, path.slice('/static/'.length))
  }

  // ken には「反映」ボタンを出すので、ページはエッジに置かない
  if (admin) {
    const res = await resolve(event)
    res.headers.set('cache-control', 'private, no-store')
    return res
  }

  if (request.method !== 'GET') return resolve(event)

  // 鍵にはビルドの版と index.json の etag を含める。deploy でも反映でも鍵が変わるので、古いページ（古い JS を指す HTML）は
  // 使われなくなる（消す必要が無い）
  const cache = caches.default
  const key = new Request(`${url.origin}/__page/${version}/${etag}${path}${url.search}`)
  const hit = await cache.match(key)
  if (hit) {
    const res = new Response(hit.body, hit)
    res.headers.set('cache-control', BROWSER_HTML_CACHE)
    res.headers.set('x-edge-cache', 'HIT')
    return res
  }
  const res = await resolve(event)
  if (res.status !== 200 || res.headers.has('set-cookie')) return res
  const out = new Response(res.body, res)
  out.headers.set('cache-control', EDGE_CACHE)
  const stored = out.clone()
  ctx?.waitUntil(cache.put(key, stored))
  out.headers.set('cache-control', BROWSER_HTML_CACHE)
  out.headers.set('x-edge-cache', 'MISS')
  return out
}
