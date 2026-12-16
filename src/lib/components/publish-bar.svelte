<script>
  // ken にだけ出る（サーバーが ken と判定したときだけ描く）。
  // 「反映」を押すと Worker が enda-bot の uploader を呼び、~/Blog の差分をその場で R2 に上げる
  export let publish

  let busy = false
  const errors = Object.entries(publish.errors)
</script>

<div class="my-4 p-3 rounded-box bg-base-200 text-sm">
  <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
    <form method="POST" action="/_publish" on:submit={() => (busy = true)}>
      <button class="btn btn-primary btn-sm" disabled={busy}>
        {#if busy}<span class="loading loading-spinner loading-xs"></span>反映中{:else}反映{/if}
      </button>
    </form>
    {#if publish.done}
      <span>反映しました（上げた {publish.done.uploaded} 件 / 消した {publish.done.deleted} 件、{(publish.done.ms / 1000).toFixed(1)} 秒）</span>
    {:else if publish.error}
      <span class="text-error">反映できませんでした: {publish.error}</span>
    {/if}
    <a class="link link-hover ml-auto" href="/_admin/logout" data-sveltekit-reload data-sveltekit-preload-data="off">ログアウト</a>
  </div>

  {#if errors.length}
    <details class="mt-2">
      <summary class="text-error">読めなかったファイル {errors.length} 件</summary>
      <ul>
        {#each errors as [path, message]}
          <li><code>{path}</code>: {message}</li>
        {/each}
      </ul>
    </details>
  {/if}
</div>
