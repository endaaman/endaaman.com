// ken の判定。
// - /_admin/* は Cloudflare Access が前に立つ。Worker でも Access の JWT を確かめる（workers.dev からは Access を通らないため）
// - /_admin/login で JWT を確かめたら、Worker が自前の署名付き cookie（30 日）を出す。ほかのページと /_publish はこの cookie を見る
// - uploader → Worker の /_upload/* と、Worker → uploader の /publish は UPLOAD_TOKEN（Worker の secret）を Bearer で送る

const SESSION_COOKIE = 'ea_admin'
const SESSION_DAYS = 30

const enc = new TextEncoder()

function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/')
  while (s.length % 4) s += '='
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function bytesToHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function safeEqual(a, b) {
  const x = enc.encode(a)
  const y = enc.encode(b)
  if (x.length !== y.length) return false
  return crypto.subtle.timingSafeEqual(x, y)
}

let certsMemo = { at: 0, keys: null }

async function accessKeys(env) {
  const now = Date.now()
  if (certsMemo.keys && now - certsMemo.at < 3600_000) return certsMemo.keys
  const res = await fetch(`${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`)
  if (!res.ok) throw new Error(`certs: ${res.status}`)
  const { keys } = await res.json()
  certsMemo = { at: now, keys }
  return keys
}

// Access の JWT を確かめ、許可したメールアドレスなら true
export async function verifyAccess(request, env) {
  const token =
    request.headers.get('cf-access-jwt-assertion') ||
    (request.headers.get('cookie') || '').match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1]
  if (!token || !env.ACCESS_AUD || !env.ADMIN_EMAIL) return false
  const parts = token.split('.')
  if (parts.length !== 3) return false
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])))
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])))
    if (header.alg !== 'RS256') return false
    const jwk = (await accessKeys(env)).find((k) => k.kid === header.kid)
    if (!jwk) return false
    const key = await crypto.subtle.importKey(
      'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
    )
    const ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`),
    )
    if (!ok) return false
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
    if (!aud.includes(env.ACCESS_AUD)) return false
    if (payload.iss !== env.ACCESS_TEAM_DOMAIN) return false
    if (!payload.exp || payload.exp * 1000 < Date.now()) return false
    return typeof payload.email === 'string' &&
      payload.email.toLowerCase() === env.ADMIN_EMAIL.toLowerCase()
  } catch {
    return false
  }
}

async function hmac(env, data) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  return bytesToHex(await crypto.subtle.sign('HMAC', key, enc.encode(data)))
}

export async function sessionCookie(env) {
  const exp = Date.now() + SESSION_DAYS * 86400_000
  const value = `${exp}.${await hmac(env, String(exp))}`
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`
}

export async function hasSession(request, env) {
  if (!env.SESSION_SECRET) return false
  const m = (request.headers.get('cookie') || '').match(
    new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([0-9]+)\\.([0-9a-f]{64})`),
  )
  if (!m) return false
  if (Number(m[1]) < Date.now()) return false
  return safeEqual(m[2], await hmac(env, m[1]))
}

export function hasUploadToken(request, env) {
  const h = request.headers.get('authorization') || ''
  if (!env.UPLOAD_TOKEN || !h.startsWith('Bearer ')) return false
  return safeEqual(h.slice(7), env.UPLOAD_TOKEN)
}
