import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const base = env.VITE_BASE || '/';
  return {
    base,
    plugins: [
      react(),
      {
        // Source files reference static files as "/assets/...". Prefix them with `base` (needed on GitHub Pages project sites).
        name: 'prefix-asset-base',
        enforce: 'pre',
        transform(code, id) {
          if (base === '/' || !/src[\\/](assets\.json|App\.tsx|components[\\/]ui\.tsx)$/.test(id.split('?')[0])) return null;
          return code.replace(/(["'`])\/assets\//g, `$1${base}assets/`);
        },
      },
    ],
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: env.API_PROXY_TARGET || 'http://127.0.0.1:8080',
          changeOrigin: true,
          // Spring Security's existing CORS allowlist accepts this origin.
          // Browser -> Vite is same-origin; this is a server -> server request.
          headers: { Origin: 'http://localhost:5173' },
        },
      },
    },
  };
});
