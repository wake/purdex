import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import svgr from 'vite-plugin-svgr'

// Note: Production deployment requires SPA fallback.
// Nginx: try_files $uri /index.html;
// Caddy: try_files {path} /index.html
// xfwd: the daemon takes a request without X-Forwarded-For from this host's own address for a local one (caller_source.go), and what
// comes through this proxy may be from anywhere.
export default defineConfig({
  plugins: [svgr(), react(), tailwindcss()],
  server: {
    proxy: {
      '/api': { target: 'http://localhost:7860', changeOrigin: true, xfwd: true },
      '/ws': { target: 'ws://localhost:7860', ws: true, xfwd: true },
    },
  },
  preview: {
    proxy: {
      '/api': { target: 'http://localhost:7860', changeOrigin: true, xfwd: true },
      '/ws': { target: 'ws://localhost:7860', ws: true, xfwd: true },
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: './src/test-setup.ts',
    passWithNoTests: true,
    // A limit for a test that hangs, not for a slow host: under load a whole pane takes seconds to render, and one test cut off
    // in its `act()` fails every test after it in the file (#4602).
    testTimeout: 20_000,
  },
})
