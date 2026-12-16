# endaaman.com

https://endaaman.com のソース。SvelteKit を Cloudflare Workers で動かし、記事と画像は R2 から読む。

## しくみ

```
~/Blog（enda-bot、Syncthing の共有「Blog」）
  articles/meta.toml            カテゴリ定義
  articles/<カテゴリ>/<YYYY-MM-DD>_<slug>.md
  static/...                    /static/... で配る

「反映」ボタン（ホーム、ken にだけ出る）
  → Worker POST /_publish
  → Cloudflare Tunnel（blog-publish.endaaman.com、Access のサービストークンで Worker だけが通れる）
  → enda-bot の uploader（127.0.0.1:8795）が ~/Blog を読み、変わったファイルだけを Worker の /_upload/* 経由で R2 に上げ、
    index.json を差し替え、どこからも指されなくなった blob を消す
  → 変わった記事が 1 本ならその記事へ、ほかはホームへ戻る（数秒）
```

- R2 `endaaman-com`: `index.json`（記事一覧・カテゴリ・タグ・static の対応表）と `blobs/<sha256>`（本文の md と static）。
  置くのは公開する分だけ。書きかけを保存しても何も上がらない
- ページは Worker が描いて Cache API に置く。鍵に index.json の etag を入れるので、反映すると古いものは使われなくなる
- ken の判定: `/_admin/login` だけを Cloudflare Access（ken のメールアドレス）で守り、通ったら Worker が署名付き cookie（30 日）を出す。
  ログアウトは `/_admin/logout`
- 記事の読み方（ファイル名・front matter・タグなし・新しい順）は `src/lib/loader.js`

## 開発・デプロイ

```sh
pnpm install
pnpm run deploy        # wrangler login か CLOUDFLARE_API_TOKEN が要る。記事の更新では deploy しない
node uploader/main.js once   # その場で 1 回反映する（ボタンと同じ）
```

enda-bot では wrangler にログインしていないので、cf CLI の OAuth トークンを渡す（cf が期限切れなら更新するよう、先に `cf auth whoami`）:

```sh
cf auth whoami >/dev/null && export CLOUDFLARE_API_TOKEN=$(jq -r .oauth_token ~/.config/cloudflare/config/default.json)
```

Worker の secret（`wrangler secret put`）: `UPLOAD_TOKEN` / `SESSION_SECRET` / `ADMIN_EMAIL` / `PUBLISH_CLIENT_ID` / `PUBLISH_CLIENT_SECRET`
（後ろ 2 つは blog-publish の Access サービストークン）。

## enda-bot での常駐

unit は enda-bot repo の `systemd/`（`./install` が ~/.config/systemd/user に張る）:

- `endaaman-com-uploader.service` … `node uploader/main.js serve`。設定は `~/.config/endaaman.com/uploader.env`（600、
  `ENDAAMAN_COM_URL` と `UPLOAD_TOKEN`）
- `endaaman-com-tunnel.service` … `cloudflared tunnel run`。`TUNNEL_TOKEN` は `~/.config/endaaman.com/tunnel.env`（600）。
  cloudflared は apt（pkg.cloudflare.com の `cloudflared any main`）で入れる
