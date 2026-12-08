import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '../../', '');
  const backend = env.API_PROXY_TARGET || `http://localhost:${env.PORT || 3001}`;

  return {
    envDir: '../../',
    plugins: [
      react(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['icon.svg'],
        manifest: {
          name: 'Mercado Público Kit',
          short_name: 'MP Kit',
          description: 'Explore Chilean government tenders and purchase orders',
          lang: 'en',
          theme_color: '#17181c',
          background_color: '#f5f3ee',
          display: 'standalone',
          start_url: '/',
          icons: [
            { src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
            { src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'maskable' },
          ],
        },
        workbox: {
          // Includes the self-hosted fonts so the app looks the same offline
          globPatterns: ['**/*.{js,css,html,svg,woff2}'],
          // API responses: network first, falling back to the last stored copy (works offline)
          runtimeCaching: [
            {
              // RUT searches (possible personal data) and server status are never stored on the device
              urlPattern: ({ url }) =>
                url.pathname.startsWith('/api/v1/') &&
                !url.pathname.startsWith('/api/v1/suppliers/') &&
                url.pathname !== '/api/v1/status',
              handler: 'NetworkFirst',
              options: {
                cacheName: 'mp-api',
                networkTimeoutSeconds: 8,
                expiration: { maxEntries: 200, maxAgeSeconds: 60 * 60 * 24 },
              },
            },
          ],
        },
      }),
    ],
    server: {
      port: 5173,
      proxy: { '/api': backend },
    },
  };
});
