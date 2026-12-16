import adapter from '@sveltejs/adapter-cloudflare'
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte'

export default {
  preprocess: [vitePreprocess()],
  extensions: ['.svelte'],
  kit: {
    adapter: adapter(),
    files: {
      assets: 'public',
    },
  },
}
