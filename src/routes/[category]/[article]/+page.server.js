import { error } from '@sveltejs/kit'
import { findArticle, getText } from '$lib/server/store.js'
import { compile } from '$lib/markdown'

export async function load({ locals, platform, params }) {
  const a = findArticle(locals.index, params.category, params.article)
  if (!a) error(404, { message: 'Not found' })
  const body = await getText(platform.env, a.body)
  if (body === null) error(404, { message: 'Not found' })
  const { body: _, ...article } = a
  article.html = compile(body)
  return { article, status: 200 }
}
