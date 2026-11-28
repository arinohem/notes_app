import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// Published by GitHub Pages from the docs/ folder of the main branch,
// at https://arinohem.github.io/notes_app/
export default defineConfig({
  base: '/notes_app/',
  build: { outDir: 'docs', emptyOutDir: true },
  plugins: [
    VitePWA({
      registerType: 'prompt', // never reload by itself while you are typing
      includeAssets: ['icon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'Notes',
        short_name: 'Notes',
        description: 'Plain-text notes with reliable sync',
        start_url: '/notes_app/',
        scope: '/notes_app/',
        display: 'standalone',
        background_color: '#ffffff',
        theme_color: '#ffffff',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: { globPatterns: ['**/*.{js,css,html,svg,png}'] },
    }),
  ],
  test: { environment: 'node' },
});
