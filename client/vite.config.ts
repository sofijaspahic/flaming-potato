import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// client/ is the root of the Vite project. The build goes to client/dist, from where the server serves it:
//   index.html → phone (/)      host.html → laptop (/host)
const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root,
  build: {
    outDir: resolve(root, 'dist'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(root, 'index.html'),
        host: resolve(root, 'host.html'),
      },
    },
  },
  server: {
    host: true, // a phone on the same Wi-Fi can open the dev server
    // Without VITE_SERVER_URL the socket goes through the proxy to the local server (npm run dev).
    proxy: { '/socket.io': { target: 'http://localhost:3000', ws: true } },
  },
});
