const strip = ({ body, ...a }) => a

export function load({ locals, url }) {
  const index = locals.index
  const data = {
    articles: index.articles.map(strip),
    categories: index.categories,
    tags: index.tags,
  }
  if (locals.admin) {
    const [uploaded, deleted, ms] = (url.searchParams.get('published') || '').split('/')
    data.publish = {
      errors: index.errors || {},
      done: ms ? { uploaded, deleted, ms } : null,
      error: url.searchParams.get('publish_error'),
    }
  }
  return data
}
