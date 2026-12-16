// 記事の md と meta.toml を読んで、サイトが使う形に揃える。
// uploader（Node）が使う。fs には触らない（ファイルの中身を受け取るだけ）。
import yaml from 'js-yaml'
import { parse as parseToml } from 'smol-toml'

export const NO_TAG_NAME = 'タグなし'
const HEADER_DELIMITER = '---'
const FILENAME_RE = /^(\d\d\d\d-\d\d-\d\d)_(.*)\.md$/

function toDateString(v) {
  if (v instanceof Date) {
    if (isNaN(v)) return null
    return v.toISOString().slice(0, 10)
  }
  if (typeof v === 'string' && /^\d\d\d\d-\d\d-\d\d$/.test(v)) {
    const d = new Date(v + 'T00:00:00Z')
    if (isNaN(d) || d.toISOString().slice(0, 10) !== v) return null
    return v
  }
  return null
}

function str(v, name) {
  if (v === undefined || v === null) return ''
  if (typeof v !== 'string') throw new Error(`${name} must be a string`)
  return v
}

function bool(v, name, def) {
  if (v === undefined || v === null) return def
  if (typeof v !== 'boolean') throw new Error(`${name} must be a boolean`)
  return v
}

// meta.toml の [[Category]] を読む。戻り値は slug → Category
export function parseMeta(text) {
  const categories = new Map()
  const errors = []
  let meta
  try {
    meta = parseToml(text)
  } catch (e) {
    return { categories, errors: [String(e)] }
  }
  for (const c of meta.Category || []) {
    try {
      if (typeof c.slug !== 'string' || typeof c.label !== 'string') {
        throw new Error('slug and label are required')
      }
      categories.set(c.slug, {
        slug: c.slug,
        label: c.label,
        hidden: bool(c.hidden, 'hidden', true),
      })
    } catch (e) {
      errors.push(String(e))
    }
  }
  return { categories, errors }
}

// 記事 1 本。戻り値は { article, body, warning } か { error }（article が無ければ載せない）
export function parseArticle(filename, text, category) {
  const m = filename.match(FILENAME_RE)
  if (!m) return { error: 'skipped:invalid filename pattern' }
  const [, date, slug] = m

  const lines = text.split('\n')
  let start = -1
  let end = -1
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === HEADER_DELIMITER) {
      if (start < 0) {
        start = i
        continue
      }
      end = i
      break
    }
  }

  let data = {}
  let warning = ''
  let body
  if (start >= 0 && end >= 0) {
    try {
      const h = yaml.load(lines.slice(start + 1, end).join('\n'))
      if (h && typeof h === 'object' && !Array.isArray(h)) {
        data = h
      } else {
        warning = 'Header is empty'
      }
    } catch (e) {
      warning = String(e.message || e)
    }
    body = lines.slice(end + 1).join('\n')
  } else {
    warning = 'No YAML header.'
    body = lines.join('\n')
  }

  try {
    const d = toDateString(data.date ?? date)
    if (!d) throw new Error('Invalid date format. Expected YYYY-MM-DD.')
    let tags = data.tags ?? []
    if (!Array.isArray(tags)) throw new Error('tags must be a list')
    if (tags.some((t) => typeof t !== 'string')) throw new Error('tags must be strings')
    if (tags.length === 0) tags = [NO_TAG_NAME]
    const title = data.title ?? slug
    if (typeof title !== 'string') throw new Error('title must be a string')
    return {
      article: {
        category,
        slug,
        title,
        date: d,
        digest: str(data.digest, 'digest'),
        image: str(data.image, 'image'),
        tags,
        special: bool(data.special, 'special', false),
        draft: bool(data.draft, 'draft', false),
      },
      body,
      warning,
    }
  } catch (e) {
    return { error: String(e.message || e) }
  }
}

// 記事一覧（新しい順）・カテゴリ・タグを揃える。
// entries: [{ dir, filename, text, body: <本文の参照> }] は呼び出し側が並べる（dir 名順・ファイル名順）
export function buildIndex(metaText, entries) {
  const warnings = {}
  const errors = {}
  const { categories, errors: metaErrors } = metaText != null
    ? parseMeta(metaText)
    : { categories: new Map(), errors: [] }
  if (metaErrors.length) errors.meta = metaErrors.join('; ')

  const articles = []
  for (const e of entries) {
    let c = categories.get(e.dir)
    if (!c) {
      c = { slug: e.dir, label: e.dir, hidden: true }
      categories.set(c.slug, c)
    }
    const r = parseArticle(e.filename, e.text, c)
    const path = `${e.dir}/${e.filename}`
    if (r.error) {
      errors[path] = r.error
      continue
    }
    if (r.warning) warnings[path] = r.warning
    articles.push({ ...r.article, body: e.ref(r.body) })
  }

  // 日付の古い順に安定ソートしてから反転する（同じ日付は後のファイルが先）
  articles.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  articles.reverse()

  const seen = new Set()
  const tags = new Set()
  for (const a of articles) {
    const k = `${a.category.slug}/${a.slug}`
    if (seen.has(k)) warnings[k] = 'Slug duprication'
    seen.add(k)
    a.tags.forEach((t) => tags.add(t))
  }

  return {
    categories: [...categories.values()],
    articles,
    tags: [...tags],
    warnings,
    errors,
  }
}
