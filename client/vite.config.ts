import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const server = `http://127.0.0.1:${process.env.SERVER_PORT ?? '3000'}`;

export default defineConfig({
  plugins: [tanstackRouter({ target: 'react', autoCodeSplitting: true }), react(), tailwindcss()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    proxy: {
      // SSE passes through here: no timeouts, and no compression that would buffer frames.
      '/api': {
        target: server,
        timeout: 0,
        proxyTimeout: 0,
        headers: { 'accept-encoding': 'identity' },
      },
      '/arcremote': { target: server, ws: true },
      '/install.sh': { target: server },
    },
  },
});
