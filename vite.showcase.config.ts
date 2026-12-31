import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import pkg from './package.json';

const pairAlias = path.resolve(__dirname, 'packages/pair/src/index.ts');

function showcasePort(): number {
  const raw = process.env.ENSO_SHOWCASE_PORT?.trim();
  if (!raw) return 5179;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error('ENSO_SHOWCASE_PORT must be an integer TCP port');
  }
  return parsed;
}

/** 将根路径 `/` 映射到 `/showcase/index.html`，同时保持 root=src/renderer 让 Tailwind v4 扫描完整渲染层组件 */
function showcaseRootRewrite(): Plugin {
  return {
    name: 'enso:showcase-root-rewrite',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url === '/' || req.url === '/index.html') {
          req.url = '/showcase/index.html';
        }
        next();
      });
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname, 'src/renderer'),
  plugins: [showcaseRootRewrite(), react(), tailwindcss()],
  define: {
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(pkg.version),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src/renderer'),
      '@shared': path.resolve(__dirname, 'src/shared'),
      '@enso/pair': pairAlias,
    },
  },
  worker: { format: 'es' },
  build: {
    rollupOptions: {
      input: {
        showcase: path.resolve(__dirname, 'src/renderer/showcase/index.html'),
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: showcasePort(),
    strictPort: false,
  },
});
