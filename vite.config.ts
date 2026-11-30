import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
/** The commit the website was built from (GitHub Actions sets GITHUB_SHA); "local" on your computer. */
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const commit = env.GITHUB_SHA ? env.GITHUB_SHA.slice(0, 7) : 'local';

// Relative base so the build works from any static host (GitHub Pages, Netlify, a sub-folder).
export default defineConfig({
  base: './',
  plugins: [react()],
  // Shown at the bottom of the Profile screen, to tell which version is live.
  define: {
    __APP_COMMIT__: JSON.stringify(commit),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  build: {
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks: { charts: ['lightweight-charts'], react: ['react', 'react-dom'] },
      },
    },
  },
});
