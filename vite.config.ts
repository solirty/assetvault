import {defineConfig, type Plugin} from 'vite';
import react from '@vitejs/plugin-react';

// Content Security Policy for the packaged app (not in dev, where Vite needs inline scripts and HMR).
const CSP = [
  "default-src 'self'",
  // WebAssembly for the Draco and Basis decoders, which run in workers created from blobs.
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  // avfile: serves Drive files and thumbnails from the local cache.
  "img-src 'self' blob: data: avfile:",
  "media-src 'self' blob: avfile:",
  "font-src 'self' data:",
  "connect-src 'self' blob: data: avfile:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const csp = (): Plugin => ({
  name: 'assetvault-csp',
  apply: 'build',
  transformIndexHtml: html =>
    html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
});

export default defineConfig({
  plugins: [react(), csp()],
  // Relative asset paths, because the packaged app loads index.html from disk.
  base: './',
  clearScreen: false,
  server: {port: 5173, strictPort: true},
  build: {outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 2000},
});
