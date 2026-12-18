// Service Worker for Clavis Explorer (EN) PWA
const CACHE_NAME = 'clavis-explorer-en-v11';

// Core app files (cached with Network-First strategy so updates are picked up quickly)
const CORE_ASSETS = [
    './',
    './index.html',
    './privacy.html',
    './update-news.html',
    './update-news.js',
    './styles.css',
    './script.js',
    './site.webmanifest'
];

// Static media, icons, audio, and default layout (cached with Cache-First strategy)
const STATIC_ASSETS = [
    './background.jpg',
    './Standard.json',
    './Alarmton1.mp3',
    './Alarmton2.mp3',
    './favicon.ico',
    './favicon-16x16.png',
    './favicon-32x32.png',
    './apple-touch-icon.png',
    './android-chrome-192x192.png',
    './android-chrome-512x512.png'
];

const NETWORK_FIRST_EXT = /\.(?:html|css|js|webmanifest)$/i;
const CACHE_FIRST_EXT = /\.(?:png|jpe?g|gif|webp|svg|ico|mp3|wav|ogg|m4a)$/i;
const STANDARD_JSON_PATH = /\/standard\.json$/i;

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then(async (cache) => {
            await cache.addAll(CORE_ASSETS);
            // Cache static assets individually so a single missing optional asset does not abort installation
            await Promise.allSettled(
                STATIC_ASSETS.map((asset) => cache.add(asset))
            );
        })
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((cacheNames) =>
                Promise.all(
                    cacheNames
                        .filter((name) => name !== CACHE_NAME)
                        .map((name) => caches.delete(name))
                )
            )
            .then(() => self.clients.claim())
    );
});

self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
});

self.addEventListener('notificationclick', (event) => {
    const notification = event.notification;
    const tag = (notification && notification.tag) ? notification.tag : '';
    const data = (notification && notification.data) ? notification.data : {};

    if (notification && typeof notification.close === 'function') {
        notification.close();
    }

    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
            const scopeUrl = (self.registration && self.registration.scope) ? self.registration.scope : `${self.location.origin}/`;
            const matchingClients = clientList.filter((client) => {
                try {
                    return client.url && (
                        client.url.startsWith(scopeUrl) ||
                        new URL(client.url).origin === self.location.origin
                    );
                } catch (e) {
                    return false;
                }
            });

            // Notify all matching Clavis Explorer windows so alarm audio and banner stop
            matchingClients.forEach((client) => {
                try {
                    client.postMessage({
                        type: 'ALARM_NOTIFICATION_CLICK',
                        tag,
                        data
                    });
                } catch (e) {}
            });

            if (matchingClients.length > 0) {
                const preferredClient =
                    matchingClients.find((c) => c.focused) ||
                    matchingClients.find((c) => c.visibilityState === 'visible') ||
                    matchingClients[0];
                if (preferredClient && typeof preferredClient.focus === 'function') {
                    try {
                        await preferredClient.focus();
                    } catch (e) {}
                }
                return;
            }

            if (self.clients && typeof self.clients.openWindow === 'function') {
                try {
                    await self.clients.openWindow('./');
                } catch (e) {}
            }
        })
    );
});

async function networkFirst(request) {
    const cache = await caches.open(CACHE_NAME);
    try {
        const networkResponse = await fetch(request);
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
            cache.put(request, networkResponse.clone());
        }
        return networkResponse;
    } catch (error) {
        const cachedResponse = await cache.match(request, { ignoreSearch: true });
        if (cachedResponse) {
            return cachedResponse;
        }
        if (request.mode === 'navigate') {
            const fallbackPage = await cache.match('./index.html');
            if (fallbackPage) {
                return fallbackPage;
            }
        }
        throw error;
    }
}

async function cacheFirst(request) {
    const cache = await caches.open(CACHE_NAME);
    const cachedResponse = await cache.match(request, { ignoreSearch: true });
    if (cachedResponse) {
        return cachedResponse;
    }

    const networkResponse = await fetch(request);
    if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
        cache.put(request, networkResponse.clone());
    }
    return networkResponse;
}

self.addEventListener('fetch', (event) => {
    const { request } = event;

    // Only handle GET requests
    if (request.method !== 'GET') {
        return;
    }

    const url = new URL(request.url);

    // Leave all external APIs, RSS proxies, favicons, CDNs, and live radio/TV streams completely untouched
    if (url.origin !== self.location.origin) {
        return;
    }

    // Never intercept the Service Worker script itself
    if (url.pathname.endsWith('/sw.js')) {
        return;
    }

    // Network-First for HTML navigations, HTML, CSS, JS, and Web App Manifest
    if (
        request.mode === 'navigate' ||
        url.pathname.endsWith('/') ||
        NETWORK_FIRST_EXT.test(url.pathname)
    ) {
        event.respondWith(networkFirst(request));
        return;
    }

    // Cache-First for local images, icons, audio files, and Standard.json
    if (
        CACHE_FIRST_EXT.test(url.pathname) ||
        STANDARD_JSON_PATH.test(url.pathname)
    ) {
        event.respondWith(cacheFirst(request));
    }
});
