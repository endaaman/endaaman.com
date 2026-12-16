// R2（BUCKET）に置くのは公開する分だけ:
//   index.json        記事一覧・カテゴリ・タグ・static の対応表（uploader が作る）
//   blobs/<sha256>    記事の本文（front matter を除いた md）と static のファイル。中身で名前が決まる

let indexMemo = { etag: null, index: null }

// 戻り値 { etag, index }。etag はページのキャッシュの鍵に入る（反映すると変わる）。
// 反映がすぐ見えるよう、毎回 etag だけ確かめる（変わっていなければ本体は読まない）
export async function getIndex(env) {
  const obj = await env.BUCKET.get('index.json', {
    onlyIf: indexMemo.etag ? { etagDoesNotMatch: indexMemo.etag } : undefined,
  })
  if (!obj) {
    indexMemo = { etag: null, index: null }
  } else if ('body' in obj) {
    indexMemo = { etag: obj.etag, index: await obj.json() }
  }
  return indexMemo
}

export async function getText(env, sha) {
  const obj = await env.BUCKET.get(`blobs/${sha}`)
  return obj ? await obj.text() : null
}

export function findArticle(index, category, slug) {
  return index.articles.find((a) => a.category.slug === category && a.slug === slug) || null
}
