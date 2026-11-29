import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'path';

// Build variants:
//  - default  → the web app / Windows-served SPA (PWA enabled, base '/').
//  - demo     → static demo (VITE_DEMO=true, sub-path base, no SW). The base
//               defaults to the GitHub Pages path; set VITE_DEMO_BASE to build
//               the demo for another host (e.g. '/demo/' for openfamily.fr).
//  - native   → Capacitor Android shell (`vite build --mode native`): base '/'
//               and NO service worker (the app shell is bundled in the APK).
export default defineConfig(({ mode }) => {
    const isDemo = process.env.VITE_DEMO === 'true';
    const isNativeBuild = mode === 'native';
    const usePwa = !isDemo && !isNativeBuild;

    return {
        base: isDemo ? (process.env.VITE_DEMO_BASE || '/OpenFamily/demo/') : '/',
        plugins: [
            react(),
            ...(usePwa ? [VitePWA({
                registerType: 'autoUpdate',
                strategies: 'injectManifest',
                srcDir: 'src',
                filename: 'sw.js',
                includeAssets: ['favicon-32x32.png', 'favicon-16x16.png', 'apple-touch-icon.png', 'circe-icon.png'],
                injectManifest: {
                    // The main bundle embeds every locale eagerly and passed the
                    // 2 MiB default precache limit once Japanese was added
                    // (2,091.9 kB on main, 2,182.4 kB with ja).
                    maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
                },
                manifest: {
                    name: 'Circe',
                    short_name: 'Circe',
                    description: 'Circe household command centre',
                    theme_color: '#182359',
                    background_color: '#F7F2E9',
                    display: 'standalone',
                    icons: [
                        { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
                        { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
                        // Full-bleed Circe artwork: the launcher applies its own mask.
                        { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
                    ],
                },
                devOptions: { enabled: false },
            })] : []),
        ],
        resolve: {
            alias: {
                '@': path.resolve(__dirname, './src'),
            },
        },
        server: {
            port: 5173,
            proxy: {
                '/api': {
                    target: process.env.VITE_API_URL || 'http://localhost:3001',
                    changeOrigin: true,
                },
            },
        },
    };
});
