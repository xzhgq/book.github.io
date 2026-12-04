import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { env } from 'node:process';

// GitHub Pages is hosted under /book.github.io/; Cloudflare Pages is hosted at the domain root.
const base = env.CF_PAGES === '1' ? '/' : '/book.github.io/';

export default defineConfig({
  base,
  plugins: [react()],
  build: { sourcemap: true },
});
