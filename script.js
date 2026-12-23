// Capture beforeinstallprompt early in case it fires before DOMContentLoaded
let earlyDeferredPwaInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    earlyDeferredPwaInstallPrompt = event;
});

document.addEventListener('DOMContentLoaded', () => {
    // --- INITIALIZATION ---
    // NEU: Referenz auf den Speicherstatus-Indikator
    const statusIndicator = document.getElementById('save-status-indicator');
    // NEU: Globale Variable für den Tab-Wechsel-Timeout beim Ziehen
    let tabSwitchTimeoutId = null;
    // NEU: Globale Variable zur Speicherung der Originalposition eines Widgets beim Ziehen
    let originalWidgetPosition = null;
    // KORREKTUR: Umbenannt für mehr Klarheit. Diese Variable verfolgt jetzt, ob eine Kopier-Aktion
    // (entweder per Tab-Drop oder per Strg+Drop) im 'drop'-Event stattgefunden hat.
    let widgetActionHandledOnDrop = false;
    // Touch drag coordination flags (prevent native iPadOS dragstart while touch dragging)
    let isTouchDraggingWidget = false;
    let isTouchDraggingTab = false;

    // --- MOBILE / iOS / iPadOS DETECTION & CENTRAL ALARM AUDIO MANAGER ---
    function isAppleMobileDevice() {
        const ua = navigator.userAgent || '';
        const platform = navigator.platform || '';
        const isIOSUA = /iPad|iPhone|iPod/i.test(ua);
        const isIPadOSDesktopUA = (platform === 'MacIntel' || /Macintosh/i.test(ua)) && (navigator.maxTouchPoints > 1);
        return isIOSUA || isIPadOSDesktopUA;
    }

    function isMobileTouchDevice() {
        if (isAppleMobileDevice()) return true;
        const ua = navigator.userAgent || '';
        if (/Android|webOS|BlackBerry|IEMobile|Opera Mini/i.test(ua)) return true;
        if (navigator.userAgentData && navigator.userAgentData.mobile === true) return true;
        return false;
    }

    const alarmAudioManager = (() => {
        const ALARM_SOURCES = ['Alarmton1.mp3', 'Alarmton2.mp3'];
        const rawBuffers = new Map();
        const decodedBuffers = new Map();
        const fetchPromises = new Map();
        const decodePromises = new Map();
        const audioPool = new Map();
        const pendingPlaybacks = new Set();
        const deferredHtmlPlaybacks = [];

        let audioCtx = null;
        let isUnlocked = false;
        let unlockInProgress = false;

        const getAudioContextClass = () => window.AudioContext || window.webkitAudioContext || null;

        function isAnyHtmlAudioPlaying(excludeSrc = null) {
            for (const [src, el] of audioPool.entries()) {
                if (excludeSrc && src === excludeSrc) continue;
                if (el && el._isPlayingAlarm && !el.paused && !el.ended) {
                    return true;
                }
            }
            return false;
        }

        function handleHtmlAlarmIdle() {
            if (isAnyHtmlAudioPlaying()) return;
            while (deferredHtmlPlaybacks.length > 0) {
                const next = deferredHtmlPlaybacks.shift();
                if (next && !next.cancelled) {
                    next.run();
                    return;
                }
            }
            try {
                if (typeof syncMobileTimerKeepAlive === 'function') {
                    syncMobileTimerKeepAlive();
                }
            } catch (e) {}
        }

        function ensurePooledAudio(src) {
            if (!audioPool.has(src)) {
                try {
                    const el = new Audio(src);
                    el.preload = 'auto';
                    el.playsInline = true;
                    el.setAttribute('playsinline', '');
                    el.setAttribute('webkit-playsinline', '');
                    el._isPlayingAlarm = false;
                    el._unlocked = false;
                    el._unlocking = false;
                    const markStopped = () => {
                        const wasPlaying = el._isPlayingAlarm;
                        el._isPlayingAlarm = false;
                        if (wasPlaying) {
                            handleHtmlAlarmIdle();
                        }
                    };
                    el.addEventListener('ended', markStopped);
                    el.addEventListener('pause', markStopped);
                    audioPool.set(src, el);
                } catch (e) {}
            }
            return audioPool.get(src) || null;
        }

        function preloadRawAudio(src) {
            if (rawBuffers.has(src)) return Promise.resolve(rawBuffers.get(src));
            if (fetchPromises.has(src)) return fetchPromises.get(src);
            const p = fetch(src)
                .then(res => {
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    return res.arrayBuffer();
                })
                .then(buf => {
                    rawBuffers.set(src, buf);
                    if (audioCtx) {
                        decodeBufferForSrc(src);
                    }
                    return buf;
                })
                .catch(() => null);
            fetchPromises.set(src, p);
            return p;
        }

        function decodeBufferForSrc(src) {
            if (!audioCtx) return Promise.resolve(null);
            if (decodedBuffers.has(src)) return Promise.resolve(decodedBuffers.get(src));
            if (decodePromises.has(src)) return decodePromises.get(src);
            const dp = preloadRawAudio(src).then(raw => {
                if (!raw || !audioCtx) return null;
                const copy = raw.slice(0);
                return new Promise((resolve) => {
                    try {
                        const maybePromise = audioCtx.decodeAudioData(
                            copy,
                            (decoded) => {
                                if (decoded) decodedBuffers.set(src, decoded);
                                resolve(decoded || null);
                            },
                            () => resolve(null)
                        );
                        if (maybePromise && typeof maybePromise.then === 'function') {
                            maybePromise.then((decoded) => {
                                if (decoded) decodedBuffers.set(src, decoded);
                                resolve(decoded || null);
                            }).catch(() => resolve(null));
                        }
                    } catch (e) {
                        resolve(null);
                    }
                });
            }).finally(() => {
                decodePromises.delete(src);
            });
            decodePromises.set(src, dp);
            return dp;
        }

        function ensureAudioContext() {
            if (audioCtx) return audioCtx;
            const Ctx = getAudioContextClass();
            if (!Ctx) return null;
            try {
                audioCtx = new Ctx();
                ALARM_SOURCES.forEach(src => decodeBufferForSrc(src));
            } catch (e) {
                audioCtx = null;
            }
            return audioCtx;
        }

        function playSilentPulse(ctx) {
            if (!ctx) return;
            try {
                const silentBuf = ctx.createBuffer(1, 1, 22050);
                const srcNode = ctx.createBufferSource();
                srcNode.buffer = silentBuf;
                srcNode.connect(ctx.destination);
                srcNode.start(0);
            } catch (e) {}
        }

        function unlockPooledElements(preferredSrc = null, opts = {}) {
            const isApple = isAppleMobileDevice();
            if (isApple && opts && opts.skipHtmlPoolOnApple) {
                return;
            }
            if (isAnyHtmlAudioPlaying()) {
                return;
            }

            // Build ordered list (prioritize preferredSrc when specified)
            const orderedSources = preferredSrc && ALARM_SOURCES.includes(preferredSrc)
                ? [preferredSrc, ...ALARM_SOURCES.filter(s => s !== preferredSrc)]
                : ALARM_SOURCES;

            // On iOS/iPadOS, calling .play() on multiple <audio> elements simultaneously causes AbortError.
            // Unlock at most ONE un-unlocked element per user gesture and resume mobile keep-alive right after.
            let unlockedOneOnApple = false;
            for (let i = 0; i < orderedSources.length; i++) {
                const src = orderedSources[i];
                const el = ensurePooledAudio(src);
                if (!el || el._unlocked || el._unlocking || el._isPlayingAlarm) continue;
                if (isApple && unlockedOneOnApple) break;
                unlockedOneOnApple = true;
                el._unlocking = true;
                try {
                    // Use muted = true for silent unlock (important on iOS where audio.volume is read-only)
                    el.muted = true;
                    const p = el.play();
                    if (p && typeof p.then === 'function') {
                        p.then(() => {
                            el._unlocking = false;
                            if (!el._isPlayingAlarm) {
                                el.pause();
                                try { el.currentTime = 0; } catch (e) {}
                                el.muted = false;
                            }
                            el._unlocked = true;
                            isUnlocked = true;
                            try {
                                if (typeof syncMobileTimerKeepAlive === 'function') {
                                    syncMobileTimerKeepAlive();
                                }
                            } catch (e) {}
                        }).catch(() => {
                            el._unlocking = false;
                            if (!el._isPlayingAlarm) {
                                el.muted = false;
                            }
                            try {
                                if (typeof syncMobileTimerKeepAlive === 'function') {
                                    syncMobileTimerKeepAlive();
                                }
                            } catch (e) {}
                        });
                    } else {
                        el._unlocking = false;
                        if (!el._isPlayingAlarm) {
                            el.pause();
                            try { el.currentTime = 0; } catch (e) {}
                            el.muted = false;
                        }
                        el._unlocked = true;
                        isUnlocked = true;
                    }
                } catch (e) {
                    el._unlocking = false;
                    if (!el._isPlayingAlarm) {
                        try { el.muted = false; } catch (err) {}
                    }
                }
            }
        }

        function flushPendingPlaybacks() {
            if (pendingPlaybacks.size === 0) return;
            const queued = Array.from(pendingPlaybacks);
            pendingPlaybacks.clear();
            queued.forEach(entry => {
                if (!entry.cancelled) {
                    entry.retry();
                }
            });
        }

        function unlock(preferredSrcOrEvent = null, opts = {}) {
            if (unlockInProgress) return;
            unlockInProgress = true;
            const preferredSrc = typeof preferredSrcOrEvent === 'string' ? preferredSrcOrEvent : null;
            try {
                const ctx = ensureAudioContext();
                if (ctx) {
                    // Play a 1-sample silent buffer synchronously inside the user gesture for iOS Safari
                    playSilentPulse(ctx);
                    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
                        const resumePromise = ctx.resume();
                        if (resumePromise && typeof resumePromise.then === 'function') {
                            resumePromise.then(() => {
                                playSilentPulse(ctx);
                                isUnlocked = true;
                                ALARM_SOURCES.forEach(src => decodeBufferForSrc(src));
                                flushPendingPlaybacks();
                            }).catch(() => {});
                        }
                    } else if (ctx.state === 'running') {
                        isUnlocked = true;
                        ALARM_SOURCES.forEach(src => decodeBufferForSrc(src));
                        flushPendingPlaybacks();
                    }
                }
                unlockPooledElements(preferredSrc, opts);
                if (isUnlocked) {
                    flushPendingPlaybacks();
                }
            } finally {
                unlockInProgress = false;
            }
        }

        function resumeIfPossible() {
            if (!audioCtx) return;
            if (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') {
                audioCtx.resume().catch(() => {});
            }
        }

        function playEmergencyBeep(src, handle) {
            const ctx = ensureAudioContext();
            if (!ctx || ctx.state !== 'running') return false;
            try {
                const now = ctx.currentTime;
                const notes = src.includes('Alarmton2')
                    ? [659.25, 880, 1046.5]
                    : [880, 1174.66, 880, 1174.66];
                const oscs = [];
                notes.forEach((freq, idx) => {
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = 'sine';
                    osc.frequency.setValueAtTime(freq, now + idx * 0.16);
                    gain.gain.setValueAtTime(0.0001, now + idx * 0.16);
                    gain.gain.exponentialRampToValueAtTime(0.24, now + idx * 0.16 + 0.02);
                    gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.16 + 0.14);
                    osc.connect(gain);
                    gain.connect(ctx.destination);
                    osc.start(now + idx * 0.16);
                    osc.stop(now + idx * 0.16 + 0.15);
                    oscs.push(osc);
                });
                handle._activeOscs = oscs;
                return true;
            } catch (e) {
                return false;
            }
        }

        function play(src, options = {}) {
            const { onBlocked, onPlaying } = options;
            const handle = {
                stopped: false,
                _sourceNode: null,
                _audioEl: null,
                _activeOscs: null,
                _pendingEntry: null,
                _deferredEntry: null,
                stop() {
                    this.stopped = true;
                    if (this._pendingEntry) {
                        this._pendingEntry.cancelled = true;
                        pendingPlaybacks.delete(this._pendingEntry);
                        this._pendingEntry = null;
                    }
                    if (this._deferredEntry) {
                        this._deferredEntry.cancelled = true;
                        const idx = deferredHtmlPlaybacks.indexOf(this._deferredEntry);
                        if (idx !== -1) deferredHtmlPlaybacks.splice(idx, 1);
                        this._deferredEntry = null;
                    }
                    if (this._sourceNode) {
                        try { this._sourceNode.stop(); } catch (e) {}
                        try { this._sourceNode.disconnect(); } catch (e) {}
                        this._sourceNode = null;
                    }
                    if (this._activeOscs) {
                        this._activeOscs.forEach(o => { try { o.stop(); } catch (e) {} });
                        this._activeOscs = null;
                    }
                    if (this._audioEl) {
                        const el = this._audioEl;
                        this._audioEl = null;
                        try {
                            const wasPlaying = el._isPlayingAlarm;
                            el._isPlayingAlarm = false;
                            el.pause();
                            el.currentTime = 0;
                            if (wasPlaying) {
                                handleHtmlAlarmIdle();
                            }
                        } catch (e) {}
                    }
                }
            };

            const notifyPlaying = () => {
                if (typeof onPlaying === 'function') {
                    try { onPlaying(); } catch (e) {}
                }
            };

            const queueUntilGesture = () => {
                if (handle.stopped) return;
                if (typeof onBlocked === 'function') {
                    try { onBlocked(); } catch (e) {}
                }
                if (!handle._pendingEntry) {
                    const entry = {
                        cancelled: false,
                        retry: () => {
                            handle._pendingEntry = null;
                            if (!handle.stopped) {
                                attemptPlay();
                            }
                        }
                    };
                    handle._pendingEntry = entry;
                    pendingPlaybacks.add(entry);
                }
            };

            const playDecodedWebAudio = (ctx) => {
                if (handle.stopped || !ctx || ctx.state !== 'running') return false;
                const decoded = decodedBuffers.get(src);
                if (!decoded) return false;
                try {
                    const source = ctx.createBufferSource();
                    source.buffer = decoded;
                    source.connect(ctx.destination);
                    handle._sourceNode = source;
                    source.onended = () => {
                        if (handle._sourceNode === source) handle._sourceNode = null;
                    };
                    source.start(0);
                    notifyPlaying();
                    return true;
                } catch (e) {
                    return false;
                }
            };

            const playViaWebAudioFallback = () => {
                if (handle.stopped) return;
                const ctx = ensureAudioContext();
                if (!ctx) {
                    queueUntilGesture();
                    return;
                }

                const startDecodedOrBeep = () => {
                    if (handle.stopped) return;
                    if (ctx.state !== 'running') {
                        queueUntilGesture();
                        return;
                    }
                    if (playDecodedWebAudio(ctx)) {
                        return;
                    }
                    if (playEmergencyBeep(src, handle)) {
                        notifyPlaying();
                    } else {
                        queueUntilGesture();
                    }
                };

                if (ctx.state === 'running') {
                    startDecodedOrBeep();
                    return;
                }

                // Resume AudioContext with a short timeout guard so a stalled promise on locked iOS never hangs
                let settled = false;
                const finish = () => {
                    if (settled || handle.stopped) return;
                    settled = true;
                    startDecodedOrBeep();
                };
                const timerId = setTimeout(finish, 450);
                try {
                    const p = ctx.resume();
                    if (p && typeof p.then === 'function') {
                        p.then(() => {
                            clearTimeout(timerId);
                            finish();
                        }).catch(() => {
                            clearTimeout(timerId);
                            finish();
                        });
                    } else {
                        clearTimeout(timerId);
                        finish();
                    }
                } catch (e) {
                    clearTimeout(timerId);
                    finish();
                }
            };

            const playViaHtmlAudioPool = () => {
                if (handle.stopped) return;

                // On iOS/iPadOS only one HTML5 <audio> element can play at a time.
                // If a different alarm sound is currently playing via HTML5 <audio>, defer until it ends
                // instead of cutting the active alarm off mid-sound.
                if (isAppleMobileDevice() && isAnyHtmlAudioPlaying(src)) {
                    if (!handle._deferredEntry) {
                        const defEntry = {
                            cancelled: false,
                            run: () => {
                                handle._deferredEntry = null;
                                if (!handle.stopped) {
                                    attemptPlay();
                                }
                            }
                        };
                        handle._deferredEntry = defEntry;
                        deferredHtmlPlaybacks.push(defEntry);
                    }
                    return;
                }

                const el = ensurePooledAudio(src) || new Audio(src);
                try {
                    el.playsInline = true;
                    el._isPlayingAlarm = false;
                    el.pause();
                    try { el.currentTime = 0; } catch (e) {}
                    el.muted = false;
                    try { el.volume = 1; } catch (e) {}
                    el._isPlayingAlarm = true;
                    handle._audioEl = el;
                    const p = el.play();
                    if (p && typeof p.then === 'function') {
                        p.then(() => {
                            if (handle.stopped) {
                                el._isPlayingAlarm = false;
                                el.pause();
                                handleHtmlAlarmIdle();
                                return;
                            }
                            el._unlocked = true;
                            isUnlocked = true;
                            notifyPlaying();
                        }).catch(() => {
                            el._isPlayingAlarm = false;
                            if (handle._audioEl === el) handle._audioEl = null;
                            if (handle.stopped) return;
                            playViaWebAudioFallback();
                        });
                    } else {
                        el._unlocked = true;
                        isUnlocked = true;
                        notifyPlaying();
                    }
                } catch (e) {
                    el._isPlayingAlarm = false;
                    if (handle._audioEl === el) handle._audioEl = null;
                    playViaWebAudioFallback();
                }
            };

            const attemptPlay = () => {
                if (handle.stopped) return;

                // 1. Prefer Web Audio decoded MP3 when AudioContext is already running:
                //    Supports simultaneous multi-channel alarms (Timer + Calendar + Keep-Alive)
                //    without iOS WebKit's single-<audio>-channel interruption!
                const ctx = ensureAudioContext();
                if (ctx && ctx.state === 'running') {
                    if (playDecodedWebAudio(ctx)) {
                        return;
                    }
                    // Kick off decoding for subsequent chimes without delaying playback now
                    decodeBufferForSrc(src);
                }

                // 2. Fallback / background playback via unlocked HTML5 <audio> pool
                playViaHtmlAudioPool();
            };

            attemptPlay();
            return handle;
        }

        // Preload audio buffers and reusable <audio> pool early
        ALARM_SOURCES.forEach(src => {
            ensurePooledAudio(src);
            preloadRawAudio(src);
        });

        // Unlock on genuine user interactions in capture phase
        const unlockEvents = ['pointerdown', 'touchend', 'click', 'touchstart', 'keydown'];
        unlockEvents.forEach(evtName => {
            document.addEventListener(evtName, () => unlock(), { capture: true, passive: true });
        });

        return {
            play,
            unlock,
            resumeIfPossible,
            isAnyHtmlAudioPlaying,
            isUnlocked: () => isUnlocked || (audioCtx && audioCtx.state === 'running')
        };
    })();

    function unlockAlarmAudioPool(preferredSrc = null, opts = {}) {
        alarmAudioManager.unlock(preferredSrc, opts);
    }

    function playAlarmAudioFile(src, options = {}) {
        return alarmAudioManager.play(src, options);
    }

    function stopAlarmAudioInstance(audioInstance) {
        if (!audioInstance) return;
        try {
            if (typeof audioInstance.stop === 'function') {
                audioInstance.stop();
            } else if (typeof audioInstance.pause === 'function') {
                audioInstance.pause();
                try { audioInstance.currentTime = 0; } catch (e) {}
            }
        } catch (e) {}
    }

    // Globale Zustandsvariablen für RSS-Abrufe, Cache und Hintergrund (müssen VOR loadState() initialisiert sein!)
    const rssFeedCache = new Map();
    const rssPendingRequests = new Map();
    const ytRssFeedCache = new Map();
    const ytRssPendingRequests = new Map();
    const RSS_CACHE_DURATION_MS = 15 * 60 * 1000; // 15 Minuten Cache
    let activeRssRequests = 0;
    const MAX_CONCURRENT_RSS_REQUESTS = 3;
    const rssRequestQueue = [];
    let rssTickerFeeds = null;
    let rssTickerHidden = false;
    let rssRetryTimeoutId = null;
    let currentBgImage = null;
    let currentBgColor = '#070708';

    // PWA state variables (must be initialized before setupPwa() is called)
    let deferredPwaInstallPrompt = earlyDeferredPwaInstallPrompt;
    let pwaSwRegistration = null;
    let waitingServiceWorker = null;
    let isReloadingForPwaUpdate = false;

    // Alarm notification & mobile background keep-alive state (must be initialized BEFORE loadState())
    const TIMER_MOBILE_BG_STORAGE_KEY = 'clavisTimerMobileBgEnabled';
    let timerMobileBgEnabled = true;
    try {
        if (localStorage.getItem(TIMER_MOBILE_BG_STORAGE_KEY) === 'false') {
            timerMobileBgEnabled = false;
        }
    } catch (e) {}
    const activeAlarmNotificationHandlers = new Map();
    let timerMobileKeepAliveAudio = null;
    let timerMobileKeepAliveBlobUrl = null;
    let timerMobileKeepAliveOwnsMediaSession = false;

    function requestDesktopNotificationPermissionIfNeeded() {
        if (typeof window === 'undefined' || !('Notification' in window) || typeof Notification === 'undefined') {
            return;
        }
        if (Notification.permission !== 'default' || typeof Notification.requestPermission !== 'function') {
            return;
        }
        try {
            // Must be called synchronously inside a user gesture for iOS Safari/PWA compatibility
            const res = Notification.requestPermission(() => {});
            if (res && typeof res.then === 'function') {
                res.catch(() => {});
            }
        } catch (e) {
            try {
                const fallbackRes = Notification.requestPermission();
                if (fallbackRes && typeof fallbackRes.then === 'function') {
                    fallbackRes.catch(() => {});
                }
            } catch (err) {}
        }
    }

    function getActiveServiceWorkerRegistration() {
        if (pwaSwRegistration && pwaSwRegistration.active && typeof pwaSwRegistration.showNotification === 'function') {
            return Promise.resolve(pwaSwRegistration);
        }
        if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof navigator.serviceWorker.getRegistration === 'function') {
            return navigator.serviceWorker.getRegistration()
                .then((reg) => {
                    if (reg && reg.active && typeof reg.showNotification === 'function') {
                        pwaSwRegistration = reg;
                        return reg;
                    }
                    return null;
                })
                .catch(() => null);
        }
        return Promise.resolve(null);
    }

    function closeAlarmSystemNotification(tagOrHandle) {
        const tag = typeof tagOrHandle === 'string'
            ? tagOrHandle
            : (tagOrHandle && typeof tagOrHandle.tag === 'string' ? tagOrHandle.tag : '');
        if (!tag) return;

        const entry = activeAlarmNotificationHandlers.get(tag);
        if (entry) {
            entry.closed = true;
            if (entry.fallbackNotification) {
                try { entry.fallbackNotification.close(); } catch (e) {}
                entry.fallbackNotification = null;
            }
            activeAlarmNotificationHandlers.delete(tag);
        }

        getActiveServiceWorkerRegistration().then((reg) => {
            if (!reg || typeof reg.getNotifications !== 'function') return;
            return reg.getNotifications({ tag }).then((notifications) => {
                notifications.forEach((n) => {
                    try { n.close(); } catch (e) {}
                });
            });
        }).catch(() => {});
    }

    function showAlarmSystemNotification(title, options = {}, onClickCallback = null) {
        if (typeof window === 'undefined' || !('Notification' in window) || typeof Notification === 'undefined') {
            return null;
        }
        if (Notification.permission !== 'granted') {
            return null;
        }

        const tag = options.tag || `clavis-alarm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const entry = {
            tag,
            onClick: onClickCallback,
            fallbackNotification: null,
            closed: false
        };
        activeAlarmNotificationHandlers.set(tag, entry);

        const swOptions = {
            body: options.body || '',
            icon: options.icon || './android-chrome-192x192.png',
            badge: options.badge || './favicon-32x32.png',
            tag,
            renotify: options.renotify !== undefined ? options.renotify : true,
            requireInteraction: options.requireInteraction !== undefined ? options.requireInteraction : true,
            vibrate: Array.isArray(options.vibrate) ? options.vibrate : [300, 150, 300, 150, 450],
            silent: options.silent !== undefined ? options.silent : false,
            data: Object.assign({ tag }, options.data || {})
        };

        const showFallbackWindowNotification = () => {
            if (entry.closed) return;
            try {
                const n = new Notification(title, {
                    body: swOptions.body,
                    icon: swOptions.icon,
                    badge: swOptions.badge,
                    tag: swOptions.tag,
                    renotify: swOptions.renotify,
                    requireInteraction: swOptions.requireInteraction,
                    silent: swOptions.silent
                });
                if (entry.closed) {
                    try { n.close(); } catch (e) {}
                    return;
                }
                entry.fallbackNotification = n;
                n.onclick = () => {
                    try { window.focus(); } catch (e) {}
                    if (typeof entry.onClick === 'function') {
                        try { entry.onClick(); } catch (e) {}
                    }
                };
            } catch (e) {
                // Safe no-op on mobile browsers that disallow direct new Notification()
            }
        };

        getActiveServiceWorkerRegistration().then((reg) => {
            if (entry.closed) return;
            if (reg && reg.active && typeof reg.showNotification === 'function') {
                reg.showNotification(title, swOptions).catch(() => {
                    showFallbackWindowNotification();
                });
            } else {
                showFallbackWindowNotification();
            }
        }).catch(() => {
            showFallbackWindowNotification();
        });

        return {
            tag,
            close: () => closeAlarmSystemNotification(tag)
        };
    }

    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (event) => {
            const msg = event.data;
            if (!msg || msg.type !== 'ALARM_NOTIFICATION_CLICK') return;
            const tag = msg.tag || (msg.data && msg.data.tag) || '';
            if (tag) {
                const entry = activeAlarmNotificationHandlers.get(tag);
                if (entry) {
                    activeAlarmNotificationHandlers.delete(tag);
                    entry.closed = true;
                    if (typeof entry.onClick === 'function') {
                        try { entry.onClick(); } catch (e) {}
                    }
                }
            } else {
                const entries = Array.from(activeAlarmNotificationHandlers.values());
                activeAlarmNotificationHandlers.clear();
                entries.forEach((entry) => {
                    entry.closed = true;
                    if (typeof entry.onClick === 'function') {
                        try { entry.onClick(); } catch (e) {}
                    }
                });
            }
        });
    }

    function getSilentKeepAliveWavUrl() {
        if (timerMobileKeepAliveBlobUrl) return timerMobileKeepAliveBlobUrl;
        try {
            const sampleRate = 8000;
            const numSamples = sampleRate; // 1 second of 8-bit Mono PCM silence (0x80)
            const buffer = new ArrayBuffer(44 + numSamples);
            const view = new DataView(buffer);
            const writeAscii = (offset, str) => {
                for (let i = 0; i < str.length; i++) {
                    view.setUint8(offset + i, str.charCodeAt(i));
                }
            };
            writeAscii(0, 'RIFF');
            view.setUint32(4, 36 + numSamples, true);
            writeAscii(8, 'WAVE');
            writeAscii(12, 'fmt ');
            view.setUint32(16, 16, true); // PCM chunk size
            view.setUint16(20, 1, true);  // AudioFormat = PCM
            view.setUint16(22, 1, true);  // NumChannels = 1 (Mono)
            view.setUint32(24, sampleRate, true);
            view.setUint32(28, sampleRate, true); // ByteRate = 8000 * 1 * 8 / 8
            view.setUint16(32, 1, true);  // BlockAlign = 1
            view.setUint16(34, 8, true);  // BitsPerSample = 8
            writeAscii(36, 'data');
            view.setUint32(40, numSamples, true);
            new Uint8Array(buffer, 44).fill(0x80); // Exact digital silence in unsigned 8-bit PCM

            const blob = new Blob([buffer], { type: 'audio/wav' });
            timerMobileKeepAliveBlobUrl = URL.createObjectURL(blob);
            return timerMobileKeepAliveBlobUrl;
        } catch (e) {
            return null;
        }
    }

    function isAnyVideoCurrentlyPlaying() {
        const videos = document.querySelectorAll('video');
        for (let i = 0; i < videos.length; i++) {
            const v = videos[i];
            if (v && !v.paused && !v.ended && v.readyState > 0) {
                return true;
            }
        }
        return false;
    }

    function getTimerMobileBgMenuLabel() {
        return timerMobileBgEnabled
            ? '📱 Mobile background alarm: ON ✓'
            : '📱 Mobile background alarm: OFF';
    }

    function updateAllTimerMobileBgMenuItems() {
        const label = getTimerMobileBgMenuLabel();
        document.querySelectorAll('li[data-action="ts-toggle-mobile-bg"]').forEach((li) => {
            li.textContent = label;
        });
    }

    function toggleTimerMobileBgSetting() {
        timerMobileBgEnabled = !timerMobileBgEnabled;
        try {
            localStorage.setItem(TIMER_MOBILE_BG_STORAGE_KEY, String(timerMobileBgEnabled));
        } catch (e) {}
        updateAllTimerMobileBgMenuItems();
        syncMobileTimerKeepAlive();
    }

    function stopMobileTimerKeepAlive() {
        if (timerMobileKeepAliveAudio) {
            try {
                timerMobileKeepAliveAudio.pause();
                timerMobileKeepAliveAudio.currentTime = 0;
            } catch (e) {}
        }
        if (timerMobileKeepAliveOwnsMediaSession) {
            timerMobileKeepAliveOwnsMediaSession = false;
            if ('mediaSession' in navigator && !isAnyVideoCurrentlyPlaying()) {
                try {
                    navigator.mediaSession.metadata = null;
                    if (!alarmAudioManager.isAnyHtmlAudioPlaying()) {
                        navigator.mediaSession.playbackState = 'none';
                    }
                } catch (e) {}
            }
        }
    }

    function syncMobileTimerKeepAlive() {
        // Strictly disabled on Desktop PCs (Windows/macOS/Linux) or when toggle is OFF
        if (!isMobileTouchDevice() || !timerMobileBgEnabled) {
            stopMobileTimerKeepAlive();
            return;
        }

        const runningTimers = [];
        document.querySelectorAll('.widget[data-widget-type="timer-stopwatch"]').forEach((w) => {
            const st = w.timerStopwatchState;
            if (!st || !Array.isArray(st.items)) return;
            st.items.forEach((item) => {
                if (item.kind === 'timer' && item.running) {
                    runningTimers.push(item);
                }
            });
        });

        if (runningTimers.length === 0) {
            stopMobileTimerKeepAlive();
            return;
        }

        // On iOS/iPadOS do not interrupt an actively playing HTML5 alarm <audio> element;
        // alarmAudioManager automatically calls syncMobileTimerKeepAlive() once the alarm finishes.
        if (isAppleMobileDevice() && alarmAudioManager.isAnyHtmlAudioPlaying()) {
            return;
        }

        const wavUrl = getSilentKeepAliveWavUrl();
        if (!wavUrl) return;

        if (!timerMobileKeepAliveAudio) {
            try {
                const audio = new Audio(wavUrl);
                audio.loop = true;
                audio.muted = false;
                try { audio.volume = 0.01; } catch (e) {}
                audio.playsInline = true;
                audio.setAttribute('playsinline', '');
                audio.setAttribute('webkit-playsinline', '');
                timerMobileKeepAliveAudio = audio;
            } catch (e) {
                return;
            }
        }

        try {
            timerMobileKeepAliveAudio.loop = true;
            timerMobileKeepAliveAudio.muted = false;
            try { timerMobileKeepAliveAudio.volume = 0.01; } catch (e) {}
            timerMobileKeepAliveAudio.playsInline = true;
            if (timerMobileKeepAliveAudio.paused) {
                const p = timerMobileKeepAliveAudio.play();
                if (p && typeof p.catch === 'function') {
                    p.catch(() => {});
                }
            }
        } catch (e) {}

        if ('mediaSession' in navigator && !isAnyVideoCurrentlyPlaying()) {
            try {
                const title = runningTimers.length === 1
                    ? `Timer active: ${runningTimers[0].name}`
                    : `${runningTimers.length} timers active`;
                if (typeof MediaMetadata !== 'undefined') {
                    navigator.mediaSession.metadata = new MediaMetadata({
                        title,
                        artist: 'Clavis Explorer',
                        artwork: [
                            { src: './android-chrome-192x192.png', sizes: '192x192', type: 'image/png' },
                            { src: './android-chrome-512x512.png', sizes: '512x512', type: 'image/png' }
                        ]
                    });
                }
                navigator.mediaSession.playbackState = 'playing';
                timerMobileKeepAliveOwnsMediaSession = true;
            } catch (e) {}
        }
    }

    function syncAllRunningTimers() {
        document.querySelectorAll('.widget[data-widget-type="timer-stopwatch"]').forEach((w) => {
            if (w.timerStopwatchState && typeof w.timerStopwatchState.syncNow === 'function') {
                w.timerStopwatchState.syncNow();
            }
        });
        syncMobileTimerKeepAlive();
    }

    // Konstanten & Zustandsvariablen für Timer-, Translator- und TV/Videoplayer-Widgets (müssen VOR loadState() initialisiert sein!)
    let activeTitleBlinkInterval = null;
    const originalDocumentTitle = document.title || 'Clavis Explorer';
    const TRANSLATOR_LANG_NAMES = {
        'de': 'German',
        'en': 'English',
        'fr': 'French',
        'es': 'Spanish',
        'it': 'Italian',
        'nl': 'Dutch',
        'pl': 'Polish',
        'pt': 'Portuguese',
        'tr': 'Turkish',
        'ru': 'Russian',
        'uk': 'Ukrainian',
        'cs': 'Czech',
        'sv': 'Swedish',
        'da': 'Danish',
        'el': 'Greek',
        'hu': 'Hungarian',
        'ro': 'Romanian',
        'ja': 'Japanese',
        'zh-CN': 'Chinese',
        'zh': 'Chinese',
        'ko': 'Korean',
        'ar': 'Arabic',
        'hi': 'Hindi'
    };
    const VP_DB_NAME = 'ClavisVideoPlayerDB';
    const VP_DB_STORE = 'videoBlobs';
    let hlsScriptLoadPromise = null;
    const DEFAULT_GERMAN_TV_CHANNELS = [
        { name: "DW English", url: "https://dwamdstream102.akamaized.net/hls/live/2015525/dwstream102/master.m3u8" },
        { name: "France 24 English", url: "https://live.france24.com/hls/live/2037218/F24_EN_HI_HLS/master_5000.m3u8" },
        { name: "Al Jazeera English", url: "https://live-hls-web-aje.getaj.net/AJE/index.m3u8" },
        { name: "NHK World-Japan", url: "https://media-tyo.hls.nhkworld.jp/hls/w/live/master.m3u8" },
        { name: "ABC News Live", url: "https://abcnews-streams.akamaized.net/hls/live/2023560/abcnewshudson1/master.m3u8" },
        { name: "CBS News 24/7", url: "https://cbsnews.akamaized.net/hls/live/2020607/cbsnlineup_8/master.m3u8" },
        { name: "Bloomberg TV", url: "https://bloomberg.com/media-manifest/streams/us.m3u8" },
        { name: "TRT World", url: "https://tv-trtworld.medya.trt.com.tr/master.m3u8" },
        { name: "CNA (Channel NewsAsia)", url: "https://d2e1asnsl7br7b.cloudfront.net/7782e205e72f43aeb4a48ec97f66ebbe/index.m3u8" },
        { name: "Arirang TV", url: "https://amdlive-ch01-ctnd-com.akamaized.net/arirang_1ch/smil:arirang_1ch.smil/chunklist_b3256000_sleng.m3u8" },
        { name: "Red Bull TV", url: "https://rbmn-live.akamaized.net/hls/live/590964/BoRB-AT/master.m3u8" },
        { name: "Africanews English", url: "https://euronews-africanews-english-1-eu.xiaomi.wurl.tv/playlist.m3u8" },
        { name: "NASA TV", url: "https://ntv1.akamaized.net/hls/live/2014075/NASA-NTV1-HLS/master.m3u8" }
    ];

    // Persistenten RSS-Cache beim Start aus dem localStorage wiederherstellen (teilt geladene Feeds zwischen allen Browserfenstern)
    try {
        const persistedRssCache = JSON.parse(localStorage.getItem('clavisRssItemCache'));
        if (persistedRssCache && typeof persistedRssCache === 'object') {
            Object.entries(persistedRssCache).forEach(([cachedUrl, entry]) => {
                if (entry && Array.isArray(entry.items) && entry.items.length > 0) {
                    rssFeedCache.set(cachedUrl, entry);
                }
            });
        }
    } catch (e) {}
    // Restore persistent YouTube RSS cache from localStorage
    try {
        const persistedYtRssCache = JSON.parse(localStorage.getItem('clavisYtRssItemCache'));
        if (persistedYtRssCache && typeof persistedYtRssCache === 'object') {
            Object.entries(persistedYtRssCache).forEach(([cachedUrl, entry]) => {
                if (entry && Array.isArray(entry.items) && entry.items.length > 0) {
                    ytRssFeedCache.set(cachedUrl, entry);
                }
            });
        }
    } catch (e) {}

    // This is the main entry point. It loads the state and sets up all interactions.
    setupWeather();
    setupClock();
    setupSearch();
    setupEventListeners();
    // NEU: Initialisiert die Steuerung für das Hauptmenü und den Hintergrund
    setupMainMenuAndBackground();
    setupTabDragDrop(document.getElementById('tabs')); // NEU: Drag-and-Drop für Tabs aktivieren
    // NEU: Initialisiert die Alarmfunktion für das Todo-Widget
    setupTodoAlarms();
    setupRssTicker();
    // NEU: Richtet die globale Drag-and-Drop-Logik für Widgets ein
    setupGlobalWidgetDragHandler();
    // PWA: Service Worker, Install-Button & Update-Banner initialisieren
    setupPwa();
    // Update News (Changelog): initialize before loadState() so first-time users can be detected cleanly
    setupUpdateNews();

    // KORREKTUR: Passt das Layout an den fixierten Header und die Fensterbreite (dynamische Widget-Spaltenanzahl) an.
    // Die erste Anpassung erfolgt bei 'load', um sicherzustellen, dass alle Inhalte (z.B. Bilder im Header) geladen sind und die Höhenmessung korrekt ist.
    let isInitializingState = false;
    let columnResizeTimeout = null;
    let fullscreenTransitionUntil = 0;
    document.addEventListener('fullscreenchange', () => {
        fullscreenTransitionUntil = Date.now() + 450;
        clearTimeout(columnResizeTimeout);
    });
    window.addEventListener('load', () => {
        adjustContentForFixedHeader();
        adjustAllTabsToViewport();
    });
    const headerElForObserver = document.querySelector('header');
    if (headerElForObserver && typeof ResizeObserver !== 'undefined') {
        const headerResizeObserver = new ResizeObserver(() => {
            adjustContentForFixedHeader();
        });
        headerResizeObserver.observe(headerElForObserver);
    }
    window.addEventListener('resize', () => {
        if (document.fullscreenElement || document.webkitFullscreenElement || document.body.classList.contains('vp-fullscreen-active') || Date.now() < fullscreenTransitionUntil) {
            return;
        }
        adjustContentForFixedHeader();
        clearTimeout(columnResizeTimeout);
        columnResizeTimeout = setTimeout(() => {
            if (document.fullscreenElement || document.webkitFullscreenElement || document.body.classList.contains('vp-fullscreen-active') || Date.now() < fullscreenTransitionUntil) {
                return;
            }
            adjustAllTabsToViewport();
        }, 120);
    });

    loadState();

    // A single event listener on the body handles all clicks for simplicity and performance.
    function setupEventListeners() {
        document.body.addEventListener('click', e => {
            const target = e.target;

            // General logic: close menus if clicking outside
            if (!target.closest('.menu-container') && !target.closest('#main-menu-container') && !target.closest('.search-engine-controls')) {
                closeAllMenus();
                document.getElementById('main-menu-panel').style.display = 'none';
            }

            // --- Action Dispatcher ---
            const actionElement = target.closest('[data-action]');
            if (actionElement) {
                const action = actionElement.dataset.action;

                // Find the relevant parent element for the action
                const tab = target.closest('.tab');
                const widget = target.closest('.widget');
                const bookmark = target.closest('.bookmark');

                switch (action) {
                    // Tab Actions
                    // NEU: Globale Aktion aus dem Hauptmenü
                    case 'add-tab-global':
                        addTab();
                        break;
                    case 'install-pwa':
                        triggerPwaInstall();
                        break;
                    case 'export-data':
                        exportData();
                        break;
                    case 'rename-tab':
                        renameTab(tab);
                        // Das Speichern wird im "blur"-Event des Inputs ausgelöst
                        closeAllMenus();
                        break;
                    // NEU: Aktion zum Duplizieren eines Tabs
                    case 'duplicate-tab':
                        duplicateTab(tab);
                        closeAllMenus();
                        break;
                    case 'delete-tab':
                        deleteTab(tab);
                        // saveState() wird in deleteTab() aufgerufen
                        closeAllMenus();
                        break;

                    // NEU: Aktion zum Leeren des AI-Chat-Verlaufs
                    case 'clear-ai-chat':
                        if (widget) {
                            clearAiChat(widget);
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktion zum manuellen Aktualisieren eines RSS-Widgets
                    case 'refresh-rss-feed':
                        if (widget && widget.rssState && typeof widget.rssState.fetchFeeds === 'function') {
                            widget.rssState.fetchFeeds(true);
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktion zum Öffnen des Feed-Managers für ein RSS-Widget
                    case 'manage-rss-feeds':
                        if (widget) {
                            openRssFeedManager(widget);
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktion zum Ausblenden bereits als gelesen markierter RSS-Nachrichten
                    case 'hide-read-rss':
                        if (widget) {
                            hideReadRssItems(widget);
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktion zum Zurücksetzen des "Gelesen"-Status für angezeigte RSS-Nachrichten
                    case 'mark-rss-as-unread':
                        if (widget) {
                            markAllRssAsUnread(widget);
                        }
                        closeAllMenus();
                        break;
                    // Actions for the YouTube RSS Feed Widget
                    case 'refresh-yt-rss-feed':
                        if (widget && widget.ytRssState && typeof widget.ytRssState.fetchFeeds === 'function') {
                            widget.ytRssState.fetchFeeds(true);
                        }
                        closeAllMenus();
                        break;
                    case 'manage-yt-rss-feeds':
                        if (widget) {
                            openYouTubeRssFeedManager(widget);
                        }
                        closeAllMenus();
                        break;
                    case 'hide-read-yt-rss':
                        if (widget) {
                            hideReadYouTubeRssItems(widget);
                        }
                        closeAllMenus();
                        break;
                    case 'mark-yt-rss-as-unread':
                        if (widget) {
                            markAllYouTubeRssAsUnread(widget);
                        }
                        closeAllMenus();
                        break;
                    case 'yt-rss-toggle-theater':
                        if (widget && widget.ytRssState && typeof widget.ytRssState.openTheater === 'function') {
                            widget.ytRssState.openTheater();
                        }
                        closeAllMenus();
                        break;
                    case 'yt-cid-clear-input':
                        if (widget && widget.ytCidState && typeof widget.ytCidState.clearCurrent === 'function') {
                            widget.ytCidState.clearCurrent();
                        }
                        closeAllMenus();
                        break;
                    case 'yt-cid-clear-history':
                        if (widget && widget.ytCidState && typeof widget.ytCidState.clearHistory === 'function') {
                            widget.ytCidState.clearHistory();
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktion zum Öffnen der Senderverwaltung für das Radio-Widget
                    case 'manage-radio-stations':
                        if (widget) {
                            openRadioStationManager(widget);
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktionen für das native Browser-Slideshow-Widget (Local-Slideshow)
                    case 'browser-slideshow-toggle-expand':
                        if (widget && widget.browserSlideshowState && typeof widget.browserSlideshowState.toggleExpand === 'function') {
                            widget.browserSlideshowState.toggleExpand();
                        }
                        closeAllMenus();
                        break;
                    case 'browser-slideshow-open-setup':
                        if (widget && widget.browserSlideshowState && typeof widget.browserSlideshowState.showSetup === 'function') {
                            widget.browserSlideshowState.showSetup();
                        }
                        closeAllMenus();
                        break;
                    case 'browser-slideshow-rescan':
                        if (widget && widget.browserSlideshowState && typeof widget.browserSlideshowState.rescanFolders === 'function') {
                            widget.browserSlideshowState.rescanFolders();
                        }
                        closeAllMenus();
                        break;
                    case 'browser-slideshow-toggle-pause':
                        if (widget && widget.browserSlideshowState && typeof widget.browserSlideshowState.togglePause === 'function') {
                            widget.browserSlideshowState.togglePause();
                        }
                        closeAllMenus();
                        break;
                    case 'browser-slideshow-open-github':
                        window.open('https://bennyclavis.github.io/Local-Slideshow/', '_blank', 'noopener,noreferrer');
                        closeAllMenus();
                        break;
                    // NEU: Aktionen für das Audioplayer-Widget
                    case 'audio-player-add-files':
                        if (widget && widget.audioPlayerState && typeof widget.audioPlayerState.openFilesDialog === 'function') {
                            widget.audioPlayerState.openFilesDialog();
                        }
                        closeAllMenus();
                        break;
                    case 'audio-player-add-folder':
                        if (widget && widget.audioPlayerState && typeof widget.audioPlayerState.openFolderDialog === 'function') {
                            widget.audioPlayerState.openFolderDialog();
                        }
                        closeAllMenus();
                        break;
                    case 'audio-player-toggle-shuffle':
                        if (widget && widget.audioPlayerState && typeof widget.audioPlayerState.toggleShuffle === 'function') {
                            widget.audioPlayerState.toggleShuffle();
                        }
                        closeAllMenus();
                        break;
                    case 'audio-player-export-playlists':
                        if (widget && widget.audioPlayerState && typeof widget.audioPlayerState.exportPlaylists === 'function') {
                            widget.audioPlayerState.exportPlaylists();
                        }
                        closeAllMenus();
                        break;
                    case 'audio-player-import-playlists':
                        if (widget && widget.audioPlayerState && typeof widget.audioPlayerState.importPlaylists === 'function') {
                            widget.audioPlayerState.importPlaylists();
                        }
                        closeAllMenus();
                        break;
                    case 'audio-player-clear-tab':
                        if (widget && widget.audioPlayerState && typeof widget.audioPlayerState.clearActiveTab === 'function') {
                            widget.audioPlayerState.clearActiveTab();
                        }
                        closeAllMenus();
                        break;
                    case 'audio-player-delete-tab':
                        if (widget && widget.audioPlayerState && typeof widget.audioPlayerState.deleteActiveTab === 'function') {
                            widget.audioPlayerState.deleteActiveTab();
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktionen für das Frag den Würfel-Widget
                    case 'dice-roll':
                        if (widget && widget.diceState && typeof widget.diceState.roll === 'function') {
                            widget.diceState.roll();
                        }
                        closeAllMenus();
                        break;
                    case 'dice-mode-m1':
                        if (widget && widget.diceState && typeof widget.diceState.setMode === 'function') {
                            widget.diceState.setMode('m1');
                        }
                        closeAllMenus();
                        break;
                    case 'dice-mode-m2':
                        if (widget && widget.diceState && typeof widget.diceState.setMode === 'function') {
                            widget.diceState.setMode('m2');
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktionen für das Bookmark-Finder-Widget
                    case 'bookmark-finder-clear':
                        if (widget && widget.bookmarkFinderState && typeof widget.bookmarkFinderState.clear === 'function') {
                            widget.bookmarkFinderState.clear();
                        }
                        closeAllMenus();
                        break;
                    case 'bookmark-finder-show-all':
                        if (widget && widget.bookmarkFinderState && typeof widget.bookmarkFinderState.toggleShowAll === 'function') {
                            widget.bookmarkFinderState.toggleShowAll();
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktionen für das Timer/Stoppuhr-Widget
                    case 'ts-add-timer':
                        if (widget && widget.timerStopwatchState && typeof widget.timerStopwatchState.addEntry === 'function') {
                            widget.timerStopwatchState.addEntry('timer');
                        }
                        closeAllMenus();
                        break;
                    case 'ts-add-stopwatch':
                        if (widget && widget.timerStopwatchState && typeof widget.timerStopwatchState.addEntry === 'function') {
                            widget.timerStopwatchState.addEntry('stopwatch');
                        }
                        closeAllMenus();
                        break;
                    case 'ts-test-sound':
                        if (widget && widget.timerStopwatchState && typeof widget.timerStopwatchState.testAlarmSound === 'function') {
                            widget.timerStopwatchState.testAlarmSound();
                        }
                        closeAllMenus();
                        break;
                    case 'ts-toggle-mobile-bg':
                        toggleTimerMobileBgSetting();
                        closeAllMenus();
                        break;
                    case 'ts-clear-all':
                        if (widget && widget.timerStopwatchState && typeof widget.timerStopwatchState.clearAll === 'function') {
                            widget.timerStopwatchState.clearAll();
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktionen für das Translator-Widget
                    case 'translator-translate':
                        if (widget && widget.translatorState && typeof widget.translatorState.translateNow === 'function') {
                            widget.translatorState.translateNow();
                        }
                        closeAllMenus();
                        break;
                    case 'translator-swap':
                        if (widget && widget.translatorState && typeof widget.translatorState.swapLanguages === 'function') {
                            widget.translatorState.swapLanguages();
                        }
                        closeAllMenus();
                        break;
                    case 'translator-copy':
                        if (widget && widget.translatorState && typeof widget.translatorState.copyResult === 'function') {
                            widget.translatorState.copyResult();
                        }
                        closeAllMenus();
                        break;
                    case 'translator-clear':
                        if (widget && widget.translatorState && typeof widget.translatorState.clearAll === 'function') {
                            widget.translatorState.clearAll();
                        }
                        closeAllMenus();
                        break;
                    case 'translator-open-web':
                        if (widget && widget.translatorState && typeof widget.translatorState.openInGoogleTranslateWeb === 'function') {
                            widget.translatorState.openInGoogleTranslateWeb();
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktionen für das Videoplayer-Widget
                    case 'video-player-toggle-expand':
                        if (widget && widget.videoPlayerState && typeof widget.videoPlayerState.toggleExpand === 'function') {
                            widget.videoPlayerState.toggleExpand();
                        }
                        closeAllMenus();
                        break;
                    case 'video-player-toggle-view':
                        if (widget && widget.videoPlayerState && typeof widget.videoPlayerState.toggleView === 'function') {
                            widget.videoPlayerState.toggleView();
                        }
                        closeAllMenus();
                        break;
                    case 'video-player-add-files':
                        if (widget && widget.videoPlayerState && typeof widget.videoPlayerState.triggerAddFiles === 'function') {
                            widget.videoPlayerState.triggerAddFiles();
                        }
                        closeAllMenus();
                        break;
                    case 'video-player-add-folder':
                        if (widget && widget.videoPlayerState && typeof widget.videoPlayerState.triggerAddFolder === 'function') {
                            widget.videoPlayerState.triggerAddFolder();
                        }
                        closeAllMenus();
                        break;
                    case 'video-player-open-tv':
                    case 'video-player-add-url':
                        if (widget && widget.videoPlayerState && typeof widget.videoPlayerState.openTvList === 'function') {
                            widget.videoPlayerState.openTvList();
                        }
                        closeAllMenus();
                        break;
                    case 'video-player-manage-tv':
                        openTvChannelManager(widget);
                        closeAllMenus();
                        break;
                    case 'video-player-open-tv-search':
                        window.open('https://github.com/Free-TV/IPTV/tree/master', '_blank', 'noopener,noreferrer');
                        closeAllMenus();
                        break;
                    case 'video-player-clear-playlist':
                        if (widget && widget.videoPlayerState && typeof widget.videoPlayerState.clearPlaylist === 'function') {
                            widget.videoPlayerState.clearPlaylist();
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktionen für das Kalender-Widget
                    case 'calendar-view-month':
                        if (widget && widget.calendarState && typeof widget.calendarState.setView === 'function') {
                            widget.calendarState.setView('month');
                        }
                        closeAllMenus();
                        break;
                    case 'calendar-view-day':
                        if (widget && widget.calendarState && typeof widget.calendarState.setView === 'function') {
                            widget.calendarState.setView('day');
                        }
                        closeAllMenus();
                        break;
                    case 'calendar-view-list':
                        if (widget && widget.calendarState && typeof widget.calendarState.setView === 'function') {
                            widget.calendarState.setView('list');
                        }
                        closeAllMenus();
                        break;
                    case 'calendar-view-add':
                        if (widget && widget.calendarState && typeof widget.calendarState.setView === 'function') {
                            widget.calendarState.setView('add');
                        }
                        closeAllMenus();
                        break;
                    case 'calendar-go-today':
                        if (widget && widget.calendarState && typeof widget.calendarState.goToToday === 'function') {
                            widget.calendarState.goToToday();
                        }
                        closeAllMenus();
                        break;
                    case 'calendar-clear-all':
                        if (widget && widget.calendarState && typeof widget.calendarState.clearAllAppointments === 'function') {
                            widget.calendarState.clearAllAppointments();
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktionen für das Taschenrechner-Widget
                    case 'calculator-copy':
                        if (widget && widget.calculatorState && typeof widget.calculatorState.copyDisplay === 'function') {
                            widget.calculatorState.copyDisplay();
                        }
                        closeAllMenus();
                        break;
                    case 'calculator-all-clear':
                        if (widget && widget.calculatorState && typeof widget.calculatorState.allClear === 'function') {
                            widget.calculatorState.allClear();
                        }
                        closeAllMenus();
                        break;
                    // NEU: Aktionen für das Zitat des Tages-Widget
                    case 'qotd-show-daily':
                        if (widget && widget.qotdState && typeof widget.qotdState.showDailyQuote === 'function') {
                            widget.qotdState.showDailyQuote(true);
                        }
                        closeAllMenus();
                        break;
                    case 'qotd-show-random':
                        if (widget && widget.qotdState && typeof widget.qotdState.showRandomQuote === 'function') {
                            widget.qotdState.showRandomQuote();
                        }
                        closeAllMenus();
                        break;
                    case 'qotd-copy':
                        if (widget && widget.qotdState && typeof widget.qotdState.copyQuote === 'function') {
                            widget.qotdState.copyQuote();
                        }
                        closeAllMenus();
                        break;
                    case 'qotd-open-site':
                        window.open('https://zenquotes.io/', '_blank', 'noopener,noreferrer');
                        closeAllMenus();
                        break;

                    case 'rename-widget':
                        renameWidget(widget);
                        // saveState() wird in renameWidget() aufgerufen
                        closeAllMenus();
                        break;
                    case 'delete-widget':
                        if (widget && widget.radioState && typeof widget.radioState.cleanup === 'function') {
                            widget.radioState.cleanup();
                        }
                        if (widget && widget.browserSlideshowState && typeof widget.browserSlideshowState.cleanup === 'function') {
                            widget.browserSlideshowState.cleanup();
                        }
                        if (widget && widget.audioPlayerState && typeof widget.audioPlayerState.cleanup === 'function') {
                            widget.audioPlayerState.cleanup(true);
                        }
                        if (widget && widget.timerStopwatchState && typeof widget.timerStopwatchState.cleanup === 'function') {
                            widget.timerStopwatchState.cleanup();
                        }
                        if (widget && widget.videoPlayerState && typeof widget.videoPlayerState.cleanup === 'function') {
                            widget.videoPlayerState.cleanup(true);
                        }
                        if (widget && widget.ytRssState && typeof widget.ytRssState.cleanup === 'function') {
                            widget.ytRssState.cleanup();
                        }
                        const parentTabOfDeleted = widget ? widget.closest('.tab-content') : null;
                        if (widget) widget.remove();
                        if (parentTabOfDeleted) syncCanonicalWidgets(parentTabOfDeleted);
                        markAsDirty();
                        saveState(); // Direkt speichern
                        closeAllMenus();
                        break;

                    // NEU: Aktion zum Entfernen aller Bilder aus einer Diashow
                    case 'slideshow-remove-all-images':
                        if (widget) {
                            removeAllSlideshowImages(widget);
                        }
                        closeAllMenus();
                        break;
                    // NEU: Ersetzt die alte Logik und ist flexibler
                    case 'add-widget':
                        const widgetType = actionElement.dataset.type;
                        const activeTabContent = document.querySelector('.tab-content.active');
                        if (activeTabContent) {
                            addWidget(activeTabContent, { type: widgetType });
                        }
                        closeAllMenus();
                        break;

                    // Bookmark Actions
                    case 'add-bookmark-widget': // This is on the widget menu
                        addBookmark(widget.querySelector('.bookmark-area'));
                        closeAllMenus();
                        break;
                    case 'rename-bookmark':
                        renameBookmark(bookmark);
                        // saveState() wird in renameBookmark() aufgerufen
                        closeAllMenus();
                        break;
                    case 'delete-bookmark':
                        bookmark.remove();
                        markAsDirty();
                        saveState(); // Direkt speichern
                        closeAllMenus();
                        break;

                    // NEU: Aktion zum Zurücksetzen aller Einstellungen
                    case 'reset-all-settings':
                        resetAllSettings();
                        break;
                }
                return; // Action handled
            }

            // --- Menu Toggles ---
            const menuButton = target.closest('.menu-btn');
            if (menuButton) {
                e.stopPropagation();
                toggleWidgetMenu(menuButton);
                return;
            }
            // NEU: Umschalten des Hauptmenüs
            const mainMenuButton = target.closest('#main-menu-btn');
            if (mainMenuButton) {
                toggleMainMenu();
                return;
            }

            // --- Submenu Toggle auf Klick ---
            // Dieser Block wird NUR erreicht, wenn KEINE data-action und kein Menü-Button geklickt wurde.
            const submenuToggle = target.closest('.has-submenu');
            if (submenuToggle && submenuToggle.closest('.menu-dropdown.show')) {
                e.stopPropagation(); // Verhindert, dass das Hauptmenü sofort wieder schließt
                const submenu = submenuToggle.querySelector('.submenu');
                if (submenu) {
                    // Schließe andere offene Submenüs im selben Menü
                    const parentMenu = submenuToggle.closest('.menu-dropdown');
                    parentMenu.querySelectorAll('.submenu.show').forEach(otherSubmenu => {
                        if (otherSubmenu !== submenu) {
                            otherSubmenu.classList.remove('show');
                        }
                    });
                    // Die Logik ist jetzt sicher, da sie nach dem Action Dispatcher kommt.
                    submenu.style.left = '';
                    submenu.style.right = '';
                    submenu.style.top = '';
                    submenu.classList.toggle('show');
                    if (submenu.classList.contains('show')) {
                        const subRect = submenu.getBoundingClientRect();
                        if (subRect.right > window.innerWidth - 10) {
                            submenu.style.left = 'auto';
                            submenu.style.right = '100%';
                        }
                        const tickerEl = document.getElementById('rss-ticker-container');
                        const tickerHeight = (tickerEl && tickerEl.offsetHeight && !document.body.classList.contains('rss-ticker-hidden')) ? tickerEl.offsetHeight : 0;
                        const maxBottom = window.innerHeight - tickerHeight - 8;
                        if (subRect.bottom > maxBottom) {
                            const overflowY = Math.ceil(subRect.bottom - maxBottom);
                            submenu.style.top = `${-5 - overflowY}px`;
                        }
                    }
                }
                return; // Aktion behandelt, nicht weiter nach Aktionen suchen
            }

            // --- Tab Switching ---
            // This is the fallback if no specific action or menu was clicked
            const tabElement = target.closest('.tab');
            if (tabElement) {
                switchTab(tabElement);
            }
        });
    }

    // --- NEU: FUNKTIONEN ZUR VERWALTUNG DES SPEICHERSTATUS ---
    function markAsDirty() {
        if (statusIndicator) {
            statusIndicator.className = 'dirty';
            statusIndicator.title = 'Saving changes...';
        }
    }


    // --- KORREKTUR: LAYOUT-ANPASSUNG FÜR FIXIERTEN HEADER & DYNAMISCHE WIDGET-SPALTEN ---
    function adjustContentForFixedHeader() {
        const header = document.querySelector('header');
        const mainContentContainer = document.querySelector('.background');

        if (header && mainContentContainer) {
            const headerPosition = window.getComputedStyle(header).position;
            if (headerPosition === 'fixed') {
                const headerHeight = header.offsetHeight;
                // Setzt den oberen Innenabstand des Hauptcontainers auf die Höhe des gesamten Headers (inkl. Tabs).
                mainContentContainer.style.paddingTop = `${headerHeight}px`;
            } else {
                // Wenn der Header auf Smartphones mitscrollt (position: relative), kein zusätzlicher oberer Abstand.
                mainContentContainer.style.paddingTop = '';
            }
        }
    }

    // Berechnet, wie viele 290px breite Widget-Spalten (inkl. 28px Abstand) nebeneinander ins aktuelle Browserfenster passen
    // (z.B. 3 Spalten bei kleinerem Fenster ~980px, 4 Spalten ab ~1250px, 6-8+ Spalten auf großen/4K-Monitoren)
    function getMaxFittingWidgetColumns() {
        const viewportWidth = document.documentElement.clientWidth || window.innerWidth || 1280;
        const colWidth = 290;
        const gap = 28; // 2rem
        const sidePadding = 35; // 2 * 1.25rem
        return Math.max(1, Math.floor((viewportWidth - sidePadding + gap) / (colWidth + gap)));
    }

    // Liest alle Widgets eines Tabs zeilenweise (Reihe 1 von links nach rechts, dann Reihe 2 usw.) aus
    function getWidgetsRowByRow(widgetsContainer) {
        if (!widgetsContainer) return [];
        const cols = Array.from(widgetsContainer.querySelectorAll('.widget-column'))
            .map(col => Array.from(col.children).filter(el => el.classList && el.classList.contains('widget')))
            .filter(arr => arr.length > 0);
        const ordered = [];
        const maxRows = cols.reduce((max, arr) => Math.max(max, arr.length), 0);
        for (let r = 0; r < maxRows; r++) {
            for (let c = 0; c < cols.length; c++) {
                if (r < cols[c].length) {
                    ordered.push(cols[c][r]);
                }
            }
        }
        return ordered;
    }

    // Aktualisiert die kanonische Widget-Reihenfolge eines Tabs UND merkt sich exakt die manuelle Spaltenanordnung
    // für die aktuelle Spaltenanzahl (damit ein Wechsel in den Vollbildmodus und zurück die Position jedes Widgets 1:1 wiederherstellt)
    function syncCanonicalWidgets(tabContent, explicitMaxCols = null) {
        if (!tabContent) return;
        const widgetsContainer = tabContent.querySelector('.widgets');
        if (!widgetsContainer) return;
        tabContent._canonicalWidgets = getWidgetsRowByRow(widgetsContainer);

        if (!tabContent._columnLayoutsByCount) {
            tabContent._columnLayoutsByCount = {};
        }
        const colCountKey = explicitMaxCols || parseInt(tabContent.dataset.appliedMaxCols || '0', 10) || getMaxFittingWidgetColumns();
        const allCols = Array.from(widgetsContainer.querySelectorAll('.widget-column'));
        // Speichere die exakte Spaltenzuordnung (inkl. eventuell freigelassener Plätze in kürzeren Spalten wie in der Mitte)
        const snapshot = allCols.slice(0, colCountKey).map(col =>
            Array.from(col.children).filter(el => el.classList && el.classList.contains('widget'))
        );
        // Falls rechts noch weitere nicht-leere Spalten existieren, ebenfalls sichern
        for (let i = colCountKey; i < allCols.length; i++) {
            const extra = Array.from(allCols[i].children).filter(el => el.classList && el.classList.contains('widget'));
            if (extra.length > 0) snapshot.push(extra);
        }
        tabContent._columnLayoutsByCount[colCountKey] = snapshot;
    }

    // Stellt sicher, dass im Tab genügend .widget-column Elemente für die aktuelle Fensterbreite existieren
    function ensureColumnElements(widgetsContainer, count) {
        if (!widgetsContainer) return [];
        let cols = Array.from(widgetsContainer.querySelectorAll('.widget-column'));
        while (cols.length < count) {
            const col = document.createElement('div');
            col.className = 'widget-column';
            widgetsContainer.appendChild(col);
            cols.push(col);
        }
        return cols;
    }

    // Verteilt die Widgets eines Tabs auf die für die Fensterbreite passende Spaltenanzahl.
    // Wenn für diese Spaltenanzahl bereits eine manuelle Anordnung gespeichert wurde (z.B. vor dem Vollbildmodus),
    // wird jedes Widget exakt wieder an seinen ursprünglichen Platz gesetzt!
    function rebalanceTabColumns(tabContent, targetMaxCols) {
        if (!tabContent) return;
        const widgetsContainer = tabContent.querySelector('.widgets');
        if (!widgetsContainer) return;

        const maxCols = targetMaxCols || getMaxFittingWidgetColumns();
        const desiredColCount = Math.max(1, maxCols);
        const currentDomWidgets = Array.from(widgetsContainer.querySelectorAll('.widget'));

        // Kanonische Reihenfolge aktuell halten
        let orderedWidgets = Array.isArray(tabContent._canonicalWidgets)
            ? tabContent._canonicalWidgets.filter(w => w && w.isConnected && widgetsContainer.contains(w))
            : [];
        currentDomWidgets.forEach(w => {
            if (!orderedWidgets.includes(w)) {
                orderedWidgets.push(w);
            }
        });
        tabContent._canonicalWidgets = orderedWidgets;

        const cols = ensureColumnElements(widgetsContainer, desiredColCount);
        const savedSnapshot = tabContent._columnLayoutsByCount && tabContent._columnLayoutsByCount[desiredColCount];

        if (Array.isArray(savedSnapshot) && savedSnapshot.length > 0) {
            // Stelle die exakt gespeicherte Spaltenzuordnung für diese Fensterbreite wieder her
            const placed = new Set();
            savedSnapshot.forEach((colWidgets, colIdx) => {
                const targetCol = cols[Math.min(colIdx, desiredColCount - 1)];
                colWidgets.forEach(w => {
                    if (w && w.isConnected && widgetsContainer.contains(w) && !placed.has(w)) {
                        targetCol.appendChild(w);
                        placed.add(w);
                    }
                });
            });
            // Falls zwischendurch neue Widgets hinzugekommen sind, verteile sie auf die kürzesten Spalten
            orderedWidgets.forEach(w => {
                if (!placed.has(w)) {
                    let shortestCol = cols[0];
                    for (let i = 1; i < desiredColCount; i++) {
                        if (cols[i].children.length < shortestCol.children.length) {
                            shortestCol = cols[i];
                        }
                    }
                    shortestCol.appendChild(w);
                    placed.add(w);
                }
            });
        } else if (orderedWidgets.length > 0) {
            orderedWidgets.forEach((widget, index) => {
                const targetCol = cols[index % desiredColCount];
                targetCol.appendChild(widget);
            });
        }

        // Überzählige leere Spalten rechts über desiredColCount hinaus entfernen
        for (let i = cols.length - 1; i >= desiredColCount; i--) {
            if (cols[i].children.length === 0) {
                cols[i].remove();
            }
        }

        tabContent.dataset.appliedMaxCols = String(desiredColCount);
    }

    // Passt alle Tabs automatisch an, sobald sich durch Ändern der Fenstergröße die Spaltenanzahl ändert
    function adjustAllTabsToViewport(forceRebalance = false) {
        if (!forceRebalance && (document.fullscreenElement || document.webkitFullscreenElement || document.body.classList.contains('vp-fullscreen-active'))) {
            return;
        }
        const maxCols = getMaxFittingWidgetColumns();
        let changed = false;
        document.querySelectorAll('.tab-content').forEach(tabContent => {
            const lastCols = parseInt(tabContent.dataset.appliedMaxCols || '0', 10);
            if (forceRebalance || lastCols !== maxCols) {
                rebalanceTabColumns(tabContent, maxCols);
                changed = true;
            }
        });
        if (changed && !isInitializingState) {
            saveState();
        }
    }

    // --- NEU: WEATHER FUNCTIONALITY (API-Schlüssel über das Hauptmenü einstellbar) ---
    function setupWeather() {
        const weatherContainer = document.getElementById('weather-container');
        if (!weatherContainer) return;

        let currentCoords = null;
        let weatherIntervalId = null;

        const getWeatherApiKey = () => (localStorage.getItem('clavisWeatherApiKey') || '').trim();

        // Ensure default DOM structure for icon & details exists
        const ensureWeatherDom = () => {
            if (!document.getElementById('weather-icon') || !document.getElementById('weather-details')) {
                weatherContainer.innerHTML = `
                    <img id="weather-icon" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="Weather icon">
                    <div id="weather-details">
                        <span id="weather-temp">--°F</span>
                        <span id="weather-humidity">Humidity: --%</span>
                        <span id="weather-wind">Wind: -- mph</span>
                    </div>
                `;
            }
        };

        const showWeatherMessage = (msg) => {
            weatherContainer.innerHTML = `<span style="font-size: 0.85em; max-width: 190px; text-align: left; line-height: 1.25;">${msg}</span>`;
        };

        // Helper to convert degrees into cardinal directions
        const degreesToCardinal = (deg) => {
            const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
            const index = Math.round(deg / 45) % 8;
            return directions[index];
        };

        const updateWeatherUI = (data) => {
            ensureWeatherDom();
            const weatherIcon = document.getElementById('weather-icon');
            const weatherTemp = document.getElementById('weather-temp');
            const weatherHumidity = document.getElementById('weather-humidity');
            const weatherWind = document.getElementById('weather-wind');

            const temp = Math.round(data.main.temp);
            const humidity = data.main.humidity;
            const iconCode = data.weather[0].icon;
            const description = data.weather[0].description;

            if (data.wind && weatherWind) {
                const windSpeedMph = Math.round(data.wind.speed);
                const windDirection = degreesToCardinal(data.wind.deg);
                weatherWind.textContent = `Wind: ${windDirection} ${windSpeedMph} mph`;
            }

            if (weatherTemp) weatherTemp.textContent = `${temp}°F`;
            if (weatherHumidity) weatherHumidity.textContent = `Humidity: ${humidity}%`;
            if (weatherIcon) {
                weatherIcon.src = `https://openweathermap.org/img/wn/${iconCode}@2x.png`;
                weatherIcon.alt = description;
            }
        };

        const fetchWeather = async (lat, lon) => {
            const apiKey = getWeatherApiKey();
            if (!apiKey) {
                showWeatherMessage('Weather: Please enter an API key in the main menu.');
                return;
            }
            const url = `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&appid=${encodeURIComponent(apiKey)}&units=imperial&lang=en`;
            try {
                const response = await fetch(url);
                if (!response.ok) {
                    if (response.status === 401) {
                        throw new Error('Weather: API key is invalid or not yet active.');
                    }
                    throw new Error(`Weather unavailable (Status: ${response.status}).`);
                }
                const data = await response.json();
                updateWeatherUI(data);
            } catch (error) {
                console.error('Weather error:', error);
                showWeatherMessage(error.message);
            }
        };

        const triggerWeatherUpdate = () => {
            const apiKey = getWeatherApiKey();
            if (!apiKey) {
                showWeatherMessage('Weather: Please enter an API key in the main menu.');
                return;
            }
            if (currentCoords) {
                fetchWeather(currentCoords.lat, currentCoords.lon);
            } else if (navigator.geolocation) {
                navigator.geolocation.getCurrentPosition(
                    (position) => {
                        currentCoords = {
                            lat: position.coords.latitude,
                            lon: position.coords.longitude
                        };
                        fetchWeather(currentCoords.lat, currentCoords.lon);

                        if (!weatherIntervalId) {
                            weatherIntervalId = setInterval(() => {
                                if (currentCoords && getWeatherApiKey()) {
                                    fetchWeather(currentCoords.lat, currentCoords.lon);
                                }
                            }, 30 * 60 * 1000);
                        }
                    },
                    (error) => {
                        console.error('Geolocation error:', error);
                        showWeatherMessage('Location unavailable.');
                    }
                );
            } else {
                showWeatherMessage('Geolocation is not supported by your browser.');
            }
        };

        // Globaler Hook, damit das Ändern des Schlüssels im Hauptmenü die Wetteranzeige sofort aktualisiert
        window.refreshClavisWeather = triggerWeatherUpdate;

        triggerWeatherUpdate();
    }

    // --- CLOCK & DATE FUNCTIONALITY ---
    function setupClock() {
        const timeElement = document.getElementById('time-display');
        const dateElement = document.getElementById('date-display');

        if (!timeElement || !dateElement) return;

        function updateClock() {
            const now = new Date();

            // US 12-hour AM/PM format (e.g., 4:25 PM)
            timeElement.textContent = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });

            // US date format (e.g., "Friday, November 20, 2026")
            const dateOptions = { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' };
            dateElement.textContent = now.toLocaleDateString('en-US', dateOptions);
        }

        // Intelligenter Intervall, der nur einmal pro Minute aktualisiert
        updateClock(); // Sofort aufrufen, damit man nicht auf die erste Aktualisierung wartet
        // Berechne die Millisekunden bis zur nächsten vollen Minute
        const msUntilNextMinute = (60 - new Date().getSeconds()) * 1000;
        setTimeout(() => {
            updateClock(); // Erste Aktualisierung pünktlich zur vollen Minute
            setInterval(updateClock, 60000); // Danach jede weitere Minute (60 * 1000ms)
        }, msUntilNextMinute);
    }

    // --- SEARCH FUNCTIONALITY (MIT 12 VORDEFINIERTEN & INDIVIDUELLEN SUCHMASCHINEN) ---
    function setupSearch() {
        const searchForm = document.getElementById('search-form');
        const searchInput = document.getElementById('search-input');
        const menuBtn = document.getElementById('search-engine-menu-btn');
        const iconBox = document.getElementById('search-engine-icon-box');
        const iconImg = document.getElementById('search-engine-icon');
        const popup = document.getElementById('search-engine-popup');
        const listEl = document.getElementById('search-engine-list');
        const customNameInput = document.getElementById('custom-se-name');
        const customUrlInput = document.getElementById('custom-se-url');
        const customAddBtn = document.getElementById('custom-se-add-btn');

        if (!searchForm || !searchInput) return;

        // The 12 default search engines with their search URLs
        const defaultEngines = [
            { id: 'google', name: 'Google Search', url: 'https://www.google.com/search?q={query}', domain: 'https://www.google.com' },
            { id: 'bing', name: 'Microsoft Bing', url: 'https://www.bing.com/search?q={query}', domain: 'https://www.bing.com' },
            { id: 'ecosia', name: 'Ecosia', url: 'https://www.ecosia.org/search?q={query}', domain: 'https://www.ecosia.org' },
            { id: 'duckduckgo', name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q={query}', domain: 'https://duckduckgo.com' },
            { id: 'yahoo', name: 'Yahoo Search', url: 'https://search.yahoo.com/search?p={query}', domain: 'https://search.yahoo.com' },
            { id: 'baidu', name: 'Baidu Search', url: 'https://www.baidu.com/s?wd={query}', domain: 'https://www.baidu.com' },
            { id: 'startpage', name: 'Startpage Search', url: 'https://www.startpage.com/do/dsearch?query={query}', domain: 'https://www.startpage.com' },
            { id: 'perplexity', name: 'Perplexity Search', url: 'https://www.perplexity.ai/search?q={query}', domain: 'https://www.perplexity.ai' },
            { id: 'brave', name: 'Brave Search', url: 'https://search.brave.com/search?q={query}', domain: 'https://search.brave.com' },
            { id: 'qwant', name: 'Qwant Search', url: 'https://www.qwant.com/?q={query}', domain: 'https://www.qwant.com' },
            { id: 'swisscows', name: 'Swisscows Search', url: 'https://swisscows.com/en/web?query={query}', domain: 'https://swisscows.com' },
            { id: 'metager', name: 'MetaGer Search', url: 'https://metager.org/meta/meta.ger3?eingabe={query}', domain: 'https://metager.org' }
        ];

        let customEngines = [];
        let selectedEngineId = 'google';

        const loadSearchSettings = () => {
            try {
                const saved = JSON.parse(localStorage.getItem('clavisSearchData'));
                if (saved && typeof saved === 'object') {
                    if (Array.isArray(saved.customEngines)) {
                        customEngines = saved.customEngines.filter(e => e && e.id && e.name && e.url);
                    }
                    if (saved.selectedEngineId) {
                        selectedEngineId = saved.selectedEngineId;
                    }
                }
            } catch (e) {}
        };

        const saveSearchSettings = () => {
            try {
                localStorage.setItem('clavisSearchData', JSON.stringify({
                    selectedEngineId,
                    customEngines
                }));
            } catch (e) {}
        };

        const getAllEngines = () => [...defaultEngines, ...customEngines];

        const getSelectedEngine = () => {
            const all = getAllEngines();
            return all.find(e => e.id === selectedEngineId) || defaultEngines[0];
        };

        const getEngineFavicon = (engine) => {
            let domain = engine.domain || '';
            if (!domain && engine.url) {
                try {
                    domain = new URL(engine.url.replace('{query}', 'test').replace('%s', 'test')).origin;
                } catch (e) {
                    domain = engine.url;
                }
            }
            return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=32`;
        };

        const buildSearchUrl = (engine, query) => {
            const encoded = encodeURIComponent(query);
            const rawUrl = (engine && engine.url) ? engine.url.trim() : defaultEngines[0].url;
            if (rawUrl.includes('{query}')) {
                return rawUrl.replace(/\{query\}/g, encoded);
            }
            if (rawUrl.includes('%s')) {
                return rawUrl.replace(/%s/g, encoded);
            }
            if (rawUrl.includes('?') || rawUrl.endsWith('=')) {
                return rawUrl + encoded;
            }
            return `${rawUrl.replace(/\/$/, '')}/search?q=${encoded}`;
        };

        const updateActiveEngineUI = () => {
            const active = getSelectedEngine();
            selectedEngineId = active.id;
            if (iconImg) {
                iconImg.src = getEngineFavicon(active);
                iconImg.alt = active.name;
            }
            if (iconBox) {
                iconBox.title = `Selected search engine: ${active.name}`;
            }
        };

        const renderEngineList = () => {
            if (!listEl) return;
            listEl.innerHTML = '';
            const all = getAllEngines();
            all.forEach((engine, idx) => {
                const li = document.createElement('li');
                const isSelected = engine.id === selectedEngineId;
                li.className = `search-engine-item ${isSelected ? 'active' : ''}`;

                const img = document.createElement('img');
                img.className = 'search-engine-item-icon';
                img.src = getEngineFavicon(engine);
                img.alt = '';
                img.onerror = () => { img.style.visibility = 'hidden'; };

                const nameSpan = document.createElement('span');
                nameSpan.className = 'search-engine-item-name';
                nameSpan.textContent = `${idx + 1}. ${engine.name}`;

                li.appendChild(img);
                li.appendChild(nameSpan);

                if (isSelected) {
                    const checkSpan = document.createElement('span');
                    checkSpan.className = 'search-engine-item-check';
                    checkSpan.textContent = '✓';
                    li.appendChild(checkSpan);
                }

                if (engine.isCustom) {
                    const delBtn = document.createElement('button');
                    delBtn.type = 'button';
                    delBtn.className = 'search-engine-delete-btn';
                    delBtn.title = 'Delete custom search engine';
                    delBtn.textContent = '✕';
                    delBtn.addEventListener('click', (ev) => {
                        ev.stopPropagation();
                        customEngines = customEngines.filter(c => c.id !== engine.id);
                        if (selectedEngineId === engine.id) {
                            selectedEngineId = defaultEngines[0].id;
                        }
                        saveSearchSettings();
                        updateActiveEngineUI();
                        renderEngineList();
                        markAsDirty();
                        saveState();
                    });
                    li.appendChild(delBtn);
                }

                li.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    selectedEngineId = engine.id;
                    saveSearchSettings();
                    updateActiveEngineUI();
                    renderEngineList();
                    if (popup) popup.classList.remove('show');
                    searchInput.focus();
                });

                listEl.appendChild(li);
            });
        };

        const togglePopup = (ev) => {
            ev.stopPropagation();
            if (!popup) return;
            const wasOpen = popup.classList.contains('show');
            closeAllMenus();
            if (!wasOpen) {
                renderEngineList();
                popup.classList.add('show');
            }
        };

        if (menuBtn) menuBtn.addEventListener('click', togglePopup);
        if (iconBox) iconBox.addEventListener('click', togglePopup);
        if (popup) popup.addEventListener('click', (ev) => ev.stopPropagation());

        const addCustomEngine = () => {
            const nameVal = (customNameInput ? customNameInput.value : '').trim();
            let urlVal = (customUrlInput ? customUrlInput.value : '').trim();
            if (!nameVal || !urlVal) {
                alert('Please enter a name and search URL for the custom search engine.');
                return;
            }
            if (!urlVal.startsWith('http://') && !urlVal.startsWith('https://')) {
                urlVal = 'https://' + urlVal;
            }
            const newEngine = {
                id: `custom-se-${Date.now()}`,
                name: nameVal,
                url: urlVal,
                isCustom: true
            };
            customEngines.push(newEngine);
            selectedEngineId = newEngine.id;
            if (customNameInput) customNameInput.value = '';
            if (customUrlInput) customUrlInput.value = '';
            saveSearchSettings();
            updateActiveEngineUI();
            renderEngineList();
            markAsDirty();
            saveState();
        };

        if (customAddBtn) {
            customAddBtn.addEventListener('click', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                addCustomEngine();
            });
        }
        [customNameInput, customUrlInput].forEach(inp => {
            if (!inp) return;
            inp.addEventListener('keydown', (ev) => {
                if (ev.key === 'Enter') {
                    ev.preventDefault();
                    ev.stopPropagation();
                    addCustomEngine();
                }
            });
        });

        loadSearchSettings();
        updateActiveEngineUI();
        renderEngineList();

        const executeSearch = () => {
            const query = searchInput.value.trim();

            if (query) {
                let url;
                const activeEngine = getSelectedEngine();
                // Wenn die Eingabe keine Leerzeichen hat und einen Punkt oder Doppelpunkt enthält,
                // behandeln wir sie als direkte Web-Adresse (URL). Ansonsten suchen wir mit der gewählten Suchmaschine.
                if (!query.includes(' ') && (query.includes('.') || query.includes(':'))) {
                    try {
                        url = new URL(query.startsWith('http') ? query : `https://${query}`).href;
                    } catch (error) {
                        url = buildSearchUrl(activeEngine, query);
                    }
                } else {
                    url = buildSearchUrl(activeEngine, query);
                }

                window.open(url, '_blank'); // Öffnet die URL in einem neuen Tab
                searchInput.value = ''; // Leert das Suchfeld nach der Suche
                if (popup) popup.classList.remove('show');
            }
        };

        searchForm.addEventListener('submit', (e) => {
            e.preventDefault(); // Verhindert das Neuladen der Seite
            executeSearch();
        });

        searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                executeSearch();
            }
        });
    }


    // NEU: Eine zentrale Funktion, die das 'dragover'-Event auf dem gesamten Body überwacht.
    // Dies ist der Schlüssel, um Widgets über Tabs ziehen zu können.
    function setupGlobalWidgetDragHandler() {
        // NEU: Variable, um den aktuell hervorgehobenen Tab zu speichern
        let lastHoveredTab = null;
        let dragAutoScrollRafId = null;
        let lastDragClientX = 0;
        let lastDragClientY = 0;

        // Hilfsfunktion: Findet die passende Zielspalte (auch wenn man weit unten unterhalb einer kürzeren Spalte zieht)
        const resolveTargetColumn = (targetEl, clientX, clientY) => {
            if (targetEl && typeof targetEl.closest === 'function') {
                const directCol = targetEl.closest('.widget-column');
                if (directCol) return directCol;
            }
            // Falls der Mauszeiger nicht über dem Header/Tabs schwebt, wähle im aktiven Tab die horizontal nächstgelegene Spalte
            const headerEl = document.querySelector('header');
            if (headerEl) {
                const headerRect = headerEl.getBoundingClientRect();
                if (clientY <= headerRect.bottom) return null;
            }
            const activeColumns = document.querySelectorAll('.tab-content.active .widget-column');
            let bestCol = null;
            let minDistance = Infinity;
            activeColumns.forEach(col => {
                const rect = col.getBoundingClientRect();
                if (rect.width === 0 && rect.height === 0) return;
                if (clientX >= rect.left && clientX <= rect.right) {
                    bestCol = col;
                    minDistance = 0;
                } else if (minDistance > 0) {
                    const dist = clientX < rect.left ? (rect.left - clientX) : (clientX - rect.right);
                    if (dist < minDistance && dist <= 80) {
                        minDistance = dist;
                        bestCol = col;
                    }
                }
            });
            return bestCol;
        };

        // Hilfsfunktion: Positioniert das gezogene Widget anhand der aktuellen Maus-Koordinaten
        const positionDraggedWidgetAtPointer = (draggingElement, targetEl, clientX, clientY) => {
            const targetColumn = resolveTargetColumn(targetEl, clientX, clientY);
            if (targetColumn) {
                const afterElement = getDragAfterElement(targetColumn, clientY, '.widget');
                if (afterElement == null) {
                    if (targetColumn.lastElementChild !== draggingElement) {
                        targetColumn.appendChild(draggingElement);
                    }
                } else if (afterElement !== draggingElement.nextElementSibling || draggingElement.parentElement !== targetColumn) {
                    targetColumn.insertBefore(draggingElement, afterElement);
                }
            }
        };

        // Sanftes Auto-Scrollen, wenn das festgehaltene Widget an den oberen oder unteren Rand bewegt wird
        const stopDragAutoScroll = () => {
            if (dragAutoScrollRafId) {
                cancelAnimationFrame(dragAutoScrollRafId);
                dragAutoScrollRafId = null;
            }
        };

        const runDragAutoScroll = () => {
            const draggingElement = document.querySelector('.widget.dragging');
            if (!draggingElement) {
                stopDragAutoScroll();
                return;
            }

            const headerEl = document.querySelector('header');
            const headerBottom = headerEl ? headerEl.getBoundingClientRect().bottom : 0;
            const tickerEl = document.getElementById('rss-ticker-container');
            const tickerTop = tickerEl ? tickerEl.getBoundingClientRect().top : window.innerHeight;

            const topZone = headerBottom + 95;   // Scroll-Zone unterhalb des fixierten Headers
            const bottomZone = tickerTop - 95;   // Scroll-Zone oberhalb des RSS-Laufbands
            let scrollDeltaY = 0;

            // Nicht nach oben scrollen, wenn der Nutzer bewusst auf einem Tab in der Tab-Leiste verweilt
            const elemUnderPointer = document.elementFromPoint(lastDragClientX, lastDragClientY);
            const hoveringOnTab = elemUnderPointer && elemUnderPointer.closest('.tab');

            if (!hoveringOnTab && lastDragClientY < topZone && window.scrollY > 0) {
                const intensity = Math.min(1, Math.max(0.15, (topZone - lastDragClientY) / 95));
                scrollDeltaY = -Math.round(4 + intensity * 18);
            } else if (lastDragClientY > bottomZone) {
                const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
                if (window.scrollY < maxScroll) {
                    const intensity = Math.min(1, Math.max(0.15, (lastDragClientY - bottomZone) / 95));
                    scrollDeltaY = Math.round(4 + intensity * 18);
                }
            }

            if (scrollDeltaY !== 0) {
                window.scrollBy(0, scrollDeltaY);
                const updatedTarget = document.elementFromPoint(lastDragClientX, lastDragClientY);
                positionDraggedWidgetAtPointer(draggingElement, updatedTarget, lastDragClientX, lastDragClientY);
                dragAutoScrollRafId = requestAnimationFrame(runDragAutoScroll);
            } else {
                stopDragAutoScroll();
            }
        };

        // NEU: Erlaubt das direkte Scrollen der Hauptseite mit dem Mausrad (mittlere Maustaste drehen),
        // während ein Widget mit der linken Maustaste festgehalten wird!
        window.addEventListener('wheel', e => {
            const draggingElement = document.querySelector('.widget.dragging');
            if (!draggingElement) return;
            e.preventDefault();
            e.stopPropagation();
            const dy = e.deltaMode === 1 ? e.deltaY * 32 : (e.deltaMode === 2 ? e.deltaY * window.innerHeight : e.deltaY);
            window.scrollBy(0, dy);
            const clientX = e.clientX || lastDragClientX;
            const clientY = e.clientY || lastDragClientY;
            const targetUnderMouse = document.elementFromPoint(clientX, clientY);
            positionDraggedWidgetAtPointer(draggingElement, targetUnderMouse, clientX, clientY);
        }, { passive: false, capture: true });

        document.body.addEventListener('dragover', e => {
            const draggingElement = document.querySelector('.widget.dragging');
            if (!draggingElement) return; // Nur handeln, wenn ein Widget gezogen wird

            e.preventDefault(); // Dies ist notwendig, um das "drop"-Event zu erlauben
            lastDragClientX = e.clientX;
            lastDragClientY = e.clientY;

            // PHASE 1 & 2: Tab-Wechsel beim Schweben über einem inaktiven Tab
            const targetTab = e.target.closest('.tab:not(.active)');

            // NEU: Logik für visuelle Hervorhebung
            if (targetTab) {
                // Wenn wir über einen neuen Tab schweben, entferne die Hervorhebung vom alten
                if (lastHoveredTab && lastHoveredTab !== targetTab) {
                    lastHoveredTab.classList.remove('drag-over');
                }
                // Füge die Hervorhebung zum aktuellen Tab hinzu
                targetTab.classList.add('drag-over');
                lastHoveredTab = targetTab;

                // Startet einen Timer, um den Tab zu wechseln. Verhindert zu schnelles Hin- und Herspringen.
                if (!tabSwitchTimeoutId) {
                    tabSwitchTimeoutId = setTimeout(() => switchTab(targetTab), 500);
                }
            } else {
                // Wenn die Maus nicht mehr über einem Tab ist, den Timer abbrechen und Hervorhebung entfernen.
                clearTimeout(tabSwitchTimeoutId);
                tabSwitchTimeoutId = null;
                if (lastHoveredTab) {
                    lastHoveredTab.classList.remove('drag-over');
                    lastHoveredTab = null;
                }
            }

            // PHASE 3: Widget in einer Spalte positionieren (erkennt Spalten jetzt auch unterhalb kürzerer Nachbarspalten)
            positionDraggedWidgetAtPointer(draggingElement, e.target, e.clientX, e.clientY);

            // PHASE 4: Auto-Scroll am oberen und unteren Bildschirmrand starten, falls nötig
            if (!dragAutoScrollRafId) {
                dragAutoScrollRafId = requestAnimationFrame(runDragAutoScroll);
            }
        });

        // NEU: Wir fügen einen 'drop'-Listener zum Body hinzu, um das Ablegen auf einem Tab abzufangen.
        // Dies implementiert die neue, intuitive Kopierfunktion.
        // KORREKTUR: Dieser Listener behandelt jetzt ALLE Drop-Aktionen für Widgets.
        document.body.addEventListener('drop', e => {
            const draggingWidget = document.querySelector('.widget.dragging');
            if (!draggingWidget) return;

            const droppedOnTab = e.target.closest('.tab');
            const droppedInContent = e.target.closest('.tab-content');

            // Fall 1: Widget wird auf einen Tab fallen gelassen, um es zu kopieren.
            if (droppedOnTab) {
                e.preventDefault();
                e.stopPropagation();

                const widgetState = getWidgetState(draggingWidget);
                const tabId = droppedOnTab.dataset.tabId;
                const targetContent = document.getElementById(tabId);

                if (targetContent) {
                    addWidget(targetContent, widgetState);
                    widgetActionHandledOnDrop = true; // Signalisiert, dass eine Kopie erstellt wurde.
                }
                droppedOnTab.classList.remove('drag-over');
            }
            // Fall 2: Widget wird im Inhaltsbereich mit gedrückter Strg-Taste fallen gelassen.
            else if (droppedInContent && e.ctrlKey) {
                e.preventDefault();
                e.stopPropagation();
                const widgetState = getWidgetState(draggingWidget);
                const dropPosition = {
                    targetColumn: draggingWidget.parentElement,
                    beforeElement: draggingWidget.nextElementSibling
                };
                addWidget(null, widgetState, dropPosition);
                widgetActionHandledOnDrop = true; // Signalisiert, dass eine Kopie erstellt wurde.
            }
        });

        // NEU: Wir müssen auch das 'dragend'-Event abfangen, um die Hervorhebung sicher zu entfernen.
        // Das 'dragend'-Event wird auf dem gezogenen Element ausgelöst, wir fangen es hier global ab.
        document.addEventListener('dragend', e => {
            if (e.target.classList.contains('widget')) {
                stopDragAutoScroll();
                document.body.classList.remove('is-dragging-widget');
                // Finde und entferne die Hervorhebung von jedem Tab, der sie haben könnte
                document.querySelectorAll('.tab.drag-over').forEach(tab => tab.classList.remove('drag-over'));
                // Setze auch die globalen Variablen zurück
                clearTimeout(tabSwitchTimeoutId);
                tabSwitchTimeoutId = null;
                lastHoveredTab = null;
            }
        });

        // Block native HTML5 dragstart on iPadOS while a touch drag (widget or tab) is active
        document.addEventListener('dragstart', e => {
            if (isTouchDraggingWidget || isTouchDraggingTab) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);

        // --- TOUCH DRAG & DROP FOR WIDGETS (iPad / iPhone Safari & Standalone PWA) ---
        let touchPendingWidget = null;
        let touchActiveWidget = null;
        let touchGhostEl = null;
        let touchStartX = 0;
        let touchStartY = 0;
        let touchGrabOffsetX = 0;
        let touchGrabOffsetY = 0;
        let touchOriginTabContent = null;
        let touchOriginalPosition = null;
        let touchSwitchedTabDuringDrag = false;
        let touchOriginDraggable = true;

        const removeTouchGhost = () => {
            if (touchGhostEl && touchGhostEl.parentNode) {
                touchGhostEl.remove();
            }
            touchGhostEl = null;
        };

        const clearTouchTabHover = () => {
            clearTimeout(tabSwitchTimeoutId);
            tabSwitchTimeoutId = null;
            if (lastHoveredTab) {
                lastHoveredTab.classList.remove('drag-over');
                lastHoveredTab = null;
            }
            document.querySelectorAll('.tab.drag-over').forEach(tab => tab.classList.remove('drag-over'));
        };

        const createTouchGhost = (widget, clientX, clientY) => {
            removeTouchGhost();
            const rect = widget.getBoundingClientRect();
            const computed = window.getComputedStyle(widget);
            const titleText = widget.querySelector('.widget-name')?.textContent?.trim() || 'Widget';

            const ghost = document.createElement('div');
            ghost.className = 'widget-touch-ghost';
            ghost.style.width = `${Math.max(180, Math.round(rect.width))}px`;
            ghost.style.backgroundColor = widget.style.backgroundColor || computed.backgroundColor || 'rgba(40, 48, 60, 0.92)';
            ghost.style.color = widget.style.color || computed.color || '#ffffff';
            ghost.innerHTML = `<span class="widget-touch-ghost-handle">⋮⋮</span><span class="widget-touch-ghost-title"></span>`;
            ghost.querySelector('.widget-touch-ghost-title').textContent = titleText;

            touchGrabOffsetX = Math.max(12, Math.min(rect.width - 12, clientX - rect.left));
            touchGrabOffsetY = Math.max(10, Math.min(44, clientY - rect.top));
            ghost.style.left = `${Math.round(clientX - touchGrabOffsetX)}px`;
            ghost.style.top = `${Math.round(clientY - touchGrabOffsetY)}px`;

            document.body.appendChild(ghost);
            touchGhostEl = ghost;
        };

        const beginTouchWidgetDrag = (widget, clientX, clientY) => {
            if (!widget || touchActiveWidget) return;
            touchActiveWidget = widget;
            isTouchDraggingWidget = true;
            touchSwitchedTabDuringDrag = false;
            touchOriginDraggable = widget.draggable !== false;
            widget.draggable = false;

            const originTabContent = widget.closest('.tab-content');
            touchOriginTabContent = originTabContent;
            touchOriginalPosition = {
                parent: widget.parentElement,
                nextSibling: widget.nextElementSibling
            };

            const widgetsContainer = originTabContent ? originTabContent.querySelector('.widgets') : null;
            if (widgetsContainer) {
                ensureColumnElements(widgetsContainer, getMaxFittingWidgetColumns());
            }

            document.body.classList.add('is-dragging-widget');
            widget.classList.add('dragging');
            createTouchGhost(widget, clientX, clientY);
            lastDragClientX = clientX;
            lastDragClientY = clientY;
        };

        const restoreOriginalWidgetPosition = (widget, origPos) => {
            if (!widget || !origPos || !origPos.parent || !origPos.parent.isConnected) return;
            if (origPos.nextSibling && origPos.nextSibling.parentElement === origPos.parent) {
                origPos.parent.insertBefore(widget, origPos.nextSibling);
            } else {
                origPos.parent.appendChild(widget);
            }
        };

        const cleanupTouchWidgetDragState = (widget) => {
            stopDragAutoScroll();
            clearTouchTabHover();
            removeTouchGhost();
            document.body.classList.remove('is-dragging-widget');
            if (widget) {
                widget.classList.remove('dragging');
                const isExpanded = widget.classList.contains('vp-css-fullscreen') || widget.classList.contains('browser-slideshow-expanded');
                widget.draggable = isExpanded ? false : touchOriginDraggable;
            }
            touchPendingWidget = null;
            touchActiveWidget = null;
            touchOriginTabContent = null;
            touchOriginalPosition = null;
            touchSwitchedTabDuringDrag = false;
            isTouchDraggingWidget = false;
        };

        document.addEventListener('touchstart', e => {
            if (e.touches.length !== 1) return;
            const target = e.target;
            if (!target || typeof target.closest !== 'function') return;

            const header = target.closest('.widget-header');
            if (!header) return;
            const widget = header.closest('.widget');
            if (!widget) return;

            // Ignore expanded/fullscreen widgets or interactive controls inside header
            if (widget.classList.contains('vp-css-fullscreen') || widget.classList.contains('browser-slideshow-expanded')) return;
            if (target.closest('.widget-header-actions, .menu-container, button, input, select, textarea, a, label')) return;

            const touch = e.touches[0];
            touchStartX = touch.clientX;
            touchStartY = touch.clientY;

            const onDragHandle = !!target.closest('.widget-drag-handle');
            if (onDragHandle) {
                // Direct preventDefault on drag handle stops Safari scroll & native iPadOS drag immediately
                e.preventDefault();
                beginTouchWidgetDrag(widget, touch.clientX, touch.clientY);
            } else {
                touchPendingWidget = widget;
            }
        }, { passive: false });

        document.addEventListener('touchmove', e => {
            if (!touchActiveWidget && !touchPendingWidget) return;
            if (e.touches.length !== 1) return;
            const touch = e.touches[0];

            if (!touchActiveWidget && touchPendingWidget) {
                const dx = touch.clientX - touchStartX;
                const dy = touch.clientY - touchStartY;
                if (Math.hypot(dx, dy) < 6) return;
                e.preventDefault();
                const widgetToStart = touchPendingWidget;
                touchPendingWidget = null;
                beginTouchWidgetDrag(widgetToStart, touch.clientX, touch.clientY);
            }

            if (!touchActiveWidget) return;
            e.preventDefault();

            lastDragClientX = touch.clientX;
            lastDragClientY = touch.clientY;

            if (touchGhostEl) {
                touchGhostEl.style.left = `${Math.round(touch.clientX - touchGrabOffsetX)}px`;
                touchGhostEl.style.top = `${Math.round(touch.clientY - touchGrabOffsetY)}px`;
            }

            const elemUnderTouch = document.elementFromPoint(touch.clientX, touch.clientY);
            const targetTab = elemUnderTouch && typeof elemUnderTouch.closest === 'function'
                ? elemUnderTouch.closest('.tab:not(.active)')
                : null;

            if (targetTab) {
                if (lastHoveredTab && lastHoveredTab !== targetTab) {
                    lastHoveredTab.classList.remove('drag-over');
                }
                targetTab.classList.add('drag-over');
                lastHoveredTab = targetTab;

                if (!tabSwitchTimeoutId) {
                    tabSwitchTimeoutId = setTimeout(() => {
                        tabSwitchTimeoutId = null;
                        if (!touchActiveWidget || !targetTab.isConnected) return;
                        switchTab(targetTab);
                        touchSwitchedTabDuringDrag = true;
                        targetTab.classList.remove('drag-over');
                        if (lastHoveredTab === targetTab) lastHoveredTab = null;
                        const newTabContent = document.getElementById(targetTab.dataset.tabId);
                        const newWidgetsContainer = newTabContent ? newTabContent.querySelector('.widgets') : null;
                        if (newWidgetsContainer) {
                            ensureColumnElements(newWidgetsContainer, getMaxFittingWidgetColumns());
                        }
                    }, 500);
                }
            } else {
                clearTouchTabHover();
                positionDraggedWidgetAtPointer(touchActiveWidget, elemUnderTouch, touch.clientX, touch.clientY);
            }

            if (!dragAutoScrollRafId) {
                dragAutoScrollRafId = requestAnimationFrame(runDragAutoScroll);
            }
        }, { passive: false });

        document.addEventListener('touchend', e => {
            if (!touchActiveWidget) {
                touchPendingWidget = null;
                return;
            }

            const draggedWidget = touchActiveWidget;
            const originTabContent = touchOriginTabContent;
            const origPos = touchOriginalPosition;
            const switchedTab = touchSwitchedTabDuringDrag;

            const changedTouch = (e.changedTouches && e.changedTouches[0]) || null;
            const dropX = changedTouch ? changedTouch.clientX : lastDragClientX;
            const dropY = changedTouch ? changedTouch.clientY : lastDragClientY;

            // Remove ghost first so elementFromPoint hits the real target cleanly
            removeTouchGhost();
            const dropTarget = document.elementFromPoint(dropX, dropY);
            const droppedOnInactiveTab = dropTarget && typeof dropTarget.closest === 'function'
                ? dropTarget.closest('.tab:not(.active)')
                : null;

            clearTouchTabHover();

            if (droppedOnInactiveTab) {
                // Direct drop onto an inactive tab -> copy widget to that tab and keep original in place
                const widgetState = getWidgetState(draggedWidget);
                const tabId = droppedOnInactiveTab.dataset.tabId;
                const targetContent = document.getElementById(tabId);
                restoreOriginalWidgetPosition(draggedWidget, origPos);
                if (targetContent) {
                    addWidget(targetContent, widgetState);
                    syncCanonicalWidgets(targetContent);
                    targetContent.dataset.appliedMaxCols = String(getMaxFittingWidgetColumns());
                }
            } else if (switchedTab) {
                // If user hovered 500ms to switch tab and released before moving into columns, place in first column of active tab
                const activeTabContent = document.querySelector('.tab-content.active');
                if (activeTabContent && !activeTabContent.contains(draggedWidget)) {
                    const activeWidgetsContainer = activeTabContent.querySelector('.widgets');
                    if (activeWidgetsContainer) {
                        const cols = ensureColumnElements(activeWidgetsContainer, getMaxFittingWidgetColumns());
                        if (cols.length > 0) {
                            cols[0].appendChild(draggedWidget);
                        }
                    }
                }
            }

            cleanupTouchWidgetDragState(draggedWidget);

            const currentTabContent = draggedWidget.closest('.tab-content');
            if (originTabContent && originTabContent !== currentTabContent) {
                syncCanonicalWidgets(originTabContent);
                originTabContent.dataset.appliedMaxCols = String(getMaxFittingWidgetColumns());
            }
            if (currentTabContent) {
                syncCanonicalWidgets(currentTabContent);
                currentTabContent.dataset.appliedMaxCols = String(getMaxFittingWidgetColumns());
            }

            markAsDirty();
            saveState();
        }, { passive: true });

        document.addEventListener('touchcancel', () => {
            if (!touchActiveWidget) {
                touchPendingWidget = null;
                return;
            }
            const draggedWidget = touchActiveWidget;
            const origPos = touchOriginalPosition;
            restoreOriginalWidgetPosition(draggedWidget, origPos);
            cleanupTouchWidgetDragState(draggedWidget);
        }, { passive: true });
    }

    // --- DRAG & DROP FUNCTIONALITY ---
    // KORREKTUR: Diese Funktion richtet jetzt nur noch den Start und das Ende des Ziehens ein.
    // Die 'dragover'-Logik wird jetzt global gehandhabt, um das Ziehen zwischen Tabs zu ermöglichen.
    function setupDragDrop(widgetContainer) {
        widgetContainer.addEventListener('dragstart', e => {
            if (isTouchDraggingWidget) {
                e.preventDefault();
                return;
            }
            if (e.target.classList.contains('widget')) {
                document.body.classList.add('is-dragging-widget');
                ensureColumnElements(widgetContainer, getMaxFittingWidgetColumns());
                // Fügt eine Klasse hinzu, um das gezogene Element zu markieren
                e.target.classList.add('dragging');
                // NEU: Speichere die Originalposition des Widgets für die Kopier-Logik
                originalWidgetPosition = {
                    parent: e.target.parentElement,
                    nextSibling: e.target.nextElementSibling
                };
                // KORREKTUR: Setzt das Aktions-Flag zu Beginn jedes Ziehvorgangs zurück.
                widgetActionHandledOnDrop = false;
            }
        });

        widgetContainer.addEventListener('dragend', e => {
            if (e.target.classList.contains('widget')) {
                document.body.classList.remove('is-dragging-widget');
                const draggedWidget = e.target;
                draggedWidget.classList.remove('dragging');

                // KORREKTUR: Vereinfachte Logik.
                // Wenn im 'drop'-Event eine Kopie erstellt wurde (egal ob per Tab oder Strg),
                // müssen wir hier nur noch das Original-Widget an seinen Platz zurücksetzen.
                if (widgetActionHandledOnDrop && originalWidgetPosition) {
                    // Wir müssen nur das Original-Widget an seinen alten Platz zurücksetzen.
                    if (originalWidgetPosition.nextSibling) {
                        originalWidgetPosition.parent.insertBefore(draggedWidget, originalWidgetPosition.nextSibling);
                    } else {
                        originalWidgetPosition.parent.appendChild(draggedWidget);
                    }
                }
                // Wenn keine Aktion im 'drop'-Event stattfand, war es ein normales Verschieben.
                // Dafür ist hier keine weitere Logik nötig, da die DOM-Änderung bereits in 'dragover' passiert ist.

                const currentTabContent = draggedWidget.closest('.tab-content');
                if (currentTabContent) {
                    syncCanonicalWidgets(currentTabContent);
                    currentTabContent.dataset.appliedMaxCols = String(getMaxFittingWidgetColumns());
                }

                // In jedem Fall (Verschieben oder Kopieren) wird der Zustand gespeichert und die Hilfsvariable zurückgesetzt.
                markAsDirty();
                saveState();
                originalWidgetPosition = null;
            }
        });
    }
    
    // NEU: Eigene Drag-and-Drop-Logik für Bookmarks
    function setupBookmarkDragDrop(bookmarkArea) {
        bookmarkArea.addEventListener('dragstart', e => {
            if (e.target.classList.contains('bookmark')) {
                e.target.classList.add('dragging');
            }
        });
 
        bookmarkArea.addEventListener('dragend', e => {
            if (e.target.classList.contains('bookmark')) {
                markAsDirty();
                e.target.classList.remove('dragging');
                saveState(); // Speichert die neue Reihenfolge der Bookmarks
            }
        });
 
        bookmarkArea.addEventListener('dragover', e => {
            e.preventDefault();
            // WICHTIG: Verhindert, dass das Event zum Widget-Container "hochblubbert"
            // und dort fälschlicherweise verarbeitet wird.
            e.stopPropagation();
            // Wir suchen global nach dem gezogenen Bookmark, genau wie bei den Widgets.
            // Das ist robuster und behebt das Problem, dass es nur einmal funktioniert.
            const draggingElement = document.querySelector('.bookmark.dragging');
            if (!draggingElement) return;
 
            const afterElement = getDragAfterElement(bookmarkArea, e.clientY, '.bookmark');
            // Füge das Element am Ende an, wenn es an die letzte Position gezogen wird.
            if (afterElement == null) {
                bookmarkArea.appendChild(draggingElement);
            } else {
                bookmarkArea.insertBefore(draggingElement, afterElement);
            }
        });
    }
 
    // MODIFIZIERT: Die Funktion akzeptiert jetzt einen Selektor für die ziehbaren Elemente
    function getDragAfterElement(container, y, selector) {
        const draggableElements = [...container.querySelectorAll(`${selector}:not(.dragging)`)];
 
        return draggableElements.reduce((closest, child) => {
            const box = child.getBoundingClientRect();
            const offset = y - box.top - box.height / 2;
            if (offset < 0 && offset > closest.offset) {
                return { offset: offset, element: child };
            } else {
                return closest;
            }
        }, { offset: Number.NEGATIVE_INFINITY }).element;
    }

    // NEU: Drag-and-Drop-Logik für die horizontalen Tabs (Desktop + Touch-Sortierung auf iPad/iPhone)
    function setupTabDragDrop(tabsContainer) {
        tabsContainer.addEventListener('dragstart', e => {
            if (isTouchDraggingTab) {
                e.preventDefault();
                return;
            }
            if (e.target.classList.contains('tab')) {
                e.target.classList.add('dragging');
            }
        });

        tabsContainer.addEventListener('dragend', e => {
            if (e.target.classList.contains('tab')) {
                markAsDirty();
                e.target.classList.remove('dragging');
                saveState(); // Speichert die neue Reihenfolge
            }
        });

        tabsContainer.addEventListener('dragover', e => {
            e.preventDefault();
            const draggingTab = tabsContainer.querySelector('.tab.dragging');
            if (!draggingTab) return;

            const afterElement = getDragAfterElementHorizontal(tabsContainer, e.clientX);
            const contentContainer = document.getElementById('content');
            const draggingContent = document.getElementById(draggingTab.dataset.tabId);

            if (afterElement === null) {
                tabsContainer.appendChild(draggingTab);
                if (draggingContent) contentContainer.appendChild(draggingContent);
            } else {
                tabsContainer.insertBefore(draggingTab, afterElement);
                const afterContent = document.getElementById(afterElement.dataset.tabId);
                if (draggingContent && afterContent) contentContainer.insertBefore(draggingContent, afterContent);
            }
        });

        // Touch-Sortierung für Tabs (kurzes Gedrückthalten)
        let tabHoldTimer = null;
        let touchPendingTab = null;
        let touchActiveTab = null;
        let tabTouchStartX = 0;
        let tabTouchStartY = 0;
        let suppressTabClickUntil = 0;

        const cancelTabHold = () => {
            if (tabHoldTimer) {
                clearTimeout(tabHoldTimer);
                tabHoldTimer = null;
            }
            touchPendingTab = null;
        };

        const finishTabTouchSort = (commitSave) => {
            cancelTabHold();
            if (!touchActiveTab) return;
            const tabEl = touchActiveTab;
            touchActiveTab = null;
            isTouchDraggingTab = false;
            tabEl.classList.remove('dragging', 'touch-dragging');
            tabEl.draggable = true;
            suppressTabClickUntil = Date.now() + 350;
            if (commitSave) {
                markAsDirty();
                saveState();
            }
        };

        tabsContainer.addEventListener('click', e => {
            if (Date.now() < suppressTabClickUntil) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);

        tabsContainer.addEventListener('touchstart', e => {
            if (e.touches.length !== 1 || isTouchDraggingWidget) return;
            const target = e.target;
            if (!target || typeof target.closest !== 'function') return;
            if (target.closest('.menu-container, .menu-btn, .menu-dropdown, input, button, label, select')) return;

            const tabEl = target.closest('.tab');
            if (!tabEl) return;

            cancelTabHold();
            const touch = e.touches[0];
            tabTouchStartX = touch.clientX;
            tabTouchStartY = touch.clientY;
            touchPendingTab = tabEl;

            tabHoldTimer = setTimeout(() => {
                tabHoldTimer = null;
                if (!touchPendingTab || !touchPendingTab.isConnected) return;
                touchActiveTab = touchPendingTab;
                touchPendingTab = null;
                isTouchDraggingTab = true;
                touchActiveTab.draggable = false;
                touchActiveTab.classList.add('dragging', 'touch-dragging');
                if (navigator.vibrate) {
                    try { navigator.vibrate(15); } catch (err) {}
                }
            }, 280);
        }, { passive: true });

        tabsContainer.addEventListener('touchmove', e => {
            if (e.touches.length !== 1) return;
            const touch = e.touches[0];

            if (tabHoldTimer && touchPendingTab) {
                if (Math.hypot(touch.clientX - tabTouchStartX, touch.clientY - tabTouchStartY) > 10) {
                    cancelTabHold();
                }
                return;
            }

            if (!touchActiveTab) return;
            e.preventDefault();

            const afterElement = getDragAfterElementHorizontal(tabsContainer, touch.clientX);
            const contentContainer = document.getElementById('content');
            const draggingContent = document.getElementById(touchActiveTab.dataset.tabId);

            if (afterElement === null) {
                if (tabsContainer.lastElementChild !== touchActiveTab) {
                    tabsContainer.appendChild(touchActiveTab);
                    if (draggingContent) contentContainer.appendChild(draggingContent);
                }
            } else if (afterElement !== touchActiveTab && afterElement !== touchActiveTab.nextElementSibling) {
                tabsContainer.insertBefore(touchActiveTab, afterElement);
                const afterContent = document.getElementById(afterElement.dataset.tabId);
                if (draggingContent && afterContent) contentContainer.insertBefore(draggingContent, afterContent);
            }
        }, { passive: false });

        tabsContainer.addEventListener('touchend', () => {
            finishTabTouchSort(true);
        }, { passive: true });

        tabsContainer.addEventListener('touchcancel', () => {
            finishTabTouchSort(false);
        }, { passive: true });
    }

    // --- TAB MANAGEMENT ---
    function switchTab(tabElement) {
        document.querySelectorAll('.tab.active').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.tab-content.active').forEach(c => c.classList.remove('active'));

        tabElement.classList.add('active');
        const tabId = tabElement.dataset.tabId;
        const activeContent = document.getElementById(tabId);
        if (activeContent) {
            activeContent.classList.add('active');
            // Lazy-Loading: RSS-Widgets in diesem Tab erst beim ersten Öffnen des Tabs abrufen (spart Startzeit & Ressourcen)
            activeContent.querySelectorAll('.widget[data-widget-type="rss"]').forEach(widget => {
                if (widget.rssState && widget.rssState.needsInitialFetch && typeof widget.rssState.fetchFeeds === 'function') {
                    widget.rssState.needsInitialFetch = false;
                    widget.rssState.fetchFeeds();
                }
            });
            activeContent.querySelectorAll('.widget[data-widget-type="youtube-rss"]').forEach(widget => {
                if (widget.ytRssState && widget.ytRssState.needsInitialFetch && typeof widget.ytRssState.fetchFeeds === 'function') {
                    widget.ytRssState.needsInitialFetch = false;
                    widget.ytRssState.fetchFeeds();
                }
            });
        }
    }

    function addTab(name = '', id = '', isActive = false, color = '') {
        // KORREKTUR: Ein Tab gilt als "neu" (und benötigt eine Standard-Spaltenstruktur),
        // wenn ihm beim Erstellen keine spezifische ID übergeben wird.
        // Dies behebt das Problem, dass beim Duplizieren keine Widgets erstellt wurden, da die Spalten fehlten.
        const isNewTab = !id;
        const newTabId = id || `Tab-${Date.now()}`;
        const newTabName = name || `Tab ${document.querySelectorAll('.tab').length + 1}`;

        const newTab = document.createElement('li');
        newTab.className = 'tab';
        newTab.draggable = true; // Macht den Tab ziehbar
        newTab.dataset.tabId = newTabId;

        // 1. KORREKTUR: Zuerst den kompletten HTML-Inhalt für den Tab erstellen.
        newTab.innerHTML = `
            <span class="tab-name">${newTabName}</span>
            <div class="menu-container">
                <button class="menu-btn tab-menu-btn">☰</button>
                <ul class="menu-dropdown">
                    <li data-action="rename-tab">Rename</li>
                    <li data-action="duplicate-tab">Duplicate Tab</li>
                    <li class="menu-color-picker-item" onclick="event.stopPropagation();">
                        <label for="tab-color-input-${newTabId}">Change Color</label>
                        <input type="color" class="tab-color-input" id="tab-color-input-${newTabId}">
                    </li>
                    <li class="menu-separator"></li>
                    <li class="has-submenu">
                        <span>Widget Templates</span>
                        <ul class="submenu">
                            <li data-action="add-widget" data-type="bookmarks">Bookmarks Widget</li>
                            <li data-action="add-widget" data-type="notes">Notes Widget</li>
                            <li data-action="add-widget" data-type="todo">To-Do Widget</li>
                            <li data-action="add-widget" data-type="slideshow">Picture Frame Widget</li>
                            <li data-action="add-widget" data-type="browser-slideshow">Browser Slideshow</li>
                            <li data-action="add-widget" data-type="ai-assistant">AI Assistant</li>
                            <li data-action="add-widget" data-type="wikipedia">Wikipedia Widget</li>
                            <li data-action="add-widget" data-type="rss">RSS Feed Widget</li>
                            <li data-action="add-widget" data-type="youtube-rss">YouTube RSS Feed Widget</li>
                            <li data-action="add-widget" data-type="youtube-channel-id">YouTube Channel-ID Finder</li>
                            <li data-action="add-widget" data-type="radio">Radio Widget</li>
                            <li data-action="add-widget" data-type="audio-player">Audio Player Widget</li>
                            <li data-action="add-widget" data-type="dice">Ask the Dice Widget</li>
                            <li data-action="add-widget" data-type="bookmark-finder">Bookmark Finder Widget</li>
                            <li data-action="add-widget" data-type="timer-stopwatch">Timer/Stopwatch Widget</li>
                            <li data-action="add-widget" data-type="translator">Translator Widget</li>
                            <li data-action="add-widget" data-type="video-player">TV/Video Player Widget</li>
                            <li data-action="add-widget" data-type="calendar">Calendar Widget</li>
                            <li data-action="add-widget" data-type="calculator">Calculator Widget</li>
                            <li data-action="add-widget" data-type="quote-of-the-day">Quote of the Day Widget</li>
                        </ul>
                    </li>
                    <li class="menu-separator"></li>
                    <li data-action="delete-tab" class="menu-item-danger">Delete</li>
                </ul>
            </div>
        `;

        // 2. KORREKTUR: Erst jetzt, wo das HTML existiert, die Elemente holen.
        const tabNameSpan = newTab.querySelector('.tab-name');
        const colorInput = newTab.querySelector('.tab-color-input');

        // 3. KORREKTUR: Anfangsfarbe und Textfarbe (inkl. ☰-Menüsymbol) anwenden, falls Daten geladen werden.
        if (color) {
            const contrastColor = getContrastingTextColor(color);
            newTab.style.backgroundColor = color;
            newTab.style.color = contrastColor;
            tabNameSpan.style.color = contrastColor;
        }

        // 4. KORREKTUR: Farbwähler einrichten.
        colorInput.value = rgbToHex(newTab.style.backgroundColor) || '#3c3c3c'; // Standardwert
        colorInput.addEventListener('input', (e) => {
            const contrastColor = getContrastingTextColor(e.target.value);
            newTab.style.backgroundColor = e.target.value;
            newTab.style.color = contrastColor;
            tabNameSpan.style.color = contrastColor;
            markAsDirty();
            clearTimeout(newTab.colorSaveTimeout);
            newTab.colorSaveTimeout = setTimeout(saveState, 300);
        });
        colorInput.addEventListener('click', (e) => e.stopPropagation());

        // Den Rest des Tabs und Inhalts erstellen
        const newContent = document.createElement('div');
        newContent.id = newTabId;
        newContent.className = 'tab-content';
        const widgetsContainer = document.createElement('div');
        widgetsContainer.className = 'widgets';
        newContent.appendChild(widgetsContainer);

        if (isNewTab) {
            const initialCols = getMaxFittingWidgetColumns();
            for (let i = 0; i < initialCols; i++) {
                const column = document.createElement('div');
                column.className = 'widget-column';
                widgetsContainer.appendChild(column);
            }
            newContent.dataset.appliedMaxCols = String(initialCols);
        }
        document.getElementById('tabs').appendChild(newTab);
        document.getElementById('content').appendChild(newContent);

        const widgetContainer = newContent.querySelector('.widgets');
        setupDragDrop(widgetContainer);

        if (isNewTab || isActive) {
            switchTab(newTab);
        }
        if (isNewTab) {
            markAsDirty();
            saveState();
        }
        return { newTab, newContent };
    }

    function renameTab(tabElement) {
        const tabTextSpan = tabElement.querySelector('.tab-name');
        const originalName = tabTextSpan.textContent;
        const input = document.createElement('input');
        input.type = 'text';
        input.value = originalName;
        input.className = 'rename-input';

        tabTextSpan.textContent = '';
        tabTextSpan.appendChild(input);
        input.focus();
        input.select();

        const saveRename = () => {
            const newName = input.value.trim();
            tabTextSpan.textContent = newName || originalName;
            if (newName !== originalName) {
                markAsDirty();
                saveState();
            }
        };

        input.addEventListener('blur', saveRename);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') input.blur();
            if (e.key === 'Escape') {
                input.remove();
                tabTextSpan.textContent = originalName;
            }
        });
    }

    function deleteTab(tabElement) {
        // Verhindert das Löschen des letzten Tabs
        if (document.querySelectorAll('.tab').length <= 1) {
            alert("The last tab cannot be deleted.");
            return;
        }

        const wasActive = tabElement.classList.contains('active');
        const tabId = tabElement.dataset.tabId;
        const contentElement = document.getElementById(tabId);

        // Bestimmt, welcher Tab als nächstes aktiviert werden soll, BEVOR der aktuelle gelöscht wird
        let tabToActivate = tabElement.previousElementSibling;
        if (!tabToActivate || tabToActivate.matches('.add-tab')) {
            tabToActivate = tabElement.nextElementSibling;
        }

        // Clean up running timers/alarms inside the deleted tab before removing it
        if (contentElement) {
            contentElement.querySelectorAll('.widget[data-widget-type="timer-stopwatch"]').forEach(w => {
                if (w.timerStopwatchState && typeof w.timerStopwatchState.cleanup === 'function') {
                    w.timerStopwatchState.cleanup();
                }
            });
        }

        // Entfernt die Elemente
        tabElement.remove();
        if (contentElement) contentElement.remove();
        syncMobileTimerKeepAlive();

        // Wenn der gelöschte Tab aktiv war, aktiviere den ermittelten Tab
        if (wasActive && tabToActivate && tabToActivate.matches('.tab')) {
            switchTab(tabToActivate);
        }

        markAsDirty();
        saveState();
    }

    // NEU: Funktion zum Duplizieren eines kompletten Tabs mit allen Widgets
    function duplicateTab(sourceTabElement) {
        if (!sourceTabElement) return;

        // 1. Den Zustand des Quell-Tabs auslesen.
        const sourceTabId = sourceTabElement.dataset.tabId;
        const sourceContent = document.getElementById(sourceTabId);
        if (!sourceContent) return;

        const sourceTabData = {
            name: sourceTabElement.querySelector('.tab-name').textContent,
            color: sourceTabElement.style.backgroundColor || '',
            widgets: [],
        };

        // Wir sammeln alle Widgets aus allen Spalten in einer einzigen Liste.
        sourceContent.querySelectorAll('.widget').forEach(widget => {
            sourceTabData.widgets.push(getWidgetState(widget));
        });

        // 2. Einen neuen Tab erstellen, der als Ziel für die Kopie dient.
        const newTabName = `${sourceTabData.name} (Copy)`;
        // Der neue Tab wird direkt aktiviert, damit der Nutzer das Ergebnis sieht.
        const { newTab, newContent } = addTab(newTabName, '', true, sourceTabData.color);

        // 3. Die Widgets aus dem ausgelesenen Zustand in den neuen Tab einfügen.
        if (sourceTabData.widgets.length > 0) {
            sourceTabData.widgets.forEach(widgetData => {
                // addWidget platziert das Widget automatisch in der am wenigsten gefüllten Spalte des neuen Tabs.
                addWidget(newContent, widgetData);
            });
        }

        // 4. Den neuen Zustand speichern.
        // Dies ist notwendig, da weder addTab (in diesem programmatischen Aufruf)
        // noch addWidget (beim Wiederherstellen aus einem Zustand) speichern.
        markAsDirty();
        saveState();
    }

    // NEU: Helferfunktion für horizontales Drag-and-Drop
    function getDragAfterElementHorizontal(container, x) {
        const draggableElements = [...container.querySelectorAll('.tab:not(.dragging)')];

        return draggableElements.reduce((closest, child) => {
            const box = child.getBoundingClientRect();
            const offset = x - box.left - box.width / 2;
            if (offset < 0 && offset > closest.offset) {
                return { offset: offset, element: child };
            } else {
                return closest;
            }
        }, { offset: Number.NEGATIVE_INFINITY }).element;
    }

    // --- HELPER FUNCTIONS ---

    // NEU: Konvertiert einen rgb(r, g, b) String in einen Hex-Code, den der Farbwähler versteht.
    function rgbToHex(rgb) {
        if (!rgb || !rgb.startsWith('rgb')) return rgb; // Gibt den Wert zurück, wenn es bereits Hex oder ein Name ist
        // KORREKTUR: Die Regex erfasst jetzt sowohl rgb() als auch rgba() und ignoriert den Alpha-Kanal,
        // da der <input type="color"> keine Transparenz versteht.
        const result = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*[\d.]+)?\)$/.exec(rgb);
        if (!result) return rgb; // Fallback, falls die Regex nicht passt
        const r = parseInt(result[1], 10);
        const g = parseInt(result[2], 10);
        const b = parseInt(result[3], 10);
        // Konvertiert die RGB-Werte in einen Hex-String.
        return "#" + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1).toLowerCase();
    }

    // NEU: Berechnet, ob für eine gegebene Hintergrundfarbe schwarzer oder weißer Text besser lesbar ist.
    function getContrastingTextColor(color) {
        if (!color) return '#FFFFFF'; // Standard auf Weiß, falls keine Farbe da ist

        // KORREKTUR: Stelle sicher, dass wir immer mit einem Hex-Wert arbeiten.
        // Wandelt "rgb(r,g,b)" in "#rrggbb" um, falls nötig.
        const hexColor = rgbToHex(color) || color;

        // Entferne das '#' am Anfang, falls vorhanden
        const hex = hexColor.replace('#', '');

        // Konvertiere den Hex-Code in R, G, B Werte
        const r = parseInt(hex.substring(0, 2), 16);
        const g = parseInt(hex.substring(2, 4), 16);
        const b = parseInt(hex.substring(4, 6), 16);

        // Berechne die wahrgenommene Helligkeit (Luminanz) nach der YIQ-Formel.
        // Diese Formel gewichtet die Farben so, wie das menschliche Auge sie wahrnimmt.
        const yiq = ((r * 299) + (g * 587) + (b * 114)) / 1000;

        // Wenn die Helligkeit über einem bestimmten Schwellenwert liegt (hier 149),
        // ist der Hintergrund hell, also verwenden wir schwarzen Text. Ansonsten weißen Text.
        return (yiq >= 149) ? '#000000' : '#FFFFFF';
    }


    // --- WIDGET & BOOKMARK MANAGEMENT ---
       function addWidget(tabContentElement, options = {}, position = {}) {
        const { targetColumn: specifiedColumn, beforeElement = null } = position;
        const type = options.type || 'bookmarks';
        const widgetId = `widget-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

        const isNewWidget = !options.name;
        const resolvedOptionName = (type === 'slideshow' && (options.name === 'Diashow' || options.name === 'Diashow-Widget'))
            ? 'Picture Frame'
            : ((type === 'video-player' && options.name === 'Videoplayer-Widget') ? 'TV/Video Player' : options.name);
        const widgetName = resolvedOptionName || (type === 'notes' ? 'Notes' : 
                                           (type === 'todo' ? 'To-Do' : 
                                           (type === 'slideshow' ? 'Picture Frame' : 
                                           (type === 'browser-slideshow' ? 'Browser Slideshow' : 
                                           (type === 'ai-assistant' ? 'AI Assistant' : 
                                           (type === 'wikipedia' ? 'Random Article' : 
                                           (type === 'rss' ? 'RSS Feeds' : 
                                           (type === 'youtube-rss' ? 'YouTube RSS Feeds' : 
                                           (type === 'youtube-channel-id' ? 'YouTube Channel-ID Finder' : 
                                           (type === 'radio' ? 'Radio' : 
                                           (type === 'audio-player' ? 'Audio Player' : 
                                           (type === 'dice' ? 'Ask the Dice' : 
                                           (type === 'bookmark-finder' ? 'Bookmark Finder' : 
                                           (type === 'timer-stopwatch' ? 'Timer/Stopwatch' : 
                                           (type === 'translator' ? 'Translator' : 
                                           (type === 'video-player' ? 'TV/Video Player' : 
                                           (type === 'calendar' ? 'Calendar' : 
                                           (type === 'calculator' ? 'Calculator' : 
                                           (type === 'quote-of-the-day' ? 'Quote of the Day' : 'New Widget')))))))))))))))))));
        const widgetContent = options.content || ''; // Für den Inhalt des Notiz-Widgets
 
        // Wenn die Funktion ohne spezifischen Tab-Container aufgerufen wird, nimm den aktiven.
        if (!tabContentElement) {
            tabContentElement = document.querySelector('.tab-content.active');
        }

        // NEU: Nutze die spezifizierte Spalte oder finde die am wenigsten gefüllte (bezogen auf die für die Fensterbreite passende Spaltenanzahl).
        let targetColumn;
        if (specifiedColumn) {
            targetColumn = specifiedColumn;
        } else {
            const widgetsContainer = tabContentElement.querySelector('.widgets');
            const maxCols = getMaxFittingWidgetColumns();
            const columns = ensureColumnElements(widgetsContainer, maxCols).slice(0, maxCols);
            if (columns.length > 0) {
                targetColumn = [...columns].sort((a, b) => a.children.length - b.children.length)[0];
            } else {
                console.error("Keine Widget-Spalten im Ziel-Tab gefunden.");
                return; // Abbruch
            }
        }            

        const widget = document.createElement('div');
        widget.className = 'widget';
        widget.draggable = true; // Macht Widgets "greifbar"
        widget.dataset.widgetType = type; // Wichtig: Typ im DOM speichern

        // 1. KORREKTUR: Inneren HTML-Code basierend auf Typ erstellen
        let innerContentHTML = '';
        if (type === 'notes') {
            innerContentHTML = `
                <div class="notes-toolbar">
                    <select class="notes-fontsize-select" title="Change font size (for selected text or entire note)">
                        <option value="12px">12</option>
                        <option value="14px" selected>14</option>
                        <option value="16px">16</option>
                        <option value="18px">18</option>
                        <option value="22px">22</option>
                        <option value="26px">26</option>
                    </select>
                    <button type="button" class="notes-tool-btn notes-btn-bold" title="Bold (Ctrl+B)"><b>B</b></button>
                    <button type="button" class="notes-tool-btn notes-btn-underline" title="Underline (Ctrl+U)"><u>U</u></button>
                    <div class="notes-popup-wrapper">
                        <button type="button" class="notes-tool-btn notes-btn-textcolor" title="Choose text color">
                            <span class="notes-icon-letter">A</span>
                            <span class="notes-color-indicator notes-textcolor-bar" style="background-color: #000000;"></span>
                        </button>
                        <div class="notes-palette-popup notes-textcolor-popup" style="display: none;">
                            <div class="notes-palette-title">Text Color</div>
                            <div class="notes-palette-grid">
                                <button type="button" class="notes-swatch" data-color="#000000" style="background:#000000;" title="Black"></button>
                                <button type="button" class="notes-swatch" data-color="#ffffff" style="background:#ffffff; border-color:#888;" title="White"></button>
                                <button type="button" class="notes-swatch" data-color="#2c3e50" style="background:#2c3e50;" title="Dark Blue / Gray"></button>
                                <button type="button" class="notes-swatch" data-color="#c0392b" style="background:#c0392b;" title="Dark Red"></button>
                                <button type="button" class="notes-swatch" data-color="#e74c3c" style="background:#e74c3c;" title="Red"></button>
                                <button type="button" class="notes-swatch" data-color="#d35400" style="background:#d35400;" title="Orange"></button>
                                <button type="button" class="notes-swatch" data-color="#1e8449" style="background:#1e8449;" title="Dark Green"></button>
                                <button type="button" class="notes-swatch" data-color="#27ae60" style="background:#27ae60;" title="Green"></button>
                                <button type="button" class="notes-swatch" data-color="#1f618d" style="background:#1f618d;" title="Blue"></button>
                                <button type="button" class="notes-swatch" data-color="#2980b9" style="background:#2980b9;" title="Light Blue"></button>
                                <button type="button" class="notes-swatch" data-color="#8e44ad" style="background:#8e44ad;" title="Purple"></button>
                                <button type="button" class="notes-swatch" data-color="#ad1457" style="background:#ad1457;" title="Pink / Berry"></button>
                            </div>
                        </div>
                    </div>
                    <div class="notes-popup-wrapper">
                        <button type="button" class="notes-tool-btn notes-btn-marker" title="Highlighter (highlight word/text)">
                            <span class="notes-marker-icon">🖍️</span>
                            <span class="notes-color-indicator notes-marker-bar" style="background-color: #fff176;"></span>
                        </button>
                        <div class="notes-palette-popup notes-marker-popup" style="display: none;">
                            <div class="notes-palette-title">Highlighter</div>
                            <div class="notes-palette-grid">
                                <button type="button" class="notes-swatch notes-swatch-none" data-marker="transparent" title="Remove highlight">✕</button>
                                <button type="button" class="notes-swatch" data-marker="#fff176" style="background:#fff176;" title="Bright Yellow"></button>
                                <button type="button" class="notes-swatch" data-marker="#b9f6ca" style="background:#b9f6ca;" title="Neon Green"></button>
                                <button type="button" class="notes-swatch" data-marker="#81d4fa" style="background:#81d4fa;" title="Sky Blue"></button>
                                <button type="button" class="notes-swatch" data-marker="#f8bbd0" style="background:#f8bbd0;" title="Pink"></button>
                                <button type="button" class="notes-swatch" data-marker="#ffcc80" style="background:#ffcc80;" title="Peach / Orange"></button>
                                <button type="button" class="notes-swatch" data-marker="#e1bee7" style="background:#e1bee7;" title="Lilac / Purple"></button>
                                <button type="button" class="notes-swatch" data-marker="#ff8a80" style="background:#ff8a80;" title="Coral / Light Red"></button>
                            </div>
                        </div>
                    </div>
                    <button type="button" class="notes-tool-btn notes-btn-undo" title="Undo (Ctrl+Z)" disabled>↶</button>
                    <button type="button" class="notes-tool-btn notes-btn-redo" title="Redo (Ctrl+Y)" disabled>↷</button>
                    <button type="button" class="notes-tool-btn notes-btn-clearformat" title="Clear formatting of selection">Tx</button>
                    <button type="button" class="notes-tool-btn notes-btn-clearall" title="Clear entire note content">🗑️</button>
                </div>
                <div class="widget-notes-area">
                    <div class="notes-rich-editor" contenteditable="true" data-placeholder="Enter notes here..." spellcheck="true"></div>
                </div>
            `;
        } else if (type === 'todo') {
            innerContentHTML = `
                <div class="todo-input-area">
                    <input type="text" class="todo-new-task-input" placeholder="New task...">
                    <button class="todo-add-btn">+</button>
                </div>
                <ul class="todo-list"></ul>
            `;
        } else if (type === 'slideshow') {
            const slideshowId = `slideshow-input-${widgetId}`;
            innerContentHTML = `
                <div class="slideshow-container">
                    <div class="slideshow-placeholder"><span>Click ☰ and select "Add Images" to start the Picture Frame widget.</span></div>
                    <button class="slideshow-nav-btn slideshow-prev-btn" title="Previous image">‹</button>
                    <button class="slideshow-nav-btn slideshow-next-btn" title="Next image">›</button>
                </div>
                <input type="file" id="${slideshowId}" class="slideshow-file-input" multiple accept="image/jpeg, image/png, image/gif, image/webp" style="display: none;">
            `;
        } else if (type === 'browser-slideshow') {
            innerContentHTML = `
                <div class="bs-viewport" tabindex="0">
                    <div class="bs-setup-overlay">
                        <div class="bs-setup-card">
                            <h3 class="bs-setup-title">📸 Local Slideshow</h3>
                            <div class="bs-folder-list">
                                <div class="bs-folder-empty">No folders selected yet.</div>
                            </div>
                            <button type="button" class="bs-btn bs-btn-restore" style="display: none;">🔄 Restore saved folders</button>
                            <div class="bs-btn-row">
                                <button type="button" class="bs-btn bs-btn-add" title="Select an entire image folder including subfolders">+ Add Folder</button>
                                <button type="button" class="bs-btn bs-btn-files" title="Select individual images">+ Images</button>
                                <button type="button" class="bs-btn bs-btn-clear" style="display: none;" title="Clear folder list">Clear</button>
                            </div>
                            <div class="bs-settings-grid">
                                <div class="bs-setting-field">
                                    <label>Display duration:</label>
                                    <select class="bs-interval-select">
                                        <option value="5">5 Seconds</option>
                                        <option value="10" selected>10 Seconds</option>
                                        <option value="30">30 Seconds</option>
                                        <option value="60">1 Minute</option>
                                    </select>
                                </div>
                                <div class="bs-setting-field">
                                    <label>Transition effect:</label>
                                    <select class="bs-effect-select">
                                        <option value="fade">Fade</option>
                                        <option value="kenburns">Ken Burns (Zoom)</option>
                                        <option value="slide">Slide</option>
                                        <option value="zoomout">Zoom Out</option>
                                        <option value="puzzle">Puzzle (5x5 Mosaic)</option>
                                        <option value="random">🔀 Random</option>
                                    </select>
                                </div>
                                <label class="bs-checkbox-row">
                                    <input type="checkbox" class="bs-dynamic-checkbox">
                                    <span>Display images alternately scaled/offset</span>
                                </label>
                            </div>
                            <button type="button" class="bs-btn bs-btn-start" disabled>Start Slideshow (0 Images)</button>
                            <div class="bs-favorites-box" style="display: none;">
                                <div class="bs-favorites-header">
                                    <span>❤️ Saved Favorites:</span>
                                    <span class="bs-fav-count">0</span>
                                </div>
                                <div class="bs-btn-row">
                                    <button type="button" class="bs-btn bs-btn-fav-export" title="Copy all marked favorites to a target folder">📂 Copy to Folder</button>
                                    <button type="button" class="bs-btn bs-btn-fav-clear" title="Clear favorites list">Clear List</button>
                                </div>
                            </div>
                            <div class="bs-status-msg"></div>
                        </div>
                    </div>

                    <input type="file" class="bs-folder-input" webkitdirectory directory multiple style="display: none;">
                    <input type="file" class="bs-files-input" multiple accept="image/*" style="display: none;">

                    <div class="bs-slideshow-stage"></div>

                    <div class="bs-info-container" title="Show/hide image info">
                        <span class="bs-info-icon">ⓘ</span>
                        <span class="bs-info-text">Image Info</span>
                    </div>

                    <div class="bs-top-right-controls">
                        <button type="button" class="bs-ctrl-btn bs-rescan-btn" title="Rescan folders for new images (Key R)">🔄</button>
                        <button type="button" class="bs-ctrl-btn bs-fav-btn" title="Mark as favorite (Key F)"><svg class="bs-heart-svg" viewBox="0 0 24 24" width="15" height="15" fill="#ff1e38" stroke="#ff1e38" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path></svg></button>
                        <button type="button" class="bs-ctrl-btn bs-del-btn" title="Remove / delete image (Delete key)"><svg class="bs-broken-heart-svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path><polyline points="12 5.67 10.2 10.5 13.8 13.2 11.2 17.5"></polyline></svg></button>
                        <button type="button" class="bs-ctrl-btn bs-gear-btn" title="Back to folder selection & settings">⚙️</button>
                    </div>

                    <button type="button" class="bs-nav-btn bs-prev-btn" title="Previous image (Left Arrow)">‹</button>
                    <button type="button" class="bs-nav-btn bs-next-btn" title="Next image (Right Arrow)">›</button>

                    <div class="bs-status-bar">
                        <div class="bs-pause-badge">⏸ PAUSED</div>
                        <div class="bs-progress-badge">0 / 0</div>
                    </div>

                    <div class="bs-modal-overlay">
                        <div class="bs-modal-box">
                            <h4 class="bs-modal-title">Remove image?</h4>
                            <p class="bs-modal-text"></p>
                            <div class="bs-modal-actions">
                                <button type="button" class="bs-btn bs-modal-cancel" style="background: #6c757d;">Cancel</button>
                                <button type="button" class="bs-btn bs-modal-confirm" style="background: #dc3545;">Delete</button>
                            </div>
                        </div>
                    </div>
                </div>
            `;
        } else if (type === 'ai-assistant') {
            innerContentHTML = `
                <div class="ai-chat-area">
                    <div class="ai-message ai-message-assistant">
                        <span>Hello! How can I help you today?</span>
                    </div>
                </div>
                <div class="ai-input-area">
                    <textarea class="ai-input" placeholder="Ask a question..." rows="1"></textarea>
                    <button class="ai-send-btn" title="Send">➤</button>
                </div>
            `;
        } else if (type === 'wikipedia') {
            innerContentHTML = `
                <div class="wiki-content-area">
                    <div class="wiki-image-container"></div>
                    <h3 class="wiki-title">Loading article...</h3>
                    <p class="wiki-summary"></p>
                </div>
                <div class="wiki-footer">
                    <button class="wiki-reload-btn" title="Load a new article">Reload</button>
                    <a href="#" class="wiki-read-more-btn" target="_blank" rel="noopener noreferrer">Read more</a>
                </div>
            `;
        } else if (type === 'rss') {
            innerContentHTML = `
                <div class="rss-content-area">
                    <div class="rss-placeholder">No feeds configured.</div>
                </div>
                <div class="rss-footer-bar">
                    <span class="rss-footer-status"></span>
                    <div class="rss-hide-read-wrapper">
                        <button type="button" class="rss-hide-read-btn" data-action="hide-read-rss" aria-label="Remove feeds marked as read">
                            <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>
                        </button>
                        <span class="rss-hide-read-tooltip">Remove items marked as read</span>
                    </div>
                </div>
            `;
        } else if (type === 'youtube-rss') {
            innerContentHTML = `
                <div class="yt-rss-toolbar">
                    <select class="yt-rss-filter-select" title="Filter by channel or playlist">
                        <option value="all">All Channels &amp; Playlists</option>
                    </select>
                    <button type="button" class="yt-rss-tool-btn yt-rss-refresh-btn" title="Refresh videos now">🔄</button>
                    <button type="button" class="yt-rss-tool-btn yt-rss-theater-btn" title="Open Inoreader-style expanded view (Player + List)">⛶</button>
                    <button type="button" class="yt-rss-tool-btn yt-rss-manage-btn" title="Manage and sort YouTube channels &amp; playlists">⚙️</button>
                </div>
                <div class="yt-rss-subtoolbar">
                    <select class="yt-rss-sort-select" title="Sort videos">
                        <option value="newest">🕒 Newest first</option>
                        <option value="oldest">🕒 Oldest first</option>
                        <option value="unread">✨ Unread first</option>
                        <option value="feed-order">📋 Subscription order</option>
                        <option value="title">🔤 Title (A–Z)</option>
                    </select>
                    <button type="button" class="yt-rss-tool-btn yt-rss-shorts-toggle-btn" title="Hide / show YouTube Shorts">Shorts</button>
                    <button type="button" class="yt-rss-tool-btn yt-rss-embed-mode-btn" title="Player mode: Privacy-enhanced (youtube-nocookie.com) – click to switch to YouTube Account / Premium (youtube.com)" aria-pressed="false">🔒 Privacy</button>
                </div>
                <div class="yt-rss-player-panel">
                    <div class="yt-rss-player-frame-wrap">
                        <iframe class="yt-rss-player-iframe" src="about:blank" title="YouTube Video Player" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>
                    </div>
                    <div class="yt-rss-seek-row">
                        <span class="yt-rss-time-current">00:00</span>
                        <input type="range" class="yt-rss-seek-slider" min="0" max="1000" value="0" title="Video position (drag or click to seek)">
                        <span class="yt-rss-time-total">00:00</span>
                    </div>
                    <div class="yt-rss-player-bar">
                        <div class="yt-rss-volume-controls" title="Scroll mouse wheel for volume (Click speaker = Mute)">
                            <button type="button" class="yt-rss-vol-btn yt-rss-vol-down" title="Volume down (-5%)">−</button>
                            <div class="yt-rss-vol-speaker-box" role="button" tabindex="0" title="Scroll mouse wheel for volume · Click = Mute">
                                <span class="yt-rss-vol-icon">🔊</span>
                                <span class="yt-rss-vol-pct-label">80%</span>
                                <span class="yt-rss-vol-tooltip">80%</span>
                            </div>
                            <button type="button" class="yt-rss-vol-btn yt-rss-vol-up" title="Volume up (+5%)">+</button>
                        </div>
                        <div class="yt-rss-player-controls">
                            <button type="button" class="yt-rss-tool-btn yt-rss-prev-btn" title="Previous video">⏮</button>
                            <button type="button" class="yt-rss-tool-btn yt-rss-playpause-btn" title="Play / Pause">⏸</button>
                            <button type="button" class="yt-rss-tool-btn yt-rss-next-btn" title="Next video">⏭</button>
                            <button type="button" class="yt-rss-tool-btn yt-rss-expand-player-btn" title="Watch in expanded player (Inoreader mode)">⛶</button>
                            <a class="yt-rss-tool-btn yt-rss-open-ext-btn" href="#" target="_blank" rel="noopener noreferrer" title="Open on YouTube">↗</a>
                            <button type="button" class="yt-rss-tool-btn yt-rss-close-player-btn" title="Close player">✕</button>
                        </div>
                        <span class="yt-rss-player-now-playing"></span>
                    </div>
                </div>
                <div class="yt-rss-content-area">
                    <div class="yt-rss-placeholder">No YouTube channels or playlists subscribed yet.</div>
                </div>
                <div class="yt-rss-footer-bar">
                    <span class="yt-rss-footer-status"></span>
                    <div class="yt-rss-footer-actions">
                        <div class="yt-rss-footer-btn-wrapper">
                            <button type="button" class="yt-rss-footer-icon-btn yt-rss-shuffle-btn" aria-label="Toggle shuffle playback" aria-pressed="false">
                                <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"></polyline><line x1="4" y1="20" x2="21" y2="3"></line><polyline points="21 16 21 21 16 21"></polyline><line x1="15" y1="15" x2="21" y2="21"></line><line x1="4" y1="4" x2="9" y2="9"></line></svg>
                            </button>
                            <span class="yt-rss-footer-tooltip yt-rss-shuffle-tooltip">Shuffle: Off</span>
                        </div>
                        <div class="yt-rss-footer-btn-wrapper">
                            <button type="button" class="yt-rss-footer-icon-btn yt-rss-autoplay-btn" aria-label="Toggle autoplay next video" aria-pressed="false">
                                <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><polyline points="21 3 21 9 15 9"></polyline><polygon points="10 8.5 15.5 12 10 15.5 10 8.5" fill="currentColor" stroke="none"></polygon></svg>
                            </button>
                            <span class="yt-rss-footer-tooltip yt-rss-autoplay-tooltip">Autoplay next: Off</span>
                        </div>
                        <div class="yt-rss-hide-read-wrapper">
                            <button type="button" class="yt-rss-hide-read-btn" data-action="hide-read-yt-rss" aria-label="Hide videos marked as read">
                                <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>
                            </button>
                            <span class="yt-rss-hide-read-tooltip">Hide videos marked as read</span>
                        </div>
                    </div>
                </div>
            `;
        } else if (type === 'youtube-channel-id') {
            innerContentHTML = `
                <div class="yt-cid-container">
                    <div class="yt-cid-input-row">
                        <div class="yt-cid-input-wrap">
                            <input type="text" class="yt-cid-input" placeholder="Paste YouTube channel URL, @handle, or video link…" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" aria-label="YouTube channel URL or handle">
                            <button type="button" class="yt-cid-input-clear-btn" title="Clear input" aria-label="Clear input" style="display:none;">×</button>
                        </div>
                        <button type="button" class="yt-cid-btn yt-cid-paste-btn" title="Paste from clipboard &amp; look up" aria-label="Paste from clipboard">📋</button>
                        <button type="button" class="yt-cid-btn yt-cid-find-btn" title="Find YouTube Channel-ID">Find</button>
                    </div>
                    <div class="yt-cid-status" role="status" aria-live="polite"></div>
                    <div class="yt-cid-result-card" style="display:none;">
                        <div class="yt-cid-result-header">
                            <span class="yt-cid-result-title"></span>
                            <a class="yt-cid-result-ext-link" href="#" target="_blank" rel="noopener noreferrer" title="Open channel on YouTube">↗</a>
                        </div>
                        <div class="yt-cid-result-id-row">
                            <code class="yt-cid-result-id"></code>
                            <button type="button" class="yt-cid-btn yt-cid-copy-btn" title="Copy Channel-ID to clipboard">Copy ID</button>
                        </div>
                    </div>
                    <div class="yt-cid-history-section">
                        <div class="yt-cid-history-header">
                            <span class="yt-cid-history-heading">History</span>
                            <button type="button" class="yt-cid-clear-history-btn" title="Clear entire history" aria-label="Clear entire history" style="display:none;">
                                <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>
                            </button>
                        </div>
                        <div class="yt-cid-history-list">
                            <div class="yt-cid-history-empty">No lookups yet. Paste a YouTube channel link above to find its UC… Channel-ID.</div>
                        </div>
                    </div>
                </div>
            `;
        } else if (type === 'radio') {
            innerContentHTML = `
                <div class="radio-widget-container">
                    <div class="radio-tabs-bar">
                        <div class="radio-tabs-list"></div>
                        <button type="button" class="radio-add-tab-btn" title="Add new tab">+</button>
                    </div>
                    <div class="radio-stations-list"></div>
                    <div class="radio-status-bar">
                        <span class="radio-status-text"></span>
                        <span class="radio-recording-badge" title="Recording in progress">● REC <span class="radio-rec-time">00:00</span></span>
                        <button type="button" class="radio-status-clear-btn" title="Clear display in widget (saved recording on disk remains intact)" style="display: none;"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg></button>
                    </div>
                    <div class="radio-controls-bar">
                        <div class="radio-transport-controls">
                            <button type="button" class="radio-ctrl-btn" data-radio-action="stop" title="Stop">□</button>
                            <button type="button" class="radio-ctrl-btn" data-radio-action="pause" title="Pause">||</button>
                            <button type="button" class="radio-ctrl-btn" data-radio-action="prev" title="Previous station">&lt;</button>
                            <button type="button" class="radio-ctrl-btn" data-radio-action="play" title="Play">▷</button>
                            <button type="button" class="radio-ctrl-btn" data-radio-action="next" title="Next station">&gt;</button>
                            <button type="button" class="radio-ctrl-btn record-btn" data-radio-action="record" title="Start/stop recording (when available)">☉</button>
                        </div>
                        <div class="radio-volume-controls">
                            <button type="button" class="radio-vol-btn" data-radio-action="vol-down" title="Volume down">-</button>
                            <div class="radio-vol-speaker-box" title="Scroll mouse wheel to adjust volume (Click = Mute)">
                                <span class="radio-vol-icon">🔊</span>
                                <span class="radio-vol-tooltip">80%</span>
                            </div>
                            <button type="button" class="radio-vol-btn" data-radio-action="vol-up" title="Volume up">+</button>
                        </div>
                        <div class="radio-quality-badge" title="Current stream quality (bitrate)">---</div>
                    </div>
                    <div class="radio-footer-bar">
                        <a href="https://streamurl.link" target="_blank" rel="noopener noreferrer" class="radio-search-link" title="Search for radio station URLs on streamurl.link">Radio Station Search</a>
                        <button type="button" class="radio-settings-btn" title="Add / manage URLs for the current tab">⚙️</button>
                    </div>
                </div>
            `;
        } else if (type === 'audio-player') {
            innerContentHTML = `
                <div class="ap-widget-container">
                    <div class="ap-top-section">
                        <div class="ap-tabs-column">
                            <div class="ap-tabs-list"></div>
                            <button type="button" class="ap-add-tab-btn" title="Add new playlist tab (double-click tab to rename)">+</button>
                        </div>
                        <div class="ap-cover-box" title="Cover Art (automatic from audio file, click for custom cover / right-click to reset)">
                            <img class="ap-cover-img" alt="Cover">
                            <div class="ap-cover-placeholder">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                                    <circle cx="12" cy="12" r="10"></circle>
                                    <circle cx="12" cy="12" r="3"></circle>
                                    <path d="M6 12a6 6 0 0 1 6-6"></path>
                                    <path d="M18 12a6 6 0 0 1-6 6"></path>
                                </svg>
                                <span class="ap-cover-label">Cover Art</span>
                            </div>
                        </div>
                    </div>

                    <div class="ap-progress-section">
                        <div class="ap-status-row">
                            <span class="ap-now-playing">Ready – Select a track</span>
                        </div>
                        <div class="ap-seek-row">
                            <span class="ap-time-label ap-time-current">00:00</span>
                            <input type="range" class="ap-seek-slider" min="0" max="1000" value="0" title="Seek within track">
                            <span class="ap-time-label ap-time-total">00:00</span>
                        </div>
                    </div>

                    <div class="ap-controls-bar">
                        <button type="button" class="ap-add-files-btn" title="Add audio files from disk (Right-click = select entire music folder)">+</button>
                        <div class="ap-transport-controls">
                            <button type="button" class="ap-ctrl-btn" data-ap-action="stop" title="Stop">□</button>
                            <button type="button" class="ap-ctrl-btn" data-ap-action="pause" title="Pause">||</button>
                            <button type="button" class="ap-ctrl-btn" data-ap-action="prev" title="Previous track">&lt;</button>
                            <button type="button" class="ap-ctrl-btn" data-ap-action="play" title="Play">▷</button>
                            <button type="button" class="ap-ctrl-btn" data-ap-action="next" title="Next track">&gt;</button>
                            <button type="button" class="ap-ctrl-btn ap-shuffle-btn" data-ap-action="shuffle" title="Toggle Shuffle"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;"><polyline points="16 3 21 3 21 8"></polyline><line x1="4" y1="20" x2="21" y2="3"></line><polyline points="21 16 21 21 16 21"></polyline><line x1="15" y1="15" x2="21" y2="21"></line><line x1="4" y1="4" x2="9" y2="9"></line></svg></button>
                        </div>
                        <div class="ap-vol-box" title="Scroll mouse wheel for volume (Click = Mute)">
                            <span class="ap-vol-icon">🔊</span>
                            <span class="ap-vol-tooltip">80%</span>
                        </div>
                        <div class="ap-format-badge" title="Audio format and quality (bitrate)">
                            <span class="ap-format-ext">---</span>
                            <span class="ap-format-kbps">-- kb</span>
                        </div>
                    </div>

                    <div class="ap-playlist-list"></div>

                    <input type="file" class="ap-files-input" multiple accept="audio/*,.mp3,.wav,.flac,.ogg,.m4a,.aac,.opus,.wma,.webm" style="display: none;">
                    <input type="file" class="ap-folder-input" webkitdirectory directory multiple style="display: none;">
                    <input type="file" class="ap-cover-input" accept="image/*" style="display: none;">
                    <input type="file" class="ap-playlist-import-input" accept=".json" style="display: none;">
                </div>
            `;
        } else if (type === 'dice') {
            innerContentHTML = `
                <div class="dice-widget-container">
                    <div class="dice-stage-box" title="Click to roll">
                        <div class="dice-3d-scene">
                            <div class="dice-cube" data-dice-mode="m1">
                                <div class="dice-face dice-face-1"><span class="dice-face-label">YES</span></div>
                                <div class="dice-face dice-face-2"><span class="dice-face-label">NO</span></div>
                                <div class="dice-face dice-face-3"><span class="dice-face-label">YES</span></div>
                                <div class="dice-face dice-face-4"><span class="dice-face-label">NO</span></div>
                                <div class="dice-face dice-face-5"><span class="dice-face-label">YES</span></div>
                                <div class="dice-face dice-face-6"><span class="dice-face-label">NO</span></div>
                            </div>
                        </div>
                    </div>
                    <div class="dice-controls-row">
                        <button type="button" class="dice-mode-btn dice-m1-btn active" title="M1 Mode: Yes / No (White = Yes, Black = No)">M1</button>
                        <button type="button" class="dice-roll-btn" title="Roll the dice (Random)">▷</button>
                        <button type="button" class="dice-mode-btn dice-m2-btn" title="M2 Mode: Numbers 1–6 in rainbow colors">M2</button>
                    </div>
                    <div class="dice-legend-box">
                        <div class="dice-legend-mode-line dice-m1-line active-mode-heading">
                            <span>M1 Mode - yes/no</span>
                            <span class="dice-m1-result-badge" style="display: none;"></span>
                        </div>
                        <div class="dice-legend-mode-line dice-m2-line">
                            <span>M2 Mode</span>
                        </div>
                        <ul class="dice-legend-list">
                            <li class="dice-legend-item" data-dice-val="1"><span class="dice-color-dot c1"></span><span>1 = definitely yes</span></li>
                            <li class="dice-legend-item" data-dice-val="2"><span class="dice-color-dot c2"></span><span>2 = yes with confidence</span></li>
                            <li class="dice-legend-item" data-dice-val="3"><span class="dice-color-dot c3"></span><span>3 = yes with doubts</span></li>
                            <li class="dice-legend-item" data-dice-val="4"><span class="dice-color-dot c4"></span><span>4 = no with doubts</span></li>
                            <li class="dice-legend-item" data-dice-val="5"><span class="dice-color-dot c5"></span><span>5 = no with confidence</span></li>
                            <li class="dice-legend-item" data-dice-val="6"><span class="dice-color-dot c6"></span><span>6 = definitely no</span></li>
                        </ul>
                    </div>
                    <div class="dice-footer-box">No guarantee!?!?!?</div>
                </div>
            `;
        } else if (type === 'bookmark-finder') {
            innerContentHTML = `
                <div class="bookmark-finder-container">
                    <div class="bookmark-finder-search-wrap">
                        <span class="bookmark-finder-search-icon" aria-hidden="true">🔍</span>
                        <input type="text" class="bookmark-finder-input" placeholder="Search bookmarks (e.g., tw)..." autocomplete="off" spellcheck="false">
                        <button type="button" class="bookmark-finder-clear-btn" title="Clear search field" style="display: none;">×</button>
                    </div>
                    <div class="bookmark-finder-results-box">
                        <div class="bookmark-finder-status-bar" style="display: none;"></div>
                        <div class="bookmark-finder-results-content"></div>
                    </div>
                </div>
            `;
        } else if (type === 'timer-stopwatch') {
            innerContentHTML = `
                <div class="ts-widget-container">
                    <div class="ts-top-bar">
                        <button type="button" class="ts-mode-toggle-btn mode-timer" title="Click to switch between Timer and Stopwatch">
                            <span class="ts-mode-icon">⏳</span>
                            <span class="ts-mode-label">Timer</span>
                        </button>
                        <div class="ts-time-inputs" title="Set Hours : Minutes : Seconds for new timer">
                            <div class="ts-time-field">
                                <input type="number" class="ts-input-h" min="0" max="99" value="0" aria-label="Hours">
                                <small>Hr</small>
                            </div>
                            <span class="ts-time-colon">:</span>
                            <div class="ts-time-field">
                                <input type="number" class="ts-input-m" min="0" max="59" value="5" aria-label="Minutes">
                                <small>Min</small>
                            </div>
                            <span class="ts-time-colon">:</span>
                            <div class="ts-time-field">
                                <input type="number" class="ts-input-s" min="0" max="59" value="0" aria-label="Seconds">
                                <small>Sec</small>
                            </div>
                        </div>
                        <div class="ts-stopwatch-hint" style="display: none;">
                            <span>Create new stopwatch</span>
                        </div>
                        <button type="button" class="ts-add-btn" title="Add new timer">+</button>
                    </div>
                    <div class="ts-list-box">
                        <div class="ts-list-content"></div>
                    </div>
                </div>
            `;
        } else if (type === 'translator') {
            innerContentHTML = `
                <div class="translator-widget-container">
                    <div class="translator-lang-row">
                        <select class="translator-lang-select translator-source-select" title="Source language (auto-detects while typing)">
                            <option value="auto" selected>✨ Auto-Detect</option>
                            <option value="en">English</option>
                            <option value="de">German</option>
                            <option value="fr">French</option>
                            <option value="es">Spanish</option>
                            <option value="it">Italian</option>
                            <option value="nl">Dutch</option>
                            <option value="pl">Polish</option>
                            <option value="pt">Portuguese</option>
                            <option value="tr">Turkish</option>
                            <option value="ru">Russian</option>
                            <option value="uk">Ukrainian</option>
                            <option value="cs">Czech</option>
                            <option value="sv">Swedish</option>
                            <option value="da">Danish</option>
                            <option value="el">Greek</option>
                            <option value="hu">Hungarian</option>
                            <option value="ro">Romanian</option>
                            <option value="ja">Japanese</option>
                            <option value="zh-CN">Chinese</option>
                            <option value="ko">Korean</option>
                            <option value="ar">Arabic</option>
                            <option value="hi">Hindi</option>
                        </select>
                        <button type="button" class="translator-swap-btn" title="Swap languages (⇄)">⇄</button>
                        <select class="translator-lang-select translator-target-select" title="Target language">
                            <option value="en" selected>English</option>
                            <option value="de">German</option>
                            <option value="fr">French</option>
                            <option value="es">Spanish</option>
                            <option value="it">Italian</option>
                            <option value="nl">Dutch</option>
                            <option value="pl">Polish</option>
                            <option value="pt">Portuguese</option>
                            <option value="tr">Turkish</option>
                            <option value="ru">Russian</option>
                            <option value="uk">Ukrainian</option>
                            <option value="cs">Czech</option>
                            <option value="sv">Swedish</option>
                            <option value="da">Danish</option>
                            <option value="el">Greek</option>
                            <option value="hu">Hungarian</option>
                            <option value="ro">Romanian</option>
                            <option value="ja">Japanese</option>
                            <option value="zh-CN">Chinese</option>
                            <option value="ko">Korean</option>
                            <option value="ar">Arabic</option>
                            <option value="hi">Hindi</option>
                        </select>
                    </div>
                    <div class="translator-main-box">
                        <textarea class="translator-source-textarea" placeholder="Enter text to translate here..." spellcheck="false"></textarea>
                        <div class="translator-result-area" style="display: none;">
                            <div class="translator-result-header">
                                <span class="translator-result-label">Translation</span>
                                <div class="translator-result-tools">
                                    <button type="button" class="translator-tool-btn translator-speak-btn" title="Read translation aloud">🔊</button>
                                    <button type="button" class="translator-tool-btn translator-copy-btn" title="Copy translation to clipboard">📋 Copy</button>
                                </div>
                            </div>
                            <div class="translator-result-text"></div>
                        </div>
                    </div>
                    <div class="translator-bottom-bar">
                        <div class="translator-status-left">
                            <button type="button" class="translator-clear-btn" title="Clear text & translation" style="display: none;">🗑️</button>
                            <span class="translator-detected-info"></span>
                        </div>
                        <button type="button" class="translator-translate-btn" title="Start translation (or Ctrl+Enter)">Translate</button>
                    </div>
                </div>
            `;
        } else if (type === 'video-player') {
            innerContentHTML = `
                <div class="vp-widget-container">
                    <div class="vp-stage-box" data-vp-view="playlist">
                        <div class="vp-video-layer">
                            <video class="vp-video-element" playsinline webkit-playsinline></video>
                            <div class="vp-idle-overlay">
                                <div class="vp-idle-icon">📺</div>
                                <div class="vp-idle-text">No TV channel or video active</div>
                                <button type="button" class="vp-open-playlist-btn">📋 Open Selection</button>
                            </div>
                            <div class="vp-video-top-overlay">
                                <span class="vp-now-playing-title"></span>
                                <div class="vp-video-top-actions">
                                    <button type="button" class="vp-native-fs-btn" title="Apple Fullscreen / Picture-in-Picture" aria-label="Apple Fullscreen / Picture-in-Picture" hidden>↗</button>
                                    <button type="button" class="vp-fullscreen-btn" title="Toggle fullscreen (⛶)" aria-label="Toggle fullscreen">⛶</button>
                                </div>
                            </div>
                        </div>

                        <div class="vp-playlist-layer">
                            <div class="vp-playlist-toolbar">
                                <button type="button" class="vp-pl-btn vp-btn-add-files" title="Add local video files (.mp4, .webm, .mkv, .mov)">+ Files</button>
                                <button type="button" class="vp-pl-btn vp-btn-add-folder" title="Add an entire video folder">+ Folder</button>
                                <button type="button" class="vp-pl-btn vp-btn-show-local" title="Show local video playlist">🎬 Videos</button>
                                <button type="button" class="vp-pl-btn vp-btn-toggle-tv active" title="Show live TV channels">📺 TV Channels</button>
                            </div>
                            <div class="vp-playlist-scroll">
                                <div class="vp-local-playlist-panel" style="display: none;">
                                    <div class="vp-playlist-empty">
                                        No local videos in playlist yet.<br>
                                        <small>Add videos above via <b>+ Files</b> or <b>+ Folder</b>, or click <b>📺 TV Channels</b> for Live TV.</small>
                                    </div>
                                    <ul class="vp-playlist-list"></ul>
                                </div>
                                <div class="vp-tv-channels-panel">
                                    <ul class="vp-tv-channels-list"></ul>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div class="vp-controls-box">
                        <div class="vp-seek-row">
                            <span class="vp-time-current">00:00</span>
                            <input type="range" class="vp-seek-slider" min="0" max="1000" value="0" title="Video position">
                            <span class="vp-time-total">00:00</span>
                        </div>
                        <div class="vp-transport-row">
                            <div class="vp-transport-btns">
                                <button type="button" class="vp-ctrl-btn vp-btn-prev" title="Previous video">⏮</button>
                                <button type="button" class="vp-ctrl-btn vp-btn-rew" title="Rewind 10 seconds">⏪</button>
                                <button type="button" class="vp-ctrl-btn vp-btn-playpause" title="Play / Pause">▶</button>
                                <button type="button" class="vp-ctrl-btn vp-btn-stop" title="Stop">⏹</button>
                                <button type="button" class="vp-ctrl-btn vp-btn-ff" title="Forward 10 seconds">⏩</button>
                                <button type="button" class="vp-ctrl-btn vp-btn-next" title="Next video">⏭</button>
                            </div>
                            <div class="vp-volume-controls">
                                <button type="button" class="vp-vol-btn vp-btn-vol-down" title="Volume down">-</button>
                                <div class="vp-vol-speaker-box" title="Scroll mouse wheel to adjust volume (Click = Mute)">
                                    <span class="vp-vol-icon">🔊</span>
                                    <span class="vp-vol-tooltip">85%</span>
                                </div>
                                <button type="button" class="vp-vol-btn vp-btn-vol-up" title="Volume up">+</button>
                            </div>
                        </div>
                        <div class="vp-bottom-row">
                            <button type="button" class="vp-view-switch-btn" title="Switch between video window and playlist">
                                📋 Playlist
                            </button>
                            <a href="https://github.com/Free-TV/IPTV/tree/master" target="_blank" rel="noopener noreferrer" class="vp-tv-search-link" title="Search free TV stream URLs worldwide on GitHub (Free-TV/IPTV)">TV Channel Search</a>
                            <div class="vp-bottom-right-btns">
                                <button type="button" class="vp-tv-settings-btn" title="Manage TV channels (add, rename, or remove custom TV URLs)">⚙️</button>
                                <button type="button" class="vp-bottom-fs-btn" title="Toggle fullscreen (⛶)" aria-label="Toggle fullscreen">⛶</button>
                            </div>
                        </div>
                    </div>

                    <input type="file" class="vp-hidden-file-input" multiple accept="video/*,.mkv,.mov,.avi,.webm,.mp4,.m4v,.ogv" style="display: none;">
                    <input type="file" class="vp-hidden-folder-input" webkitdirectory multiple style="display: none;">
                </div>
            `;
        } else if (type === 'calendar') {
            innerContentHTML = `
                <div class="cal-widget-container">
                    <div class="cal-top-buttons">
                        <button type="button" class="cal-mode-btn cal-btn-month active" data-cal-view="month" title="Month view (M)">
                            <span class="cal-mode-btn-inner">M</span>
                        </button>
                        <button type="button" class="cal-mode-btn cal-btn-day" data-cal-view="day" title="Day view for selected date (D)">
                            <span class="cal-mode-btn-inner">D</span>
                        </button>
                        <button type="button" class="cal-mode-btn cal-btn-bell" data-cal-view="list" title="Show all events chronologically">
                            <span class="cal-mode-btn-inner cal-bell-inner">
                                <span class="cal-bell-count">0</span>
                                <svg class="cal-bell-svg" viewBox="0 0 24 24" fill="none" stroke="#e68a2e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                    <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>
                                    <path d="M13.73 21a2 2 0 0 1-3.46 0"></path>
                                </svg>
                            </span>
                        </button>
                        <button type="button" class="cal-mode-btn cal-btn-add" data-cal-view="add" title="Create new event (+)">
                            <span class="cal-mode-btn-inner cal-plus-symbol">+</span>
                        </button>
                    </div>

                    <div class="cal-stage-box">
                        <div class="cal-view-panel cal-panel-month">
                            <div class="cal-month-header">
                                <span class="cal-month-title" title="Click to jump to current month & today">November 2026</span>
                                <div class="cal-month-nav">
                                    <button type="button" class="cal-nav-btn cal-month-prev" title="Previous month">‹</button>
                                    <button type="button" class="cal-nav-btn cal-month-today" title="Jump to today">●</button>
                                    <button type="button" class="cal-nav-btn cal-month-next" title="Next month">›</button>
                                </div>
                            </div>
                            <div class="cal-weekdays-row">
                                <span class="cal-kw-header" title="Week number"></span>
                                <span class="cal-wknd-hdr">Su</span>
                                <span>Mo</span>
                                <span>Tu</span>
                                <span>We</span>
                                <span>Th</span>
                                <span>Fr</span>
                                <span class="cal-wknd-hdr">Sa</span>
                            </div>
                            <div class="cal-month-grid"></div>
                        </div>

                        <div class="cal-view-panel cal-panel-day" style="display: none;">
                            <div class="cal-day-header">
                                <button type="button" class="cal-nav-btn cal-day-prev" title="Previous day">‹</button>
                                <span class="cal-day-title">Tue, 11/17/2026</span>
                                <button type="button" class="cal-nav-btn cal-day-next" title="Next day">›</button>
                                <button type="button" class="cal-day-quick-add" title="Add event on this day">+ Event</button>
                            </div>
                            <div class="cal-day-scroll">
                                <div class="cal-day-hours-list"></div>
                            </div>
                        </div>

                        <div class="cal-view-panel cal-panel-list" style="display: none;">
                            <div class="cal-sub-header">
                                <span>🔔 All Events (chronological)</span>
                                <button type="button" class="cal-day-quick-add cal-list-add-btn" title="Create new event">+ New</button>
                            </div>
                            <div class="cal-list-scroll">
                                <ul class="cal-appointments-list"></ul>
                            </div>
                        </div>

                        <div class="cal-view-panel cal-panel-add" style="display: none;">
                            <div class="cal-sub-header">
                                <span class="cal-add-header-title">➕ Create Event</span>
                            </div>
                            <div class="cal-add-form">
                                <div class="cal-add-input-row">
                                    <input type="text" class="cal-add-title-input" placeholder="New event / description...">
                                    <button type="button" class="cal-add-submit-btn" title="Save event">+</button>
                                </div>
                                <div class="cal-add-datetime-row">
                                    <input type="date" class="cal-add-date-input" title="Choose date">
                                    <input type="time" class="cal-add-time-input" value="09:00" title="Choose exact time">
                                </div>
                            </div>
                            <div class="cal-add-day-section-label">Events on selected day:</div>
                            <div class="cal-add-day-scroll">
                                <ul class="cal-day-appointments-list"></ul>
                            </div>
                        </div>
                    </div>
                </div>
            `;
        } else if (type === 'calculator') {
            innerContentHTML = `
                <div class="calc-widget-container" tabindex="0" title="Keyboard input supported when focused">
                    <div class="calc-casing">
                        <div class="calc-lcd-bezel">
                            <div class="calc-lcd-screen">
                                <div class="calc-lcd-indicators">
                                    <span class="calc-ind-minus"><b>−</b> MINUS</span>
                                    <span class="calc-ind-memory">MEMORY</span>
                                    <span class="calc-ind-expr"></span>
                                </div>
                                <div class="calc-lcd-digits">0</div>
                            </div>
                        </div>

                        <div class="calc-row-top5">
                            <button type="button" class="calc-btn calc-btn-sm" data-calc-key="MRC" title="Memory Recall (1 click) / Memory Clear (2 clicks)">MRC</button>
                            <button type="button" class="calc-btn calc-btn-sm" data-calc-key="M-" title="Subtract from memory (M−)">M−</button>
                            <button type="button" class="calc-btn calc-btn-sm" data-calc-key="M+" title="Add to memory (M+)">M+</button>
                            <button type="button" class="calc-btn calc-btn-sm" data-calc-key="SQRT" title="Square root (√)">√</button>
                            <button type="button" class="calc-btn calc-btn-sm" data-calc-key="OFF" title="Turn display off (AC or C turns back on)">OFF</button>
                        </div>

                        <div class="calc-grid-main">
                            <button type="button" class="calc-btn calc-btn-clear" data-calc-key="AC" title="All Clear / Turn On (Esc)">AC</button>
                            <button type="button" class="calc-btn calc-btn-clear" data-calc-key="C" title="Clear current entry (Backspace)">C</button>
                            <button type="button" class="calc-btn" data-calc-key="SIGN" title="Toggle sign (+/−)">+/−</button>
                            <button type="button" class="calc-btn" data-calc-key="PERCENT" title="Percent (%)">%</button>

                            <button type="button" class="calc-btn calc-btn-num" data-calc-key="7">7</button>
                            <button type="button" class="calc-btn calc-btn-num" data-calc-key="8">8</button>
                            <button type="button" class="calc-btn calc-btn-num" data-calc-key="9">9</button>
                            <button type="button" class="calc-btn calc-btn-op" data-calc-key="DIV" title="Divide (/)">÷</button>

                            <button type="button" class="calc-btn calc-btn-num" data-calc-key="4">4</button>
                            <button type="button" class="calc-btn calc-btn-num" data-calc-key="5">5</button>
                            <button type="button" class="calc-btn calc-btn-num" data-calc-key="6">6</button>
                            <button type="button" class="calc-btn calc-btn-op" data-calc-key="MUL" title="Multiply (*)">×</button>

                            <button type="button" class="calc-btn calc-btn-num" data-calc-key="1">1</button>
                            <button type="button" class="calc-btn calc-btn-num" data-calc-key="2">2</button>
                            <button type="button" class="calc-btn calc-btn-num" data-calc-key="3">3</button>
                            <button type="button" class="calc-btn calc-btn-op" data-calc-key="SUB" title="Subtract (-)">−</button>

                            <button type="button" class="calc-btn calc-btn-num" data-calc-key="0">0</button>
                            <button type="button" class="calc-btn calc-btn-num" data-calc-key="DOT" title="Decimal point (. or ,)">·</button>
                            <button type="button" class="calc-btn calc-btn-eq" data-calc-key="EQ" title="Calculate (Enter or =)">=</button>
                            <button type="button" class="calc-btn calc-btn-op" data-calc-key="ADD" title="Add (+)">+</button>
                        </div>
                    </div>
                </div>
            `;
        } else if (type === 'quote-of-the-day') {
            innerContentHTML = `
                <div class="qotd-widget-container">
                    <div class="qotd-top-bar">
                        <span class="qotd-mode-badge">✨ Quote of the Day</span>
                        <span class="qotd-date-label"></span>
                        <button type="button" class="qotd-copy-btn" title="Copy quote and author to clipboard">📋</button>
                    </div>
                    <div class="qotd-card">
                        <div class="qotd-quote-mark">“</div>
                        <blockquote class="qotd-text">Loading quote of the day...</blockquote>
                        <div class="qotd-author"></div>
                    </div>
                    <div class="qotd-footer-bar">
                        <div class="qotd-btn-group">
                            <button type="button" class="qotd-btn qotd-btn-daily active" title="Show today's quote">📅 Daily Quote</button>
                            <button type="button" class="qotd-btn qotd-btn-random" title="Show another inspiring quote">🎲 Another Quote</button>
                        </div>
                        <a href="https://zenquotes.io/" target="_blank" rel="noopener noreferrer" class="qotd-source-link" title="Open zenquotes.io in browser">zenquotes.io ↗</a>
                    </div>
                </div>
            `;
        } else { // Standard ist 'bookmarks'
            innerContentHTML = `<div class="bookmark-area"></div>`;
        }

        // 2. KORREKTUR: Komplettes Widget-HTML zusammenbauen
        const initialZoom = options.browserZoom || 60;
        widget.innerHTML = `
            <div class="widget-header">
                <span class="widget-drag-handle" title="Drag to move widget" aria-label="Drag to move widget">⋮⋮</span>
                <span class="widget-name">${widgetName}</span>
                <div class="widget-header-actions">
                    ${type === 'browser-slideshow' ? `<button type="button" class="browser-slideshow-expand-btn" data-action="browser-slideshow-toggle-expand" title="Toggle large view (Esc to shrink)"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg></button>` : ''}
                    <div class="menu-container">
                        <button class="menu-btn widget-menu-btn">☰</button>
                        <ul class="menu-dropdown">
                            <li data-action="rename-widget">Rename</li>
                            <li class="menu-color-picker-item" onclick="event.stopPropagation();">
                                <label for="widget-color-input-${widgetId}">Change Color</label>
                                <input type="color" class="widget-color-input" id="widget-color-input-${widgetId}">
                            </li>
                            ${type === 'bookmarks' ? '<li data-action="add-bookmark-widget">Add Bookmark</li>' : ''}
                            ${type === 'ai-assistant' ? `<li data-action="clear-ai-chat">Clear Chat History</li>` : ''}
                            ${type === 'rss' ? `
                                <li data-action="refresh-rss-feed">Refresh Now</li>
                                <li data-action="hide-read-rss">Hide Read Items</li>
                                <li data-action="mark-rss-as-unread">Mark Shown as Unread</li>
                                <li class="menu-separator"></li>
                                <li data-action="manage-rss-feeds">Manage Feeds</li>` : ''}
                            ${type === 'youtube-rss' ? `
                                <li data-action="refresh-yt-rss-feed">Refresh Now</li>
                                <li data-action="yt-rss-toggle-theater">Expanded / Player Mode (⛶)</li>
                                <li data-action="hide-read-yt-rss">Hide Read Videos</li>
                                <li data-action="mark-yt-rss-as-unread">Mark Shown as Unread</li>
                                <li class="menu-separator"></li>
                                <li data-action="manage-yt-rss-feeds">Manage Channels &amp; Playlists</li>` : ''}
                            ${type === 'youtube-channel-id' ? `
                                <li data-action="yt-cid-clear-input">Clear Input &amp; Result</li>
                                <li class="menu-separator"></li>
                                <li data-action="yt-cid-clear-history" class="menu-item-danger">Clear History</li>` : ''}
                            ${type === 'radio' ? `
                                <li data-action="manage-radio-stations">Manage URLs in Current Tab</li>` : ''}
                            ${type === 'dice' ? `
                                <li data-action="dice-roll">Roll Now (🎲)</li>
                                <li data-action="dice-mode-m1">M1 Mode (Yes / No)</li>
                                <li data-action="dice-mode-m2">M2 Mode (Numbers 1–6 Rainbow)</li>` : ''}
                            ${type === 'bookmark-finder' ? `
                                <li data-action="bookmark-finder-show-all">Show All Bookmarks (A–Z)</li>
                                <li data-action="bookmark-finder-clear">Reset Search Field</li>` : ''}
                            ${type === 'timer-stopwatch' ? `
                                <li data-action="ts-add-timer">+ New Timer</li>
                                <li data-action="ts-add-stopwatch">+ New Stopwatch</li>
                                <li data-action="ts-test-sound">Test Alarm Sound (🔔)</li>
                                <li data-action="ts-toggle-mobile-bg" title="Keeps running timers active in the background on smartphones and tablets (automatically inactive on desktop PCs)">${getTimerMobileBgMenuLabel()}</li>
                                <li class="menu-separator"></li>
                                <li data-action="ts-clear-all" class="menu-item-danger">Remove All Entries</li>` : ''}
                            ${type === 'translator' ? `
                                <li data-action="translator-translate">Translate Now</li>
                                <li data-action="translator-swap">Swap Languages (⇄)</li>
                                <li data-action="translator-copy">Copy Translation (📋)</li>
                                <li data-action="translator-open-web">Open in Google Translate (↗)</li>
                                <li class="menu-separator"></li>
                                <li data-action="translator-clear" class="menu-item-danger">Clear Text & Translation</li>` : ''}
                            ${type === 'video-player' ? `
                                <li data-action="video-player-toggle-expand">Toggle Fullscreen (⛶)</li>
                                <li data-action="video-player-toggle-view">Switch View: Video ↔ List</li>
                                <li data-action="video-player-open-tv">📺 Open TV Channel List</li>
                                <li data-action="video-player-manage-tv">⚙️ Manage TV Channels (+ URL / Delete)</li>
                                <li data-action="video-player-open-tv-search">🌐 TV Channel Search (GitHub)</li>
                                <li class="menu-separator"></li>
                                <li data-action="video-player-add-files">+ Add Local Video Files</li>
                                <li data-action="video-player-add-folder">+ Add Video Folder (📁)</li>
                                <li class="menu-separator"></li>
                                <li data-action="video-player-clear-playlist" class="menu-item-danger">Clear Video Playlist</li>` : ''}
                            ${type === 'calendar' ? `
                                <li data-action="calendar-view-month">📅 Month View (M)</li>
                                <li data-action="calendar-view-day">🕒 Day View (D)</li>
                                <li data-action="calendar-view-list">🔔 Show All Events</li>
                                <li data-action="calendar-view-add">➕ Create New Event</li>
                                <li data-action="calendar-go-today">📍 Jump to Today</li>
                                <li class="menu-separator"></li>
                                <li data-action="calendar-clear-all" class="menu-item-danger">Delete All Events</li>` : ''}
                            ${type === 'calculator' ? `
                                <li data-action="calculator-copy">📋 Copy Result</li>
                                <li data-action="calculator-all-clear">🔄 All Clear (AC)</li>` : ''}
                            ${type === 'quote-of-the-day' ? `
                                <li data-action="qotd-show-daily">📅 Show Daily Quote</li>
                                <li data-action="qotd-show-random">🎲 Show Another Quote</li>
                                <li data-action="qotd-copy">📋 Copy Quote</li>
                                <li class="menu-separator"></li>
                                <li data-action="qotd-open-site">🌐 Open zenquotes.io (↗)</li>` : ''}
                            ${type === 'audio-player' ? `
                                <li data-action="audio-player-add-files">Add Audio Files (+)</li>
                                <li data-action="audio-player-add-folder">Add Music Folder (📁)</li>
                                <li data-action="audio-player-toggle-shuffle">Shuffle Playback 🔀</li>
                                <li class="menu-separator"></li>
                                <li data-action="audio-player-export-playlists">Export Playlists (.json)</li>
                                <li data-action="audio-player-import-playlists">Import Playlists (.json)</li>
                                <li class="menu-separator"></li>
                                <li data-action="audio-player-clear-tab">Clear Current Playlist</li>
                                <li data-action="audio-player-delete-tab" class="menu-item-danger">Delete Current Playlist Tab</li>` : ''}
                            ${type === 'browser-slideshow' ? `
                                <li data-action="browser-slideshow-toggle-expand">Toggle Large View (⛶)</li>
                                <li data-action="browser-slideshow-open-setup">Folders & Settings (⚙️)</li>
                                <li data-action="browser-slideshow-rescan">Rescan Folders (🔄)</li>
                                <li data-action="browser-slideshow-toggle-pause">Pause / Resume (⏯)</li>
                                <li class="menu-separator"></li>
                                <li data-action="browser-slideshow-open-github">Local Slideshow GitHub Version</li>` : ''}
                            ${type === 'slideshow' ? `
                                <li data-action="slideshow-add-images">Add Images <small>(max. 2MB / image)</small></li>
                                <li data-action="slideshow-remove-all-images" class="menu-item-danger">Remove All Images</li>
                                <li class="menu-separator"></li>
                                <li class="menu-settings-item">
                                    <label>Duration (sec):</label>
                                    <input type="number" class="slideshow-interval-input" value="${options.interval || 5}" min="1" style="width: 60px;">
                                </li>
                                <li class="menu-settings-item">
                                    <label>Effect:</label>
                                    <select class="slideshow-effect-select" style="width: 120px;">
                                        <option value="fade" ${!options.effect || options.effect === 'fade' ? 'selected' : ''}>Fade</option>
                                        <option value="slide" ${options.effect === 'slide' ? 'selected' : ''}>Slide</option>
                                        <option value="zoom" ${options.effect === 'zoom' ? 'selected' : ''}>Zoom</option>
                                        <option value="random" ${options.effect === 'random' ? 'selected' : ''}>Random</option>
                                    </select>
                                </li>
                            ` : ''}
                            <li class="menu-separator"></li>
                            <li data-action="delete-widget" class="menu-item-danger">Delete Widget</li>
                        </ul>
                    </div>
                </div>
            </div>
            ${innerContentHTML}
            <div class="widget-touch-resize-handle" title="Drag to resize widget height" aria-label="Resize widget height"></div>
        `;

        // 3. KORREKTUR: Erst jetzt, wo das HTML existiert, die Elemente holen.
        const widgetNameSpan = widget.querySelector('.widget-name');
        const colorInput = widget.querySelector('.widget-color-input');

        // 4. KORREKTUR: Anfangsstile anwenden, falls Daten geladen werden.
        if (options.height) {
            // Stellt sicher, dass bestehende Radio-Widgets, die noch die alte zu niedrige Standardhöhe hatten, mindestens 385px hoch sind
            if (type === 'radio' && parseInt(options.height, 10) < 350) {
                widget.style.height = '385px';
            } else {
                widget.style.height = options.height;
            }
        }
        if (options.color) {
            // KORREKTUR: Stellt sicher, dass die geladene Farbe die korrekte Transparenz hat.
            // Alte, opak gespeicherte Farben werden hier transparent gemacht.
            let colorToApply = options.color;
            // Prüft, ob die Farbe opak ist (nicht mit 'rgba' beginnt oder ein 8-stelliger Hex-Code ist).
            if (!colorToApply.startsWith('rgba') && !(colorToApply.startsWith('#') && colorToApply.length === 9)) {
                const hex = rgbToHex(colorToApply) || colorToApply;
                if (hex.startsWith('#') && hex.length === 7) {
                    colorToApply = hex + 'cc'; // Fügt 80% Opazität hinzu (wie bei --widget-bg-color)
                }
            }
            widget.style.backgroundColor = colorToApply;
            widgetNameSpan.style.color = getContrastingTextColor(options.color);
            // NEU: Setzt die allgemeine Textfarbe für das gesamte Widget basierend auf dem Kontrast.
            widget.style.color = getContrastingTextColor(options.color);
        }

        // 5. KORREKTUR: Farbwähler einrichten (eigene Standardfarben für Radio, Wikipedia, Browser-Slideshow, Notizen und Todo).
        const defaultWidgetColor = type === 'radio' ? '#e3b25f' :
                                   (type === 'audio-player' ? '#2b3442' :
                                   (type === 'dice' ? '#262b38' :
                                   (type === 'bookmark-finder' ? '#1e2d3d' :
                                   (type === 'timer-stopwatch' ? '#22303c' :
                                   (type === 'translator' ? '#1f3347' :
                                   (type === 'video-player' ? '#1c2430' :
                                   (type === 'youtube-rss' ? '#1d232f' :
                                   (type === 'youtube-channel-id' ? '#1f2633' :
                                   (type === 'calendar' ? '#c88a36' :
                                   (type === 'calculator' ? '#2b2d35' :
                                   (type === 'quote-of-the-day' ? '#1a2837' :
                                   (type === 'wikipedia' ? '#0d4840' :
                                   (type === 'browser-slideshow' ? '#1f242d' :
                                   (type === 'notes' ? '#fdff70' :
                                   (type === 'todo' ? '#b13939' : '#a9dbe4')))))))))))))));
        colorInput.value = rgbToHex(widget.style.backgroundColor) || defaultWidgetColor;
        colorInput.addEventListener('input', (e) => {
            const opaqueColor = e.target.value;
            widget.style.backgroundColor = opaqueColor + 'cc'; // Fügt 80% Opazität hinzu
            markAsDirty();
            widgetNameSpan.style.color = getContrastingTextColor(opaqueColor);
            // NEU: Passt auch die allgemeine Textfarbe des Widgets an.
            widget.style.color = getContrastingTextColor(opaqueColor);
            clearTimeout(widget.colorSaveTimeout);
            widget.colorSaveTimeout = setTimeout(saveState, 300);
        });
        colorInput.addEventListener('click', (e) => e.stopPropagation());

        // NEU: Füge das Widget an der spezifizierten Position oder am Ende ein.
        if (beforeElement) {
            targetColumn.insertBefore(widget, beforeElement);
        } else {
            targetColumn.appendChild(widget);
        }

        if (type === 'bookmarks') {
            const bookmarkArea = widget.querySelector('.bookmark-area');
            setupBookmarkDragDrop(bookmarkArea);
            // Lade Bookmarks, falls sie beim Aufruf übergeben wurden (beim Laden des Zustands)
            if (options.bookmarks) {
                options.bookmarks.forEach(bm => addBookmark(bookmarkArea, bm.name, bm.url, bm.color));
            }
        }

        if (type === 'notes') {
            setupNotesWidget(widget, options);
        } else if (type === 'todo') {
            setupTodoWidget(widget);
            // Lade Todos, falls sie beim Aufruf übergeben wurden
            if (options.todos) {
                const todoList = widget.querySelector('.todo-list');
                options.todos.forEach(todo => addTodoItem(todoList, todo));
            }
        } else if (type === 'slideshow') {
            // Übergibt das Widget und die geladenen Optionen an die neue Setup-Funktion
            setupSlideshowWidget(widget, options);
        } else if (type === 'browser-slideshow') {
            setupBrowserSlideshowWidget(widget, options);
        } else if (type === 'ai-assistant') {
            // Übergibt das Widget und die geladenen Optionen an die neue Setup-Funktion
            setupAiAssistantWidget(widget, options);
            if (options.history && options.history.length > 0) {
                renderAiChatHistory(widget, options.history);
            }
        } else if (type === 'wikipedia') {
            // Übergibt das Widget an die neue Setup-Funktion
            setupWikipediaWidget(widget);
        } else if (type === 'rss') {
            // NEU: Initialisiert das RSS-Widget mit seiner Logik
            setupRssWidget(widget, options);
        } else if (type === 'youtube-rss') {
            // Initialize the YouTube RSS Feed Widget (Inoreader-style player & auto feed detection)
            setupYouTubeRssWidget(widget, options);
        } else if (type === 'youtube-channel-id') {
            // Initialize the YouTube Channel-ID Finder Widget
            setupYouTubeChannelIdWidget(widget, options);
        } else if (type === 'radio') {
            // NEU: Initialisiert das Radio-Widget mit seiner Logik
            setupRadioWidget(widget, options);
        } else if (type === 'audio-player') {
            // NEU: Initialisiert das Audioplayer-Widget mit IndexedDB-Speicher & ID3-Cover-Erkennung
            setupAudioPlayerWidget(widget, options);
        } else if (type === 'dice') {
            // NEU: Initialisiert das Frag den Würfel-Widget
            setupDiceWidget(widget, options);
        } else if (type === 'bookmark-finder') {
            // NEU: Initialisiert das Bookmark-Finder-Widget
            setupBookmarkFinderWidget(widget, options);
        } else if (type === 'timer-stopwatch') {
            // NEU: Initialisiert das Timer/Stoppuhr-Widget
            setupTimerStopwatchWidget(widget, options);
        } else if (type === 'translator') {
            // NEU: Initialisiert das Translator-Widget
            setupTranslatorWidget(widget, options);
        } else if (type === 'video-player') {
            // NEU: Initialisiert das Videoplayer-Widget
            setupVideoPlayerWidget(widget, options);
        } else if (type === 'calendar') {
            // NEU: Initialisiert das Kalender-Widget
            setupCalendarWidget(widget, options);
        } else if (type === 'calculator') {
            // NEU: Initialisiert das Taschenrechner-Widget
            setupCalculatorWidget(widget, options);
        } else if (type === 'quote-of-the-day') {
            // NEU: Initialisiert das Zitat des Tages-Widget
            setupQuoteOfTheDayWidget(widget, options);
        }

        // NEU: ResizeObserver hinzufügen, um manuelle Höhenänderungen durch den Nutzer zu erkennen und zu speichern.
        // Der allererste Aufruf beim Einfügen ins DOM wird ignoriert, damit beim Laden nicht ungewollt gespeichert wird.
        let lastObservedHeight = widget.style.height || '';
        const resizeObserver = new ResizeObserver(() => {
            if (isInitializingState) return;
            const currentHeight = widget.style.height || '';
            if (currentHeight === lastObservedHeight) return;
            lastObservedHeight = currentHeight;
            clearTimeout(widget.resizeTimeout);
            markAsDirty();
            widget.resizeTimeout = setTimeout(() => {
                saveState();
            }, 500); // Speichert 500ms nach der letzten Größenänderung
        });
        resizeObserver.observe(widget);

        // Touch-only vertical resize handle for iPad / iPhone
        const touchResizeHandle = widget.querySelector('.widget-touch-resize-handle');
        if (touchResizeHandle) {
            let resizeActive = false;
            let resizeStartY = 0;
            let resizeStartHeight = 0;
            let resizeMinHeight = 150;
            let resizeWasDraggable = true;

            const finishTouchResize = (shouldSave) => {
                if (!resizeActive) return;
                resizeActive = false;
                widget.classList.remove('is-touch-resizing');
                const isExpanded = widget.classList.contains('vp-css-fullscreen') || widget.classList.contains('browser-slideshow-expanded');
                widget.draggable = isExpanded ? false : resizeWasDraggable;
                if (shouldSave) {
                    lastObservedHeight = widget.style.height || '';
                    markAsDirty();
                    saveState();
                }
            };

            touchResizeHandle.addEventListener('touchstart', (e) => {
                if (e.touches.length !== 1) return;
                if (widget.classList.contains('vp-css-fullscreen') || widget.classList.contains('browser-slideshow-expanded')) return;
                e.preventDefault();
                e.stopPropagation();
                resizeActive = true;
                resizeStartY = e.touches[0].clientY;
                resizeStartHeight = widget.getBoundingClientRect().height;
                const parsedMin = parseFloat(window.getComputedStyle(widget).minHeight);
                resizeMinHeight = Number.isFinite(parsedMin) && parsedMin > 0 ? parsedMin : 150;
                resizeWasDraggable = widget.draggable !== false;
                widget.draggable = false;
                widget.classList.add('is-touch-resizing');
            }, { passive: false });

            touchResizeHandle.addEventListener('touchmove', (e) => {
                if (!resizeActive || e.touches.length !== 1) return;
                e.preventDefault();
                e.stopPropagation();
                const deltaY = e.touches[0].clientY - resizeStartY;
                const nextHeight = Math.max(resizeMinHeight, Math.round(resizeStartHeight + deltaY));
                widget.style.height = `${nextHeight}px`;
            }, { passive: false });

            touchResizeHandle.addEventListener('touchend', () => finishTouchResize(true), { passive: true });
            touchResizeHandle.addEventListener('touchcancel', () => finishTouchResize(false), { passive: true });
        }

        if (!isInitializingState) {
            syncCanonicalWidgets(tabContentElement);
        }
        if (isNewWidget) {
            markAsDirty();
            saveState();
        }
    }

    // --- KORREKTUR 3: SLIDESHOW-WIDGET-FUNKTIONALITÄT (mit manueller Navigation) ---
    function setupSlideshowWidget(widget, options = {}) {
        const container = widget.querySelector('.slideshow-container');
        const placeholder = widget.querySelector('.slideshow-placeholder');
        const fileInput = widget.querySelector('.slideshow-file-input');
        const addImagesBtn = widget.querySelector('[data-action="slideshow-add-images"]');
        const intervalInput = widget.querySelector('.slideshow-interval-input');
        const effectSelect = widget.querySelector('.slideshow-effect-select');
        // NEU: Referenzen auf die Navigations-Buttons
        const prevBtn = widget.querySelector('.slideshow-prev-btn');
        const nextBtn = widget.querySelector('.slideshow-next-btn');
 
        // Wir speichern den Zustand direkt am Widget, damit saveState darauf zugreifen kann.
        widget.slideshowState = {
            images: options.images || [],
            currentIndex: 0,
            intervalId: null,
            interval: parseInt(intervalInput.value, 10),
            effect: effectSelect.value
        };
        const state = widget.slideshowState;

        const stopSlideshow = () => {
            if (state.intervalId) {
                clearInterval(state.intervalId);
                state.intervalId = null;
            }
        };

        // NEU: Funktion zum Neustarten des Timers nach manueller Navigation
        const restartTimer = () => {
            stopSlideshow();
            if (state.images.length > 1) {
                state.intervalId = setInterval(showNextImage, state.interval * 1000);
            }
        };

        const saveAndRestart = () => {
            state.interval = parseInt(intervalInput.value, 10);
            markAsDirty();
            state.effect = effectSelect.value;
            saveState();
            startSlideshow();
        };

        const showNextImage = () => {
            if (state.images.length === 0) {
                placeholder.style.display = 'flex';
                return;
            }
            placeholder.style.display = 'none';
 
            const oldImage = container.querySelector('.slideshow-image');
            if (oldImage) {
                setTimeout(() => oldImage.remove(), 1000);
            }
 
            const newImage = document.createElement('img');
            newImage.src = state.images[state.currentIndex];
            newImage.className = 'slideshow-image';
 
            // NEU: Logik für zufälligen Effekt
            let effectToUse = state.effect;
            if (effectToUse === 'random') {
                const availableEffects = ['fade', 'slide', 'zoom'];
                effectToUse = availableEffects[Math.floor(Math.random() * availableEffects.length)];
            }

            const effectClass = effectToUse + '-in'; // z.B. 'fade-in'
            newImage.classList.add(effectClass);
 
            container.appendChild(newImage);
 
            state.currentIndex = (state.currentIndex + 1) % state.images.length;
        };
 
        const startSlideshow = () => {
            stopSlideshow();

            // NEU: Buttons nur anzeigen, wenn mehr als ein Bild vorhanden ist
            if (state.images.length > 1) {
                container.classList.add('has-multiple-images');
            } else {
                container.classList.remove('has-multiple-images');
            }

            if (state.images.length > 0) {
                showNextImage();
                // Timer nur starten, wenn mehr als ein Bild vorhanden ist
                if (state.images.length > 1) {
                    state.intervalId = setInterval(showNextImage, state.interval * 1000);
                }
            } else {
                placeholder.style.display = 'flex';
                // Sicherstellen, dass kein altes Bild angezeigt wird
                const currentImage = container.querySelector('.slideshow-image');
                if (currentImage) currentImage.remove();
            }
        };
 
        addImagesBtn.addEventListener('click', () => {
            fileInput.click();
            closeAllMenus();
        });
 
        // KORREKTUR: Der Event-Listener wurde um eine robuste Fehlerbehandlung erweitert.
        fileInput.addEventListener('change', (e) => {
            const files = Array.from(e.target.files);
            if (files.length === 0) return;
 
            const promises = files.map(file => {
                // NEU: Größenprüfung, um Abstürze bei sehr großen Dateien zu vermeiden (Limit: 2MB)
                if (file.size > 2 * 1024 * 1024) {
                    console.warn(`Datei übersprungen, da sie zu groß ist: ${file.name}`);
                    return Promise.resolve(null); // Gibt ein 'null' zurück, das später gefiltert wird.
                }

                return new Promise((resolve, reject) => { // Diese Zeile war unvollständig
                    const reader = new FileReader();
                    reader.onload = (event) => resolve(event.target.result);
                    reader.onerror = (error) => reject(error);
                    reader.readAsDataURL(file);
                });
            });

            // KORREKTUR: Robuste Fehlerbehandlung für Speicherlimit und Dateigröße
            Promise.all(promises).then(newImagesData => {
                // Filtert 'null'-Werte von übersprungenen, zu großen Dateien heraus
                const validImages = newImagesData.filter(img => img !== null);
                if (validImages.length === 0 && files.length > 0) {
                    alert("All selected images were too large (limit: 2MB per image).");
                    return;
                }
                state.images.push(...validImages);

                // NEU: Robuste Speicherung mit Fehlerbehandlung für vollen Speicher
                markAsDirty();
                try {
                    saveAndRestart();
                } catch (e) {
                    console.error("Storage error:", e);
                    alert("Error saving images. Browser storage may be full. Please remove some images or other data.");
                    // Mache die Hinzufügung rückgängig, um inkonsistenten Zustand zu vermeiden
                    state.images.splice(state.images.length - validImages.length, validImages.length);
                }
            }).catch(error => {
                console.error("Error reading images:", error);
                alert("An error occurred while loading the images.");
            });

            fileInput.value = '';
        });
 
        intervalInput.addEventListener('change', saveAndRestart);
        intervalInput.addEventListener('click', e => e.stopPropagation());
        effectSelect.addEventListener('change', saveAndRestart);
        effectSelect.addEventListener('click', e => e.stopPropagation());
 
        // NEU: Event-Listener für die manuellen Navigations-Buttons
        nextBtn.addEventListener('click', () => {
            if (state.images.length < 2) return;
            showNextImage();
            restartTimer();
        });

        prevBtn.addEventListener('click', () => {
            if (state.images.length < 2) return;
            // Um zum vorherigen Bild zu gelangen, müssen wir vom aktuellen Index 2 zurückgehen,
            // da der Index bereits auf das *nächste* Bild zeigt.
            state.currentIndex = (state.currentIndex - 2 + state.images.length) % state.images.length;
            showNextImage();
            restartTimer();
        });

        // Diashow beim Laden starten, wenn Bilder vorhanden sind
        if (state.images.length > 0) {
            startSlideshow();
        }
    }

    // NEU: Funktion zum Entfernen aller Bilder aus einer Diashow
    function removeAllSlideshowImages(widget) {
        if (!widget || widget.dataset.widgetType !== 'slideshow') return;

        const state = widget.slideshowState;
        if (!state || state.images.length === 0) {
            alert("There are no images to remove.");
            return;
        }

        if (confirm("Do you really want to remove all images from this Picture Frame widget? This action cannot be undone.")) {
            // Stop the slideshow
            if (state.intervalId) {
                clearInterval(state.intervalId);
                state.intervalId = null;
            }

            // Clear the images array
            state.images = [];
            state.currentIndex = 0;

            // Update the UI
            const container = widget.querySelector('.slideshow-container');
            const placeholder = widget.querySelector('.slideshow-placeholder');
            const currentImage = container.querySelector('.slideshow-image');

            if (currentImage) currentImage.remove();
            placeholder.style.display = 'flex';
            container.classList.remove('has-multiple-images');

            // Save the new empty state
            markAsDirty();
            saveState();
        }
    }

    // --- NEU: BROWSER-SLIDESHOW WIDGET FUNKTIONALITÄT (Native Local-Slideshow Integration ohne iframe) ---
    function setupBrowserSlideshowWidget(widget, options = {}) {
        const viewport = widget.querySelector(".bs-viewport");
        const setupOverlay = widget.querySelector(".bs-setup-overlay");
        const folderListEl = widget.querySelector(".bs-folder-list");
        const restoreBtn = widget.querySelector(".bs-btn-restore");
        const addFolderBtn = widget.querySelector(".bs-btn-add");
        const addFilesBtn = widget.querySelector(".bs-btn-files");
        const clearFoldersBtn = widget.querySelector(".bs-btn-clear");
        const startBtn = widget.querySelector(".bs-btn-start");
        const intervalSelect = widget.querySelector(".bs-interval-select");
        const effectSelect = widget.querySelector(".bs-effect-select");
        const dynamicCheckbox = widget.querySelector(".bs-dynamic-checkbox");
        const favoritesBox = widget.querySelector(".bs-favorites-box");
        const favCountEl = widget.querySelector(".bs-fav-count");
        const favExportBtn = widget.querySelector(".bs-btn-fav-export");
        const favClearBtn = widget.querySelector(".bs-btn-fav-clear");
        const statusMsgEl = widget.querySelector(".bs-status-msg");

        const folderInput = widget.querySelector(".bs-folder-input");
        const filesInput = widget.querySelector(".bs-files-input");

        const stage = widget.querySelector(".bs-slideshow-stage");
        const infoContainer = widget.querySelector(".bs-info-container");
        const infoText = widget.querySelector(".bs-info-text");
        const topRightControls = widget.querySelector(".bs-top-right-controls");
        const rescanBtn = widget.querySelector(".bs-rescan-btn");
        const favBtn = widget.querySelector(".bs-fav-btn");
        const delBtn = widget.querySelector(".bs-del-btn");
        const gearBtn = widget.querySelector(".bs-gear-btn");
        const prevBtn = widget.querySelector(".bs-prev-btn");
        const nextBtn = widget.querySelector(".bs-next-btn");
        const statusBar = widget.querySelector(".bs-status-bar");
        const pauseBadge = widget.querySelector(".bs-pause-badge");
        const progressBadge = widget.querySelector(".bs-progress-badge");
        const expandBtn = widget.querySelector(".browser-slideshow-expand-btn");

        const modalOverlay = widget.querySelector(".bs-modal-overlay");
        const modalTitle = widget.querySelector(".bs-modal-title");
        const modalText = widget.querySelector(".bs-modal-text");
        const modalCancelBtn = widget.querySelector(".bs-modal-cancel");
        const modalConfirmBtn = widget.querySelector(".bs-modal-confirm");

        const savedConfig = options.browserSlideshowData || {};
        const initialInterval = String(savedConfig.interval || localStorage.getItem("slideshow_interval") || "10");
        const initialEffect = String(savedConfig.effect || localStorage.getItem("slideshow_effect") || "fade");
        const initialDynamic = typeof savedConfig.dynamicPlacement === "boolean"
            ? savedConfig.dynamicPlacement
            : (localStorage.getItem("slideshow_dynamic") === "true");

        if (intervalSelect) intervalSelect.value = initialInterval;
        if (effectSelect) effectSelect.value = initialEffect;
        if (dynamicCheckbox) dynamicCheckbox.checked = initialDynamic;

        let selectedFolders = []; // [{ name, handle, files, isFallback }]
        let masterImageFiles = []; // [{ file, folder, path, parentHandle }]
        let playQueue = [];
        let currentIndex = -1;
        let favorites = []; // [{ file, folder, path }]
        let slideshowTimer = null;
        let isPaused = false;
        let isRunning = false;
        let isTransitioning = false;
        let activeObjectUrls = new Set();
        let dbInstance = null;
        let isHovered = false;

        const state = {
            interval: initialInterval,
            effect: initialEffect,
            dynamicPlacement: initialDynamic,
            isExpanded: false,
            toggleExpand: null,
            showSetup: null,
            rescanFolders: null,
            togglePause: null,
            cleanup: null
        };
        widget.browserSlideshowState = state;

        function setStatusMessage(msg, timeoutMs = 4500) {
            if (!statusMsgEl) return;
            statusMsgEl.textContent = msg || "";
            if (msg && timeoutMs > 0) {
                setTimeout(() => {
                    if (statusMsgEl.textContent === msg) {
                        statusMsgEl.textContent = "";
                    }
                }, timeoutMs);
            }
        }

        function createTrackedObjectURL(file) {
            const url = URL.createObjectURL(file);
            activeObjectUrls.add(url);
            return url;
        }

        function revokeTrackedObjectURL(url) {
            if (url && activeObjectUrls.has(url)) {
                URL.revokeObjectURL(url);
                activeObjectUrls.delete(url);
            }
        }

        function revokeAllObjectURLs() {
            activeObjectUrls.forEach(url => {
                try { URL.revokeObjectURL(url); } catch (e) {}
            });
            activeObjectUrls.clear();
        }

        // --- IndexedDB (SlideshowDB kompatibel mit Local-Slideshow) ---
        function initDB() {
            return new Promise((resolve) => {
                if (!window.indexedDB) {
                    resolve(null);
                    return;
                }
                if (dbInstance) {
                    resolve(dbInstance);
                    return;
                }
                try {
                    const request = indexedDB.open("SlideshowDB", 2);
                    request.onupgradeneeded = (e) => {
                        const db = e.target.result;
                        if (!db.objectStoreNames.contains("folders")) {
                            db.createObjectStore("folders", { keyPath: "name" });
                        }
                        if (!db.objectStoreNames.contains("favorites")) {
                            db.createObjectStore("favorites", { keyPath: "path" });
                        }
                    };
                    request.onsuccess = (e) => {
                        dbInstance = e.target.result;
                        resolve(dbInstance);
                    };
                    request.onerror = () => resolve(null);
                } catch (e) {
                    resolve(null);
                }
            });
        }

        async function saveFolderToDB(name, handle) {
            if (!handle) return;
            const db = await initDB();
            if (!db) return;
            try {
                const tx = db.transaction("folders", "readwrite");
                tx.objectStore("folders").put({ name, handle });
            } catch (e) {}
        }

        async function removeFolderFromDB(name) {
            const db = await initDB();
            if (!db) return;
            try {
                const tx = db.transaction("folders", "readwrite");
                tx.objectStore("folders").delete(name);
            } catch (e) {}
        }

        async function clearFoldersInDB() {
            const db = await initDB();
            if (!db) return;
            try {
                const tx = db.transaction("folders", "readwrite");
                tx.objectStore("folders").clear();
            } catch (e) {}
        }

        async function getSavedFoldersFromDB() {
            const db = await initDB();
            if (!db) return [];
            return new Promise((resolve) => {
                try {
                    const tx = db.transaction("folders", "readonly");
                    const req = tx.objectStore("folders").getAll();
                    req.onsuccess = () => resolve(req.result || []);
                    req.onerror = () => resolve([]);
                } catch (e) {
                    resolve([]);
                }
            });
        }

        async function saveFavoriteToDB(favObj) {
            const db = await initDB();
            if (!db) return;
            try {
                const tx = db.transaction("favorites", "readwrite");
                tx.objectStore("favorites").put({
                    path: favObj.path,
                    file: favObj.file,
                    folder: favObj.folder
                });
            } catch (e) {}
        }

        async function removeFavoriteFromDB(path) {
            const db = await initDB();
            if (!db) return;
            try {
                const tx = db.transaction("favorites", "readwrite");
                tx.objectStore("favorites").delete(path);
            } catch (e) {}
        }

        async function clearFavoritesInDB() {
            const db = await initDB();
            if (!db) return;
            try {
                const tx = db.transaction("favorites", "readwrite");
                tx.objectStore("favorites").clear();
            } catch (e) {}
        }

        async function getSavedFavoritesFromDB() {
            const db = await initDB();
            if (!db) return [];
            return new Promise((resolve) => {
                try {
                    const tx = db.transaction("favorites", "readonly");
                    const req = tx.objectStore("favorites").getAll();
                    req.onsuccess = () => resolve(req.result || []);
                    req.onerror = () => resolve([]);
                } catch (e) {
                    resolve([]);
                }
            });
        }

        // --- Rekursiver Datei-Scanner ---
        async function scanFilesRecursively(dirHandle, currentPath) {
            let results = [];
            for await (const entry of dirHandle.values()) {
                if (entry.kind === "file") {
                    if (entry.name.match(/\.(jpg|jpeg|png|gif|webp|bmp|avif|svg)$/i)) {
                        const file = await entry.getFile();
                        results.push({
                            file: file,
                            folder: currentPath,
                            path: currentPath + "/" + file.name,
                            parentHandle: dirHandle
                        });
                    }
                } else if (entry.kind === "directory") {
                    const subResults = await scanFilesRecursively(entry, currentPath + "/" + entry.name);
                    results = results.concat(subResults);
                }
            }
            return results;
        }

        function rebuildMasterFileList() {
            masterImageFiles = [];
            selectedFolders.forEach(folder => {
                masterImageFiles = masterImageFiles.concat(folder.files);
            });
            updateFolderUI();
        }

        function updateFolderUI() {
            if (!folderListEl) return;
            folderListEl.innerHTML = "";
            if (selectedFolders.length === 0) {
                folderListEl.innerHTML = `<div class="bs-folder-empty">No folders selected yet.</div>`;
                if (startBtn) {
                    startBtn.disabled = true;
                    startBtn.textContent = "Start Slideshow (0 Images)";
                }
                if (clearFoldersBtn) clearFoldersBtn.style.display = "none";
            } else {
                selectedFolders.forEach((folder, index) => {
                    const item = document.createElement("div");
                    item.className = "bs-folder-item";
                    const nameSpan = document.createElement("span");
                    nameSpan.className = "bs-folder-name";
                    nameSpan.textContent = `📁 ${folder.name} (${folder.files.length})`;
                    nameSpan.title = `${folder.name} (${folder.files.length} Images)`;
                    const remBtn = document.createElement("button");
                    remBtn.type = "button";
                    remBtn.className = "bs-folder-remove-btn";
                    remBtn.textContent = "✕";
                    remBtn.title = "Remove folder from list";
                    remBtn.addEventListener("click", async () => {
                        const removed = selectedFolders.splice(index, 1)[0];
                        if (removed && !removed.isFallback) {
                            await removeFolderFromDB(removed.name);
                        }
                        rebuildMasterFileList();
                        await checkSavedFoldersState();
                    });
                    item.appendChild(nameSpan);
                    item.appendChild(remBtn);
                    folderListEl.appendChild(item);
                });
                const total = masterImageFiles.length;
                if (startBtn) {
                    startBtn.disabled = total === 0;
                    startBtn.textContent = `Start Slideshow (${total} Images)`;
                }
                if (clearFoldersBtn) clearFoldersBtn.style.display = "inline-flex";
            }
        }

        function updateFavoritesUI() {
            if (!favoritesBox || !favCountEl) return;
            if (favorites.length > 0) {
                favoritesBox.style.display = "flex";
                favCountEl.textContent = String(favorites.length);
            } else {
                favoritesBox.style.display = "none";
            }
        }

        async function checkSavedFoldersState() {
            const saved = await getSavedFoldersFromDB();
            if (!restoreBtn) return;
            if (saved.length === 0) {
                restoreBtn.style.display = "none";
                return;
            }
            let unmountedCount = 0;
            for (const item of saved) {
                const alreadyLoaded = selectedFolders.some(f => f.name === item.name);
                if (alreadyLoaded) continue;
                try {
                    if (item.handle && typeof item.handle.queryPermission === "function") {
                        const perm = await item.handle.queryPermission({ mode: "read" });
                        if (perm === "granted") {
                            const files = await scanFilesRecursively(item.handle, item.name);
                            selectedFolders.push({ name: item.name, handle: item.handle, files, isFallback: false });
                        } else {
                            unmountedCount++;
                        }
                    }
                } catch (e) {
                    unmountedCount++;
                }
            }
            rebuildMasterFileList();
            if (unmountedCount > 0) {
                restoreBtn.style.display = "inline-flex";
                restoreBtn.textContent = `🔄 Restore saved folders (${unmountedCount})`;
            } else {
                restoreBtn.style.display = "none";
            }
        }

        // --- Ordner hinzufügen (Native Directory Picker + Linux Mint webkitdirectory Fallback) ---
        async function addFolder() {
            if (typeof window.showDirectoryPicker === "function") {
                try {
                    const dirHandle = await window.showDirectoryPicker();
                    if (selectedFolders.some(f => f.name === dirHandle.name)) {
                        setStatusMessage(`Folder "${dirHandle.name}" is already in the list.`);
                        return;
                    }
                    setStatusMessage(`Scanning "${dirHandle.name}"...`, 0);
                    const files = await scanFilesRecursively(dirHandle, dirHandle.name);
                    if (files.length === 0) {
                        setStatusMessage(`No images found in folder "${dirHandle.name}".`);
                        return;
                    }
                    selectedFolders.push({
                        name: dirHandle.name,
                        handle: dirHandle,
                        files: files,
                        isFallback: false
                    });
                    await saveFolderToDB(dirHandle.name, dirHandle);
                    rebuildMasterFileList();
                    await checkSavedFoldersState();
                    setStatusMessage(`Folder "${dirHandle.name}" (${files.length} images) loaded.`);
                    return;
                } catch (err) {
                    if (err && err.name === "AbortError") {
                        return; // Nutzer hat Dialog abgebrochen
                    }
                    // Falls showDirectoryPicker z.B. unter file:// blockiert wird -> nahtloser Fallback auf webkitdirectory!
                }
            }
            if (folderInput) {
                folderInput.value = "";
                folderInput.click();
            }
        }

        function handleFolderInputFiles(fileList, isSingleFilesMode = false) {
            if (!fileList || fileList.length === 0) return;
            const groupedByRoot = new Map();

            for (let i = 0; i < fileList.length; i++) {
                const file = fileList[i];
                if (!file.name.match(/\.(jpg|jpeg|png|gif|webp|bmp|avif|svg)$/i) && !file.type.startsWith("image/")) {
                    continue;
                }
                const relPath = (file.webkitRelativePath || "").replace(/\\/g, "/");
                let rootFolder = isSingleFilesMode ? "Single Images" : "Selected Folder";
                let subFolder = rootFolder;
                let fullPath = rootFolder + "/" + file.name;

                if (relPath && relPath.includes("/")) {
                    const parts = relPath.split("/");
                    rootFolder = parts[0];
                    subFolder = parts.slice(0, -1).join("/");
                    fullPath = relPath;
                }

                if (!groupedByRoot.has(rootFolder)) {
                    groupedByRoot.set(rootFolder, []);
                }
                groupedByRoot.get(rootFolder).push({
                    file: file,
                    folder: subFolder,
                    path: fullPath,
                    parentHandle: null
                });
            }

            if (groupedByRoot.size === 0) {
                setStatusMessage("No supported image files found.");
                return;
            }

            let addedCount = 0;
            groupedByRoot.forEach((files, folderName) => {
                let targetName = folderName;
                const existingIdx = selectedFolders.findIndex(f => f.name === targetName);
                if (existingIdx !== -1 && isSingleFilesMode) {
                    // Bei Einzelbildern ergänzen
                    const existingPaths = new Set(selectedFolders[existingIdx].files.map(f => f.path));
                    files.forEach(f => {
                        if (!existingPaths.has(f.path)) {
                            selectedFolders[existingIdx].files.push(f);
                            addedCount++;
                        }
                    });
                } else if (existingIdx !== -1) {
                    selectedFolders[existingIdx].files = files;
                    addedCount += files.length;
                } else {
                    selectedFolders.push({
                        name: targetName,
                        handle: null,
                        files: files,
                        isFallback: true
                    });
                    addedCount += files.length;
                }
            });

            rebuildMasterFileList();
            setStatusMessage(`${addedCount} images loaded successfully.`);
        }

        async function restoreSavedFolders() {
            const saved = await getSavedFoldersFromDB();
            if (saved.length === 0) return;
            let loadedAny = false;
            for (const item of saved) {
                if (selectedFolders.some(f => f.name === item.name)) continue;
                try {
                    const perm = await item.handle.requestPermission({ mode: "read" });
                    if (perm === "granted") {
                        setStatusMessage(`Loading "${item.name}"...`, 0);
                        const files = await scanFilesRecursively(item.handle, item.name);
                        if (files.length > 0) {
                            selectedFolders.push({
                                name: item.name,
                                handle: item.handle,
                                files: files,
                                isFallback: false
                            });
                            loadedAny = true;
                        }
                    }
                } catch (e) {
                    console.warn("Konnte Ordner-Zugriff nicht wiederherstellen:", item.name, e);
                }
            }
            rebuildMasterFileList();
            await checkSavedFoldersState();
            setStatusMessage(loadedAny ? "Saved folders restored!" : "Access was not granted.");
        }

        async function clearAllFolders() {
            selectedFolders = [];
            await clearFoldersInDB();
            rebuildMasterFileList();
            await checkSavedFoldersState();
            setStatusMessage("Folder list cleared.");
        }

        // --- Shuffle & Warteschlange ---
        function shuffleArray(arr) {
            for (let i = arr.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [arr[i], arr[j]] = [arr[j], arr[i]];
            }
        }

        function prepareNewQueue() {
            const lastShown = playQueue.length > 0 && currentIndex >= 0 ? playQueue[currentIndex] : null;
            playQueue = [...masterImageFiles];
            shuffleArray(playQueue);
            if (playQueue.length > 1 && lastShown && playQueue[0].path === lastShown.path) {
                [playQueue[0], playQueue[1]] = [playQueue[1], playQueue[0]];
            }
            currentIndex = 0;
        }

        function updateProgressUI() {
            if (!progressBadge) return;
            if (playQueue.length === 0) {
                progressBadge.textContent = "0 / 0";
            } else {
                progressBadge.textContent = `${currentIndex + 1} / ${playQueue.length}`;
            }
        }

        function updateFavoriteButtonStatus() {
            if (!favBtn || playQueue.length === 0 || currentIndex < 0) return;
            const currentImg = playQueue[currentIndex];
            const isFav = favorites.some(f => f.path === currentImg.path);
            if (isFav) {
                favBtn.classList.add("bs-fav-active");
                favBtn.title = "Already saved as favorite – click to remove (Key F)";
            } else {
                favBtn.classList.remove("bs-fav-active");
                favBtn.title = "Mark as favorite (Key F)";
            }
        }

        function updateInfoDisplay(imgObj, imgEl) {
            if (!infoText || !imgObj || !imgEl) return;
            const res = `${imgEl.naturalWidth} x ${imgEl.naturalHeight} Px`;
            infoText.textContent = `📂 ${imgObj.folder} | 📄 ${imgObj.file.name} (${res})`;
            infoText.title = `${imgObj.path} (${res})`;
        }

        function applyImageLayout(imgElement, index, transitionType) {
            const useDynamic = dynamicCheckbox && dynamicCheckbox.checked;
            const canUseDynamic = useDynamic && transitionType !== "kenburns" && transitionType !== "puzzle";

            if (!canUseDynamic || index % 2 === 0) {
                imgElement.style.width = "100%";
                imgElement.style.height = "100%";
                imgElement.style.top = "0";
                imgElement.style.left = "0";
            } else {
                const scale = 85;
                imgElement.style.width = scale + "%";
                imgElement.style.height = scale + "%";
                const maxOffset = 100 - scale;
                const randomTop = Math.floor(Math.random() * (maxOffset + 1));
                const randomLeft = Math.floor(Math.random() * (maxOffset + 1));
                imgElement.style.top = randomTop + "%";
                imgElement.style.left = randomLeft + "%";
            }
        }

        // --- 5x5 Mosaik-Puzzle-Übergang (exakt auf die Widget-/Bühnengröße abgestimmt) ---
        function startPuzzleTransition(nextImgObj, objectUrl, oldSlides, oldPuzzlePieces) {
            const tempImg = new Image();
            tempImg.onload = () => {
                if (!isRunning) {
                    revokeTrackedObjectURL(objectUrl);
                    return;
                }
                updateInfoDisplay(nextImgObj, tempImg);

                const cw = stage.clientWidth || 280;
                const ch = stage.clientHeight || 300;
                const iw = tempImg.naturalWidth || cw;
                const ih = tempImg.naturalHeight || ch;
                const scale = Math.min(cw / iw, ch / ih);
                const rw = iw * scale;
                const rh = ih * scale;
                const offsetX = (cw - rw) / 2;
                const offsetY = (ch - rh) / 2;

                oldSlides.forEach(slide => {
                    slide.classList.remove("active");
                    slide.classList.add("bs-puzzle-exit");
                    setTimeout(() => {
                        if (slide.dataset.objUrl) revokeTrackedObjectURL(slide.dataset.objUrl);
                        if (slide.parentNode) slide.remove();
                    }, 1500);
                });
                oldPuzzlePieces.forEach(p => p.remove());

                const rows = 5;
                const cols = 5;
                const pieceW = rw / cols;
                const pieceH = rh / rows;
                const pieces = [];

                for (let r = 0; r < rows; r++) {
                    for (let c = 0; c < cols; c++) {
                        const piece = document.createElement("div");
                        piece.className = "bs-puzzle-piece";
                        piece.style.width = Math.ceil(pieceW) + "px";
                        piece.style.height = Math.ceil(pieceH) + "px";
                        piece.style.left = (offsetX + c * pieceW) + "px";
                        piece.style.top = (offsetY + r * pieceH) + "px";
                        piece.style.backgroundImage = `url("${objectUrl}")`;
                        piece.style.backgroundSize = `${rw}px ${rh}px`;
                        piece.style.backgroundPosition = `-${c * pieceW}px -${r * pieceH}px`;

                        const randomX = (Math.random() - 0.5) * cw * 1.3;
                        const randomY = (Math.random() - 0.5) * ch * 1.3;
                        const randomRot = (Math.random() - 0.5) * 160;
                        const randomScale = 0.25 + Math.random() * 1.25;
                        piece.style.transform = `translate(${randomX}px, ${randomY}px) rotate(${randomRot}deg) scale(${randomScale})`;

                        stage.appendChild(piece);
                        pieces.push(piece);
                    }
                }

                void stage.offsetWidth;
                pieces.forEach(p => {
                    const delay = Math.random() * 0.35;
                    p.style.transitionDelay = `${delay}s`;
                    p.style.transform = "translate(0, 0) rotate(0deg) scale(1)";
                    p.style.opacity = "1";
                });

                setTimeout(() => {
                    if (!isRunning) {
                        revokeTrackedObjectURL(objectUrl);
                        pieces.forEach(p => p.remove());
                        isTransitioning = false;
                        return;
                    }
                    const finalImg = document.createElement("img");
                    finalImg.src = objectUrl;
                    finalImg.dataset.objUrl = objectUrl;
                    finalImg.className = "bs-slide active";
                    finalImg.style.transition = "none";
                    applyImageLayout(finalImg, currentIndex, "puzzle");
                    stage.appendChild(finalImg);
                    void finalImg.offsetWidth;
                    finalImg.style.transition = "opacity 1.5s ease-in-out";
                    pieces.forEach(p => p.remove());
                    isTransitioning = false;
                }, 1600);
            };
            tempImg.onerror = () => {
                revokeTrackedObjectURL(objectUrl);
                isTransitioning = false;
            };
            tempImg.src = objectUrl;
        }

        function showSlide(direction = "next") {
            if (!isRunning || playQueue.length === 0 || isTransitioning) return;
            isTransitioning = true;

            if (direction === "next") {
                currentIndex++;
                if (currentIndex >= playQueue.length) {
                    prepareNewQueue();
                }
            } else if (direction === "prev") {
                currentIndex--;
                if (currentIndex < 0) {
                    currentIndex = playQueue.length - 1;
                }
            }

            updateProgressUI();
            updateFavoriteButtonStatus();

            const currentImageObj = playQueue[currentIndex];
            const objectUrl = createTrackedObjectURL(currentImageObj.file);

            let effect = effectSelect ? effectSelect.value : "fade";
            if (effect === "random") {
                const effects = ["fade", "kenburns", "slide", "zoomout", "puzzle"];
                effect = effects[Math.floor(Math.random() * effects.length)];
            }

            const oldSlides = Array.from(stage.querySelectorAll(".bs-slide"));
            const oldPuzzlePieces = Array.from(stage.querySelectorAll(".bs-puzzle-piece"));

            if (effect === "puzzle") {
                startPuzzleTransition(currentImageObj, objectUrl, oldSlides, oldPuzzlePieces);
                return;
            }

            const img = document.createElement("img");
            img.src = objectUrl;
            img.dataset.objUrl = objectUrl;
            img.className = "bs-slide";
            applyImageLayout(img, currentIndex, effect);

            img.onload = () => {
                updateInfoDisplay(currentImageObj, img);
            };

            if (effect === "kenburns") img.classList.add("bs-ken-burns");
            if (effect === "slide") img.classList.add("bs-slide-in");
            if (effect === "zoomout") img.classList.add("bs-zoom-out-enter");

            stage.appendChild(img);
            void img.offsetWidth;
            img.classList.add("active");

            oldPuzzlePieces.forEach(p => p.remove());
            oldSlides.forEach(oldSlide => {
                oldSlide.classList.remove("active");
                if (effect === "zoomout") {
                    oldSlide.classList.add("bs-zoom-out-exit");
                }
                setTimeout(() => {
                    if (oldSlide.dataset.objUrl) revokeTrackedObjectURL(oldSlide.dataset.objUrl);
                    if (oldSlide.parentNode) oldSlide.remove();
                }, 1550);
            });

            setTimeout(() => {
                isTransitioning = false;
            }, 450);
        }

        function resetTimer() {
            if (slideshowTimer) {
                clearInterval(slideshowTimer);
                slideshowTimer = null;
            }
            if (!isPaused && isRunning) {
                const sec = parseInt(intervalSelect ? intervalSelect.value : "10", 10) || 10;
                slideshowTimer = setInterval(() => {
                    showSlide("next");
                }, sec * 1000);
            }
        }

        function startSlideshow() {
            if (masterImageFiles.length === 0) return;
            isRunning = true;
            isPaused = false;
            isTransitioning = false;

            if (setupOverlay) setupOverlay.style.display = "none";
            if (infoContainer) infoContainer.style.display = "inline-flex";
            if (topRightControls) topRightControls.style.display = "inline-flex";
            if (prevBtn) prevBtn.style.display = "inline-flex";
            if (nextBtn) nextBtn.style.display = "inline-flex";
            if (statusBar) statusBar.style.display = "inline-flex";
            if (pauseBadge) pauseBadge.style.display = "none";

            stage.innerHTML = "";
            revokeAllObjectURLs();

            prepareNewQueue();
            currentIndex = -1; // showSlide("next") inkrementiert auf 0
            showSlide("next");
            resetTimer();
        }

        function showSetup() {
            isRunning = false;
            isPaused = false;
            isTransitioning = false;
            if (slideshowTimer) {
                clearInterval(slideshowTimer);
                slideshowTimer = null;
            }
            stage.innerHTML = "";
            revokeAllObjectURLs();

            if (setupOverlay) setupOverlay.style.display = "flex";
            if (infoContainer) infoContainer.style.display = "none";
            if (topRightControls) topRightControls.style.display = "none";
            if (prevBtn) prevBtn.style.display = "none";
            if (nextBtn) nextBtn.style.display = "none";
            if (statusBar) statusBar.style.display = "none";
            if (modalOverlay) modalOverlay.style.display = "none";

            updateFavoritesUI();
        }

        function togglePause(forcePause = null) {
            if (!isRunning) return;
            isPaused = typeof forcePause === "boolean" ? forcePause : !isPaused;
            if (pauseBadge) {
                pauseBadge.style.display = isPaused ? "inline-block" : "none";
            }
            if (isPaused) {
                if (slideshowTimer) {
                    clearInterval(slideshowTimer);
                    slideshowTimer = null;
                }
            } else {
                resetTimer();
            }
        }

        async function toggleFavorite() {
            if (!isRunning || playQueue.length === 0 || currentIndex < 0) return;
            const currentImg = playQueue[currentIndex];
            const existingIdx = favorites.findIndex(f => f.path === currentImg.path);
            if (existingIdx > -1) {
                favorites.splice(existingIdx, 1);
                await removeFavoriteFromDB(currentImg.path);
            } else {
                favorites.push(currentImg);
                await saveFavoriteToDB(currentImg);
            }
            updateFavoriteButtonStatus();
            updateFavoritesUI();
        }

        async function exportFavorites() {
            if (favorites.length === 0) return;
            if (typeof window.showDirectoryPicker !== "function") {
                setStatusMessage("Direct folder export is only supported in Chromium/Brave.");
                return;
            }
            try {
                const dirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
                if (favExportBtn) {
                    favExportBtn.disabled = true;
                    favExportBtn.textContent = "⏳ Copying...";
                }
                let count = 0;
                for (const fav of favorites) {
                    try {
                        const fileHandle = await dirHandle.getFileHandle(fav.file.name, { create: true });
                        const writable = await fileHandle.createWritable();
                        await writable.write(fav.file);
                        await writable.close();
                        count++;
                    } catch (e) {
                        console.error("Fehler beim Kopieren von", fav.file.name, e);
                    }
                }
                setStatusMessage(`✅ Copied ${count} of ${favorites.length} favorites!`);
            } catch (err) {
                if (!err || err.name !== "AbortError") {
                    setStatusMessage("Export could not be completed.");
                }
            } finally {
                if (favExportBtn) {
                    favExportBtn.disabled = false;
                    favExportBtn.textContent = "📂 Copy to Folder";
                }
            }
        }

        async function clearFavorites() {
            favorites = [];
            await clearFavoritesInDB();
            updateFavoritesUI();
            updateFavoriteButtonStatus();
            setStatusMessage("Favorites list cleared.");
        }

        async function rescanFolders() {
            if (!isRunning || selectedFolders.length === 0) return;
            if (rescanBtn) rescanBtn.textContent = "⏳";
            let newCount = 0;
            try {
                const existingPaths = new Set(masterImageFiles.map(m => m.path));
                for (const folder of selectedFolders) {
                    if (!folder.isFallback && folder.handle) {
                        const scanned = await scanFilesRecursively(folder.handle, folder.name);
                        folder.files = scanned;
                        for (const fObj of scanned) {
                            if (!existingPaths.has(fObj.path)) {
                                existingPaths.add(fObj.path);
                                masterImageFiles.push(fObj);
                                const insertPos = (currentIndex + 1) + Math.floor(Math.random() * (playQueue.length - currentIndex));
                                playQueue.splice(insertPos, 0, fObj);
                                newCount++;
                            }
                        }
                    }
                }
                updateFolderUI();
                updateProgressUI();
                if (rescanBtn) {
                    rescanBtn.textContent = newCount > 0 ? `+${newCount}` : "✓";
                    setTimeout(() => {
                        if (rescanBtn) rescanBtn.textContent = "🔄";
                    }, 1800);
                }
            } catch (e) {
                if (rescanBtn) rescanBtn.textContent = "❌";
                setTimeout(() => {
                    if (rescanBtn) rescanBtn.textContent = "🔄";
                }, 1800);
            }
        }

        function askDeleteCurrentImage() {
            if (!isRunning || playQueue.length === 0 || currentIndex < 0) return;
            const wasPausedBefore = isPaused;
            if (!isPaused) togglePause(true);

            const currentImg = playQueue[currentIndex];
            const canDeleteDisk = Boolean(currentImg.parentHandle && typeof currentImg.parentHandle.removeEntry === "function");

            if (modalTitle) {
                modalTitle.textContent = canDeleteDisk ? "Permanently delete image?" : "Remove image from slideshow?";
            }
            if (modalText) {
                modalText.textContent = canDeleteDisk
                    ? `Do you really want to permanently delete "${currentImg.file.name}" from your drive?`
                    : `Hide "${currentImg.file.name}" from the current slideshow list?`;
            }
            if (modalOverlay) modalOverlay.style.display = "flex";

            const closeDialog = (resumeIfNeeded) => {
                if (modalOverlay) modalOverlay.style.display = "none";
                if (resumeIfNeeded && !wasPausedBefore && isRunning) {
                    togglePause(false);
                }
            };

            if (modalCancelBtn) {
                modalCancelBtn.onclick = (e) => {
                    e.stopPropagation();
                    closeDialog(true);
                };
            }
            if (modalConfirmBtn) {
                modalConfirmBtn.onclick = async (e) => {
                    e.stopPropagation();
                    if (canDeleteDisk) {
                        try {
                            const perm = await currentImg.parentHandle.requestPermission({ mode: "readwrite" });
                            if (perm === "granted") {
                                await currentImg.parentHandle.removeEntry(currentImg.file.name);
                            }
                        } catch (err) {
                            console.warn("Konnte Datei nicht von Datenträger löschen:", err);
                        }
                    }
                    playQueue.splice(currentIndex, 1);
                    const masterIdx = masterImageFiles.findIndex(m => m.path === currentImg.path);
                    if (masterIdx > -1) masterImageFiles.splice(masterIdx, 1);
                    selectedFolders.forEach(folder => {
                        const fIdx = folder.files.findIndex(f => f.path === currentImg.path);
                        if (fIdx > -1) folder.files.splice(fIdx, 1);
                    });
                    const favIdx = favorites.findIndex(f => f.path === currentImg.path);
                    if (favIdx > -1) {
                        favorites.splice(favIdx, 1);
                        await removeFavoriteFromDB(currentImg.path);
                    }
                    updateFolderUI();
                    updateFavoritesUI();

                    if (modalOverlay) modalOverlay.style.display = "none";
                    if (playQueue.length === 0) {
                        showSetup();
                        return;
                    }
                    currentIndex--;
                    if (!wasPausedBefore) {
                        isPaused = false;
                        if (pauseBadge) pauseBadge.style.display = "none";
                    }
                    isTransitioning = false;
                    showSlide("next");
                    if (!isPaused) resetTimer();
                };
            }
        }

        function toggleExpand(forceState = null) {
            const nextState = typeof forceState === "boolean" ? forceState : !state.isExpanded;
            state.isExpanded = nextState;
            widget.classList.toggle("browser-slideshow-expanded", nextState);
            widget.draggable = !nextState;
            if (expandBtn) {
                expandBtn.innerHTML = nextState
                    ? "✕"
                    : `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>`;
                expandBtn.title = nextState ? "Close large view (Esc)" : "Toggle large view (Esc to shrink)";
            }
            if (nextState && viewport) {
                viewport.focus();
            }
        }

        function persistSettings() {
            state.interval = intervalSelect ? intervalSelect.value : "10";
            state.effect = effectSelect ? effectSelect.value : "fade";
            state.dynamicPlacement = Boolean(dynamicCheckbox && dynamicCheckbox.checked);
            try {
                localStorage.setItem("slideshow_interval", state.interval);
                localStorage.setItem("slideshow_effect", state.effect);
                localStorage.setItem("slideshow_dynamic", String(state.dynamicPlacement));
            } catch (e) {}
            markAsDirty();
            saveState();
        }

        function cleanup() {
            isRunning = false;
            if (slideshowTimer) {
                clearInterval(slideshowTimer);
                slideshowTimer = null;
            }
            revokeAllObjectURLs();
            document.removeEventListener("keydown", onKeyDown);
        }

        state.toggleExpand = toggleExpand;
        state.showSetup = showSetup;
        state.rescanFolders = rescanFolders;
        state.togglePause = togglePause;
        state.cleanup = cleanup;

        // --- Event-Listener verknüpfen ---
        if (addFolderBtn) addFolderBtn.addEventListener("click", () => addFolder());
        if (addFilesBtn && filesInput) {
            addFilesBtn.addEventListener("click", () => {
                filesInput.value = "";
                filesInput.click();
            });
        }
        if (folderInput) {
            folderInput.addEventListener("change", (e) => handleFolderInputFiles(e.target.files, false));
        }
        if (filesInput) {
            filesInput.addEventListener("change", (e) => handleFolderInputFiles(e.target.files, true));
        }
        if (restoreBtn) restoreBtn.addEventListener("click", () => restoreSavedFolders());
        if (clearFoldersBtn) clearFoldersBtn.addEventListener("click", () => clearAllFolders());
        if (startBtn) startBtn.addEventListener("click", () => startSlideshow());

        if (intervalSelect) {
            intervalSelect.addEventListener("change", () => {
                persistSettings();
                if (isRunning && !isPaused) resetTimer();
            });
        }
        if (effectSelect) {
            effectSelect.addEventListener("change", () => persistSettings());
        }
        if (dynamicCheckbox) {
            dynamicCheckbox.addEventListener("change", () => persistSettings());
        }

        if (favExportBtn) favExportBtn.addEventListener("click", () => exportFavorites());
        if (favClearBtn) favClearBtn.addEventListener("click", () => clearFavorites());

        if (stage) {
            stage.addEventListener("click", () => {
                if (isRunning) togglePause();
            });

            let touchStartX = 0;
            stage.addEventListener("touchstart", (e) => {
                touchStartX = e.changedTouches[0].screenX;
            }, { passive: true });
            stage.addEventListener("touchend", (e) => {
                if (!isRunning) return;
                const touchEndX = e.changedTouches[0].screenX;
                if (touchEndX < touchStartX - 45) {
                    isTransitioning = false;
                    showSlide("next");
                    resetTimer();
                } else if (touchEndX > touchStartX + 45) {
                    isTransitioning = false;
                    showSlide("prev");
                    resetTimer();
                }
            }, { passive: true });
        }

        if (infoContainer) {
            infoContainer.addEventListener("click", (e) => {
                e.stopPropagation();
                infoContainer.classList.toggle("bs-info-pinned");
            });
        }

        if (prevBtn) {
            prevBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                if (!isRunning) return;
                isTransitioning = false;
                showSlide("prev");
                resetTimer();
            });
        }
        if (nextBtn) {
            nextBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                if (!isRunning) return;
                isTransitioning = false;
                showSlide("next");
                resetTimer();
            });
        }
        if (rescanBtn) {
            rescanBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                rescanFolders();
            });
        }
        if (favBtn) {
            favBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                toggleFavorite();
            });
        }
        if (delBtn) {
            delBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                askDeleteCurrentImage();
            });
        }
        if (gearBtn) {
            gearBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                showSetup();
            });
        }

        if (viewport) {
            viewport.addEventListener("mouseenter", () => { isHovered = true; });
            viewport.addEventListener("mouseleave", () => { isHovered = false; });
        }

        // Tastatursteuerung (aktiv in Großansicht oder wenn Maus über dem Widget schwebt)
        function onKeyDown(e) {
            if (!widget.isConnected) {
                cleanup();
                return;
            }
            const tag = (document.activeElement && document.activeElement.tagName) || "";
            if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (document.activeElement && document.activeElement.isContentEditable)) {
                return;
            }
            if (e.key === "Escape" && state.isExpanded) {
                e.preventDefault();
                toggleExpand(false);
                return;
            }
            if (!isRunning || (!state.isExpanded && !isHovered && document.activeElement !== viewport)) {
                return;
            }
            if (modalOverlay && modalOverlay.style.display === "flex") {
                if (e.key === "Escape" && modalCancelBtn) modalCancelBtn.click();
                return;
            }
            if (e.code === "Space") {
                e.preventDefault();
                togglePause();
            } else if (e.code === "ArrowRight") {
                e.preventDefault();
                isTransitioning = false;
                showSlide("next");
                resetTimer();
            } else if (e.code === "ArrowLeft") {
                e.preventDefault();
                isTransitioning = false;
                showSlide("prev");
                resetTimer();
            } else if (e.key === "f" || e.key === "F") {
                e.preventDefault();
                toggleFavorite();
            } else if (e.key === "Delete") {
                e.preventDefault();
                askDeleteCurrentImage();
            } else if (e.key === "r" || e.key === "R") {
                e.preventDefault();
                rescanFolders();
            }
        }
        document.addEventListener("keydown", onKeyDown);

        // Initiales Laden von gespeicherten Ordnern und Favoriten aus der IndexedDB
        (async () => {
            favorites = await getSavedFavoritesFromDB();
            updateFavoritesUI();
            await checkSavedFoldersState();
        })();
    }

    // --- NEU: AUDIOPLAYER-WIDGET FUNKTIONALITÄT (Nach Ideenskizze mit IndexedDB für 100+ Tracks & ID3-Cover) ---
    function setupAudioPlayerWidget(widget, options = {}) {
        const container = widget.querySelector(".ap-widget-container");
        const tabsListEl = widget.querySelector(".ap-tabs-list");
        const addTabBtn = widget.querySelector(".ap-add-tab-btn");
        const coverBox = widget.querySelector(".ap-cover-box");
        const coverImg = widget.querySelector(".ap-cover-img");
        const coverPlaceholder = widget.querySelector(".ap-cover-placeholder");

        const nowPlayingEl = widget.querySelector(".ap-now-playing");
        const timeCurrentEl = widget.querySelector(".ap-time-current");
        const timeTotalEl = widget.querySelector(".ap-time-total");
        const seekSlider = widget.querySelector(".ap-seek-slider");

        const addFilesBtn = widget.querySelector(".ap-add-files-btn");
        const stopBtn = widget.querySelector("[data-ap-action=\"stop\"]");
        const pauseBtn = widget.querySelector("[data-ap-action=\"pause\"]");
        const prevBtn = widget.querySelector("[data-ap-action=\"prev\"]");
        const playBtn = widget.querySelector("[data-ap-action=\"play\"]");
        const nextBtn = widget.querySelector("[data-ap-action=\"next\"]");
        const shuffleBtn = widget.querySelector("[data-ap-action=\"shuffle\"]");

        const volBox = widget.querySelector(".ap-vol-box");
        const volIcon = widget.querySelector(".ap-vol-icon");
        const volTooltip = widget.querySelector(".ap-vol-tooltip");
        const formatExtEl = widget.querySelector(".ap-format-ext");
        const formatKbpsEl = widget.querySelector(".ap-format-kbps");

        const playlistListEl = widget.querySelector(".ap-playlist-list");

        const filesInput = widget.querySelector(".ap-files-input");
        const folderInput = widget.querySelector(".ap-folder-input");
        const coverInput = widget.querySelector(".ap-cover-input");
        const playlistImportInput = widget.querySelector(".ap-playlist-import-input");

        const saved = options.audioPlayerData || {};
        const playerId = saved.playerId || `ap-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;

        const defaultTabs = [
            { id: `aptab-${Date.now()}-1`, name: "Playlist 1", tracks: [] },
            { id: `aptab-${Date.now()}-2`, name: "Playlist 2", tracks: [] }
        ];

        const state = {
            playerId: playerId,
            tabs: (Array.isArray(saved.tabs) && saved.tabs.length > 0) ? saved.tabs : defaultTabs,
            activeTabId: saved.activeTabId || null,
            selectedTrackIndex: typeof saved.selectedTrackIndex === "number" ? saved.selectedTrackIndex : 0,
            volume: typeof saved.volume === "number" ? Math.max(0, Math.min(100, saved.volume)) : 80,
            isMuted: false,
            shuffle: Boolean(saved.shuffle),
            isPlaying: false,
            isPaused: false
        };

        if (!state.activeTabId || !state.tabs.some(t => t.id === state.activeTabId)) {
            state.activeTabId = state.tabs[0].id;
        }

        // In-Memory Map: trackId oder fileKey ("Dateiname::Größe") -> Blob/File
        const trackFileMap = new Map();
        // In-Memory Map: tabId -> DataURL für benutzerdefiniertes Tab-Cover
        const tabCoverMap = new Map();

        const audio = new Audio();
        audio.preload = "metadata";
        let activeAudioBlobUrl = null;
        let activeCoverBlobUrl = null;
        let isSeeking = false;
        let volTooltipTimeout = null;
        let dbPromise = null;

        function getTrackFileKey(fileName, size) {
            return `${(fileName || "").trim().toLowerCase()}::${size || 0}`;
        }

        function resolveTrackBlob(track) {
            if (!track) return null;
            if (track.id && trackFileMap.has(track.id)) {
                return trackFileMap.get(track.id);
            }
            const key = getTrackFileKey(track.fileName || track.name, track.size);
            if (trackFileMap.has(key)) {
                return trackFileMap.get(key);
            }
            const nameOnly = (track.fileName || track.name || "").trim().toLowerCase();
            if (nameOnly && trackFileMap.has(nameOnly)) {
                return trackFileMap.get(nameOnly);
            }
            return null;
        }

        // --- IndexedDB (ClavisAudioDB) für unbegrenzte Tracks ohne LocalStorage-Belastung ---
        function openAudioDB() {
            if (!window.indexedDB) return Promise.resolve(null);
            if (dbPromise) return dbPromise;
            dbPromise = new Promise((resolve) => {
                try {
                    const req = indexedDB.open("ClavisAudioDB", 1);
                    req.onupgradeneeded = (e) => {
                        const db = e.target.result;
                        if (!db.objectStoreNames.contains("tracks")) {
                            db.createObjectStore("tracks", { keyPath: "id" });
                        }
                        if (!db.objectStoreNames.contains("covers")) {
                            db.createObjectStore("covers", { keyPath: "tabId" });
                        }
                    };
                    req.onsuccess = (e) => resolve(e.target.result);
                    req.onerror = () => resolve(null);
                } catch (e) {
                    resolve(null);
                }
            });
            return dbPromise;
        }

        async function saveTrackFileToDB(trackId, tabId, file) {
            const db = await openAudioDB();
            if (!db || !file) return;
            let storableBlob = file;
            const fileName = file.name || "";
            const fileSize = file.size || 0;
            const fileType = file.type || "audio/mpeg";
            // Speichere als echten Blob aus ArrayBuffer, damit der Browser nach F5 oder Neustart
            // unter file:// niemals die Dateiberechtigung verliert!
            try {
                if (typeof file.arrayBuffer === "function") {
                    const ab = await file.arrayBuffer();
                    storableBlob = new Blob([ab], { type: fileType });
                }
            } catch (e) {
                storableBlob = file;
            }
            const fileKey = getTrackFileKey(fileName, fileSize);
            trackFileMap.set(trackId, storableBlob);
            trackFileMap.set(fileKey, storableBlob);
            if (fileName) {
                trackFileMap.set(fileName.trim().toLowerCase(), storableBlob);
            }

            return new Promise((resolve) => {
                try {
                    const tx = db.transaction("tracks", "readwrite");
                    tx.objectStore("tracks").put({
                        id: fileKey,
                        trackId: trackId,
                        playerId: state.playerId,
                        tabId: tabId,
                        fileName: fileName,
                        size: fileSize,
                        type: fileType,
                        file: storableBlob
                    });
                    tx.oncomplete = () => resolve(true);
                    tx.onerror = () => resolve(false);
                } catch (e) {
                    resolve(false);
                }
            });
        }

        async function deleteTrackFileFromDB(trackId) {
            // Wir behalten die Audio-Blobs im IndexedDB-Cache, damit gespeicherte .json-Playlisten
            // jederzeit wieder geladen und sofort abgespielt werden können!
            return Promise.resolve();
        }

        async function saveTabCoverToDB(tabId, dataUrl) {
            const db = await openAudioDB();
            if (!db) return;
            try {
                const tx = db.transaction("covers", "readwrite");
                if (dataUrl) {
                    tx.objectStore("covers").put({ tabId, playerId: state.playerId, dataUrl });
                } else {
                    tx.objectStore("covers").delete(tabId);
                }
            } catch (e) {}
        }

        async function loadPlayerFilesFromDB() {
            const db = await openAudioDB();
            if (!db) return;
            await new Promise((resolve) => {
                try {
                    const tx = db.transaction(["tracks", "covers"], "readonly");
                    const trackReq = tx.objectStore("tracks").getAll();
                    const coverReq = tx.objectStore("covers").getAll();
                    trackReq.onsuccess = () => {
                        const items = trackReq.result || [];
                        items.forEach(item => {
                            if (item && item.file) {
                                if (item.id) trackFileMap.set(item.id, item.file);
                                if (item.trackId) trackFileMap.set(item.trackId, item.file);
                                const fn = item.fileName || item.file.name || "";
                                const sz = item.size || item.file.size || 0;
                                if (fn) {
                                    trackFileMap.set(getTrackFileKey(fn, sz), item.file);
                                    trackFileMap.set(fn.trim().toLowerCase(), item.file);
                                }
                            }
                        });
                    };
                    coverReq.onsuccess = () => {
                        const items = coverReq.result || [];
                        items.forEach(item => {
                            if (item && item.tabId && item.dataUrl) {
                                tabCoverMap.set(item.tabId, item.dataUrl);
                            }
                        });
                    };
                    tx.oncomplete = () => resolve();
                    tx.onerror = () => resolve();
                } catch (e) {
                    resolve();
                }
            });
        }

        function getActiveTab() {
            return state.tabs.find(t => t.id === state.activeTabId) || state.tabs[0];
        }

        function formatSeconds(sec) {
            if (!Number.isFinite(sec) || sec < 0) return "00:00";
            const total = Math.floor(sec);
            const mins = Math.floor(total / 60);
            const secs = total % 60;
            return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
        }

        function detectFormatName(fileName, mimeType = "") {
            const extMatch = (fileName || "").match(/\.([a-z0-9]+)$/i);
            if (extMatch) {
                return extMatch[1].toUpperCase();
            }
            if (mimeType.includes("mpeg") || mimeType.includes("mp3")) return "MP3";
            if (mimeType.includes("wav")) return "WAV";
            if (mimeType.includes("flac")) return "FLAC";
            if (mimeType.includes("ogg")) return "OGG";
            if (mimeType.includes("mp4") || mimeType.includes("m4a")) return "M4A";
            return "AUDIO";
        }

        function cleanTrackTitle(fileName) {
            return (fileName || "Unknown Track").replace(/\.[a-z0-9]{2,5}$/i, "");
        }

        function calculateBitrateKbps(fileSize, durationSec, formatExt, id3TagBytes = 0) {
            if (!fileSize || !durationSec || durationSec <= 0) return "-- kb";
            const audioBytes = Math.max(1000, fileSize - (id3TagBytes || 0));
            const rawKbps = Math.round((audioBytes * 8) / (durationSec * 1000));
            if (formatExt === "MP3" || formatExt === "AAC" || formatExt === "OGG" || formatExt === "M4A") {
                const standardRates = [64, 96, 112, 128, 160, 192, 224, 256, 320];
                for (const std of standardRates) {
                    if (Math.abs(rawKbps - std) <= std * 0.06) {
                        return `${std}kb`;
                    }
                }
            }
            return `${rawKbps}kb`;
        }

        // --- Schneller ID3v2 / FLAC Cover- & Tag-Parser (liest nur den Datei-Anfang) ---
        async function extractAudioCoverAndTags(file) {
            const result = { coverBlob: null, id3Size: 0, title: null, artist: null };
            if (!file || typeof file.slice !== "function") return result;
            try {
                const maxSlice = Math.min(file.size, 1024 * 1024); // Max. erste 1 MB lesen
                const buf = await file.slice(0, maxSlice).arrayBuffer();
                const bytes = new Uint8Array(buf);
                if (bytes.length < 10) return result;

                // 1. Prüfe auf ID3v2 Header ("ID3")
                if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
                    const version = bytes[3]; // 3 = ID3v2.3, 4 = ID3v2.4
                    const tagSize = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
                    result.id3Size = tagSize + 10;
                    const limit = Math.min(bytes.length, result.id3Size);
                    let pos = 10;

                    while (pos + 10 <= limit) {
                        const f0 = bytes[pos], f1 = bytes[pos + 1], f2 = bytes[pos + 2], f3 = bytes[pos + 3];
                        if (f0 === 0 && f1 === 0 && f2 === 0 && f3 === 0) break;
                        const frameId = String.fromCharCode(f0, f1, f2, f3);
                        let frameSize = 0;
                        if (version === 4) {
                            frameSize = ((bytes[pos + 4] & 0x7f) << 21) | ((bytes[pos + 5] & 0x7f) << 14) | ((bytes[pos + 6] & 0x7f) << 7) | (bytes[pos + 7] & 0x7f);
                        } else {
                            frameSize = (bytes[pos + 4] << 24) | (bytes[pos + 5] << 16) | (bytes[pos + 6] << 8) | bytes[pos + 7];
                        }
                        if (frameSize <= 0 || pos + 10 + frameSize > limit) break;

                        const frameStart = pos + 10;
                        const frameEnd = frameStart + frameSize;

                        if (frameId === "APIC" && !result.coverBlob) {
                            const encoding = bytes[frameStart];
                            let p = frameStart + 1;
                            let mime = "";
                            while (p < frameEnd && bytes[p] !== 0) {
                                mime += String.fromCharCode(bytes[p]);
                                p++;
                            }
                            p++; // Null-Byte nach MIME
                            p++; // Picture Type (1 Byte)
                            // Beschreibung überspringen (Null-terminiert je nach Text-Encoding)
                            if (encoding === 1 || encoding === 2) {
                                while (p + 1 < frameEnd && !(bytes[p] === 0 && bytes[p + 1] === 0)) p += 2;
                                p += 2;
                            } else {
                                while (p < frameEnd && bytes[p] !== 0) p++;
                                p++;
                            }
                            // Sicherheitscheck: Falls JPEG (FF D8) oder PNG (89 50 4E 47) Signatur in der Nähe liegt
                            for (let scan = Math.max(frameStart + 4, p - 4); scan < Math.min(frameEnd - 4, p + 16); scan++) {
                                if ((bytes[scan] === 0xFF && bytes[scan + 1] === 0xD8) ||
                                    (bytes[scan] === 0x89 && bytes[scan + 1] === 0x50 && bytes[scan + 2] === 0x4E && bytes[scan + 3] === 0x47)) {
                                    p = scan;
                                    break;
                                }
                            }
                            if (p < frameEnd) {
                                const imgBytes = bytes.subarray(p, frameEnd);
                                const imgMime = mime.includes("png") ? "image/png" : "image/jpeg";
                                result.coverBlob = new Blob([imgBytes], { type: imgMime });
                            }
                        }
                        pos = frameEnd;
                    }
                }
            } catch (e) {}
            return result;
        }

        function revokeActiveCoverUrl() {
            if (activeCoverBlobUrl) {
                try { URL.revokeObjectURL(activeCoverBlobUrl); } catch (e) {}
                activeCoverBlobUrl = null;
            }
        }

        function revokeActiveAudioUrl() {
            if (activeAudioBlobUrl) {
                try { URL.revokeObjectURL(activeAudioBlobUrl); } catch (e) {}
                activeAudioBlobUrl = null;
            }
        }

        function setCoverDisplay(srcUrl) {
            if (!coverImg || !coverPlaceholder) return;
            if (srcUrl) {
                coverImg.src = srcUrl;
                coverImg.style.display = "block";
                coverPlaceholder.style.display = "none";
            } else {
                coverImg.removeAttribute("src");
                coverImg.style.display = "none";
                coverPlaceholder.style.display = "flex";
            }
        }

        function updateActiveTabDefaultCover() {
            revokeActiveCoverUrl();
            const activeTab = getActiveTab();
            const customCover = activeTab ? tabCoverMap.get(activeTab.id) : null;
            setCoverDisplay(customCover || null);
        }

        // --- Lautstärke-Steuerung ---
        function applyVolume(newVol, showPopup = false) {
            state.volume = Math.max(0, Math.min(100, Math.round(newVol)));
            audio.volume = state.isMuted ? 0 : (state.volume / 100);
            if (volIcon) {
                if (state.isMuted || state.volume === 0) volIcon.textContent = "🔇";
                else if (state.volume < 45) volIcon.textContent = "🔉";
                else volIcon.textContent = "🔊";
            }
            if (volTooltip) {
                volTooltip.textContent = state.isMuted ? "Muted" : `${state.volume}%`;
            }
            if (showPopup && volBox) {
                volBox.classList.add("show-vol-tooltip");
                clearTimeout(volTooltipTimeout);
                volTooltipTimeout = setTimeout(() => {
                    volBox.classList.remove("show-vol-tooltip");
                }, 1100);
            }
        }

        // --- UI-Rendering: Vertikale Playlist-Tabs & Nummerierte Track-Liste ---
        function renderTabs() {
            if (!tabsListEl) return;
            tabsListEl.innerHTML = "";
            state.tabs.forEach(tab => {
                const tabEl = document.createElement("div");
                tabEl.className = "ap-tab-item" + (tab.id === state.activeTabId ? " active" : "");
                tabEl.title = `${tab.name} (${tab.tracks.length} Tracks) – Double-click to rename`;

                const nameSpan = document.createElement("span");
                nameSpan.className = "ap-tab-name";
                nameSpan.textContent = tab.name;

                const countSpan = document.createElement("span");
                countSpan.className = "ap-tab-count";
                countSpan.textContent = tab.tracks.length > 0 ? `(${tab.tracks.length})` : "";

                tabEl.appendChild(nameSpan);
                tabEl.appendChild(countSpan);

                tabEl.addEventListener("click", () => {
                    if (state.activeTabId !== tab.id) {
                        state.activeTabId = tab.id;
                        state.selectedTrackIndex = 0;
                        renderTabs();
                        renderPlaylist();
                        if (!state.isPlaying && !state.isPaused) {
                            updateActiveTabDefaultCover();
                        }
                        markAsDirty();
                        saveState();
                    }
                });

                // Doppelklick zum Umbenennen des Playlist-Tabs (wie in der Skizze gewünscht)
                tabEl.addEventListener("dblclick", (e) => {
                    e.stopPropagation();
                    const input = document.createElement("input");
                    input.type = "text";
                    input.className = "ap-tab-rename-input";
                    input.value = tab.name;
                    tabEl.innerHTML = "";
                    tabEl.appendChild(input);
                    input.focus();
                    input.select();

                    const finishRename = () => {
                        const trimmed = input.value.trim();
                        if (trimmed) {
                            tab.name = trimmed;
                        }
                        renderTabs();
                        markAsDirty();
                        saveState();
                    };

                    input.addEventListener("blur", finishRename);
                    input.addEventListener("keydown", (ke) => {
                        if (ke.key === "Enter") {
                            ke.preventDefault();
                            input.blur();
                        } else if (ke.key === "Escape") {
                            input.value = tab.name;
                            input.blur();
                        }
                    });
                });

                tabsListEl.appendChild(tabEl);
            });
        }

        function renderPlaylist() {
            if (!playlistListEl) return;
            playlistListEl.innerHTML = "";
            const activeTab = getActiveTab();
            if (!activeTab || !Array.isArray(activeTab.tracks) || activeTab.tracks.length === 0) {
                playlistListEl.innerHTML = `<div class="ap-playlist-empty">No audio files in “${activeTab ? activeTab.name : "Playlist"}”.<br>Click <b>+</b> to load music from disk.</div>`;
                return;
            }

            if (state.selectedTrackIndex >= activeTab.tracks.length) {
                state.selectedTrackIndex = Math.max(0, activeTab.tracks.length - 1);
            }

            activeTab.tracks.forEach((track, idx) => {
                const isSelected = idx === state.selectedTrackIndex;
                const isCurrentlyPlayingTrack = (state.isPlaying || state.isPaused) && state.playingTabId === activeTab.id && state.playingTrackId === track.id;

                const row = document.createElement("div");
                row.className = "ap-track-item" + (isSelected ? " selected" : "") + (isCurrentlyPlayingTrack ? " playing" : "");
                row.title = `${idx + 1}. ${track.name} (${track.format || "AUDIO"})`;

                const numSpan = document.createElement("span");
                numSpan.className = "ap-track-num";
                numSpan.textContent = isCurrentlyPlayingTrack && state.isPlaying ? "▶" : `${idx + 1}`;

                const titleSpan = document.createElement("span");
                titleSpan.className = "ap-track-title";
                titleSpan.textContent = track.name;

                const durSpan = document.createElement("span");
                durSpan.className = "ap-track-duration";
                durSpan.textContent = track.duration ? formatSeconds(track.duration) : "";

                const remBtn = document.createElement("button");
                remBtn.type = "button";
                remBtn.className = "ap-track-remove-btn";
                remBtn.textContent = "✕";
                remBtn.title = "Remove track from playlist";
                remBtn.addEventListener("click", async (e) => {
                    e.stopPropagation();
                    const removed = activeTab.tracks.splice(idx, 1)[0];
                    if (removed) {
                        trackFileMap.delete(removed.id);
                        await deleteTrackFileFromDB(removed.id);
                        if (state.playingTrackId === removed.id) {
                            stopPlayback();
                        }
                    }
                    if (state.selectedTrackIndex >= activeTab.tracks.length) {
                        state.selectedTrackIndex = Math.max(0, activeTab.tracks.length - 1);
                    }
                    renderTabs();
                    renderPlaylist();
                    markAsDirty();
                    saveState();
                });

                row.appendChild(numSpan);
                row.appendChild(titleSpan);
                row.appendChild(durSpan);
                row.appendChild(remBtn);

                row.addEventListener("click", () => {
                    state.selectedTrackIndex = idx;
                    playTrackAt(activeTab, idx);
                });

                playlistListEl.appendChild(row);
            });
        }

        function updateTransportButtonsUI() {
            if (playBtn) playBtn.classList.toggle("active-state", state.isPlaying);
            if (pauseBtn) pauseBtn.classList.toggle("active-state", state.isPaused);
            if (shuffleBtn) {
                shuffleBtn.classList.toggle("active-state", state.shuffle);
                shuffleBtn.title = state.shuffle
                    ? "Shuffle is ON – Click to turn off"
                    : "Turn Shuffle on";
            }
            if (container) container.classList.toggle("is-playing", state.isPlaying);
        }

        // --- Wiedergabe-Steuerung ---
        async function playTrackAt(tab, index) {
            if (!tab || !tab.tracks || index < 0 || index >= tab.tracks.length) return;
            const track = tab.tracks[index];
            state.selectedTrackIndex = index;
            state.playingTabId = tab.id;
            state.playingTrackId = track.id;

            let file = resolveTrackBlob(track);
            if (!file) {
                await loadPlayerFilesFromDB();
                file = resolveTrackBlob(track);
            }
            if (!file) {
                if (nowPlayingEl) {
                    nowPlayingEl.textContent = `⚠️ Please re-add file “${track.name}” via +`;
                }
                renderPlaylist();
                return;
            }

            audio.pause();
            revokeActiveAudioUrl();
            revokeActiveCoverUrl();

            activeAudioBlobUrl = URL.createObjectURL(file);
            audio.src = activeAudioBlobUrl;
            audio.volume = state.isMuted ? 0 : (state.volume / 100);

            const fmt = track.format || detectFormatName(file.name, file.type);
            if (formatExtEl) formatExtEl.textContent = fmt;
            if (formatKbpsEl) formatKbpsEl.textContent = track.kbps || "...";
            if (nowPlayingEl) {
                nowPlayingEl.textContent = `${index + 1}. ${track.name}`;
                nowPlayingEl.title = track.name;
            }

            // Cover & ID3-Daten auslesen
            const meta = await extractAudioCoverAndTags(file);
            track._id3Size = meta.id3Size || 0;
            if (meta.coverBlob) {
                activeCoverBlobUrl = URL.createObjectURL(meta.coverBlob);
                setCoverDisplay(activeCoverBlobUrl);
            } else {
                const customTabCover = tabCoverMap.get(tab.id);
                setCoverDisplay(customTabCover || null);
            }

            try {
                await audio.play();
                state.isPlaying = true;
                state.isPaused = false;
            } catch (err) {
                console.warn("Audio-Wiedergabe konnte nicht gestartet werden:", err);
                state.isPlaying = false;
                state.isPaused = false;
            }

            updateTransportButtonsUI();
            renderPlaylist();
            markAsDirty();
            saveState();
        }

        function stopPlayback() {
            audio.pause();
            try { audio.currentTime = 0; } catch (e) {}
            revokeActiveAudioUrl();
            revokeActiveCoverUrl();
            state.isPlaying = false;
            state.isPaused = false;
            state.playingTrackId = null;
            if (seekSlider) seekSlider.value = "0";
            if (timeCurrentEl) timeCurrentEl.textContent = "00:00";
            if (timeTotalEl) timeTotalEl.textContent = "00:00";
            if (formatExtEl) formatExtEl.textContent = "---";
            if (formatKbpsEl) formatKbpsEl.textContent = "-- kb";
            if (nowPlayingEl) nowPlayingEl.textContent = "Stopped";
            updateActiveTabDefaultCover();
            updateTransportButtonsUI();
            renderPlaylist();
        }

        function togglePausePlayback() {
            if (state.isPlaying) {
                audio.pause();
                state.isPlaying = false;
                state.isPaused = true;
                if (nowPlayingEl && state.playingTrackId) {
                    nowPlayingEl.textContent = `⏸ Paused: ${nowPlayingEl.textContent.replace(/^⏸ Paused:\s*/, "")}`;
                }
                updateTransportButtonsUI();
                renderPlaylist();
            } else if (state.isPaused) {
                audio.play().then(() => {
                    state.isPlaying = true;
                    state.isPaused = false;
                    if (nowPlayingEl) {
                        nowPlayingEl.textContent = nowPlayingEl.textContent.replace(/^⏸ Paused:\s*/, "");
                    }
                    updateTransportButtonsUI();
                    renderPlaylist();
                }).catch(() => {});
            }
        }

        function playSelectedOrResume() {
            if (state.isPaused && state.playingTrackId) {
                togglePausePlayback();
                return;
            }
            const activeTab = getActiveTab();
            if (!activeTab || activeTab.tracks.length === 0) return;
            const idx = Math.max(0, Math.min(activeTab.tracks.length - 1, state.selectedTrackIndex));
            playTrackAt(activeTab, idx);
        }

        function playNextTrack() {
            const tab = state.tabs.find(t => t.id === state.playingTabId) || getActiveTab();
            if (!tab || tab.tracks.length === 0) return;
            let nextIdx = 0;
            const currentIdx = tab.tracks.findIndex(t => t.id === state.playingTrackId);
            const baseIdx = currentIdx !== -1 ? currentIdx : state.selectedTrackIndex;

            if (state.shuffle && tab.tracks.length > 1) {
                do {
                    nextIdx = Math.floor(Math.random() * tab.tracks.length);
                } while (nextIdx === baseIdx);
            } else {
                nextIdx = (baseIdx + 1) % tab.tracks.length;
            }
            playTrackAt(tab, nextIdx);
        }

        function playPrevTrack() {
            if (audio.currentTime > 3) {
                audio.currentTime = 0;
                return;
            }
            const tab = state.tabs.find(t => t.id === state.playingTabId) || getActiveTab();
            if (!tab || tab.tracks.length === 0) return;
            const currentIdx = tab.tracks.findIndex(t => t.id === state.playingTrackId);
            const baseIdx = currentIdx !== -1 ? currentIdx : state.selectedTrackIndex;
            const prevIdx = (baseIdx - 1 + tab.tracks.length) % tab.tracks.length;
            playTrackAt(tab, prevIdx);
        }

        // --- Audio-Events (Zeitanzeige, Bitrate & automatischer Track-Wechsel) ---
        audio.addEventListener("loadedmetadata", () => {
            const dur = audio.duration;
            if (Number.isFinite(dur) && dur > 0) {
                if (timeTotalEl) timeTotalEl.textContent = formatSeconds(dur);
                const tab = state.tabs.find(t => t.id === state.playingTabId) || getActiveTab();
                if (tab) {
                    const track = tab.tracks.find(t => t.id === state.playingTrackId);
                    const file = track ? resolveTrackBlob(track) : null;
                    if (track) {
                        track.duration = Math.round(dur);
                        if (file) {
                            const fmt = track.format || detectFormatName(file.name, file.type);
                            track.kbps = calculateBitrateKbps(file.size, dur, fmt, track._id3Size || 0);
                            if (formatKbpsEl) formatKbpsEl.textContent = track.kbps;
                        }
                        renderPlaylist();
                        markAsDirty();
                        saveState();
                    }
                }
            }
        });

        audio.addEventListener("timeupdate", () => {
            if (isSeeking) return;
            const cur = audio.currentTime || 0;
            const dur = audio.duration || 0;
            if (timeCurrentEl) timeCurrentEl.textContent = formatSeconds(cur);
            if (seekSlider && Number.isFinite(dur) && dur > 0) {
                seekSlider.value = String(Math.round((cur / dur) * 1000));
            }
        });

        audio.addEventListener("ended", () => {
            playNextTrack();
        });

        // --- Audiodateien vom Datenträger hinzufügen ---
        async function addAudioFilesToActiveTab(fileList) {
            if (!fileList || fileList.length === 0) return;
            const activeTab = getActiveTab();
            if (!activeTab) return;

            const audioRegex = /\.(mp3|wav|flac|ogg|m4a|aac|opus|wma|webm)$/i;
            const validFiles = Array.from(fileList).filter(f => audioRegex.test(f.name) || (f.type && f.type.startsWith("audio/")));
            if (validFiles.length === 0) return;

            // Sortiere alphabetisch/numerisch nach Dateiname
            validFiles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));

            if (nowPlayingEl) {
                nowPlayingEl.textContent = `⏳ Loading ${validFiles.length} track(s)...`;
            }

            for (const file of validFiles) {
                const format = detectFormatName(file.name, file.type);
                const cleanedName = cleanTrackTitle(file.name);
                // Prüfe, ob dieser Track bereits in der aktuellen Playlist steht (z. B. aus einer geladenen .json-Playlist)
                const existingTrack = activeTab.tracks.find(t =>
                    (t.fileName && t.fileName.toLowerCase() === file.name.toLowerCase()) ||
                    (t.name && t.name.toLowerCase() === cleanedName.toLowerCase())
                );
                if (existingTrack) {
                    existingTrack.fileName = file.name;
                    existingTrack.format = format;
                    existingTrack.size = file.size;
                    await saveTrackFileToDB(existingTrack.id, activeTab.id, file);
                } else {
                    const trackId = `aptrk-${Date.now()}-${Math.random().toString(36).substr(2, 7)}`;
                    const trackObj = {
                        id: trackId,
                        name: cleanedName,
                        fileName: file.name,
                        format: format,
                        size: file.size,
                        duration: 0,
                        kbps: ""
                    };
                    activeTab.tracks.push(trackObj);
                    await saveTrackFileToDB(trackId, activeTab.id, file);
                }
            }

            if (nowPlayingEl) {
                nowPlayingEl.textContent = `✅ Added ${validFiles.length} track(s) to “${activeTab.name}”`;
            }
            renderTabs();
            renderPlaylist();
            markAsDirty();
            saveState();
        }

        function addNewTab() {
            const nextNum = state.tabs.length + 1;
            const newTab = {
                id: `aptab-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
                name: `Playlist ${nextNum}`,
                tracks: []
            };
            state.tabs.push(newTab);
            state.activeTabId = newTab.id;
            state.selectedTrackIndex = 0;
            renderTabs();
            renderPlaylist();
            if (!state.isPlaying && !state.isPaused) {
                updateActiveTabDefaultCover();
            }
            markAsDirty();
            saveState();
        }

        async function clearActiveTab() {
            const activeTab = getActiveTab();
            if (!activeTab || activeTab.tracks.length === 0) return;
            if (!confirm(`Are you sure you want to remove all ${activeTab.tracks.length} tracks from “${activeTab.name}”?`)) return;
            for (const trk of activeTab.tracks) {
                if (state.playingTrackId === trk.id) stopPlayback();
                trackFileMap.delete(trk.id);
                await deleteTrackFileFromDB(trk.id);
            }
            activeTab.tracks = [];
            state.selectedTrackIndex = 0;
            renderTabs();
            renderPlaylist();
            markAsDirty();
            saveState();
        }

        async function deleteActiveTab() {
            if (state.tabs.length <= 1) {
                alert("At least one playlist tab must remain.");
                return;
            }
            const activeTab = getActiveTab();
            if (!activeTab) return;
            if (!confirm(`Really delete playlist tab “${activeTab.name}”?`)) return;
            for (const trk of activeTab.tracks) {
                if (state.playingTrackId === trk.id) stopPlayback();
                trackFileMap.delete(trk.id);
                await deleteTrackFileFromDB(trk.id);
            }
            tabCoverMap.delete(activeTab.id);
            await saveTabCoverToDB(activeTab.id, null);

            state.tabs = state.tabs.filter(t => t.id !== activeTab.id);
            state.activeTabId = state.tabs[0].id;
            state.selectedTrackIndex = 0;
            renderTabs();
            renderPlaylist();
            updateActiveTabDefaultCover();
            markAsDirty();
            saveState();
        }

        function toggleShuffle() {
            state.shuffle = !state.shuffle;
            updateTransportButtonsUI();
            markAsDirty();
            saveState();
        }

        function exportPlaylists() {
            const exportPayload = {
                version: 2,
                exportedAt: new Date().toISOString(),
                activeTabId: state.activeTabId,
                tabs: state.tabs.map(t => ({
                    id: t.id,
                    name: t.name,
                    tracks: t.tracks.map(trk => ({
                        id: trk.id,
                        name: trk.name,
                        fileName: trk.fileName,
                        format: trk.format,
                        size: trk.size,
                        duration: trk.duration,
                        kbps: trk.kbps
                    }))
                }))
            };
            const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `Clavis-Audio-Playlists-${new Date().toISOString().slice(0, 10)}.json`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }

        function importPlaylists() {
            if (playlistImportInput) {
                playlistImportInput.value = "";
                playlistImportInput.click();
            }
        }

        async function cleanup(deleteFromDB = false) {
            stopPlayback();
            if (deleteFromDB) {
                for (const tab of state.tabs) {
                    await saveTabCoverToDB(tab.id, null);
                    for (const trk of tab.tracks) {
                        await deleteTrackFileFromDB(trk.id);
                    }
                }
            }
        }

        function getSerializableState() {
            return {
                playerId: state.playerId,
                activeTabId: state.activeTabId,
                selectedTrackIndex: state.selectedTrackIndex,
                volume: state.volume,
                shuffle: state.shuffle,
                tabs: state.tabs.map(t => ({
                    id: t.id,
                    name: t.name,
                    tracks: t.tracks.map(trk => ({
                        id: trk.id,
                        name: trk.name,
                        fileName: trk.fileName,
                        format: trk.format,
                        size: trk.size,
                        duration: trk.duration,
                        kbps: trk.kbps
                    }))
                }))
            };
        }

        widget.audioPlayerState = {
            openFilesDialog: () => { if (filesInput) { filesInput.value = ""; filesInput.click(); } },
            openFolderDialog: () => { if (folderInput) { folderInput.value = ""; folderInput.click(); } },
            toggleShuffle,
            exportPlaylists,
            importPlaylists,
            clearActiveTab,
            deleteActiveTab,
            cleanup,
            getSerializableState
        };

        // --- Event-Listener verknüpfen ---
        if (addTabBtn) addTabBtn.addEventListener("click", () => addNewTab());
        if (addFilesBtn) {
            addFilesBtn.addEventListener("click", () => {
                if (filesInput) {
                    filesInput.value = "";
                    filesInput.click();
                }
            });
            addFilesBtn.addEventListener("contextmenu", (e) => {
                e.preventDefault();
                if (folderInput) {
                    folderInput.value = "";
                    folderInput.click();
                }
            });
        }
        if (filesInput) {
            filesInput.addEventListener("change", (e) => addAudioFilesToActiveTab(e.target.files));
        }
        if (folderInput) {
            folderInput.addEventListener("change", (e) => addAudioFilesToActiveTab(e.target.files));
        }

        if (coverBox && coverInput) {
            coverBox.addEventListener("click", () => {
                coverInput.value = "";
                coverInput.click();
            });
            coverBox.addEventListener("contextmenu", async (e) => {
                e.preventDefault();
                const activeTab = getActiveTab();
                if (!activeTab) return;
                tabCoverMap.delete(activeTab.id);
                await saveTabCoverToDB(activeTab.id, null);
                if (!activeCoverBlobUrl) {
                    setCoverDisplay(null);
                }
            });
            coverInput.addEventListener("change", (e) => {
                const file = e.target.files && e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = async (ev) => {
                    const dataUrl = ev.target.result;
                    const activeTab = getActiveTab();
                    if (activeTab && dataUrl) {
                        tabCoverMap.set(activeTab.id, dataUrl);
                        await saveTabCoverToDB(activeTab.id, dataUrl);
                        if (!activeCoverBlobUrl) {
                            setCoverDisplay(dataUrl);
                        }
                    }
                };
                reader.readAsDataURL(file);
            });
        }

        if (playlistImportInput) {
            playlistImportInput.addEventListener("change", (e) => {
                const file = e.target.files && e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = async (ev) => {
                    try {
                        const parsed = JSON.parse(ev.target.result);
                        if (parsed && Array.isArray(parsed.tabs) && parsed.tabs.length > 0) {
                            await loadPlayerFilesFromDB();

                            // Entferne leere Platzhalter-Tabs (z. B. leere "Playlist 1" / "Playlist 2"),
                            // damit aus 2 Tabs nach dem Laden nicht 4 Tabs werden!
                            state.tabs = state.tabs.filter(existing => existing.tracks && existing.tracks.length > 0);

                            let preferredActiveTabId = null;

                            parsed.tabs.forEach(impTab => {
                                const importedTracks = (impTab.tracks || []).map(trk => {
                                    let resolvedId = trk.id || `aptrk-${Date.now()}-${Math.random().toString(36).substr(2, 7)}`;
                                    if (!trackFileMap.has(resolvedId) && trk.fileName) {
                                        for (const [storedId, storedFile] of trackFileMap.entries()) {
                                            if (storedFile && storedFile.name === trk.fileName && (!trk.size || storedFile.size === trk.size)) {
                                                resolvedId = storedId;
                                                break;
                                            }
                                        }
                                    }
                                    return {
                                        id: resolvedId,
                                        name: trk.name || "Track",
                                        fileName: trk.fileName || "",
                                        format: trk.format || "MP3",
                                        size: trk.size || 0,
                                        duration: trk.duration || 0,
                                        kbps: trk.kbps || ""
                                    };
                                });

                                const tabName = impTab.name || "Imported Playlist";
                                // Falls ein Tab mit demselben Namen bereits existiert, aktualisiere ihn statt ihn zu verdoppeln
                                const existingTab = state.tabs.find(t => t.name === tabName || (impTab.id && t.id === impTab.id));
                                if (existingTab) {
                                    existingTab.name = tabName;
                                    existingTab.tracks = importedTracks;
                                    if (!preferredActiveTabId && importedTracks.length > 0) {
                                        preferredActiveTabId = existingTab.id;
                                    }
                                } else {
                                    const newTab = {
                                        id: impTab.id || `aptab-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
                                        name: tabName,
                                        tracks: importedTracks
                                    };
                                    state.tabs.push(newTab);
                                    if (!preferredActiveTabId && importedTracks.length > 0) {
                                        preferredActiveTabId = newTab.id;
                                    }
                                }
                            });

                            if (state.tabs.length === 0) {
                                state.tabs.push({ id: `aptab-${Date.now()}-1`, name: "Playlist 1", tracks: [] });
                            }

                            // Wähle bevorzugt den ersten Tab MIT Liedern (oder den gespeicherten activeTabId) aus,
                            // statt auf dem letzten leeren Tab zu landen!
                            if (preferredActiveTabId && state.tabs.some(t => t.id === preferredActiveTabId)) {
                                state.activeTabId = preferredActiveTabId;
                            } else if (parsed.activeTabId && state.tabs.some(t => t.id === parsed.activeTabId)) {
                                state.activeTabId = parsed.activeTabId;
                            } else {
                                state.activeTabId = state.tabs[0].id;
                            }
                            state.selectedTrackIndex = 0;

                            renderTabs();
                            renderPlaylist();
                            updateActiveTabDefaultCover();
                            markAsDirty();
                            saveState();
                        }
                    } catch (err) {
                        alert("The playlist file could not be read.");
                    }
                };
                reader.readAsText(file);
            });
        }

        if (stopBtn) stopBtn.addEventListener("click", () => stopPlayback());
        if (pauseBtn) pauseBtn.addEventListener("click", () => togglePausePlayback());
        if (playBtn) playBtn.addEventListener("click", () => playSelectedOrResume());
        if (nextBtn) nextBtn.addEventListener("click", () => playNextTrack());
        if (prevBtn) prevBtn.addEventListener("click", () => playPrevTrack());

        if (shuffleBtn) {
            shuffleBtn.addEventListener("click", () => toggleShuffle());
        }

        if (seekSlider) {
            seekSlider.addEventListener("input", () => {
                isSeeking = true;
                const dur = audio.duration || 0;
                if (Number.isFinite(dur) && dur > 0 && timeCurrentEl) {
                    const previewSec = (parseFloat(seekSlider.value) / 1000) * dur;
                    timeCurrentEl.textContent = formatSeconds(previewSec);
                }
            });
            seekSlider.addEventListener("change", () => {
                const dur = audio.duration || 0;
                if (Number.isFinite(dur) && dur > 0) {
                    audio.currentTime = (parseFloat(seekSlider.value) / 1000) * dur;
                }
                isSeeking = false;
            });
        }

        if (volBox) {
            volBox.addEventListener("wheel", (e) => {
                e.preventDefault();
                e.stopPropagation();
                state.isMuted = false;
                const delta = e.deltaY < 0 ? 5 : -5;
                applyVolume(state.volume + delta, true);
                markAsDirty();
                saveState();
            }, { passive: false });

            volBox.addEventListener("click", () => {
                state.isMuted = !state.isMuted;
                applyVolume(state.volume, true);
            });
        }

        // Initialisierung
        applyVolume(state.volume, false);
        updateTransportButtonsUI();
        renderTabs();
        renderPlaylist();

        (async () => {
            await loadPlayerFilesFromDB();
            updateActiveTabDefaultCover();
            renderPlaylist();
        })();
    }

    // --- NEU: FRAG DEN WÜRFEL-WIDGET FUNKTIONALITÄT (M1: Ja/Nein Weiß/Schwarz | M2: Zahlen 1-6 in Regenbogenfarben) ---
    function setupDiceWidget(widget, options = {}) {
        const stageBox = widget.querySelector('.dice-stage-box');
        const cube = widget.querySelector('.dice-cube');
        const m1Btn = widget.querySelector('.dice-m1-btn');
        const m2Btn = widget.querySelector('.dice-m2-btn');
        const rollBtn = widget.querySelector('.dice-roll-btn');
        const m1Line = widget.querySelector('.dice-m1-line');
        const m2Line = widget.querySelector('.dice-m2-line');
        const m1ResultBadge = widget.querySelector('.dice-m1-result-badge');
        const legendItems = widget.querySelectorAll('.dice-legend-item');

        const saved = options.diceData || {};
        const state = {
            mode: saved.mode === 'm2' ? 'm2' : 'm1',
            lastValue: (typeof saved.lastValue === 'number' && saved.lastValue >= 1 && saved.lastValue <= 6) ? saved.lastValue : 1,
            hasRolled: Boolean(saved.hasRolled),
            isRolling: false,
            spinCountX: 0,
            spinCountY: 0,
            roll: null,
            setMode: null
        };
        widget.diceState = state;

        // Basis-Winkel für jede Würfelseite (1 bis 6), leicht schräg geneigt für plastische 3D-Sichtbarkeit
        const faceTargetAngles = {
            1: { x: -16, y: -18 },
            2: { x: -16, y: 72 },
            3: { x: 74,  y: 0 },
            4: { x: -106, y: 0 },
            5: { x: -16, y: -108 },
            6: { x: -16, y: 162 }
        };

        function updateCubeFacesText() {
            if (!cube) return;
            cube.dataset.diceMode = state.mode;
            for (let i = 1; i <= 6; i++) {
                const faceLabel = cube.querySelector(`.dice-face-${i} .dice-face-label`);
                if (!faceLabel) continue;
                if (state.mode === 'm1') {
                    // Ungerade Seiten (1, 3, 5) = JA (Weiß), Gerade Seiten (2, 4, 6) = NEIN (Schwarz)
                    faceLabel.textContent = (i % 2 === 1) ? 'YES' : 'NO';
                } else {
                    // M2-Modus: Zahlen 1 bis 6 auf Regenbogen-Hintergrund
                    faceLabel.textContent = String(i);
                }
            }
        }

        function applyCubeRotation(faceVal, animate = true) {
            if (!cube) return;
            const target = faceTargetAngles[faceVal] || faceTargetAngles[1];
            if (!animate) {
                cube.style.transition = 'none';
            } else {
                cube.style.transition = 'transform 1.15s cubic-bezier(0.18, 0.88, 0.28, 1.04)';
            }
            const totalX = (state.spinCountX * 360) + target.x;
            const totalY = (state.spinCountY * 360) + target.y;
            cube.style.transform = `rotateX(${totalX}deg) rotateY(${totalY}deg)`;
            if (!animate) {
                void cube.offsetWidth;
                cube.style.transition = 'transform 1.15s cubic-bezier(0.18, 0.88, 0.28, 1.04)';
            }
        }

        function updateUI() {
            if (m1Btn) m1Btn.classList.toggle('active', state.mode === 'm1');
            if (m2Btn) m2Btn.classList.toggle('active', state.mode === 'm2');
            if (m1Line) m1Line.classList.toggle('active-mode-heading', state.mode === 'm1');
            if (m2Line) m2Line.classList.toggle('active-mode-heading', state.mode === 'm2');

            updateCubeFacesText();

            // Ergebnis-Markierung aktualisieren
            legendItems.forEach(item => {
                const val = parseInt(item.dataset.diceVal, 10);
                item.classList.toggle('active-result', state.hasRolled && state.mode === 'm2' && val === state.lastValue);
            });

            if (m1ResultBadge) {
                if (state.hasRolled && state.mode === 'm1') {
                    const isYes = (state.lastValue % 2 === 1);
                    m1ResultBadge.style.display = 'inline-block';
                    m1ResultBadge.textContent = isYes ? 'Result: YES' : 'Result: NO';
                    m1ResultBadge.className = `dice-m1-result-badge ${isYes ? 'is-yes' : 'is-no'}`;
                } else {
                    m1ResultBadge.style.display = 'none';
                }
            }
        }

        function setMode(newMode) {
            if (newMode !== 'm1' && newMode !== 'm2') return;
            if (state.mode === newMode) return;
            state.mode = newMode;
            updateUI();
            markAsDirty();
            saveState();
        }

        let flashTimeoutId = null;
        let rollFinishTimeoutId = null;

        function rollDice() {
            if (state.isRolling) return;
            state.isRolling = true;

            // Start-Button kurz blau aufleuchten lassen (vorher Orange)
            if (rollBtn) {
                rollBtn.classList.add('rolling-flash');
                clearTimeout(flashTimeoutId);
                flashTimeoutId = setTimeout(() => {
                    rollBtn.classList.remove('rolling-flash');
                }, 520);
            }

            // Zufallswert 1 bis 6 bestimmen (im M1-Modus entsprechen 1,3,5 = JA und 2,4,6 = NEIN -> exakt 50/50 Chance)
            const randomFace = Math.floor(Math.random() * 6) + 1;
            state.lastValue = randomFace;
            state.hasRolled = true;

            // Zusätzliche volle 360°-Umdrehungen für einen lebendigen 3D-Wurf
            state.spinCountX += 2 + Math.floor(Math.random() * 2);
            state.spinCountY += 2 + Math.floor(Math.random() * 2);

            applyCubeRotation(randomFace, true);

            clearTimeout(rollFinishTimeoutId);
            rollFinishTimeoutId = setTimeout(() => {
                state.isRolling = false;
                updateUI();
                markAsDirty();
                saveState();
            }, 1150);
        }

        state.roll = rollDice;
        state.setMode = setMode;

        if (m1Btn) m1Btn.addEventListener('click', () => setMode('m1'));
        if (m2Btn) m2Btn.addEventListener('click', () => setMode('m2'));
        if (rollBtn) rollBtn.addEventListener('click', () => rollDice());
        if (stageBox) stageBox.addEventListener('click', () => rollDice());

        // Initialen Zustand darstellen
        updateUI();
        applyCubeRotation(state.lastValue, false);
    }

    // --- NEU: BOOKMARK-FINDER-WIDGET-FUNKTIONALITÄT ---
    function collectAllBookmarksAcrossTabs() {
        const allBookmarks = [];
        const tabsWithBookmarks = new Set();
        const allTabs = document.querySelectorAll('#tabs .tab');

        allTabs.forEach(tabEl => {
            const tabId = tabEl.dataset.tabId;
            if (!tabId) return;
            const tabName = (tabEl.querySelector('.tab-name')?.textContent || 'Tab').trim();
            const tabColor = tabEl.style.backgroundColor || '';
            const tabContent = document.getElementById(tabId);
            if (!tabContent) return;

            tabContent.querySelectorAll('.widget').forEach(bmWidget => {
                const bmElements = bmWidget.querySelectorAll('.bookmark');
                if (!bmElements || bmElements.length === 0) return;
                const widgetName = (bmWidget.querySelector('.widget-name')?.textContent || 'Bookmarks').trim();

                bmElements.forEach(bmEl => {
                    const linkEl = bmEl.querySelector('.bookmark-link');
                    if (!linkEl) return;
                    const name = (linkEl.textContent || '').trim();
                    const url = linkEl.getAttribute('href') || linkEl.href || '';
                    const faviconEl = bmEl.querySelector('.favicon');
                    const faviconSrc = faviconEl ? (faviconEl.getAttribute('src') || '') : '';

                    tabsWithBookmarks.add(tabId);
                    allBookmarks.push({
                        bmEl,
                        name,
                        url,
                        faviconSrc,
                        widgetEl: bmWidget,
                        widgetName,
                        tabEl,
                        tabId,
                        tabName,
                        tabColor
                    });
                });
            });
        });

        return {
            bookmarks: allBookmarks,
            totalBookmarks: allBookmarks.length,
            tabsCount: tabsWithBookmarks.size > 0 ? tabsWithBookmarks.size : allTabs.length
        };
    }

    function escapeHtmlForFinder(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function highlightMatchForFinder(text, query) {
        if (!query) return escapeHtmlForFinder(text);
        const lowerText = text.toLowerCase();
        const lowerQuery = query.toLowerCase();
        const idx = lowerText.indexOf(lowerQuery);
        if (idx === -1) return escapeHtmlForFinder(text);
        const before = text.slice(0, idx);
        const match = text.slice(idx, idx + query.length);
        const after = text.slice(idx + query.length);
        return `${escapeHtmlForFinder(before)}<mark class="bf-highlight">${escapeHtmlForFinder(match)}</mark>${escapeHtmlForFinder(after)}`;
    }

    function refreshAllBookmarkFinderWidgets() {
        document.querySelectorAll('.widget[data-widget-type="bookmark-finder"]').forEach(w => {
            if (w.bookmarkFinderState && typeof w.bookmarkFinderState.refresh === 'function') {
                w.bookmarkFinderState.refresh();
            }
        });
    }

    function setupBookmarkFinderWidget(widget, options = {}) {
        const inputEl = widget.querySelector('.bookmark-finder-input');
        const clearBtn = widget.querySelector('.bookmark-finder-clear-btn');
        const statusBar = widget.querySelector('.bookmark-finder-status-bar');
        const resultsContent = widget.querySelector('.bookmark-finder-results-content');

        const state = {
            showAll: false,
            lastMatches: []
        };
        widget.bookmarkFinderState = state;

        function jumpToBookmark(bmItem) {
            if (!bmItem || !bmItem.tabEl) return;
            switchTab(bmItem.tabEl);
            if (bmItem.bmEl) {
                setTimeout(() => {
                    bmItem.bmEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    bmItem.bmEl.classList.remove('bookmark-finder-target-pulse');
                    // Force reflow
                    void bmItem.bmEl.offsetWidth;
                    bmItem.bmEl.classList.add('bookmark-finder-target-pulse');
                    setTimeout(() => {
                        bmItem.bmEl.classList.remove('bookmark-finder-target-pulse');
                    }, 3050);
                }, 60);
            }
        }

        function renderResults() {
            const rawQuery = inputEl ? inputEl.value : '';
            const query = rawQuery.trim();
            const { bookmarks, totalBookmarks, tabsCount } = collectAllBookmarksAcrossTabs();

            if (clearBtn) {
                clearBtn.style.display = (rawQuery.length > 0 || state.showAll) ? 'flex' : 'none';
            }

            // Zustand 1: Suchfeld ist leer und "Alle anzeigen" ist nicht aktiv
            if (!query && !state.showAll) {
                state.lastMatches = [];
                if (statusBar) statusBar.style.display = 'none';
                const tabWord = tabsCount === 1 ? 'Tab' : 'Tabs';
                resultsContent.innerHTML = `
                    <div class="bookmark-finder-empty-hint">
                        <div class="bookmark-finder-empty-icon" aria-hidden="true">🔎</div>
                        <div class="bookmark-finder-empty-text">
                            Type to search <strong>${totalBookmarks} bookmarks</strong> (across <strong>${tabsCount} ${tabWord}</strong>)…
                        </div>
                    </div>
                `;
                return;
            }

            // Zustand 2: Suche aktiv oder "Alle Lesezeichen anzeigen (A–Z)"
            const lowerQ = query.toLowerCase();
            let matches = [];

            if (!query && state.showAll) {
                matches = [...bookmarks].sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
            } else {
                matches = bookmarks.filter(bm => {
                    return bm.name.toLowerCase().includes(lowerQ) ||
                           bm.url.toLowerCase().includes(lowerQ) ||
                           bm.widgetName.toLowerCase().includes(lowerQ) ||
                           bm.tabName.toLowerCase().includes(lowerQ);
                });

                // Sortierung: 1. Name beginnt mit Suchbegriff (z. B. "tw" -> Twitch, Twitter)
                // 2. Wort im Namen beginnt mit Suchbegriff
                // 3. Name enthält Suchbegriff
                // 4. URL/Tab/Widget enthält Suchbegriff
                matches.sort((a, b) => {
                    const aLower = a.name.toLowerCase();
                    const bLower = b.name.toLowerCase();
                    const aStarts = aLower.startsWith(lowerQ) ? 0 : (aLower.includes(' ' + lowerQ) || aLower.includes('-' + lowerQ) ? 1 : (aLower.includes(lowerQ) ? 2 : 3));
                    const bStarts = bLower.startsWith(lowerQ) ? 0 : (bLower.includes(' ' + lowerQ) || bLower.includes('-' + lowerQ) ? 1 : (bLower.includes(lowerQ) ? 2 : 3));
                    if (aStarts !== bStarts) return aStarts - bStarts;
                    return a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
                });
            }

            state.lastMatches = matches;

            if (statusBar) {
                statusBar.style.display = 'flex';
                if (!query && state.showAll) {
                    statusBar.innerHTML = `<span>All Bookmarks (A–Z): <strong>${matches.length}</strong></span>`;
                } else {
                    const trefferText = matches.length === 1 ? '1 match' : `${matches.length} matches`;
                    statusBar.innerHTML = `<span><strong>${trefferText}</strong> for “${escapeHtmlForFinder(query)}”</span>`;
                }
            }

            if (matches.length === 0) {
                resultsContent.innerHTML = `
                    <div class="bookmark-finder-no-results">
                        No matching bookmarks found for <strong>“${escapeHtmlForFinder(query)}”</strong>.
                    </div>
                `;
                return;
            }

            const listEl = document.createElement('ul');
            listEl.className = 'bookmark-finder-list';

            matches.forEach(bm => {
                const li = document.createElement('li');
                li.className = 'bookmark-finder-item';

                const dotColor = bm.tabColor || '#4da3ff';
                const highlightedName = highlightMatchForFinder(bm.name, query);
                const safeUrl = escapeHtmlForFinder(bm.url);
                const safeTabWidget = `${escapeHtmlForFinder(bm.tabName)} ▸ ${escapeHtmlForFinder(bm.widgetName)}`;

                li.innerHTML = `
                    <a class="bookmark-finder-link" href="${safeUrl}" target="_blank" rel="noopener noreferrer" title="${safeUrl}">
                        ${bm.faviconSrc ? `<img src="${escapeHtmlForFinder(bm.faviconSrc)}" alt="" class="bookmark-finder-favicon" onerror="this.style.display='none'">` : ''}
                        <span class="bookmark-finder-bm-name">${highlightedName}</span>
                    </a>
                    <button type="button" class="bookmark-finder-origin-badge" title="Jump to bookmark (Tab: ${escapeHtmlForFinder(bm.tabName)} ▸ Widget: ${escapeHtmlForFinder(bm.widgetName)})">
                        <span class="bookmark-finder-tab-dot" style="background-color: ${escapeHtmlForFinder(dotColor)};"></span>
                        <span class="bookmark-finder-origin-text">${safeTabWidget}</span>
                    </button>
                `;

                const badgeBtn = li.querySelector('.bookmark-finder-origin-badge');
                if (badgeBtn) {
                    badgeBtn.addEventListener('click', (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        jumpToBookmark(bm);
                    });
                }

                listEl.appendChild(li);
            });

            resultsContent.innerHTML = '';
            resultsContent.appendChild(listEl);
        }

        if (inputEl) {
            inputEl.addEventListener('input', () => {
                if (inputEl.value.trim().length > 0) {
                    state.showAll = false;
                }
                renderResults();
            });
            inputEl.addEventListener('focus', () => {
                renderResults();
            });
            inputEl.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') {
                    inputEl.value = '';
                    state.showAll = false;
                    renderResults();
                } else if (e.key === 'Enter' && state.lastMatches.length > 0) {
                    e.preventDefault();
                    const firstUrl = state.lastMatches[0].url;
                    if (firstUrl) {
                        window.open(firstUrl, '_blank', 'noopener,noreferrer');
                    }
                }
            });
            // Verhindert, dass das Ziehen im Textfeld das gesamte Widget per Drag&Drop verschiebt
            inputEl.addEventListener('mousedown', (e) => e.stopPropagation());
        }

        if (clearBtn) {
            clearBtn.addEventListener('click', () => {
                if (inputEl) {
                    inputEl.value = '';
                    inputEl.focus();
                }
                state.showAll = false;
                renderResults();
            });
        }

        state.refresh = renderResults;
        state.clear = () => {
            if (inputEl) inputEl.value = '';
            state.showAll = false;
            renderResults();
        };
        state.toggleShowAll = () => {
            if (inputEl) inputEl.value = '';
            state.showAll = !state.showAll;
            renderResults();
        };

        // Initiales Rendern (plus verzögertes Update, falls beim Start noch weitere Tabs geladen werden)
        renderResults();
        setTimeout(renderResults, 50);
    }

    // --- NEU: TIMER / STOPPUHR-WIDGET MIT ALARMTON2.MP3 & WEGKLICKBARER BENACHRICHTIGUNG ---

    function ensureTimerAlarmModalContainer() {
        let container = document.getElementById('ts-alarm-banner-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'ts-alarm-banner-container';
            document.body.appendChild(container);
        }
        return container;
    }

    function updateTitleBlinkState() {
        const container = document.getElementById('ts-alarm-banner-container');
        const hasActiveBanners = container && container.children.length > 0;
        if (hasActiveBanners && !activeTitleBlinkInterval) {
            let toggle = false;
            activeTitleBlinkInterval = setInterval(() => {
                toggle = !toggle;
                document.title = toggle ? '🔔 [ALARM] Timer finished!' : originalDocumentTitle;
            }, 900);
        } else if (!hasActiveBanners && activeTitleBlinkInterval) {
            clearInterval(activeTitleBlinkInterval);
            activeTitleBlinkInterval = null;
            document.title = originalDocumentTitle;
        }
    }

    function formatTimerDuration(ms, includeTenths = false) {
        const safeMs = Math.max(0, Math.floor(ms));
        const totalSeconds = Math.floor(safeMs / 1000);
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;
        const tenths = Math.floor((safeMs % 1000) / 100);

        const hh = String(hours).padStart(2, '0');
        const mm = String(minutes).padStart(2, '0');
        const ss = String(seconds).padStart(2, '0');
        return includeTenths ? `${hh}:${mm}:${ss}.${tenths}` : `${hh}:${mm}:${ss}`;
    }

    function showPersistentTimerAlarmNotification(widget, item, onDismissCallback, onPlaySoundCallback) {
        const nowStr = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true });
        const durationStr = formatTimerDuration(item.initialMs, false);
        const notifTag = `clavis-timer-${item.id}`;
        let dismissed = false;

        // 2. Unübersehbare, dauerhaft sichtbare Benachrichtigungs-Box im Clavis Explorer (muss aktiv weggeklickt werden)
        const container = ensureTimerAlarmModalContainer();
        // Falls für denselben Timer schon ein Banner existiert, vorher entfernen
        const existing = container.querySelector(`[data-alarm-item-id="${item.id}"]`);
        if (existing) existing.remove();

        const banner = document.createElement('div');
        banner.className = 'ts-alarm-banner';
        banner.dataset.alarmItemId = item.id;

        banner.innerHTML = `
            <div class="ts-alarm-banner-icon">⏰</div>
            <div class="ts-alarm-banner-body">
                <div class="ts-alarm-banner-title">Timer finished: <strong>${escapeHtmlForFinder(item.name)}</strong></div>
                <div class="ts-alarm-banner-meta">Set for: ${durationStr} • Finished at <strong>${nowStr}</strong></div>
            </div>
            <div class="ts-alarm-banner-actions">
                <button type="button" class="ts-alarm-banner-sound-btn" title="Play alarm sound" hidden>🔊 Sound</button>
                <button type="button" class="ts-alarm-banner-jump-btn" title="Switch to Timer widget">Go to Timer</button>
                <button type="button" class="ts-alarm-banner-dismiss-btn" title="Stop alarm sound and close notification">✓ OK / Dismiss</button>
            </div>
        `;

        const soundBtn = banner.querySelector('.ts-alarm-banner-sound-btn');
        const setSoundBlocked = (blocked) => {
            if (soundBtn) {
                soundBtn.hidden = !blocked;
            }
        };

        if (soundBtn) {
            soundBtn.addEventListener('click', () => {
                unlockAlarmAudioPool();
                if (typeof onPlaySoundCallback === 'function') {
                    onPlaySoundCallback();
                }
                setSoundBlocked(false);
            });
        }

        const dismissAll = () => {
            if (dismissed) return;
            dismissed = true;
            closeAlarmSystemNotification(notifTag);
            if (banner && banner.parentNode) {
                banner.remove();
            }
            updateTitleBlinkState();
            if (typeof onDismissCallback === 'function') {
                onDismissCallback();
            }
        };
        dismissAll.setSoundBlocked = setSoundBlocked;

        // 1. System- / Service-Worker-Benachrichtigung (mit requireInteraction: true, damit sie stehen bleibt, bis man klickt)
        showAlarmSystemNotification(
            `⏰ Timer finished: ${item.name}`,
            {
                body: `Duration: ${durationStr} • Finished at ${nowStr}.\nTap to dismiss.`,
                tag: notifTag,
                renotify: true,
                requireInteraction: true,
                data: { kind: 'timer', itemId: item.id, tag: notifTag }
            },
            () => {
                try { window.focus(); } catch (e) {}
                dismissAll();
            }
        );

        const dismissBtn = banner.querySelector('.ts-alarm-banner-dismiss-btn');
        if (dismissBtn) {
            dismissBtn.addEventListener('click', () => dismissAll());
        }

        const jumpBtn = banner.querySelector('.ts-alarm-banner-jump-btn');
        if (jumpBtn) {
            jumpBtn.addEventListener('click', () => {
                const tabContent = widget.closest('.tab-content');
                if (tabContent && tabContent.id) {
                    const tabEl = document.querySelector(`#tabs .tab[data-tab-id="${tabContent.id}"]`);
                    if (tabEl) switchTab(tabEl);
                }
                setTimeout(() => {
                    widget.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }, 60);
                dismissAll();
            });
        }

        container.appendChild(banner);
        updateTitleBlinkState();

        return dismissAll;
    }

    function setupTimerStopwatchWidget(widget, options = {}) {
        const modeToggleBtn = widget.querySelector('.ts-mode-toggle-btn');
        const modeIcon = widget.querySelector('.ts-mode-icon');
        const modeLabel = widget.querySelector('.ts-mode-label');
        const timeInputsWrap = widget.querySelector('.ts-time-inputs');
        const stopwatchHint = widget.querySelector('.ts-stopwatch-hint');
        const inputH = widget.querySelector('.ts-input-h');
        const inputM = widget.querySelector('.ts-input-m');
        const inputS = widget.querySelector('.ts-input-s');
        const addBtn = widget.querySelector('.ts-add-btn');
        const listContent = widget.querySelector('.ts-list-content');

        const saved = options.timerStopwatchData || {};
        const state = {
            mode: saved.mode === 'stopwatch' ? 'stopwatch' : 'timer',
            items: [],
            tickIntervalId: null
        };
        widget.timerStopwatchState = state;

        if (Array.isArray(saved.items)) {
            saved.items.forEach(raw => {
                const kind = raw.kind === 'stopwatch' ? 'stopwatch' : 'timer';
                const initialMs = Math.max(1000, parseInt(raw.initialMs, 10) || 300000);
                const currentMs = typeof raw.currentMs === 'number' ? Math.max(0, raw.currentMs) : (kind === 'timer' ? initialMs : 0);
                state.items.push({
                    id: raw.id || `ts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                    kind,
                    name: raw.name || (kind === 'timer' ? 'Timer' : 'Stopwatch'),
                    initialMs,
                    currentMs,
                    running: false,
                    alarmRinging: false,
                    endAt: null,
                    startedAt: null,
                    audioObj: null,
                    dismissBannerFn: null
                });
            });
        }

        function stopItemAudioAndBanner(item) {
            item.alarmRinging = false;
            if (item.audioObj) {
                stopAlarmAudioInstance(item.audioObj);
                item.audioObj = null;
            }
            if (typeof item.dismissBannerFn === 'function') {
                const fn = item.dismissBannerFn;
                item.dismissBannerFn = null;
                fn();
            }
        }

        function playAlarmSoundForItem(item, soundCallbacks = {}) {
            try {
                if (item.audioObj) {
                    stopAlarmAudioInstance(item.audioObj);
                }
                item.audioObj = playAlarmAudioFile('Alarmton1.mp3', soundCallbacks);
            } catch (e) {
                console.error('Could not play Alarmton1.mp3:', e);
            }
        }

        function triggerTimerFinished(item) {
            item.running = false;
            item.endAt = null;
            item.startedAt = null;
            item.currentMs = 0;
            item.alarmRinging = true;

            const dismissFn = showPersistentTimerAlarmNotification(
                widget,
                item,
                () => {
                    item.dismissBannerFn = null;
                    item.alarmRinging = false;
                    if (item.audioObj) {
                        stopAlarmAudioInstance(item.audioObj);
                        item.audioObj = null;
                    }
                    if (item.currentMs === 0) {
                        item.currentMs = item.initialMs;
                    }
                    renderList();
                    markAsDirty();
                    saveState();
                },
                () => {
                    playAlarmSoundForItem(item, {
                        onPlaying: () => dismissFn.setSoundBlocked && dismissFn.setSoundBlocked(false)
                    });
                }
            );
            item.dismissBannerFn = dismissFn;

            // Pause keep-alive before starting the alarm sound so pausing keep-alive never races with alarm playback on iOS
            syncMobileTimerKeepAlive();

            playAlarmSoundForItem(item, {
                onBlocked: () => dismissFn.setSoundBlocked && dismissFn.setSoundBlocked(true),
                onPlaying: () => dismissFn.setSoundBlocked && dismissFn.setSoundBlocked(false)
            });

            renderList();
            markAsDirty();
            saveState();
        }

        function syncWidgetTimers() {
            const now = Date.now();
            let needsFullRender = false;

            state.items.forEach(item => {
                if (!item.running) return;
                if (item.kind === 'timer') {
                    if (typeof item.endAt !== 'number') {
                        item.endAt = now + item.currentMs;
                    }
                    item.currentMs = Math.max(0, item.endAt - now);
                    if (item.currentMs <= 0) {
                        triggerTimerFinished(item);
                        needsFullRender = true;
                    }
                } else {
                    if (typeof item.startedAt !== 'number') {
                        item.startedAt = now - item.currentMs;
                    }
                    item.currentMs = Math.max(0, now - item.startedAt);
                }
            });

            if (needsFullRender) {
                ensureGlobalTicker();
                syncMobileTimerKeepAlive();
            } else {
                updateRunningReadouts();
            }
        }

        function ensureGlobalTicker() {
            const anyRunning = state.items.some(it => it.running);
            if (anyRunning && !state.tickIntervalId) {
                state.tickIntervalId = setInterval(() => {
                    syncWidgetTimers();
                }, 100);
            } else if (!anyRunning && state.tickIntervalId) {
                clearInterval(state.tickIntervalId);
                state.tickIntervalId = null;
            }
        }

        function updateRunningReadouts() {
            state.items.forEach(item => {
                const row = listContent.querySelector(`.ts-item[data-ts-id="${item.id}"]`);
                if (!row) return;
                const timeEl = row.querySelector('.ts-item-time');
                if (timeEl) {
                    timeEl.textContent = formatTimerDuration(item.currentMs, item.kind === 'stopwatch');
                }
                if (item.kind === 'timer') {
                    const bar = row.querySelector('.ts-progress-bar');
                    if (bar) {
                        const pct = item.initialMs > 0 ? Math.max(0, Math.min(100, (item.currentMs / item.initialMs) * 100)) : 0;
                        bar.style.width = `${pct.toFixed(1)}%`;
                    }
                }
            });
        }

        function updateTopBarUI() {
            const isTimer = state.mode === 'timer';
            if (modeToggleBtn) {
                modeToggleBtn.classList.toggle('mode-timer', isTimer);
                modeToggleBtn.classList.toggle('mode-stopwatch', !isTimer);
            }
            if (modeIcon) modeIcon.textContent = isTimer ? '⏳' : '⏱️';
            if (modeLabel) modeLabel.textContent = isTimer ? 'Timer' : 'Stopwatch';
            if (timeInputsWrap) timeInputsWrap.style.display = isTimer ? 'flex' : 'none';
            if (stopwatchHint) stopwatchHint.style.display = isTimer ? 'none' : 'flex';
            if (addBtn) {
                addBtn.title = isTimer ? 'Add new timer (+)' : 'Add new stopwatch (+)';
            }
        }

        function renderList() {
            if (!listContent) return;
            if (state.items.length === 0) {
                listContent.innerHTML = `
                    <div class="ts-empty-hint">
                        No timers or stopwatches created yet.<br>
                        <small>Choose a mode above, set the time, and click <strong>“+”</strong>.</small>
                    </div>
                `;
                return;
            }

            const ul = document.createElement('ul');
            ul.className = 'ts-item-list';

            state.items.forEach(item => {
                const li = document.createElement('li');
                li.className = `ts-item ${item.running ? 'is-running' : ''} ${item.alarmRinging ? 'alarm-ringing' : ''}`;
                li.dataset.tsId = item.id;
                li.dataset.tsKind = item.kind;

                const isTimer = item.kind === 'timer';
                const icon = isTimer ? '⏳' : '⏱️';
                const timeStr = formatTimerDuration(item.currentMs, !isTimer);
                const pct = isTimer && item.initialMs > 0
                    ? Math.max(0, Math.min(100, (item.currentMs / item.initialMs) * 100))
                    : 100;

                li.innerHTML = `
                    <div class="ts-item-main">
                        <div class="ts-item-info">
                            <span class="ts-item-kind-icon" title="${isTimer ? 'Timer' : 'Stopwatch'}">${icon}</span>
                            <span class="ts-item-name" title="Double-click to rename">${escapeHtmlForFinder(item.name)}</span>
                        </div>
                        <div class="ts-item-center">
                            <span class="ts-item-time ${isTimer ? 'ts-editable-time' : ''}" ${isTimer ? 'title="Double-click to change timer duration"' : ''}>${timeStr}</span>
                        </div>
                        <div class="ts-item-actions">
                            <button type="button" class="ts-action-btn ts-btn-playpause ${item.running ? 'active' : ''}" title="${item.running ? 'Pause' : 'Start / Resume'}">
                                ${item.running ? '⏸' : '▶'}
                            </button>
                            <button type="button" class="ts-action-btn ts-btn-stop" title="${item.alarmRinging ? 'Turn off alarm & reset' : 'Stop / Reset'}">
                                ⏹
                            </button>
                            <button type="button" class="ts-action-btn ts-btn-delete" title="Remove entry">
                                🗑️
                            </button>
                        </div>
                    </div>
                    ${isTimer ? `
                    <div class="ts-progress-track">
                        <div class="ts-progress-bar" style="width: ${pct.toFixed(1)}%;"></div>
                    </div>` : ''}
                `;

                const nameEl = li.querySelector('.ts-item-name');
                if (nameEl) {
                    nameEl.addEventListener('dblclick', (e) => {
                        e.stopPropagation();
                        const newName = prompt('New name for this entry:', item.name);
                        if (newName && newName.trim()) {
                            item.name = newName.trim();
                            renderList();
                            syncMobileTimerKeepAlive();
                            markAsDirty();
                            saveState();
                        }
                    });
                }

                // Doppelklick auf die Zeitanzeige eines Timers öffnet die Inline-Zeitbearbeitung (Std : Min : Sek)
                const timeEl = li.querySelector('.ts-item-time');
                const centerEl = li.querySelector('.ts-item-center');
                if (timeEl && centerEl && isTimer) {
                    timeEl.addEventListener('dblclick', (e) => {
                        e.stopPropagation();
                        if (item.running || item.alarmRinging) {
                            item.running = false;
                            item.endAt = null;
                            item.startedAt = null;
                            stopItemAudioAndBanner(item);
                            ensureGlobalTicker();
                            syncMobileTimerKeepAlive();
                            li.classList.remove('is-running', 'alarm-ringing');
                        }

                        const baseSec = Math.floor(Math.max(0, item.initialMs) / 1000);
                        const curH = Math.floor(baseSec / 3600);
                        const curM = Math.floor((baseSec % 3600) / 60);
                        const curS = baseSec % 60;

                        centerEl.innerHTML = `
                            <div class="ts-inline-time-editor" title="Enter new time (Hrs : Min : Sec) and press Enter or click ✓">
                                <input type="number" class="ts-edit-h" min="0" max="99" value="${curH}" aria-label="Hours">:
                                <input type="number" class="ts-edit-m" min="0" max="59" value="${curM}" aria-label="Minutes">:
                                <input type="number" class="ts-edit-s" min="0" max="59" value="${curS}" aria-label="Seconds">
                                <button type="button" class="ts-inline-save-btn" title="Apply new time (Enter)">✓</button>
                            </div>
                        `;

                        const edH = centerEl.querySelector('.ts-edit-h');
                        const edM = centerEl.querySelector('.ts-edit-m');
                        const edS = centerEl.querySelector('.ts-edit-s');
                        const saveInlineBtn = centerEl.querySelector('.ts-inline-save-btn');

                        const applyEditedTime = () => {
                            const nh = Math.max(0, parseInt(edH ? edH.value : '0', 10) || 0);
                            const nm = Math.max(0, parseInt(edM ? edM.value : '0', 10) || 0);
                            const ns = Math.max(0, parseInt(edS ? edS.value : '0', 10) || 0);
                            const newTotalMs = Math.max(1000, ((nh * 3600) + (nm * 60) + ns) * 1000);
                            item.initialMs = newTotalMs;
                            item.currentMs = newTotalMs;
                            item.endAt = null;
                            renderList();
                            syncMobileTimerKeepAlive();
                            markAsDirty();
                            saveState();
                        };

                        [edH, edM, edS].forEach(inp => {
                            if (!inp) return;
                            inp.addEventListener('mousedown', ev => ev.stopPropagation());
                            inp.addEventListener('dblclick', ev => ev.stopPropagation());
                            inp.addEventListener('keydown', ev => {
                                if (ev.key === 'Enter') {
                                    ev.preventDefault();
                                    applyEditedTime();
                                } else if (ev.key === 'Escape') {
                                    ev.preventDefault();
                                    renderList();
                                }
                            });
                        });

                        if (saveInlineBtn) {
                            saveInlineBtn.addEventListener('mousedown', ev => ev.stopPropagation());
                            saveInlineBtn.addEventListener('click', ev => {
                                ev.stopPropagation();
                                applyEditedTime();
                            });
                        }

                        if (edM) {
                            edM.focus();
                            edM.select();
                        }
                    });
                }

                const playPauseBtn = li.querySelector('.ts-btn-playpause');
                if (playPauseBtn) {
                    playPauseBtn.addEventListener('click', () => {
                        if (item.alarmRinging) {
                            stopItemAudioAndBanner(item);
                            item.currentMs = item.initialMs;
                            renderList();
                            syncMobileTimerKeepAlive();
                            markAsDirty();
                            saveState();
                            return;
                        }
                        if (item.running) {
                            const now = Date.now();
                            if (item.kind === 'timer' && typeof item.endAt === 'number') {
                                item.currentMs = Math.max(0, item.endAt - now);
                            } else if (item.kind === 'stopwatch' && typeof item.startedAt === 'number') {
                                item.currentMs = Math.max(0, now - item.startedAt);
                            }
                            item.running = false;
                            item.endAt = null;
                            item.startedAt = null;
                        } else {
                            const now = Date.now();
                            if (item.kind === 'timer') {
                                unlockAlarmAudioPool('Alarmton1.mp3', {
                                    skipHtmlPoolOnApple: isMobileTouchDevice() && timerMobileBgEnabled
                                });
                                requestDesktopNotificationPermissionIfNeeded();
                                if (item.currentMs <= 0) {
                                    item.currentMs = item.initialMs;
                                }
                                item.endAt = now + item.currentMs;
                                item.startedAt = null;
                            } else {
                                item.startedAt = now - item.currentMs;
                                item.endAt = null;
                            }
                            item.running = true;
                        }
                        ensureGlobalTicker();
                        syncMobileTimerKeepAlive();
                        renderList();
                        markAsDirty();
                        saveState();
                    });
                }

                const stopBtn = li.querySelector('.ts-btn-stop');
                if (stopBtn) {
                    stopBtn.addEventListener('click', () => {
                        item.running = false;
                        item.endAt = null;
                        item.startedAt = null;
                        stopItemAudioAndBanner(item);
                        item.currentMs = item.kind === 'timer' ? item.initialMs : 0;
                        ensureGlobalTicker();
                        syncMobileTimerKeepAlive();
                        renderList();
                        markAsDirty();
                        saveState();
                    });
                }

                const deleteBtn = li.querySelector('.ts-btn-delete');
                if (deleteBtn) {
                    deleteBtn.addEventListener('click', () => {
                        item.running = false;
                        item.endAt = null;
                        item.startedAt = null;
                        stopItemAudioAndBanner(item);
                        state.items = state.items.filter(x => x.id !== item.id);
                        ensureGlobalTicker();
                        syncMobileTimerKeepAlive();
                        renderList();
                        markAsDirty();
                        saveState();
                    });
                }

                ul.appendChild(li);
            });

            listContent.innerHTML = '';
            listContent.appendChild(ul);
        }

        function addEntry(forcedKind) {
            const kind = forcedKind || state.mode;
            if (kind === 'timer') {
                unlockAlarmAudioPool('Alarmton1.mp3');
                requestDesktopNotificationPermissionIfNeeded();
                const h = Math.max(0, parseInt(inputH ? inputH.value : '0', 10) || 0);
                const m = Math.max(0, parseInt(inputM ? inputM.value : '0', 10) || 0);
                const s = Math.max(0, parseInt(inputS ? inputS.value : '0', 10) || 0);
                let totalMs = ((h * 3600) + (m * 60) + s) * 1000;
                if (totalMs <= 0) {
                    totalMs = 60000; // Fallback: 1 Minute, falls 00:00:00 eingegeben war
                    if (inputM) inputM.value = '1';
                }
                const timerCount = state.items.filter(i => i.kind === 'timer').length + 1;
                state.items.push({
                    id: `ts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                    kind: 'timer',
                    name: `Timer ${timerCount}`,
                    initialMs: totalMs,
                    currentMs: totalMs,
                    running: false,
                    alarmRinging: false,
                    endAt: null,
                    startedAt: null,
                    audioObj: null,
                    dismissBannerFn: null
                });
            } else {
                const swCount = state.items.filter(i => i.kind === 'stopwatch').length + 1;
                state.items.push({
                    id: `ts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                    kind: 'stopwatch',
                    name: `Stopwatch ${swCount}`,
                    initialMs: 0,
                    currentMs: 0,
                    running: false,
                    alarmRinging: false,
                    endAt: null,
                    startedAt: null,
                    audioObj: null,
                    dismissBannerFn: null
                });
            }
            renderList();
            markAsDirty();
            saveState();
        }

        if (modeToggleBtn) {
            modeToggleBtn.addEventListener('click', () => {
                state.mode = state.mode === 'timer' ? 'stopwatch' : 'timer';
                updateTopBarUI();
                markAsDirty();
                saveState();
            });
        }

        if (addBtn) {
            addBtn.addEventListener('click', () => addEntry(state.mode));
        }

        [inputH, inputM, inputS].forEach(inp => {
            if (!inp) return;
            inp.addEventListener('mousedown', e => e.stopPropagation());
            inp.addEventListener('keydown', e => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    addEntry('timer');
                }
            });
        });

        state.addEntry = addEntry;
        state.syncNow = syncWidgetTimers;
        state.testAlarmSound = () => {
            try {
                unlockAlarmAudioPool();
                playAlarmAudioFile('Alarmton1.mp3');
            } catch (e) {}
        };
        state.clearAll = () => {
            state.items.forEach(item => {
                item.running = false;
                item.endAt = null;
                item.startedAt = null;
                stopItemAudioAndBanner(item);
            });
            state.items = [];
            ensureGlobalTicker();
            syncMobileTimerKeepAlive();
            renderList();
            markAsDirty();
            saveState();
        };
        state.cleanup = () => {
            if (state.tickIntervalId) {
                clearInterval(state.tickIntervalId);
                state.tickIntervalId = null;
            }
            state.items.forEach(item => {
                item.running = false;
                item.endAt = null;
                item.startedAt = null;
                stopItemAudioAndBanner(item);
            });
            syncMobileTimerKeepAlive();
        };
        state.getSerializableState = () => ({
            mode: state.mode,
            items: state.items.map(it => {
                let liveMs = it.currentMs;
                if (it.running) {
                    const now = Date.now();
                    if (it.kind === 'timer' && typeof it.endAt === 'number') {
                        liveMs = Math.max(0, it.endAt - now);
                    } else if (it.kind === 'stopwatch' && typeof it.startedAt === 'number') {
                        liveMs = Math.max(0, now - it.startedAt);
                    }
                }
                return {
                    id: it.id,
                    kind: it.kind,
                    name: it.name,
                    initialMs: it.initialMs,
                    currentMs: liveMs
                };
            })
        });

        updateTopBarUI();
        renderList();
    }

    // --- NEU: NOTIZEN-WIDGET MIT FORMATIERUNGSLEISTE (SCHRIFTGRÖSSE, FETT, UNTERSTRICHEN, SCHRIFTFARBE & TEXTMARKER) ---
    function setupNotesWidget(widget, options = {}) {
        const editor = widget.querySelector('.notes-rich-editor');
        const fontSizeSelect = widget.querySelector('.notes-fontsize-select');
        const boldBtn = widget.querySelector('.notes-btn-bold');
        const underlineBtn = widget.querySelector('.notes-btn-underline');
        const textColorBtn = widget.querySelector('.notes-btn-textcolor');
        const textColorPopup = widget.querySelector('.notes-textcolor-popup');
        const textColorBar = widget.querySelector('.notes-textcolor-bar');
        const markerBtn = widget.querySelector('.notes-btn-marker');
        const markerPopup = widget.querySelector('.notes-marker-popup');
        const markerBar = widget.querySelector('.notes-marker-bar');
        const undoBtn = widget.querySelector('.notes-btn-undo');
        const redoBtn = widget.querySelector('.notes-btn-redo');
        const clearFormatBtn = widget.querySelector('.notes-btn-clearformat');
        const clearAllBtn = widget.querySelector('.notes-btn-clearall');

        if (!editor) return;

        // Gespeicherten Inhalt laden (kompatibel mit alten Nur-Text-Notizen sowie formatiertem HTML)
        const rawContent = options.content || '';
        if (rawContent) {
            const looksLikeHtml = /<(br|div|p|span|b|strong|u|font|mark)\b/i.test(rawContent);
            if (looksLikeHtml) {
                // Bereinigt eventuelle "xxx-large"-Überbleibsel aus styleWithCSS+fontSize(7)
                editor.innerHTML = rawContent.replace(/font-size:\s*(-webkit-)?xxx-large\s*;?/gi, 'font-size: 14px;');
            } else {
                editor.innerHTML = escapeHtmlForFinder(rawContent).replace(/\r?\n/g, '<br>');
            }
        }

        const initialBaseFontSize = options.notesFontSize || '14px';
        editor.style.fontSize = initialBaseFontSize;
        if (fontSizeSelect) {
            fontSizeSelect.value = initialBaseFontSize;
        }

        let savedRange = null;

        // Undo-/Redo-Verlauf für das Notizen-Widget (erfasst sowohl Texteingaben als auch Schriftgrößen- & Farbänderungen)
        const historyStack = [{
            html: editor.innerHTML,
            fontSize: editor.style.fontSize || '14px'
        }];
        let historyIndex = 0;
        let historyDebounceTimer = null;

        function updateUndoRedoButtons() {
            if (undoBtn) undoBtn.disabled = historyIndex <= 0;
            if (redoBtn) redoBtn.disabled = historyIndex >= historyStack.length - 1;
        }

        function recordHistorySnapshot(immediate = false) {
            const pushSnap = () => {
                const currentHtml = editor.innerHTML;
                const currentFontSize = editor.style.fontSize || '14px';
                const lastSnap = historyStack[historyIndex];
                if (lastSnap && lastSnap.html === currentHtml && lastSnap.fontSize === currentFontSize) {
                    updateUndoRedoButtons();
                    return;
                }
                // Schneidet eventuelle Redo-Zustände ab, wenn etwas Neues geändert wird
                historyStack.splice(historyIndex + 1);
                historyStack.push({ html: currentHtml, fontSize: currentFontSize });
                if (historyStack.length > 60) {
                    historyStack.shift();
                } else {
                    historyIndex = historyStack.length - 1;
                }
                updateUndoRedoButtons();
            };

            clearTimeout(historyDebounceTimer);
            if (immediate) {
                pushSnap();
            } else {
                historyDebounceTimer = setTimeout(pushSnap, 280);
            }
        }

        function performUndo() {
            clearTimeout(historyDebounceTimer);
            // Falls seit dem letzten Snapshot getippt wurde, zuerst aktuellen Stand sichern
            const currentHtml = editor.innerHTML;
            const currentFontSize = editor.style.fontSize || '14px';
            const lastSnap = historyStack[historyIndex];
            if (lastSnap && (lastSnap.html !== currentHtml || lastSnap.fontSize !== currentFontSize)) {
                historyStack.splice(historyIndex + 1);
                historyStack.push({ html: currentHtml, fontSize: currentFontSize });
                historyIndex = historyStack.length - 1;
            }
            if (historyIndex <= 0) {
                updateUndoRedoButtons();
                return;
            }
            historyIndex--;
            const targetSnap = historyStack[historyIndex];
            editor.innerHTML = targetSnap.html;
            editor.style.fontSize = targetSnap.fontSize;
            if (fontSizeSelect) fontSizeSelect.value = targetSnap.fontSize;
            updateUndoRedoButtons();
            markAsDirty();
            clearTimeout(editor.saveTimeout);
            editor.saveTimeout = setTimeout(saveState, 300);
        }

        function performRedo() {
            clearTimeout(historyDebounceTimer);
            if (historyIndex >= historyStack.length - 1) {
                updateUndoRedoButtons();
                return;
            }
            historyIndex++;
            const targetSnap = historyStack[historyIndex];
            editor.innerHTML = targetSnap.html;
            editor.style.fontSize = targetSnap.fontSize;
            if (fontSizeSelect) fontSizeSelect.value = targetSnap.fontSize;
            updateUndoRedoButtons();
            markAsDirty();
            clearTimeout(editor.saveTimeout);
            editor.saveTimeout = setTimeout(saveState, 300);
        }

        function saveSelectionRange() {
            const sel = window.getSelection();
            if (sel && sel.rangeCount > 0) {
                const range = sel.getRangeAt(0);
                if (editor.contains(range.commonAncestorContainer)) {
                    savedRange = range.cloneRange();
                }
            }
        }

        function restoreSelectionRange() {
            editor.focus();
            if (savedRange) {
                try {
                    const sel = window.getSelection();
                    sel.removeAllRanges();
                    sel.addRange(savedRange);
                } catch (e) {}
            }
        }

        function triggerSave(immediateHistory = true) {
            recordHistorySnapshot(immediateHistory);
            markAsDirty();
            clearTimeout(editor.saveTimeout);
            editor.saveTimeout = setTimeout(saveState, 400);
        }

        function updateToolbarActiveStates() {
            try {
                if (boldBtn) boldBtn.classList.toggle('active', document.queryCommandState('bold'));
                if (underlineBtn) underlineBtn.classList.toggle('active', document.queryCommandState('underline'));
            } catch (e) {}
        }

        function closeNotePopups() {
            if (textColorPopup) textColorPopup.style.display = 'none';
            if (markerPopup) markerPopup.style.display = 'none';
        }

        editor.addEventListener('input', () => {
            saveSelectionRange();
            triggerSave(false);
        });
        editor.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
                e.preventDefault();
                performUndo();
            } else if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) {
                e.preventDefault();
                performRedo();
            }
        });
        editor.addEventListener('keyup', () => {
            saveSelectionRange();
            updateToolbarActiveStates();
        });
        editor.addEventListener('mouseup', () => {
            saveSelectionRange();
            updateToolbarActiveStates();
        });
        editor.addEventListener('mousedown', (e) => {
            e.stopPropagation(); // Verhindert Widget-Drag beim Markieren von Text
            closeNotePopups();
        });

        // Verhindert Fokusverlust beim Klicken auf Toolbar-Buttons
        [boldBtn, underlineBtn, textColorBtn, markerBtn, undoBtn, redoBtn, clearFormatBtn, clearAllBtn].forEach(btn => {
            if (!btn) return;
            btn.addEventListener('mousedown', (e) => {
                e.preventDefault();
                e.stopPropagation();
            });
        });

        if (boldBtn) {
            boldBtn.addEventListener('click', () => {
                closeNotePopups();
                restoreSelectionRange();
                document.execCommand('bold', false, null);
                saveSelectionRange();
                updateToolbarActiveStates();
                triggerSave();
            });
        }

        if (underlineBtn) {
            underlineBtn.addEventListener('click', () => {
                closeNotePopups();
                restoreSelectionRange();
                document.execCommand('underline', false, null);
                saveSelectionRange();
                updateToolbarActiveStates();
                triggerSave();
            });
        }

        if (undoBtn) {
            undoBtn.addEventListener('click', () => {
                closeNotePopups();
                performUndo();
            });
        }

        if (redoBtn) {
            redoBtn.addEventListener('click', () => {
                closeNotePopups();
                performRedo();
            });
        }

        if (clearFormatBtn) {
            clearFormatBtn.addEventListener('click', () => {
                closeNotePopups();
                restoreSelectionRange();
                const sel = window.getSelection();
                if (!sel || sel.isCollapsed || !editor.contains(sel.anchorNode)) {
                    return;
                }

                // Merke alle aktuellen Schriftgrößen vor dem Entfernen der Formatierung,
                // damit "Tx" nur Fett, Unterstrichen, Schriftfarbe & Textmarker entfernt,
                // aber NIEMALS die Schriftgröße des Wortes oder der Notiz verändert!
                const focusParent = sel.focusNode && sel.focusNode.nodeType === 3 ? sel.focusNode.parentElement : sel.focusNode;
                const computedSize = (focusParent && editor.contains(focusParent))
                    ? window.getComputedStyle(focusParent).fontSize
                    : (editor.style.fontSize || (fontSizeSelect ? fontSizeSelect.value : '14px'));

                // 1. Fett & Unterstrichen gezielt ausschalten, falls in der Auswahl aktiv
                try {
                    if (document.queryCommandState('bold')) {
                        document.execCommand('bold', false, null);
                    }
                    if (document.queryCommandState('underline')) {
                        document.execCommand('underline', false, null);
                    }
                } catch (e) {}

                // 2. Textmarker (Hintergrundfarbe) und Schriftfarbe der Auswahl zurücksetzen
                try {
                    document.execCommand('styleWithCSS', false, true);
                    if (!document.execCommand('hiliteColor', false, 'transparent')) {
                        document.execCommand('backColor', false, 'transparent');
                    }
                    const defaultTextColor = getContrastingTextColor(widget.style.backgroundColor || '#fdff70');
                    document.execCommand('foreColor', false, defaultTextColor);
                } catch (e) {}

                // 3. Falls innerhalb der Auswahl noch <b>, <strong>, <u> oder Hintergrundfarben übrig sind, bereinigen (ohne font-size anzufassen!)
                editor.querySelectorAll('span, font, b, strong, u').forEach(el => {
                    if (sel.containsNode(el, false)) {
                        if (el.style) {
                            el.style.backgroundColor = '';
                            el.style.color = '';
                            el.style.fontWeight = '';
                            el.style.textDecoration = '';
                        }
                        if (el.tagName === 'FONT') {
                            el.removeAttribute('color');
                        }
                    }
                });

                // Sicherstellen, dass die Schriftgröße erhalten bleibt
                if (computedSize && focusParent && focusParent !== editor && editor.contains(focusParent) && focusParent.style && !focusParent.style.fontSize) {
                    focusParent.style.fontSize = computedSize;
                }

                saveSelectionRange();
                updateToolbarActiveStates();
                triggerSave();
            });
        }

        if (clearAllBtn) {
            clearAllBtn.addEventListener('click', () => {
                closeNotePopups();
                if (!editor.textContent.trim() && !editor.innerHTML.trim()) return;
                if (confirm('Are you sure you want to clear the entire content of this note? (Tip: You can restore it during this session using ↶ Undo.)')) {
                    editor.innerHTML = '';
                    savedRange = null;
                    updateToolbarActiveStates();
                    triggerSave(true);
                }
            });
        }

        if (fontSizeSelect) {
            fontSizeSelect.addEventListener('mousedown', (e) => {
                saveSelectionRange();
                e.stopPropagation();
            });
            fontSizeSelect.addEventListener('change', () => {
                const chosenSize = fontSizeSelect.value;
                restoreSelectionRange();
                const sel = window.getSelection();
                if (sel && !sel.isCollapsed && editor.contains(sel.anchorNode)) {
                    // WICHTIG: styleWithCSS vorübergehend deaktivieren, damit fontSize("7") garantiert <font size="7"> erzeugt
                    // und NICHT "font-size: xxx-large" (riesige 48px-Schrift)!
                    try { document.execCommand('styleWithCSS', false, false); } catch (e) {}
                    document.execCommand('fontSize', false, '7');
                    editor.querySelectorAll('font[size="7"], span[style*="xxx-large"]').forEach(el => {
                        const span = document.createElement('span');
                        span.style.fontSize = chosenSize;
                        span.innerHTML = el.innerHTML;
                        // Entfernt verschachtelte font-size-Angaben im Inneren, damit die neue Größe überall greift
                        span.querySelectorAll('[style*="font-size"]').forEach(inner => {
                            inner.style.fontSize = '';
                        });
                        el.parentNode.replaceChild(span, el);
                    });
                } else {
                    // Wenn nichts markiert ist: Nur die Grundschriftgröße des Notizen-Widgets anpassen (einzeln formatierte Wörter behalten ihre eigene Größe)
                    editor.style.fontSize = chosenSize;
                }
                saveSelectionRange();
                triggerSave();
            });
        }

        if (textColorBtn && textColorPopup) {
            textColorBtn.addEventListener('click', () => {
                saveSelectionRange();
                const isOpen = textColorPopup.style.display !== 'none';
                closeNotePopups();
                textColorPopup.style.display = isOpen ? 'none' : 'block';
            });
            textColorPopup.querySelectorAll('.notes-swatch').forEach(swatch => {
                swatch.addEventListener('mousedown', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                });
                swatch.addEventListener('click', () => {
                    const color = swatch.dataset.color;
                    if (textColorBar) textColorBar.style.backgroundColor = color;
                    closeNotePopups();
                    restoreSelectionRange();
                    document.execCommand('styleWithCSS', false, true);
                    document.execCommand('foreColor', false, color);
                    saveSelectionRange();
                    triggerSave();
                });
            });
        }

        if (markerBtn && markerPopup) {
            markerBtn.addEventListener('click', () => {
                saveSelectionRange();
                const isOpen = markerPopup.style.display !== 'none';
                closeNotePopups();
                markerPopup.style.display = isOpen ? 'none' : 'block';
            });
            markerPopup.querySelectorAll('.notes-swatch').forEach(swatch => {
                swatch.addEventListener('mousedown', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                });
                swatch.addEventListener('click', () => {
                    const markerColor = swatch.dataset.marker;
                    if (markerBar) {
                        markerBar.style.backgroundColor = markerColor === 'transparent' ? 'transparent' : markerColor;
                    }
                    closeNotePopups();
                    restoreSelectionRange();
                    document.execCommand('styleWithCSS', false, true);
                    if (!document.execCommand('hiliteColor', false, markerColor)) {
                        document.execCommand('backColor', false, markerColor);
                    }
                    saveSelectionRange();
                    triggerSave();
                });
            });
        }

        // Schließt Farb-Popups bei Klick außerhalb
        document.addEventListener('mousedown', (e) => {
            if (!widget.contains(e.target)) {
                closeNotePopups();
            }
        });
    }

    // --- NEU: TRANSLATOR-WIDGET (GOOGLE TRANSLATE + MYMEMORY FALLBACK & AUTOMATISCHE SPRACHERKENNUNG) ---

    function normalizeLangCodeForSelect(code) {
        if (!code) return '';
        const lower = String(code).toLowerCase();
        if (lower.startsWith('zh')) return 'zh-CN';
        const base = lower.split('-')[0];
        return TRANSLATOR_LANG_NAMES[base] ? base : code;
    }

    async function requestTranslationFromServices(text, sourceLang, targetLang) {
        const sl = sourceLang || 'auto';
        const tl = targetLang || 'en';

        // 1. Hauptweg: Google Translate (kostenlos, ohne API-Key, liefert auch erkannte Ausgangssprache zurück)
        try {
            const gUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;
            const res = await fetch(gUrl);
            if (res.ok) {
                const data = await res.json();
                if (Array.isArray(data) && Array.isArray(data[0])) {
                    const translated = data[0].map(part => (Array.isArray(part) && part[0]) ? part[0] : '').join('');
                    const detected = typeof data[2] === 'string' ? data[2] : (sl !== 'auto' ? sl : '');
                    if (translated.trim()) {
                        return {
                            translatedText: translated,
                            detectedSourceLang: normalizeLangCodeForSelect(detected)
                        };
                    }
                }
            }
        } catch (err) {
            console.warn('Google Translate Direktabruf fehlgeschlagen, versuche Fallback:', err);
        }

        // 2. Fallback: MyMemory Translation API
        const fallbackSl = sl === 'auto' ? 'autodetect' : sl;
        const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(fallbackSl)}|${encodeURIComponent(tl)}`;
        const mmRes = await fetch(mmUrl);
        if (!mmRes.ok) {
            throw new Error(`HTTP ${mmRes.status}`);
        }
        const mmData = await mmRes.json();
        const mmTranslated = mmData?.responseData?.translatedText || '';
        if (!mmTranslated) {
            throw new Error('No translation received.');
        }
        return {
            translatedText: mmTranslated,
            detectedSourceLang: sl === 'auto' ? '' : sl
        };
    }

    function setupTranslatorWidget(widget, options = {}) {
        const sourceSelect = widget.querySelector('.translator-source-select');
        const targetSelect = widget.querySelector('.translator-target-select');
        const swapBtn = widget.querySelector('.translator-swap-btn');
        const sourceTextarea = widget.querySelector('.translator-source-textarea');
        const resultArea = widget.querySelector('.translator-result-area');
        const resultLabel = widget.querySelector('.translator-result-label');
        const resultTextEl = widget.querySelector('.translator-result-text');
        const copyBtn = widget.querySelector('.translator-copy-btn');
        const speakBtn = widget.querySelector('.translator-speak-btn');
        const clearBtn = widget.querySelector('.translator-clear-btn');
        const detectedInfo = widget.querySelector('.translator-detected-info');
        const translateBtn = widget.querySelector('.translator-translate-btn');

        const saved = options.translatorData || {};
        const state = {
            sourceLang: saved.sourceLang || 'auto',
            targetLang: saved.targetLang || 'en',
            sourceText: saved.sourceText || '',
            translatedText: saved.translatedText || '',
            detectedSourceLang: saved.detectedSourceLang || '',
            manualSourceSelected: false,
            isTranslating: false,
            detectTimeoutId: null
        };
        widget.translatorState = state;

        if (sourceSelect) sourceSelect.value = state.sourceLang;
        if (targetSelect) targetSelect.value = state.targetLang;
        if (sourceTextarea) sourceTextarea.value = state.sourceText;

        function updateAutoOptionLabel() {
            if (!sourceSelect) return;
            const autoOpt = sourceSelect.querySelector('option[value="auto"]');
            if (!autoOpt) return;
            const langName = state.detectedSourceLang ? TRANSLATOR_LANG_NAMES[state.detectedSourceLang] : '';
            if (langName && sourceTextarea && sourceTextarea.value.trim()) {
                autoOpt.textContent = `✨ Auto (${langName})`;
                if (detectedInfo) {
                    detectedInfo.textContent = `Detected: ${langName}`;
                }
            } else {
                autoOpt.textContent = '✨ Auto-Detect';
                if (detectedInfo) {
                    detectedInfo.textContent = '';
                }
            }
        }

        function updateResultUI() {
            const hasInput = sourceTextarea && sourceTextarea.value.trim().length > 0;
            const hasResult = state.translatedText && state.translatedText.trim().length > 0;

            if (clearBtn) {
                clearBtn.style.display = (hasInput || hasResult) ? 'inline-flex' : 'none';
            }

            if (resultArea && resultTextEl) {
                if (hasResult) {
                    resultArea.style.display = 'flex';
                    resultTextEl.textContent = state.translatedText;
                    const targetName = TRANSLATOR_LANG_NAMES[state.targetLang] || state.targetLang;
                    if (resultLabel) {
                        resultLabel.textContent = `Translation (${targetName})`;
                    }
                } else {
                    resultArea.style.display = 'none';
                    resultTextEl.textContent = '';
                }
            }
            updateAutoOptionLabel();
        }

        // Automatische Spracherkennung beim Tippen im Textfeld
        async function detectLanguageWhileTyping() {
            if (!sourceTextarea) return;
            const sample = sourceTextarea.value.trim().slice(0, 140);
            if (sample.length < 3) {
                state.detectedSourceLang = '';
                updateAutoOptionLabel();
                return;
            }
            try {
                const gUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(state.targetLang)}&dt=t&q=${encodeURIComponent(sample)}`;
                const res = await fetch(gUrl);
                if (!res.ok) return;
                const data = await res.json();
                const detected = typeof data?.[2] === 'string' ? normalizeLangCodeForSelect(data[2]) : '';
                if (detected && TRANSLATOR_LANG_NAMES[detected]) {
                    state.detectedSourceLang = detected;
                    // Stellt das obere linke Auswahlfeld (Sprache 1) beim Tippen automatisch auf die erkannte Sprache ein!
                    state.sourceLang = detected;
                    if (sourceSelect) sourceSelect.value = detected;

                    // Falls Sprache 2 (Zielsprache) identisch mit der erkannten Ausgangssprache wäre,
                    // wechselt Sprache 2 automatisch sinnvoll (z. B. Deutsch -> Englisch oder Englisch -> Deutsch)!
                    if (state.targetLang === detected) {
                        state.targetLang = detected === 'en' ? 'es' : 'en';
                        if (targetSelect) targetSelect.value = state.targetLang;
                    }
                    updateAutoOptionLabel();
                }
            } catch (e) {
                // Stille Fehlerbehandlung beim Hintergrund-Erkennen
            }
        }

        async function translateNow() {
            if (!sourceTextarea) return;
            const text = sourceTextarea.value.trim();
            if (!text) {
                state.translatedText = '';
                updateResultUI();
                sourceTextarea.focus();
                return;
            }
            if (state.isTranslating) return;
            state.isTranslating = true;

            if (translateBtn) {
                translateBtn.disabled = true;
                translateBtn.textContent = 'Translating…';
                translateBtn.classList.add('is-loading');
            }

            try {
                let effectiveTarget = state.targetLang;
                const querySourceLang = state.manualSourceSelected ? state.sourceLang : 'auto';
                const result = await requestTranslationFromServices(text, querySourceLang, effectiveTarget);

                if (result.detectedSourceLang && TRANSLATOR_LANG_NAMES[result.detectedSourceLang]) {
                    state.detectedSourceLang = result.detectedSourceLang;
                    if (!state.manualSourceSelected) {
                        state.sourceLang = result.detectedSourceLang;
                        if (sourceSelect) sourceSelect.value = result.detectedSourceLang;
                    }
                    // Falls Auto-Erkennung feststellt, dass Quelle == Ziel war, automatisch in die Gegenrichtung übersetzen
                    if (result.detectedSourceLang === effectiveTarget) {
                        effectiveTarget = result.detectedSourceLang === 'en' ? 'es' : 'en';
                        state.targetLang = effectiveTarget;
                        if (targetSelect) targetSelect.value = effectiveTarget;
                        const retry = await requestTranslationFromServices(text, result.detectedSourceLang, effectiveTarget);
                        state.translatedText = retry.translatedText;
                    } else {
                        state.translatedText = result.translatedText;
                    }
                } else {
                    state.translatedText = result.translatedText;
                }

                state.sourceText = sourceTextarea.value;
                updateResultUI();
                markAsDirty();
                saveState();
            } catch (err) {
                console.error('Fehler im Translator-Widget:', err);
                if (resultArea && resultTextEl) {
                    resultArea.style.display = 'flex';
                    if (resultLabel) resultLabel.textContent = 'Notice';
                    resultTextEl.textContent = 'Translation is currently unavailable. Please check your internet connection.';
                }
            } finally {
                state.isTranslating = false;
                if (translateBtn) {
                    translateBtn.disabled = false;
                    translateBtn.textContent = 'Translate';
                    translateBtn.classList.remove('is-loading');
                }
            }
        }

        function swapLanguages() {
            // Bestimme die bisherige Ausgangssprache (falls "auto", nutze die erkannte Sprache oder Englisch/Deutsch)
            let oldSource = state.sourceLang;
            const oldTarget = state.targetLang;

            if (oldSource === 'auto') {
                oldSource = (state.detectedSourceLang && TRANSLATOR_LANG_NAMES[state.detectedSourceLang])
                    ? state.detectedSourceLang
                    : (oldTarget === 'en' ? 'es' : 'en');
            }

            state.sourceLang = oldTarget;
            state.targetLang = oldSource;
            state.detectedSourceLang = oldTarget;

            if (sourceSelect) sourceSelect.value = state.sourceLang;
            if (targetSelect) targetSelect.value = state.targetLang;

            // Wenn bereits eine Übersetzung vorliegt, übernehme sie direkt ins Textfeld zum Weiterübersetzen
            if (state.translatedText && state.translatedText.trim() && sourceTextarea) {
                sourceTextarea.value = state.translatedText;
                state.sourceText = state.translatedText;
                translateNow();
            } else {
                updateResultUI();
                markAsDirty();
                saveState();
            }
        }

        function copyResult() {
            if (!state.translatedText) return;
            navigator.clipboard.writeText(state.translatedText).then(() => {
                if (copyBtn) {
                    const prev = copyBtn.textContent;
                    copyBtn.textContent = '✓ Copied!';
                    copyBtn.classList.add('copied');
                    setTimeout(() => {
                        copyBtn.textContent = prev;
                        copyBtn.classList.remove('copied');
                    }, 1400);
                }
            }).catch(() => {});
        }

        let currentTtsAudio = null;
        let isSpeakingTts = false;

        function stopSpeaking() {
            isSpeakingTts = false;
            if (currentTtsAudio) {
                try {
                    currentTtsAudio.pause();
                    currentTtsAudio.src = '';
                } catch (e) {}
                currentTtsAudio = null;
            }
            if ('speechSynthesis' in window) {
                try { window.speechSynthesis.cancel(); } catch (e) {}
            }
            if (speakBtn) {
                speakBtn.textContent = '🔊';
                speakBtn.classList.remove('speaking');
            }
        }

        function splitTextIntoTtsChunks(text, maxLen = 180) {
            const words = text.trim().split(/\s+/);
            const chunks = [];
            let current = '';
            for (const w of words) {
                if (!current) {
                    current = w.slice(0, maxLen);
                } else if ((current + ' ' + w).length <= maxLen) {
                    current += ' ' + w;
                } else {
                    chunks.push(current);
                    current = w.slice(0, maxLen);
                }
            }
            if (current) chunks.push(current);
            return chunks;
        }

        function speakResult() {
            if (!state.translatedText || !state.translatedText.trim()) return;
            if (isSpeakingTts) {
                stopSpeaking();
                return;
            }

            const chunks = splitTextIntoTtsChunks(state.translatedText, 180);
            if (chunks.length === 0) return;

            isSpeakingTts = true;
            if (speakBtn) {
                speakBtn.textContent = '⏹';
                speakBtn.classList.add('speaking');
            }

            let chunkIdx = 0;
            const playNextChunk = () => {
                if (!isSpeakingTts || chunkIdx >= chunks.length) {
                    stopSpeaking();
                    return;
                }
                const chunk = chunks[chunkIdx++];
                const tl = state.targetLang || 'en';
                const ttsUrl = `https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8&tl=${encodeURIComponent(tl)}&q=${encodeURIComponent(chunk)}`;
                const audio = new Audio();
                audio.referrerPolicy = 'no-referrer';
                currentTtsAudio = audio;
                audio.src = ttsUrl;
                audio.onended = () => playNextChunk();
                audio.onerror = () => {
                    // Fallback auf lokale Browser-Sprachausgabe, falls Online-TTS blockiert wird
                    if ('speechSynthesis' in window && window.speechSynthesis.getVoices().length > 0) {
                        try {
                            window.speechSynthesis.cancel();
                            const utter = new SpeechSynthesisUtterance(state.translatedText);
                            utter.lang = tl;
                            utter.onend = () => stopSpeaking();
                            utter.onerror = () => stopSpeaking();
                            window.speechSynthesis.speak(utter);
                            return;
                        } catch (e) {}
                    }
                    stopSpeaking();
                };
                audio.play().catch(() => {
                    audio.onerror();
                });
            };

            playNextChunk();
        }

        function clearAll() {
            stopSpeaking();
            if (sourceTextarea) sourceTextarea.value = '';
            state.sourceText = '';
            state.translatedText = '';
            state.detectedSourceLang = '';
            state.sourceLang = 'auto';
            if (sourceSelect) sourceSelect.value = 'auto';
            updateResultUI();
            markAsDirty();
            saveState();
        }

        function openInGoogleTranslateWeb() {
            const text = sourceTextarea ? sourceTextarea.value.trim() : '';
            const sl = state.sourceLang || 'auto';
            const tl = state.targetLang || 'en';
            const webUrl = `https://translate.google.com/?sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&text=${encodeURIComponent(text)}&op=translate`;
            window.open(webUrl, '_blank', 'noopener,noreferrer');
        }

        if (sourceSelect) {
            sourceSelect.addEventListener('mousedown', e => e.stopPropagation());
            sourceSelect.addEventListener('change', () => {
                state.sourceLang = sourceSelect.value;
                state.manualSourceSelected = (sourceSelect.value !== 'auto');
                updateAutoOptionLabel();
                markAsDirty();
                saveState();
                if (sourceTextarea && sourceTextarea.value.trim()) {
                    translateNow();
                }
            });
        }

        if (targetSelect) {
            targetSelect.addEventListener('mousedown', e => e.stopPropagation());
            targetSelect.addEventListener('change', () => {
                state.targetLang = targetSelect.value;
                markAsDirty();
                saveState();
                if (sourceTextarea && sourceTextarea.value.trim()) {
                    translateNow();
                }
            });
        }

        if (swapBtn) {
            swapBtn.addEventListener('click', () => swapLanguages());
        }

        if (translateBtn) {
            translateBtn.addEventListener('click', () => translateNow());
        }

        if (copyBtn) {
            copyBtn.addEventListener('click', () => copyResult());
        }

        if (speakBtn) {
            speakBtn.addEventListener('click', () => speakResult());
        }

        if (clearBtn) {
            clearBtn.addEventListener('click', () => clearAll());
        }

        if (sourceTextarea) {
            sourceTextarea.addEventListener('mousedown', e => e.stopPropagation());
            sourceTextarea.addEventListener('input', () => {
                state.sourceText = sourceTextarea.value;
                state.manualSourceSelected = false;
                if (!sourceTextarea.value.trim()) {
                    state.translatedText = '';
                    state.detectedSourceLang = '';
                }
                updateResultUI();
                clearTimeout(state.detectTimeoutId);
                state.detectTimeoutId = setTimeout(() => {
                    detectLanguageWhileTyping();
                    markAsDirty();
                    saveState();
                }, 420);
            });
            sourceTextarea.addEventListener('keydown', (e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    translateNow();
                }
            });
        }

        state.translateNow = translateNow;
        state.swapLanguages = swapLanguages;
        state.copyResult = copyResult;
        state.clearAll = clearAll;
        state.openInGoogleTranslateWeb = openInGoogleTranslateWeb;
        state.getSerializableState = () => ({
            sourceLang: state.sourceLang,
            targetLang: state.targetLang,
            sourceText: state.sourceText,
            translatedText: state.translatedText,
            detectedSourceLang: state.detectedSourceLang
        });

        updateResultUI();
    }

    // --- NEU: VIDEOPLAYER-WIDGET (LOKALE VIDEOS PER INDEXEDDB & YOUTUBE/WEB-URLS) ---

    function openVideoPlayerDB() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(VP_DB_NAME, 1);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(VP_DB_STORE)) {
                    db.createObjectStore(VP_DB_STORE);
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    async function saveVideoBlobToDB(key, fileOrBlob) {
        try {
            const db = await openVideoPlayerDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(VP_DB_STORE, 'readwrite');
                tx.objectStore(VP_DB_STORE).put(fileOrBlob, key);
                tx.oncomplete = () => { db.close(); resolve(true); };
                tx.onerror = () => { db.close(); reject(tx.error); };
            });
        } catch (e) {
            console.warn('Konnte Video nicht in IndexedDB zwischenspeichern:', e);
            return false;
        }
    }

    async function loadVideoBlobFromDB(key) {
        try {
            const db = await openVideoPlayerDB();
            return new Promise((resolve) => {
                const tx = db.transaction(VP_DB_STORE, 'readonly');
                const getReq = tx.objectStore(VP_DB_STORE).get(key);
                getReq.onsuccess = () => { db.close(); resolve(getReq.result || null); };
                getReq.onerror = () => { db.close(); resolve(null); };
            });
        } catch (e) {
            return null;
        }
    }

    async function deleteVideoBlobFromDB(key) {
        try {
            const db = await openVideoPlayerDB();
            return new Promise((resolve) => {
                const tx = db.transaction(VP_DB_STORE, 'readwrite');
                tx.objectStore(VP_DB_STORE).delete(key);
                tx.oncomplete = () => { db.close(); resolve(true); };
                tx.onerror = () => { db.close(); resolve(false); };
            });
        } catch (e) {
            return false;
        }
    }

    function ensureHlsLibraryLoaded() {
        if (typeof window.Hls !== "undefined") return Promise.resolve(window.Hls);
        if (hlsScriptLoadPromise) return hlsScriptLoadPromise;
        hlsScriptLoadPromise = new Promise((resolve) => {
            const s = document.createElement("script");
            s.src = "https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js";
            s.onload = () => resolve(window.Hls || null);
            s.onerror = () => resolve(null);
            document.head.appendChild(s);
        });
        return hlsScriptLoadPromise;
    }

    function formatVideoTime(seconds) {
        if (!isFinite(seconds) || seconds < 0) return '00:00';
        const total = Math.floor(seconds);
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        if (h > 0) {
            return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
        }
        return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }

    function isLikelyVideoFile(file) {
        if (!file) return false;
        if (file.type && file.type.startsWith('video/')) return true;
        return /\.(mp4|webm|mkv|mov|avi|m4v|ogv|ogg)$/i.test(file.name || '');
    }

    function stripVideoExtension(filename) {
        return String(filename || 'Video').replace(/\.(mp4|webm|mkv|mov|avi|m4v|ogv|ogg)$/i, '');
    }

    function deriveTvChannelNameFromUrl(rawUrl, fallbackIdx = 1) {
        if (!rawUrl) return `TV Channel ${fallbackIdx}`;
        try {
            const u = new URL(rawUrl);
            // Prüfe zuerst Query-Parameter wie ?title=... oder ?name=... oder ?channel=...
            for (const key of ['title', 'name', 'channel', 'station', 'stream']) {
                const val = u.searchParams.get(key);
                if (val && val.trim()) return decodeURIComponent(val.trim());
            }
            // Suche im Pfad nach einem sprechenden Segment (ignoriere generische Begriffe wie hls, live, master.m3u8)
            const genericWords = new Set([
                'hls', 'live', 'master', 'index', 'playlist', 'stream', 'streams',
                'de', 'en', 'high', 'low', 'med', 'hd', 'sd', 'tv', 'fs', 'video', 'manifest', 'dach'
            ]);
            const parts = u.pathname
                .split('/')
                .map(p => decodeURIComponent(p).replace(/\.(m3u8|m3u|mp4|webm|ts|mpd)$/i, '').trim())
                .filter(p => p && !/^\d+$/.test(p) && !genericWords.has(p.toLowerCase()));
            if (parts.length > 0) {
                const best = parts[parts.length - 1]
                    .replace(/[_-]+/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim();
                if (best.length >= 2) {
                    return best.length <= 5
                        ? best.toUpperCase()
                        : best.replace(/\b\w/g, c => c.toUpperCase());
                }
            }
            // Fallback: Domainname bereinigt
            const hostParts = u.hostname
                .replace(/^www\./i, '')
                .split('.')
                .filter(p => p && !['com', 'de', 'net', 'org', 'tv', 'live', 'akamaized', 'mcdn', 'cdn'].includes(p.toLowerCase()));
            if (hostParts.length > 0) {
                const hostLabel = hostParts[0].replace(/[-_]+/g, ' ').trim();
                if (hostLabel) {
                    return hostLabel.length <= 4 ? hostLabel.toUpperCase() : hostLabel.replace(/\b\w/g, c => c.toUpperCase());
                }
            }
        } catch (e) {}
        return `TV Channel ${fallbackIdx}`;
    }

    function setupVideoPlayerWidget(widget, options = {}) {
        const stageBox = widget.querySelector('.vp-stage-box');
        const videoEl = widget.querySelector('.vp-video-element');
        const idleOverlay = widget.querySelector('.vp-idle-overlay');
        const openPlaylistFromIdleBtn = widget.querySelector('.vp-open-playlist-btn');
        const nowPlayingTitle = widget.querySelector('.vp-now-playing-title');
        const fullscreenBtn = widget.querySelector('.vp-fullscreen-btn');
        const nativeFsBtn = widget.querySelector('.vp-native-fs-btn');

        const btnAddFiles = widget.querySelector('.vp-btn-add-files');
        const btnAddFolder = widget.querySelector('.vp-btn-add-folder');
        const btnShowLocal = widget.querySelector('.vp-btn-show-local');
        const btnToggleTv = widget.querySelector('.vp-btn-toggle-tv');

        const localPlaylistPanel = widget.querySelector('.vp-local-playlist-panel');
        const playlistEmpty = widget.querySelector('.vp-playlist-empty');
        const playlistList = widget.querySelector('.vp-playlist-list');
        const tvChannelsPanel = widget.querySelector('.vp-tv-channels-panel');
        const tvChannelsList = widget.querySelector('.vp-tv-channels-list');

        const timeCurrentEl = widget.querySelector('.vp-time-current');
        const timeTotalEl = widget.querySelector('.vp-time-total');
        const seekSlider = widget.querySelector('.vp-seek-slider');
        const btnPrev = widget.querySelector('.vp-btn-prev');
        const btnRew = widget.querySelector('.vp-btn-rew');
        const btnPlayPause = widget.querySelector('.vp-btn-playpause');
        const btnStop = widget.querySelector('.vp-btn-stop');
        const btnFf = widget.querySelector('.vp-btn-ff');
        const btnNext = widget.querySelector('.vp-btn-next');
        const volumeControls = widget.querySelector('.vp-volume-controls');
        const btnVolDown = widget.querySelector('.vp-btn-vol-down');
        const btnVolUp = widget.querySelector('.vp-btn-vol-up');
        const speakerBox = widget.querySelector('.vp-vol-speaker-box');
        const volIconEl = widget.querySelector('.vp-vol-icon');
        const volTooltipEl = widget.querySelector('.vp-vol-tooltip');
        const viewSwitchBtn = widget.querySelector('.vp-view-switch-btn');
        const tvSettingsBtn = widget.querySelector('.vp-tv-settings-btn');
        const bottomFsBtn = widget.querySelector('.vp-bottom-fs-btn');

        const hiddenFileInput = widget.querySelector('.vp-hidden-file-input');
        const hiddenFolderInput = widget.querySelector('.vp-hidden-folder-input');

        const saved = options.videoPlayerData || {};
        const loadedItems = [];
        if (Array.isArray(saved.items)) {
            saved.items.forEach(raw => {
                if (raw.sourceType && raw.sourceType !== 'local') return;
                loadedItems.push({
                    id: raw.id || `vp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                    name: raw.name || 'Video',
                    sourceType: 'local',
                    dbKey: raw.dbKey || '',
                    fileBlob: null
                });
            });
        }
        const hasCustomTvChannels = Array.isArray(saved.tvChannels);
        const initialTvChannels = hasCustomTvChannels
            ? saved.tvChannels
                .filter(ch => ch && ch.url)
                .map((ch, idx) => {
                    const rawUrl = String(ch.url).trim();
                    const upgradedUrl = rawUrl === "https://mcdn.wdr.de/wdr/wdrfs/de/master.m3u8"
                        ? "https://wdr-live.ard-mcdn.de/wdr/live/hls/de/master.m3u8"
                        : rawUrl;
                    return {
                        name: (ch.name && String(ch.name).trim()) ? String(ch.name).trim() : deriveTvChannelNameFromUrl(upgradedUrl, idx + 1),
                        url: upgradedUrl
                    };
                })
            : DEFAULT_GERMAN_TV_CHANNELS.map(ch => ({ name: ch.name, url: ch.url }));

        // Standardmäßig direkt die TV-Sender-Liste anzeigen, wenn keine lokalen Videos vorhanden sind oder zuletzt TV aktiv war
        const initialListTab = (loadedItems.length === 0 || saved.listTab === 'tv') ? 'tv' : 'local';
        const state = {
            items: loadedItems,
            tvChannels: initialTvChannels,
            tvChannelsCustomized: hasCustomTvChannels,
            activeIndex: typeof saved.activeIndex === 'number' ? saved.activeIndex : -1,
            activeTvIndex: (typeof saved.activeTvIndex === 'number' && saved.activeTvIndex < initialTvChannels.length) ? saved.activeTvIndex : -1,
            playingSource: saved.playingSource === 'tv' ? 'tv' : 'local', // 'local' | 'tv'
            listTab: initialListTab, // 'local' | 'tv'
            volume: typeof saved.volume === 'number' ? saved.volume : 0.85,
            muted: false,
            viewMode: 'playlist', // 'playlist' (zeigt Liste/TV-Sender) | 'video' (zeigt Videofenster)
            currentObjectUrl: null,
            hlsInstance: null,
            isExpanded: false,
            isScrubbing: false
        };
        widget.videoPlayerState = state;

        if (videoEl) {
            videoEl.volume = state.volume;
            videoEl.playsInline = true;
            videoEl.setAttribute('playsinline', '');
            videoEl.setAttribute('webkit-playsinline', '');
        }

        let wheelTooltipTimeout = null;
        function updateVolumeUI(showBriefPopup = false) {
            const pct = state.muted ? 0 : Math.round(state.volume * 100);
            if (volTooltipEl) {
                volTooltipEl.textContent = `${pct}%`;
            }
            if (volIconEl) {
                if (pct === 0) volIconEl.textContent = '🔇';
                else if (pct < 45) volIconEl.textContent = '🔉';
                else volIconEl.textContent = '🔊';
            }
            if (showBriefPopup && volumeControls) {
                volumeControls.classList.add('show-vol-tooltip');
                clearTimeout(wheelTooltipTimeout);
                wheelTooltipTimeout = setTimeout(() => {
                    volumeControls.classList.remove('show-vol-tooltip');
                }, 1200);
            }
        }

        function setVolume(newVol, showPopup = true) {
            const clamped = Math.max(0, Math.min(1, Math.round(newVol * 100) / 100));
            state.volume = clamped;
            if (clamped > 0 && state.muted) {
                state.muted = false;
                if (videoEl) videoEl.muted = false;
            }
            if (videoEl) {
                videoEl.volume = clamped;
            }
            updateVolumeUI(showPopup);
            markAsDirty();
            clearTimeout(widget.vpVolSaveTimeout);
            widget.vpVolSaveTimeout = setTimeout(saveState, 400);
        }

        updateVolumeUI(false);

        function destroyHlsInstance() {
            if (state.hlsInstance) {
                try { state.hlsInstance.destroy(); } catch (e) {}
                state.hlsInstance = null;
            }
        }

        function revokeCurrentObjectUrl() {
            if (state.currentObjectUrl) {
                try { URL.revokeObjectURL(state.currentObjectUrl); } catch (e) {}
                state.currentObjectUrl = null;
            }
        }

        function setListTab(tabMode) {
            state.listTab = tabMode === 'tv' ? 'tv' : 'local';
            if (localPlaylistPanel) {
                localPlaylistPanel.style.display = state.listTab === 'local' ? 'flex' : 'none';
            }
            if (tvChannelsPanel) {
                tvChannelsPanel.style.display = state.listTab === 'tv' ? 'block' : 'none';
            }
            if (btnShowLocal) {
                btnShowLocal.classList.toggle('active', state.listTab === 'local');
            }
            if (btnToggleTv) {
                btnToggleTv.classList.toggle('active', state.listTab === 'tv');
            }
            updateViewSwitchBtnLabel();
        }

        function updateViewSwitchBtnLabel() {
            if (!viewSwitchBtn) return;
            if (state.viewMode === 'playlist') {
                viewSwitchBtn.innerHTML = '🎬 Video';
                viewSwitchBtn.classList.add('in-playlist-mode');
                viewSwitchBtn.title = 'Switch to Video/TV player view';
            } else {
                viewSwitchBtn.innerHTML = state.listTab === 'tv' ? '📺 TV List' : '📋 Playlist';
                viewSwitchBtn.classList.remove('in-playlist-mode');
                viewSwitchBtn.title = 'Switch back to Video Playlist or TV Channel List';
            }
        }

        function setViewMode(mode) {
            state.viewMode = mode === 'video' ? 'video' : 'playlist';
            if (stageBox) {
                stageBox.dataset.vpView = state.viewMode;
            }
            updateViewSwitchBtnLabel();
        }

        function toggleView() {
            setViewMode(state.viewMode === 'playlist' ? 'video' : 'playlist');
        }

        function updatePlayPauseUI() {
            if (!btnPlayPause) return;
            const isPlayingNative = videoEl && !videoEl.paused && !videoEl.ended && (videoEl.src || state.hlsInstance);
            btnPlayPause.textContent = isPlayingNative ? '⏸' : '▶';
            btnPlayPause.classList.toggle('active', !!isPlayingNative);
        }

        function renderTvChannels() {
            if (!tvChannelsList) return;
            tvChannelsList.innerHTML = '';
            if (!state.tvChannels || state.tvChannels.length === 0) {
                const emptyLi = document.createElement('li');
                emptyLi.className = 'vp-playlist-empty';
                emptyLi.innerHTML = `
                    No TV channels in the list.<br>
                    <small>Click <b>⚙️</b> at the bottom right to add custom TV channel URLs or restore the default channels.</small>
                `;
                tvChannelsList.appendChild(emptyLi);
                return;
            }
            state.tvChannels.forEach((channel, idx) => {
                const li = document.createElement('li');
                const isActive = state.playingSource === 'tv' && idx === state.activeTvIndex;
                const displayName = (channel.name && channel.name.trim()) ? channel.name.trim() : deriveTvChannelNameFromUrl(channel.url, idx + 1);
                li.className = `vp-playlist-item vp-tv-channel-item ${isActive ? 'active' : ''}`;
                li.innerHTML = `
                    <button type="button" class="vp-item-play-trigger" title="Play ${escapeHtmlForFinder(displayName)} in video player">
                        <span class="vp-item-icon">📺</span>
                        <span class="vp-item-title">${escapeHtmlForFinder(displayName)}</span>
                        <span class="vp-tv-live-pill">LIVE</span>
                    </button>
                `;
                const trigger = li.querySelector('.vp-item-play-trigger');
                if (trigger) {
                    trigger.addEventListener('click', () => {
                        playTvChannelAtIndex(idx, true);
                    });
                }
                tvChannelsList.appendChild(li);
            });
        }

        function renderPlaylist() {
            if (!playlistList || !playlistEmpty) return;
            if (state.items.length === 0) {
                playlistEmpty.style.display = 'block';
                playlistList.innerHTML = '';
                return;
            }
            playlistEmpty.style.display = 'none';
            playlistList.innerHTML = '';

            state.items.forEach((item, idx) => {
                const li = document.createElement('li');
                const isActive = state.playingSource === 'local' && idx === state.activeIndex;
                li.className = `vp-playlist-item ${isActive ? 'active' : ''}`;

                li.innerHTML = `
                    <button type="button" class="vp-item-play-trigger" title="Click to play (Local video)">
                        <span class="vp-item-icon">🎬</span>
                        <span class="vp-item-title">${escapeHtmlForFinder(item.name)}</span>
                    </button>
                    <button type="button" class="vp-item-delete" title="Remove from playlist">🗑️</button>
                `;

                const playTrigger = li.querySelector('.vp-item-play-trigger');
                if (playTrigger) {
                    playTrigger.addEventListener('click', () => {
                        playTrackAtIndex(idx, true);
                    });
                }

                const delBtn = li.querySelector('.vp-item-delete');
                if (delBtn) {
                    delBtn.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        if (item.dbKey) {
                            await deleteVideoBlobFromDB(item.dbKey);
                        }
                        const wasActive = state.playingSource === 'local' && idx === state.activeIndex;
                        state.items.splice(idx, 1);
                        if (wasActive) {
                            stopPlayback();
                            state.activeIndex = -1;
                            if (idleOverlay) idleOverlay.style.display = 'flex';
                        } else if (idx < state.activeIndex) {
                            state.activeIndex--;
                        }
                        renderPlaylist();
                        markAsDirty();
                        saveState();
                    });
                }

                playlistList.appendChild(li);
            });
        }

        async function playTvChannelAtIndex(tvIndex, switchToVideoView = true) {
            if (!state.tvChannels || tvIndex < 0 || tvIndex >= state.tvChannels.length) return;
            const channel = state.tvChannels[tvIndex];
            state.playingSource = 'tv';
            state.activeTvIndex = tvIndex;
            renderTvChannels();
            renderPlaylist();

            // Automatisch ins Videofenster wechseln, sobald ein TV-Sender angeklickt wird
            if (switchToVideoView) {
                setViewMode('video');
            }

            if (idleOverlay) idleOverlay.style.display = 'none';
            if (nowPlayingTitle) nowPlayingTitle.textContent = `📺 ${channel.name}`;
            if (timeCurrentEl) timeCurrentEl.textContent = '🔴 LIVE';
            if (timeTotalEl) timeTotalEl.textContent = 'TV';
            if (seekSlider) {
                seekSlider.value = '1000';
                seekSlider.disabled = true;
            }

            destroyHlsInstance();
            revokeCurrentObjectUrl();
            if (videoEl) {
                videoEl.pause();
                videoEl.removeAttribute('src');
                videoEl.load();
                videoEl.style.display = 'block';
                videoEl.volume = state.volume;
                videoEl.muted = state.muted;
            }

            const canPlayNativeHls = !!(videoEl && typeof videoEl.canPlayType === 'function' && (
                videoEl.canPlayType('application/vnd.apple.mpegurl') !== '' ||
                videoEl.canPlayType('application/x-mpegURL') !== ''
            ));
            const preferNativeHls = isAppleMobileDevice() && canPlayNativeHls;

            if (preferNativeHls && videoEl) {
                videoEl.src = channel.url;
                videoEl.load();
                videoEl.play().then(() => {
                    updatePlayPauseUI();
                }).catch(() => {
                    updatePlayPauseUI();
                });
            } else {
                const HlsClass = await ensureHlsLibraryLoaded();
                if (HlsClass && HlsClass.isSupported() && videoEl) {
                    const hls = new HlsClass({
                        enableWorker: true,
                        lowLatencyMode: true
                    });
                    state.hlsInstance = hls;
                    hls.loadSource(channel.url);
                    hls.attachMedia(videoEl);
                    hls.on(HlsClass.Events.MANIFEST_PARSED, () => {
                        videoEl.play().then(() => {
                            updatePlayPauseUI();
                        }).catch(() => {
                            updatePlayPauseUI();
                        });
                    });
                    hls.on(HlsClass.Events.ERROR, (event, data) => {
                        if (data && data.fatal) {
                            if (data.type === HlsClass.ErrorTypes.NETWORK_ERROR) {
                                hls.startLoad();
                            } else if (data.type === HlsClass.ErrorTypes.MEDIA_ERROR) {
                                hls.recoverMediaError();
                            }
                        }
                    });
                } else if (videoEl) {
                    videoEl.src = channel.url;
                    videoEl.play().then(() => {
                        updatePlayPauseUI();
                    }).catch(() => {
                        updatePlayPauseUI();
                    });
                }
            }

            markAsDirty();
            saveState();
        }

        async function playTrackAtIndex(index, switchToVideoView = true) {
            if (index < 0 || index >= state.items.length) return;
            const item = state.items[index];
            state.playingSource = 'local';
            state.activeIndex = index;
            renderPlaylist();
            renderTvChannels();

            // Automatisch zum Videoabspielfenster wechseln, sobald ein Video getriggert wird!
            if (switchToVideoView) {
                setViewMode('video');
            }

            if (idleOverlay) idleOverlay.style.display = 'none';
            if (nowPlayingTitle) nowPlayingTitle.textContent = item.name;
            if (seekSlider) seekSlider.disabled = false;

            destroyHlsInstance();
            if (videoEl) {
                videoEl.pause();
                videoEl.removeAttribute('src');
                videoEl.load();
                videoEl.style.display = 'block';
            }
            revokeCurrentObjectUrl();

            let blob = item.fileBlob;
            if (!blob && item.dbKey) {
                blob = await loadVideoBlobFromDB(item.dbKey);
                item.fileBlob = blob;
            }
            if (!blob) {
                alert(`The video file "${item.name}" is no longer available in cache. Please add it again.`);
                setViewMode('playlist');
                return;
            }
            const playUrl = URL.createObjectURL(blob);
            state.currentObjectUrl = playUrl;

            if (videoEl && playUrl) {
                videoEl.src = playUrl;
                videoEl.volume = state.volume;
                videoEl.muted = state.muted;
                videoEl.play().then(() => {
                    updatePlayPauseUI();
                }).catch(err => {
                    console.warn('Video-Wiedergabe konnte nicht gestartet werden:', err);
                    updatePlayPauseUI();
                });
            }

            markAsDirty();
            saveState();
        }

        function stopPlayback() {
            destroyHlsInstance();
            if (videoEl) {
                videoEl.pause();
                if (state.playingSource === 'local') {
                    try { videoEl.currentTime = 0; } catch (e) {}
                } else {
                    videoEl.removeAttribute('src');
                    videoEl.load();
                    if (idleOverlay) idleOverlay.style.display = 'flex';
                }
            }
            if (seekSlider) seekSlider.value = '0';
            if (timeCurrentEl) timeCurrentEl.textContent = '00:00';
            if (state.playingSource === 'tv' && timeTotalEl) timeTotalEl.textContent = '00:00';
            updatePlayPauseUI();
        }

        async function handleAddedFiles(fileList) {
            if (!fileList || fileList.length === 0) return;
            const files = Array.from(fileList).filter(isLikelyVideoFile);
            if (files.length === 0) return;

            setListTab('local');
            let firstAddedIdx = state.items.length;
            for (const file of files) {
                const id = `vp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                const dbKey = `vpblob-${id}`;
                await saveVideoBlobToDB(dbKey, file);
                state.items.push({
                    id,
                    name: stripVideoExtension(file.name),
                    sourceType: 'local',
                    dbKey,
                    fileBlob: file
                });
            }

            renderPlaylist();
            markAsDirty();
            saveState();

            if (state.activeIndex === -1 && firstAddedIdx < state.items.length) {
                state.activeIndex = firstAddedIdx;
                renderPlaylist();
            }
        }

        // Event-Listener für HTML5 <video>
        if (videoEl) {
            videoEl.addEventListener('loadedmetadata', () => {
                if (state.playingSource === 'tv') {
                    if (timeCurrentEl) timeCurrentEl.textContent = '🔴 LIVE';
                    if (timeTotalEl) timeTotalEl.textContent = 'TV';
                    return;
                }
                if (timeTotalEl) timeTotalEl.textContent = formatVideoTime(videoEl.duration);
            });
            videoEl.addEventListener('timeupdate', () => {
                if (state.playingSource === 'tv') return;
                if (state.isScrubbing) return;
                if (timeCurrentEl) timeCurrentEl.textContent = formatVideoTime(videoEl.currentTime);
                if (seekSlider && isFinite(videoEl.duration) && videoEl.duration > 0) {
                    seekSlider.value = String(Math.round((videoEl.currentTime / videoEl.duration) * 1000));
                }
            });
            videoEl.addEventListener('play', updatePlayPauseUI);
            videoEl.addEventListener('pause', updatePlayPauseUI);
            videoEl.addEventListener('ended', () => {
                updatePlayPauseUI();
                if (state.playingSource === 'local' && state.items.length > 1 && state.activeIndex + 1 < state.items.length) {
                    playTrackAtIndex(state.activeIndex + 1, false);
                }
            });
            videoEl.addEventListener('click', () => {
                if (videoEl.paused) videoEl.play().catch(() => {});
                else videoEl.pause();
            });
        }

        if (seekSlider) {
            const disableWidgetDrag = (e) => {
                e.stopPropagation();
                state.isScrubbing = true;
                widget.draggable = false;
            };
            const restoreWidgetDrag = () => {
                state.isScrubbing = false;
                if (!state.isExpanded) widget.draggable = true;
            };
            seekSlider.addEventListener('mousedown', disableWidgetDrag);
            seekSlider.addEventListener('mouseup', restoreWidgetDrag);
            seekSlider.addEventListener('mouseleave', () => { if (!state.isScrubbing && !state.isExpanded) widget.draggable = true; });
            seekSlider.addEventListener('touchstart', disableWidgetDrag, { passive: true });
            seekSlider.addEventListener('touchend', restoreWidgetDrag, { passive: true });
            seekSlider.addEventListener('touchcancel', restoreWidgetDrag, { passive: true });
            seekSlider.addEventListener('input', () => {
                if (state.playingSource === 'tv') return;
                if (videoEl && isFinite(videoEl.duration) && videoEl.duration > 0) {
                    const targetTime = (parseFloat(seekSlider.value) / 1000) * videoEl.duration;
                    if (timeCurrentEl) timeCurrentEl.textContent = formatVideoTime(targetTime);
                }
            });
            seekSlider.addEventListener('change', () => {
                if (state.playingSource !== 'tv' && videoEl && isFinite(videoEl.duration) && videoEl.duration > 0) {
                    videoEl.currentTime = (parseFloat(seekSlider.value) / 1000) * videoEl.duration;
                }
                restoreWidgetDrag();
            });
        }

        if (btnPlayPause) {
            btnPlayPause.addEventListener('click', () => {
                if (state.playingSource === 'tv' || (state.listTab === 'tv' && (!videoEl || !videoEl.src))) {
                    const tvIdx = state.activeTvIndex >= 0 ? state.activeTvIndex : 0;
                    if (!videoEl || (!videoEl.src && !state.hlsInstance)) {
                        playTvChannelAtIndex(tvIdx, true);
                        return;
                    }
                    setViewMode('video');
                    if (videoEl.paused) videoEl.play().catch(() => {});
                    else videoEl.pause();
                    return;
                }
                if (state.items.length === 0) {
                    playTvChannelAtIndex(state.activeTvIndex >= 0 ? state.activeTvIndex : 0, true);
                    return;
                }
                if (state.activeIndex < 0 || state.activeIndex >= state.items.length) {
                    playTrackAtIndex(0, true);
                    return;
                }
                if (videoEl && !videoEl.src) {
                    playTrackAtIndex(state.activeIndex, true);
                    return;
                }
                setViewMode('video');
                if (videoEl.paused) {
                    videoEl.play().catch(() => {});
                } else {
                    videoEl.pause();
                }
            });
        }

        if (btnStop) {
            btnStop.addEventListener('click', () => stopPlayback());
        }

        if (btnRew) {
            btnRew.addEventListener('click', () => {
                if (state.playingSource !== 'tv' && videoEl && isFinite(videoEl.duration)) {
                    videoEl.currentTime = Math.max(0, videoEl.currentTime - 10);
                }
            });
        }

        if (btnFf) {
            btnFf.addEventListener('click', () => {
                if (state.playingSource !== 'tv' && videoEl && isFinite(videoEl.duration)) {
                    videoEl.currentTime = Math.min(videoEl.duration, videoEl.currentTime + 10);
                }
            });
        }

        if (btnPrev) {
            btnPrev.addEventListener('click', () => {
                if (state.playingSource === 'tv' || (state.listTab === 'tv' && state.items.length === 0)) {
                    if (!state.tvChannels || state.tvChannels.length === 0) return;
                    const prevTv = state.activeTvIndex > 0 ? state.activeTvIndex - 1 : state.tvChannels.length - 1;
                    playTvChannelAtIndex(prevTv, true);
                    return;
                }
                if (state.items.length === 0) return;
                const prevIdx = state.activeIndex > 0 ? state.activeIndex - 1 : state.items.length - 1;
                playTrackAtIndex(prevIdx, true);
            });
        }

        if (btnNext) {
            btnNext.addEventListener('click', () => {
                if (state.playingSource === 'tv' || (state.listTab === 'tv' && state.items.length === 0)) {
                    if (!state.tvChannels || state.tvChannels.length === 0) return;
                    const nextTv = (state.activeTvIndex + 1) % state.tvChannels.length;
                    playTvChannelAtIndex(nextTv, true);
                    return;
                }
                if (state.items.length === 0) return;
                const nextIdx = (state.activeIndex + 1) % state.items.length;
                playTrackAtIndex(nextIdx, true);
            });
        }

        if (btnVolDown) {
            btnVolDown.addEventListener('click', () => {
                setVolume(state.volume - 0.05, true);
            });
        }

        if (btnVolUp) {
            btnVolUp.addEventListener('click', () => {
                setVolume(state.volume + 0.05, true);
            });
        }

        if (speakerBox) {
            speakerBox.addEventListener('click', () => {
                state.muted = !state.muted;
                if (videoEl) videoEl.muted = state.muted;
                updateVolumeUI(true);
            });
        }

        if (volumeControls) {
            volumeControls.addEventListener('wheel', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const delta = e.deltaY < 0 ? 0.05 : -0.05;
                setVolume(state.volume + delta, true);
            }, { passive: false });
        }

        if (viewSwitchBtn) {
            viewSwitchBtn.addEventListener('click', () => toggleView());
        }

        if (tvSettingsBtn) {
            tvSettingsBtn.addEventListener('click', () => openTvChannelManager(widget));
        }

        if (openPlaylistFromIdleBtn) {
            openPlaylistFromIdleBtn.addEventListener('click', () => setViewMode('playlist'));
        }

        const vpContainer = widget.querySelector('.vp-widget-container');

        const isNativeFsActiveForThis = () => {
            const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
            return !!(fsEl && (fsEl === vpContainer || fsEl === stageBox || fsEl === widget || widget.contains(fsEl)));
        };

        const updateFullscreenButtonsUI = () => {
            const isFs = state.isExpanded || isNativeFsActiveForThis();
            if (fullscreenBtn) {
                fullscreenBtn.textContent = isFs ? '✕' : '⛶';
                fullscreenBtn.title = isFs ? 'Exit fullscreen (Esc)' : 'Toggle fullscreen (⛶)';
                fullscreenBtn.setAttribute('aria-label', isFs ? 'Exit fullscreen' : 'Enter fullscreen');
                fullscreenBtn.classList.toggle('is-active', isFs);
            }
            if (bottomFsBtn) {
                bottomFsBtn.textContent = isFs ? '✕' : '⛶';
                bottomFsBtn.title = isFs ? 'Exit fullscreen (Esc)' : 'Toggle fullscreen (⛶)';
                bottomFsBtn.setAttribute('aria-label', isFs ? 'Exit fullscreen' : 'Enter fullscreen');
                bottomFsBtn.classList.toggle('is-active', isFs);
            }
        };

        const setCssFullscreen = (active) => {
            const nextState = !!active;
            state.isExpanded = nextState;
            widget.classList.toggle('vp-css-fullscreen', nextState);
            widget.draggable = !nextState;

            const anyExpanded = !!document.querySelector('.widget[data-widget-type="video-player"].vp-css-fullscreen');
            document.body.classList.toggle('vp-fullscreen-active', anyExpanded);
            fullscreenTransitionUntil = Date.now() + 450;
            updateFullscreenButtonsUI();
        };

        const toggleVideoFullscreen = (e, forceState = null) => {
            if (e && typeof e.stopPropagation === 'function') e.stopPropagation();

            const fsTarget = vpContainer || stageBox;
            const nativeActive = isNativeFsActiveForThis();
            const cssActive = state.isExpanded;
            const currentlyFs = nativeActive || cssActive;
            const targetActive = typeof forceState === 'boolean' ? forceState : !currentlyFs;

            if (!targetActive) {
                if (cssActive) {
                    setCssFullscreen(false);
                }
                if (nativeActive || document.fullscreenElement || document.webkitFullscreenElement) {
                    if (document.exitFullscreen) {
                        document.exitFullscreen().catch(() => {});
                    } else if (document.webkitExitFullscreen) {
                        document.webkitExitFullscreen();
                    }
                }
                updateFullscreenButtonsUI();
                return;
            }

            // On iOS/iPadOS always use the reliable 100% CSS fullscreen overlay so all controls & TV list stay usable
            const canUseNativeContainerFs = !isAppleMobileDevice() && fsTarget && (
                typeof fsTarget.requestFullscreen === 'function' ||
                typeof fsTarget.webkitRequestFullscreen === 'function'
            );

            if (canUseNativeContainerFs) {
                try {
                    if (typeof fsTarget.requestFullscreen === 'function') {
                        const req = fsTarget.requestFullscreen();
                        if (req && typeof req.catch === 'function') {
                            req.catch(() => setCssFullscreen(true));
                        }
                    } else if (typeof fsTarget.webkitRequestFullscreen === 'function') {
                        fsTarget.webkitRequestFullscreen();
                    }
                } catch (err) {
                    setCssFullscreen(true);
                }
            } else {
                setCssFullscreen(true);
            }
        };

        // Optional Apple native video fullscreen / Picture-in-Picture button (↗) when supported
        if (nativeFsBtn && videoEl) {
            const supportsAppleNativeFs = typeof videoEl.webkitEnterFullscreen === 'function' ||
                typeof videoEl.webkitSetPresentationMode === 'function' ||
                !!videoEl.webkitSupportsFullscreen;
            const supportsPiP = !!(document.pictureInPictureEnabled && typeof videoEl.requestPictureInPicture === 'function');
            if (isAppleMobileDevice() && (supportsAppleNativeFs || supportsPiP)) {
                nativeFsBtn.hidden = false;
            }
            nativeFsBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                try {
                    if (typeof videoEl.webkitEnterFullscreen === 'function') {
                        videoEl.webkitEnterFullscreen();
                    } else if (typeof videoEl.webkitSetPresentationMode === 'function') {
                        const nextMode = videoEl.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture';
                        videoEl.webkitSetPresentationMode(nextMode);
                    } else if (document.pictureInPictureEnabled && typeof videoEl.requestPictureInPicture === 'function') {
                        if (document.pictureInPictureElement === videoEl) {
                            document.exitPictureInPicture().catch(() => {});
                        } else {
                            videoEl.requestPictureInPicture().catch(() => {});
                        }
                    }
                } catch (err) {}
            });
        }

        const onVpFullscreenChange = () => {
            updateFullscreenButtonsUI();
        };
        document.addEventListener('fullscreenchange', onVpFullscreenChange);
        document.addEventListener('webkitfullscreenchange', onVpFullscreenChange);

        const onVpEscapeKeydown = (e) => {
            if (e.key === 'Escape' && state.isExpanded) {
                e.preventDefault();
                setCssFullscreen(false);
            }
        };
        document.addEventListener('keydown', onVpEscapeKeydown);

        if (fullscreenBtn) {
            fullscreenBtn.addEventListener('click', toggleVideoFullscreen);
        }
        if (bottomFsBtn) {
            bottomFsBtn.addEventListener('click', toggleVideoFullscreen);
        }
        if (videoEl) {
            videoEl.addEventListener('dblclick', toggleVideoFullscreen);
        }

        if (btnAddFiles && hiddenFileInput) {
            btnAddFiles.addEventListener('click', () => {
                setListTab('local');
                setViewMode('playlist');
                hiddenFileInput.click();
            });
            hiddenFileInput.addEventListener('change', (e) => {
                handleAddedFiles(e.target.files);
                hiddenFileInput.value = '';
            });
        }

        if (btnAddFolder && hiddenFolderInput) {
            btnAddFolder.addEventListener('click', () => {
                setListTab('local');
                setViewMode('playlist');
                hiddenFolderInput.click();
            });
            hiddenFolderInput.addEventListener('change', (e) => {
                handleAddedFiles(e.target.files);
                hiddenFolderInput.value = '';
            });
        }

        if (btnShowLocal) {
            btnShowLocal.addEventListener('click', () => {
                setListTab('local');
                setViewMode('playlist');
                markAsDirty();
                saveState();
            });
        }

        if (btnToggleTv) {
            btnToggleTv.addEventListener('click', () => {
                setListTab('tv');
                setViewMode('playlist');
                markAsDirty();
                saveState();
            });
        }

        state.toggleExpand = (forceState = null) => toggleVideoFullscreen(null, forceState);
        state.toggleFullscreen = toggleVideoFullscreen;
        state.toggleView = toggleView;
        state.openTvList = () => {
            setListTab('tv');
            setViewMode('playlist');
        };
        state.triggerAddFiles = () => { setListTab('local'); setViewMode('playlist'); if (hiddenFileInput) hiddenFileInput.click(); };
        state.triggerAddFolder = () => { setListTab('local'); setViewMode('playlist'); if (hiddenFolderInput) hiddenFolderInput.click(); };
        state.clearPlaylist = async () => {
            if (state.items.length === 0) return;
            if (!confirm('Are you sure you want to remove all videos from the playlist?')) return;
            if (state.playingSource === 'local') stopPlayback();
            for (const it of state.items) {
                if (it.dbKey) await deleteVideoBlobFromDB(it.dbKey);
            }
            state.items = [];
            state.activeIndex = -1;
            renderPlaylist();
            setListTab('local');
            setViewMode('playlist');
            markAsDirty();
            saveState();
        };
        state.cleanup = async (deleteDbBlobs = false) => {
            if (state.isExpanded) {
                setCssFullscreen(false);
            }
            document.removeEventListener('fullscreenchange', onVpFullscreenChange);
            document.removeEventListener('webkitfullscreenchange', onVpFullscreenChange);
            document.removeEventListener('keydown', onVpEscapeKeydown);
            stopPlayback();
            revokeCurrentObjectUrl();
            if (deleteDbBlobs) {
                for (const it of state.items) {
                    if (it.dbKey) await deleteVideoBlobFromDB(it.dbKey);
                }
            }
        };
        state.renderTvChannels = renderTvChannels;
        state.stopPlaybackIfTvDeleted = (deletedIndex) => {
            if (state.playingSource === 'tv') {
                if (deletedIndex === state.activeTvIndex || state.tvChannels.length === 0) {
                    stopPlayback();
                    state.activeTvIndex = -1;
                } else if (deletedIndex < state.activeTvIndex) {
                    state.activeTvIndex--;
                }
            }
        };

        state.getSerializableState = () => {
            const serialized = {
                activeIndex: state.activeIndex,
                activeTvIndex: state.activeTvIndex,
                playingSource: state.playingSource,
                listTab: state.listTab,
                volume: state.volume,
                items: state.items.map(it => ({
                    id: it.id,
                    name: it.name,
                    sourceType: it.sourceType,
                    dbKey: it.dbKey
                }))
            };
            if (state.tvChannelsCustomized) {
                serialized.tvChannels = state.tvChannels.map(ch => ({
                    name: ch.name,
                    url: ch.url
                }));
            }
            return serialized;
        };

        renderTvChannels();
        renderPlaylist();
        setListTab(state.listTab);
        setViewMode('playlist');
    }

    // --- NEU: ZAHNRADMENÜ / MODAL ZUR VERWALTUNG & SORTIERUNG DER TV-SENDER-URLs ---
    function openTvChannelManager(widget) {
        if (!widget || !widget.videoPlayerState) return;
        const state = widget.videoPlayerState;

        const overlay = document.createElement('div');
        overlay.className = 'rss-manager-overlay';

        const modal = document.createElement('div');
        modal.className = 'rss-manager-modal';
        modal.innerHTML = `
            <div class="manager-header-row">
                <h3>📺 Manage TV Channels</h3>
                <button type="button" class="manager-sort-az-btn" title="Sort channel list alphabetically (A–Z / Z–A)">A–Z ⇅</button>
            </div>
            <ul class="rss-manager-list"></ul>
            <div class="radio-manager-input-group">
                <div class="radio-manager-input-row">
                    <input type="text" class="radio-manager-name-input" placeholder="Channel name (optional – otherwise auto-detected from URL)">
                </div>
                <div class="radio-manager-input-row">
                    <input type="url" class="radio-manager-url-input" placeholder="TV stream URL (e.g. https://.../master.m3u8)">
                    <button type="button" class="radio-manager-add-btn">Add</button>
                    <button type="button" class="radio-manager-cancel-edit-btn" style="display: none;">Cancel</button>
                </div>
            </div>
            <div class="radio-manager-tab-actions" style="gap: 0.4rem; flex-wrap: wrap;">
                <div style="display: flex; gap: 0.4rem; flex-wrap: wrap;">
                    <button type="button" class="radio-delete-tab-btn vp-clear-all-tv-btn" title="Remove all TV channels from the list">Delete All</button>
                    <button type="button" class="radio-manager-edit-btn vp-restore-default-tv-btn" style="padding: 0.4rem 0.65rem;" title="Restore default TV channels">Default Channels</button>
                </div>
                <button type="button" class="rss-manager-close-btn" style="margin-top: 0;">Done</button>
            </div>
        `;

        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        const listElement = modal.querySelector('.rss-manager-list');
        const sortAzBtn = modal.querySelector('.manager-sort-az-btn');
        const nameInput = modal.querySelector('.radio-manager-name-input');
        const urlInput = modal.querySelector('.radio-manager-url-input');
        const addBtn = modal.querySelector('.radio-manager-add-btn');
        const cancelEditBtn = modal.querySelector('.radio-manager-cancel-edit-btn');
        const clearAllBtn = modal.querySelector('.vp-clear-all-tv-btn');
        const restoreDefaultBtn = modal.querySelector('.vp-restore-default-tv-btn');
        const closeBtn = modal.querySelector('.rss-manager-close-btn');

        let editingIndex = null;
        let dragSrcIndex = null;
        let sortAscending = true;

        const moveChannel = (fromIdx, toIdx) => {
            if (!state.tvChannels || fromIdx === toIdx) return;
            if (fromIdx < 0 || fromIdx >= state.tvChannels.length || toIdx < 0 || toIdx >= state.tvChannels.length) return;
            const activeObj = (state.activeTvIndex >= 0 && state.tvChannels[state.activeTvIndex]) ? state.tvChannels[state.activeTvIndex] : null;
            const editingObj = (editingIndex !== null && state.tvChannels[editingIndex]) ? state.tvChannels[editingIndex] : null;

            const [moved] = state.tvChannels.splice(fromIdx, 1);
            state.tvChannels.splice(toIdx, 0, moved);
            state.tvChannelsCustomized = true;

            if (activeObj) state.activeTvIndex = state.tvChannels.indexOf(activeObj);
            if (editingObj) editingIndex = state.tvChannels.indexOf(editingObj);

            renderList();
            if (typeof state.renderTvChannels === 'function') state.renderTvChannels();
            markAsDirty();
            saveState();
        };

        if (sortAzBtn) {
            sortAzBtn.addEventListener('click', () => {
                if (!state.tvChannels || state.tvChannels.length < 2) return;
                const activeObj = (state.activeTvIndex >= 0 && state.tvChannels[state.activeTvIndex]) ? state.tvChannels[state.activeTvIndex] : null;
                const editingObj = (editingIndex !== null && state.tvChannels[editingIndex]) ? state.tvChannels[editingIndex] : null;

                state.tvChannels.sort((a, b) => {
                    const nameA = (a.name || '').trim();
                    const nameB = (b.name || '').trim();
                    return sortAscending
                        ? nameA.localeCompare(nameB, 'en', { sensitivity: 'base' })
                        : nameB.localeCompare(nameA, 'en', { sensitivity: 'base' });
                });
                sortAscending = !sortAscending;
                state.tvChannelsCustomized = true;

                if (activeObj) state.activeTvIndex = state.tvChannels.indexOf(activeObj);
                if (editingObj) editingIndex = state.tvChannels.indexOf(editingObj);

                renderList();
                if (typeof state.renderTvChannels === 'function') state.renderTvChannels();
                markAsDirty();
                saveState();
            });
        }

        const exitEditMode = () => {
            editingIndex = null;
            nameInput.value = '';
            urlInput.value = '';
            addBtn.textContent = 'Add';
            if (cancelEditBtn) cancelEditBtn.style.display = 'none';
            renderList();
        };

        const renderList = () => {
            listElement.innerHTML = '';
            if (!state.tvChannels || state.tvChannels.length === 0) {
                listElement.innerHTML = '<li class="rss-manager-empty">No TV channels in the list yet. Add your own stream URLs below.</li>';
                return;
            }
            state.tvChannels.forEach((channel, idx) => {
                const li = document.createElement('li');
                if (editingIndex === idx) {
                    li.classList.add('radio-manager-item-editing');
                }
                const displayTitle = (channel.name && channel.name.trim())
                    ? channel.name.trim()
                    : deriveTvChannelNameFromUrl(channel.url, idx + 1);
                li.innerHTML = `
                    <div class="radio-manager-station-info">
                        <span class="radio-manager-station-name">${escapeHtmlForFinder(displayTitle)}</span>
                        <span class="radio-manager-station-url" title="${escapeHtmlForFinder(channel.url)}">${escapeHtmlForFinder(channel.url)}</span>
                    </div>
                    <div class="radio-manager-item-actions">
                        <button type="button" class="manager-move-btn" data-move="up" data-index="${idx}" title="Move up" ${idx === 0 ? 'disabled' : ''}>▲</button>
                        <button type="button" class="manager-move-btn" data-move="down" data-index="${idx}" title="Move down" ${idx === state.tvChannels.length - 1 ? 'disabled' : ''}>▼</button>
                        <button type="button" class="radio-manager-edit-btn" data-index="${idx}">Edit</button>
                        <button type="button" class="rss-manager-delete-btn" data-index="${idx}">Delete</button>
                    </div>
                `;
                listElement.appendChild(li);
            });
        };

        const saveOrAddChannel = () => {
            const rawUrl = urlInput.value.trim();
            const rawName = nameInput.value.trim();
            if (!rawUrl) {
                urlInput.focus();
                return;
            }

            state.tvChannelsCustomized = true;
            if (editingIndex !== null && state.tvChannels[editingIndex]) {
                const resolvedName = rawName || deriveTvChannelNameFromUrl(rawUrl, editingIndex + 1);
                state.tvChannels[editingIndex] = {
                    name: resolvedName,
                    url: rawUrl
                };
                exitEditMode();
            } else {
                const newIndex = state.tvChannels.length + 1;
                const resolvedName = rawName || deriveTvChannelNameFromUrl(rawUrl, newIndex);
                const newChannelObj = {
                    name: resolvedName,
                    url: rawUrl
                };
                state.tvChannels.push(newChannelObj);
                nameInput.value = '';
                urlInput.value = '';
                renderList();
                // Automatisch ganz nach unten zum neu hinzugefügten Sender scrollen
                listElement.scrollTop = listElement.scrollHeight;
            }

            if (typeof state.renderTvChannels === 'function') state.renderTvChannels();
            if (typeof state.openTvList === 'function') state.openTvList();
            markAsDirty();
            saveState();
            nameInput.focus();
        };

        addBtn.addEventListener('click', saveOrAddChannel);
        if (cancelEditBtn) {
            cancelEditBtn.addEventListener('click', exitEditMode);
        }
        urlInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                saveOrAddChannel();
            } else if (e.key === 'Escape' && editingIndex !== null) {
                e.preventDefault();
                exitEditMode();
            }
        });
        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                if (urlInput.value.trim()) {
                    saveOrAddChannel();
                } else {
                    urlInput.focus();
                }
            } else if (e.key === 'Escape' && editingIndex !== null) {
                e.preventDefault();
                exitEditMode();
            }
        });

        listElement.addEventListener('click', (e) => {
            const moveBtn = e.target.closest('.manager-move-btn');
            if (moveBtn) {
                const idx = parseInt(moveBtn.dataset.index, 10);
                const dir = moveBtn.dataset.move;
                if (!isNaN(idx)) {
                    moveChannel(idx, dir === 'up' ? idx - 1 : idx + 1);
                }
                return;
            }
            const editBtn = e.target.closest('.radio-manager-edit-btn');
            if (editBtn) {
                const idx = parseInt(editBtn.dataset.index, 10);
                if (!isNaN(idx) && state.tvChannels[idx]) {
                    editingIndex = idx;
                    nameInput.value = state.tvChannels[idx].name || '';
                    urlInput.value = state.tvChannels[idx].url || '';
                    addBtn.textContent = 'Save';
                    if (cancelEditBtn) cancelEditBtn.style.display = 'inline-block';
                    renderList();
                    nameInput.focus();
                    nameInput.select();
                }
                return;
            }

            const deleteBtn = e.target.closest('.rss-manager-delete-btn');
            if (deleteBtn) {
                const idx = parseInt(deleteBtn.dataset.index, 10);
                if (!isNaN(idx) && state.tvChannels[idx]) {
                    state.tvChannelsCustomized = true;
                    state.tvChannels.splice(idx, 1);
                    if (editingIndex === idx) {
                        exitEditMode();
                    } else if (editingIndex !== null && idx < editingIndex) {
                        editingIndex--;
                    }
                    if (typeof state.stopPlaybackIfTvDeleted === 'function') {
                        state.stopPlaybackIfTvDeleted(idx);
                    }
                    renderList();
                    if (typeof state.renderTvChannels === 'function') state.renderTvChannels();
                    markAsDirty();
                    saveState();
                }
            }
        });

        if (clearAllBtn) {
            clearAllBtn.addEventListener('click', () => {
                if (!state.tvChannels || state.tvChannels.length === 0) return;
                if (!confirm('Are you sure you want to delete all TV channels from the list (e.g., to add only your own channels)?')) return;
                state.tvChannelsCustomized = true;
                state.tvChannels = [];
                exitEditMode();
                if (typeof state.stopPlaybackIfTvDeleted === 'function') {
                    state.stopPlaybackIfTvDeleted(0);
                }
                renderList();
                if (typeof state.renderTvChannels === 'function') state.renderTvChannels();
                markAsDirty();
                saveState();
            });
        }

        if (restoreDefaultBtn) {
            restoreDefaultBtn.addEventListener('click', () => {
                if (!confirm('Do you want to restore the default TV channels?')) return;
                state.tvChannelsCustomized = false;
                state.tvChannels = DEFAULT_GERMAN_TV_CHANNELS.map(ch => ({ name: ch.name, url: ch.url }));
                exitEditMode();
                renderList();
                if (typeof state.renderTvChannels === 'function') state.renderTvChannels();
                markAsDirty();
                saveState();
            });
        }

        const closeModal = () => {
            overlay.remove();
        };
        closeBtn.addEventListener('click', closeModal);
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeModal();
        });

        renderList();
        nameInput.focus();
    }

    // NEU: Funktion zum Öffnen des Modals zur Verwaltung von RSS-Feeds
    function openRssFeedManager(widget) {
        // 1. Erstellt das Overlay und das Modal-Fenster dynamisch
        const overlay = document.createElement('div');
        overlay.className = 'rss-manager-overlay';

        const modal = document.createElement('div');
        modal.className = 'rss-manager-modal';
        modal.innerHTML = `
            <h3>Manage RSS Feeds</h3>
            <p>Add or remove RSS feed URLs for this widget here.</p>
            <ul class="rss-manager-list"></ul>
            <div class="rss-manager-input-area">
                <input type="url" class="rss-manager-url-input" placeholder="https://example.com/feed.xml">
                <button class="rss-manager-add-btn">Add</button>
            </div>
            <button class="rss-manager-close-btn">Done</button>
        `;

        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        // 2. Holt Referenzen auf die Elemente im Modal
        const listElement = modal.querySelector('.rss-manager-list');
        const urlInput = modal.querySelector('.rss-manager-url-input');
        const addBtn = modal.querySelector('.rss-manager-add-btn');
        const closeBtn = modal.querySelector('.rss-manager-close-btn');
        const state = widget.rssState;

        // 3. Helferfunktion, um die Liste der Feeds im Modal darzustellen
        const renderList = () => {
            listElement.innerHTML = '';
            if (!state.feeds || state.feeds.length === 0) {
                listElement.innerHTML = '<li class="rss-manager-empty">No feeds added yet.</li>';
            } else {
                state.feeds.forEach(feedUrl => {
                    const li = document.createElement('li');
                    li.innerHTML = `
                        <span>${feedUrl}</span>
                        <button class="rss-manager-delete-btn" data-url="${feedUrl}">Delete</button>
                    `;
                    listElement.appendChild(li);
                });
            }
        };

        // 4. Event-Listener für die Aktionen im Modal
        const addFeed = () => {
            const newUrl = urlInput.value.trim();
            if (newUrl && !state.feeds.includes(newUrl)) {
                state.feeds.push(newUrl);
                urlInput.value = '';
                renderList();
            }
        };

        addBtn.addEventListener('click', addFeed);
        urlInput.addEventListener('keydown', e => { if (e.key === 'Enter') addFeed(); });

        listElement.addEventListener('click', e => {
            if (e.target.classList.contains('rss-manager-delete-btn')) {
                state.feeds = state.feeds.filter(url => url !== e.target.dataset.url);
                renderList();
            }
        });

        const closeModal = () => { markAsDirty(); saveState(); state.fetchFeeds(); document.body.removeChild(overlay); };
        closeBtn.addEventListener('click', closeModal);
        overlay.addEventListener('click', e => { if (e.target === overlay) closeModal(); });

        // 5. Initiale Darstellung und Fokus
        renderList();
        urlInput.focus();
    }

    // --- NEU: AI-ASSISTENT-WIDGET FUNKTIONALITÄT ---
    function setupAiAssistantWidget(widget, options = {}) {
        const chatArea = widget.querySelector('.ai-chat-area');
        const input = widget.querySelector('.ai-input');
        const sendBtn = widget.querySelector('.ai-send-btn');

        // Zustand für den Chat-Verlauf
        widget.aiState = {
            // Der Verlauf wird beim Laden übergeben oder mit der Standard-Nachricht initialisiert
            history: options.history || [{ role: 'assistant', text: 'Hello! How can I help you today?' }]
        };

        const handleSend = async () => {
            const prompt = input.value.trim();
            if (!prompt) return;

            const apiKey = localStorage.getItem('clavisAiApiKey');
            if (!apiKey) {
                alert('Please add your Google AI API key in the main menu first.');
                return;
            }

            // UI aktualisieren
            const userMessage = { role: 'user', text: prompt };
            widget.aiState.history.push(userMessage);
            addMessageToChat(chatArea, userMessage);
            input.value = '';
            input.style.height = 'auto'; // Höhe zurücksetzen
            sendBtn.disabled = true; // Button deaktivieren während der Anfrage

            // "Denkt nach..."-Indikator hinzufügen
            const thinkingIndicator = addMessageToChat(chatArea, { role: 'assistant', text: '' }, true);

            try {
                const responseText = await getAiResponse(widget.aiState.history, apiKey);
                const assistantMessage = { role: 'assistant', text: responseText };

                // "Denkt nach..."-Indikator mit der echten Antwort ersetzen
                thinkingIndicator.classList.remove('ai-message-thinking');
                thinkingIndicator.querySelector('span').innerHTML = formatAiResponse(responseText);

                // KORREKTUR: Fügt den Kopier-Button zur finalen Antwort hinzu.
                // Dies behebt den Fehler, dass bei neuen Antworten der Button fehlte.
                const copyBtn = createCopyButton(responseText);
                thinkingIndicator.appendChild(copyBtn);

                // Ersetze die Platzhalter-Nachricht im Verlauf durch die echte Antwort
                widget.aiState.history.push(assistantMessage);

            } catch (error) {
                console.error("AI API Fehler:", error);
                const errorMessage = `Error: ${error.message}`;
                thinkingIndicator.classList.remove('ai-message-thinking');
                thinkingIndicator.querySelector('span').textContent = errorMessage;
                thinkingIndicator.classList.add('ai-message-error');
                widget.aiState.history.push({ role: 'assistant', text: errorMessage });
            } finally {
                markAsDirty();
                sendBtn.disabled = false;
                saveState();
            }
        };

        sendBtn.addEventListener('click', handleSend);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSend();
            }
        });

        // Automatisches Mitwachsen der Textarea
        input.addEventListener('input', () => {
            input.style.height = 'auto';
            input.style.height = `${input.scrollHeight}px`;
        });
    }

    // NEU: Funktion zum Löschen des AI-Chat-Verlaufs
    function clearAiChat(widget) {
        if (!widget || widget.dataset.widgetType !== 'ai-assistant') return;

        const chatArea = widget.querySelector('.ai-chat-area');
        const welcomeMessage = { role: 'assistant', text: 'Hello! How can I help you today?' };

        // Setzt den Zustand zurück
        widget.aiState.history = [welcomeMessage];

        // Zeichnet die Benutzeroberfläche neu
        chatArea.innerHTML = ''; // Leert die aktuellen Nachrichten
        addMessageToChat(chatArea, welcomeMessage);

        // Speichert den geleerten Zustand
        markAsDirty();
        saveState();
    }

    function renderAiChatHistory(widget, history) {
        const chatArea = widget.querySelector('.ai-chat-area');
        chatArea.innerHTML = ''; // Leert den Chat-Bereich (z.B. die Willkommensnachricht)
        history.forEach(message => addMessageToChat(chatArea, message));
    }

    function addMessageToChat(chatArea, message, isThinking = false) {
        const messageDiv = document.createElement('div');
        messageDiv.className = `ai-message ai-message-${message.role}`;
        if (isThinking) {
            messageDiv.classList.add('ai-message-thinking');
        }

        const span = document.createElement('span');
        // Formatierung nur für finale Antworten, nicht für "denkt nach" oder User-Nachrichten
        span.innerHTML = message.role === 'assistant' && !isThinking ? formatAiResponse(message.text) : message.text;
        messageDiv.appendChild(span);

        // NEU: Kopier-Button für Assistenten-Nachrichten hinzufügen
        if (message.role === 'assistant' && !isThinking && message.text) {
            // KORREKTUR: Nutzt die neue Helferfunktion, um den Button zu erstellen.
            const copyBtn = createCopyButton(message.text);
            messageDiv.appendChild(copyBtn);
        }

        chatArea.appendChild(messageDiv);
        chatArea.scrollTop = chatArea.scrollHeight; // Auto-scroll to bottom
        return messageDiv;
    }

    // NEU: Helferfunktion zum Erstellen eines Kopier-Buttons, um Code-Duplizierung zu vermeiden.
    function createCopyButton(textToCopy) {
        const copyBtn = document.createElement('button');
        copyBtn.className = 'ai-copy-btn';
        copyBtn.title = 'Copy response';
        copyBtn.innerHTML = '📋'; // Clipboard-Emoji als Icon

        copyBtn.addEventListener('click', () => {
            navigator.clipboard.writeText(textToCopy).then(() => {
                copyBtn.textContent = '✓'; // Feedback: "Kopiert"
                setTimeout(() => {
                    copyBtn.innerHTML = '📋'; // Zurück zum Original-Icon
                }, 1500);
            }).catch(err => {
                console.error('Fehler beim Kopieren:', err);
                copyBtn.textContent = '✗'; // Fehler-Feedback
            });
        });
        return copyBtn;
    }

    function formatAiResponse(text) {
        // Einfache Markdown-ähnliche Formatierung
        return text
            .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>') // Fett
            .replace(/\*(.*?)\*/g, '<em>$1</em>')       // Kursiv
            .replace(/`([^`]+)`/g, '<code>$1</code>')   // Code
            .replace(/\n/g, '<br>');                   // Zeilenumbrüche
    }

    async function getAiResponse(history, apiKey) {
        // KORREKTUR: Das Modell 'gemini-pro' ist in manchen Regionen oder für neue Konten nicht verfügbar.
        // Wir wechseln zu einem neueren, schnelleren und breiter verfügbaren Modell.
        const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash-latest:generateContent?key=${apiKey}`;
        
        // Formatieren des Verlaufs für die API
        const contents = history.map(msg => ({
            role: msg.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: msg.text }]
        }));

        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents })
        });

        if (!response.ok) {
            const errorData = await response.json();
            throw new Error(errorData.error?.message || `HTTP error: ${response.status}`);
        }

        const data = await response.json();
        return data.candidates[0].content.parts[0].text;
    }

    // NEU: Blendet alle aktuell als gelesen (durchgestrichen) markierten RSS-Nachrichten im Widget aus
    function hideReadRssItems(widget) {
        if (!widget || widget.dataset.widgetType !== 'rss') return;
        const readItems = Array.from(widget.querySelectorAll('.rss-item-widget.read'));
        if (readItems.length === 0) {
            if (widget.rssState && typeof widget.rssState.setFooterStatus === 'function') {
                widget.rssState.setFooterStatus('No read feeds to hide.');
            }
            return;
        }

        let hiddenLinks = [];
        try {
            hiddenLinks = JSON.parse(localStorage.getItem('clavisRssHiddenLinks')) || [];
        } catch (e) {
            hiddenLinks = [];
        }

        let hiddenNowCount = 0;
        readItems.forEach(item => {
            const link = item.querySelector('a[href]');
            if (link && link.href && !hiddenLinks.includes(link.href)) {
                hiddenLinks.push(link.href);
            }
            if (!item.classList.contains('hidden-read')) {
                item.classList.add('hidden-read');
                hiddenNowCount++;
            }
        });

        if (hiddenLinks.length > 500) {
            hiddenLinks = hiddenLinks.slice(hiddenLinks.length - 500);
        }
        try {
            localStorage.setItem('clavisRssHiddenLinks', JSON.stringify(hiddenLinks));
        } catch (e) {}

        if (widget.rssState && typeof widget.rssState.updateEmptyState === 'function') {
            widget.rssState.updateEmptyState();
        }
        if (widget.rssState && typeof widget.rssState.setFooterStatus === 'function') {
            widget.rssState.setFooterStatus(
                hiddenNowCount === 1 ? '1 read feed hidden.' : `${hiddenNowCount} read feeds hidden.`
            );
        }
    }

    // NEU: Funktion, um alle angezeigten RSS-Nachrichten in einem Widget als ungelesen zu markieren (holt auch ausgeblendete zurück).
    function markAllRssAsUnread(widget) {
        if (!widget || widget.dataset.widgetType !== 'rss') return;

        // 1. Sammle die URLs aller Links in diesem Widget (inkl. ausgeblendeter).
        const displayedLinks = Array.from(widget.querySelectorAll('.rss-item-widget a[href]')).map(a => a.href);

        if (displayedLinks.length === 0) {
            return; // Nichts zu tun
        }

        // 2. Lade die globalen Listen der gelesenen und ausgeblendeten Links.
        let readLinks = [];
        let hiddenLinks = [];
        try { readLinks = JSON.parse(localStorage.getItem('clavisRssReadLinks')) || []; } catch (e) {}
        try { hiddenLinks = JSON.parse(localStorage.getItem('clavisRssHiddenLinks')) || []; } catch (e) {}

        // 3. Entferne die Links dieses Widgets aus beiden Listen.
        const newReadLinks = readLinks.filter(url => !displayedLinks.includes(url));
        const newHiddenLinks = hiddenLinks.filter(url => !displayedLinks.includes(url));

        try { localStorage.setItem('clavisRssReadLinks', JSON.stringify(newReadLinks)); } catch (e) {}
        try { localStorage.setItem('clavisRssHiddenLinks', JSON.stringify(newHiddenLinks)); } catch (e) {}

        widget.querySelectorAll('.rss-item-widget').forEach(item => {
            item.classList.remove('read', 'hidden-read');
        });

        if (widget.rssState && typeof widget.rssState.updateEmptyState === 'function') {
            widget.rssState.updateEmptyState();
        }
        if (widget.rssState && typeof widget.rssState.setFooterStatus === 'function') {
            widget.rssState.setFooterStatus('All feeds shown again.');
        }
    }

    // --- NEU: ZENTRALE RSS-FEED HILFSFUNKTIONEN (MIT CACHING & FALLBACK-PROXIES) ---

    // Bekannte Verzeichnis-Links automatisch in die echten XML-Feed-URLs übersetzen
    function normalizeRssUrl(url) {
        if (!url) return '';
        const trimmed = url.trim();
        const urlReplacements = {
            'https://www.rss-verzeichnis.de/computer-und-technik/computer/117115-pc-welt-tests-reviews': 'https://www.pcwelt.de/feed?story_types=reviews%2Cbest-picks%2Creview'
        };
        return urlReplacements[trimmed] || trimmed;
    }

    // Dekodiert Base64-Data-URLs, wie sie z.B. von api.allorigins.win/get für application/rss+xml geliefert werden
    function decodeProxyContents(contents) {
        if (!contents || typeof contents !== 'string') return '';
        let text = contents.trim();
        if (text.startsWith('data:')) {
            const base64Marker = ';base64,';
            const base64Index = text.indexOf(base64Marker);
            if (base64Index !== -1) {
                const base64Data = text.substring(base64Index + base64Marker.length).replace(/\s+/g, '');
                try {
                    const binaryString = atob(base64Data);
                    const bytes = new Uint8Array(binaryString.length);
                    for (let i = 0; i < binaryString.length; i++) {
                        bytes[i] = binaryString.charCodeAt(i);
                    }
                    return new TextDecoder('utf-8').decode(bytes);
                } catch (e) {
                    console.warn('Fehler beim Base64-Dekodieren des Feeds:', e);
                }
            } else {
                const commaIndex = text.indexOf(',');
                if (commaIndex !== -1) {
                    try {
                        return decodeURIComponent(text.substring(commaIndex + 1));
                    } catch (e) {}
                }
            }
        }
        return text;
    }

    // Hilfsfunktion zum Auslesen von XML-Tags unabhängig von Namespaces (z.B. rdf:RDF oder dc:date)
    function getFirstChildText(parent, localTagNames) {
        if (!parent || !parent.children) return '';
        for (let i = 0; i < parent.children.length; i++) {
            const child = parent.children[i];
            const name = (child.localName || child.nodeName || '').toLowerCase();
            const fullName = (child.nodeName || '').toLowerCase();
            if (localTagNames.includes(name) || localTagNames.includes(fullName)) {
                if (child.textContent && child.textContent.trim()) {
                    return child.textContent.trim();
                }
            }
        }
        return '';
    }

    // Parst einen RSS 2.0, RDF (RSS 1.0) oder Atom XML-String in ein einheitliches Format
    function parseRssXmlString(rawInput, fallbackUrl) {
        let xmlString = decodeProxyContents(rawInput);
        if (!xmlString || typeof xmlString !== 'string') return null;

        // Eventuelle Zeichen vor dem ersten '<' (z.B. BOM) entfernen
        const firstBracket = xmlString.indexOf('<');
        if (firstBracket > 0) {
            xmlString = xmlString.substring(firstBracket);
        } else if (firstBracket === -1) {
            return null;
        }

        let fallbackHost = 'RSS Feed';
        try {
            fallbackHost = new URL(fallbackUrl).hostname.replace(/^www\./, '');
        } catch (e) {}

        const parser = new DOMParser();
        let xmlDoc = parser.parseFromString(xmlString, 'text/xml');

        // Falls strenges XML-Parsing wegen einzelner uncodierter '&'-Zeichen im Feed fehlschlägt:
        // Ungeschützte '&' reparieren und erneut parsen
        if (xmlDoc.getElementsByTagName('parsererror').length > 0) {
            const sanitizedXml = xmlString.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');
            xmlDoc = parser.parseFromString(sanitizedXml, 'text/xml');
        }

        let feedTitle = '';
        const channelNodes = xmlDoc.getElementsByTagName('channel');
        if (channelNodes.length > 0) {
            feedTitle = getFirstChildText(channelNodes[0], ['title']);
        }
        if (!feedTitle) {
            const feedNodes = xmlDoc.getElementsByTagName('feed');
            if (feedNodes.length > 0) {
                feedTitle = getFirstChildText(feedNodes[0], ['title']);
            }
        }
        if (!feedTitle) {
            feedTitle = fallbackHost;
        }

        const items = [];
        // Unterstützt sowohl <item> (RSS 2.0 & RDF/RSS 1.0 z.B. heise.rdf) als auch <entry> (Atom)
        const rssItems = Array.from(xmlDoc.getElementsByTagName('item'));
        const atomEntries = Array.from(xmlDoc.getElementsByTagName('entry'));
        const itemNodes = rssItems.length > 0 ? rssItems : atomEntries;

        itemNodes.forEach(node => {
            const title = getFirstChildText(node, ['title']);
            if (!title) return;

            // Link ermitteln (RSS <link>Text</link> oder Atom <link href="..."/>)
            let link = '#';
            const linkNodes = Array.from(node.getElementsByTagName('link'));
            for (const ln of linkNodes) {
                const rel = ln.getAttribute('rel');
                const href = ln.getAttribute('href');
                if (href && (!rel || rel === 'alternate')) {
                    link = href.trim();
                    break;
                }
                if (ln.textContent && ln.textContent.trim()) {
                    link = ln.textContent.trim();
                    break;
                }
            }
            if (link === '#') {
                const guidText = getFirstChildText(node, ['guid', 'id']);
                if (guidText && guidText.startsWith('http')) {
                    link = guidText;
                }
            }

            // Datum ermitteln (pubDate, dc:date, published, updated)
            const pubDate = getFirstChildText(node, ['pubdate', 'dc:date', 'date', 'published', 'updated']);

            items.push({
                title,
                link,
                pubDate,
                feedTitle
            });
        });

        // Notfall-Fallback per Regex, falls der Browser-XML-Parser trotz Bereinigung keine Knoten liefert
        if (items.length === 0) {
            const itemBlockRegex = /<(?:item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/(?:item|entry)>/gi;
            let match;
            while ((match = itemBlockRegex.exec(xmlString)) !== null) {
                const block = match[1];
                const titleMatch = block.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i);
                if (!titleMatch) continue;
                const rawTitle = titleMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').trim();
                const txt = document.createElement('textarea');
                txt.innerHTML = rawTitle;
                const cleanTitle = txt.value.trim();
                if (!cleanTitle) continue;

                let itemLink = '#';
                const hrefMatch = block.match(/<link[^>]+href=["']([^"']+)["']/i);
                const linkTagMatch = block.match(/<link(?:\s[^>]*)?>([\s\S]*?)<\/link>/i);
                if (hrefMatch && hrefMatch[1]) {
                    itemLink = hrefMatch[1].trim();
                } else if (linkTagMatch && linkTagMatch[1]) {
                    itemLink = linkTagMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
                }

                const dateMatch = block.match(/<(?:pubDate|dc:date|published|updated)(?:\s[^>]*)?>([\s\S]*?)<\/(?:pubDate|dc:date|published|updated)>/i);
                const pubDate = dateMatch ? dateMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : '';

                items.push({
                    title: cleanTitle,
                    link: itemLink,
                    pubDate,
                    feedTitle
                });
            }
        }

        return items.length > 0 ? { feedTitle, items } : null;
    }

    // Begrenzt gleichzeitige RSS-Netzwerkanfragen, wobei das Laufband Vorrang (highPriority) vor Hintergrund-Tabs hat
    function enqueueRssTask(taskFn, highPriority = false) {
        return new Promise((resolve, reject) => {
            const runNext = () => {
                if (activeRssRequests >= MAX_CONCURRENT_RSS_REQUESTS || rssRequestQueue.length === 0) {
                    return;
                }
                activeRssRequests++;
                const { fn, res, rej } = rssRequestQueue.shift();
                Promise.resolve()
                    .then(fn)
                    .then(res, rej)
                    .finally(() => {
                        activeRssRequests--;
                        runNext();
                    });
            };
            if (highPriority) {
                rssRequestQueue.unshift({ fn: taskFn, res: resolve, rej: reject });
            } else {
                rssRequestQueue.push({ fn: taskFn, res: resolve, rej: reject });
            }
            runNext();
        });
    }

    // Speichert geladene RSS-Einträge kompakt im localStorage, damit sie bei Reload (Strg+F5) und in anderen Browserfenstern sofort da sind
    function saveRssCacheToStorage(url, items) {
        const entry = {
            timestamp: Date.now(),
            items: items.slice(0, 20)
        };
        rssFeedCache.set(url, entry);
        try {
            const existing = JSON.parse(localStorage.getItem('clavisRssItemCache')) || {};
            existing[url] = entry;
            // Maximal die letzten 25 Feed-URLs im Cache behalten, um localStorage schlank zu halten
            const keys = Object.keys(existing);
            if (keys.length > 25) {
                delete existing[keys[0]];
            }
            localStorage.setItem('clavisRssItemCache', JSON.stringify(existing));
        } catch (e) {}
    }

    // JSONP-Fallback für rss2json.com per <script>-Tag (umgeht CORS / Origin: null Einschränkungen bei lokalen file://-Seiten komplett)
    function fetchRss2JsonViaJsonp(url, timeoutMs = 12000) {
        return new Promise((resolve, reject) => {
            const callbackName = `clavisRssJsonp_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
            const script = document.createElement('script');
            let timer = null;

            const cleanup = () => {
                if (timer) clearTimeout(timer);
                try { delete window[callbackName]; } catch (e) { window[callbackName] = undefined; }
                if (script.parentNode) script.parentNode.removeChild(script);
            };

            window[callbackName] = (data) => {
                cleanup();
                if (data && data.status === 'ok' && Array.isArray(data.items) && data.items.length > 0) {
                    let fallbackHost = 'RSS';
                    try { fallbackHost = new URL(url).hostname.replace(/^www\./, ''); } catch (e) {}
                    const feedTitle = (data.feed && data.feed.title) ? data.feed.title.trim() : fallbackHost;
                    resolve(data.items.map(item => ({
                        title: item.title,
                        link: item.link,
                        pubDate: item.pubDate,
                        feedTitle
                    })));
                } else {
                    reject(new Error('JSONP lieferte keine Einträge'));
                }
            };

            script.onerror = () => {
                cleanup();
                reject(new Error('JSONP Script-Fehler'));
            };

            timer = setTimeout(() => {
                cleanup();
                reject(new Error('JSONP Timeout'));
            }, timeoutMs);

            script.src = `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(url)}&callback=${callbackName}`;
            document.head.appendChild(script);
        });
    }

    // Ruft einen einzelnen RSS-Feed ab (mit Deduplizierung, persistentem Cache, Queue und parallelem Wettlauf aller Fallback-Dienste)
    async function fetchSingleRssFeed(rawUrl, forceRefresh = false, highPriority = false) {
        const url = normalizeRssUrl(rawUrl);
        if (!url) return [];

        // 1. Prüfe Cache, falls kein manuelles Neuladen erzwungen wurde
        if (!forceRefresh && rssFeedCache.has(url)) {
            const cached = rssFeedCache.get(url);
            if (Date.now() - cached.timestamp < RSS_CACHE_DURATION_MS) {
                return cached.items;
            }
        }

        // 2. Falls derselbe Feed bereits parallel geladen wird (z.B. in Widget + Ticker), warte auf dieselbe Anfrage
        if (!forceRefresh && rssPendingRequests.has(url)) {
            return rssPendingRequests.get(url);
        }

        const requestPromise = enqueueRssTask(async () => {
            const activeControllers = [];

            const fetchWithTimeout = async (targetUrl, timeoutMs = 14000) => {
                const controller = new AbortController();
                activeControllers.push(controller);
                const timer = setTimeout(() => controller.abort(), timeoutMs);
                try {
                    return await fetch(targetUrl, { signal: controller.signal });
                } finally {
                    clearTimeout(timer);
                }
            };

            const abortRemaining = () => {
                activeControllers.forEach(ctrl => {
                    try { ctrl.abort(); } catch (e) {}
                });
            };

            // Paralleler Wettlauf (Promise.any):
            // Alle Dienste starten gleichzeitig (bzw. leicht versetzt). Der schnellste Dienst, der gültige Nachrichten liefert,
            // gewinnt sofort! Langsame Dienste wie allorigins.win (die 5-12 Sekunden brauchen können) werden nicht mehr zu früh abgebrochen.
            const racePromises = [
                // 1. rss2json.com (Fetch)
                (async () => {
                    const res = await fetchWithTimeout(`https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(url)}`, 12000);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const data = await res.json();
                    if (data.status === 'ok' && Array.isArray(data.items) && data.items.length > 0) {
                        let fallbackHost = 'RSS';
                        try { fallbackHost = new URL(url).hostname.replace(/^www\./, ''); } catch (e) {}
                        const feedTitle = (data.feed && data.feed.title) ? data.feed.title.trim() : fallbackHost;
                        return data.items.map(item => ({
                            title: item.title,
                            link: item.link,
                            pubDate: item.pubDate,
                            feedTitle
                        }));
                    }
                    throw new Error('rss2json lieferte keine Einträge');
                })(),
                // 2. allorigins.win/get (JSON Wrapper mit Base64-Dekodierung - funktionierte zuverlässig in Opera!)
                (async () => {
                    const res = await fetchWithTimeout(`https://api.allorigins.win/get?url=${encodeURIComponent(url)}`, 15000);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const data = await res.json();
                    const parsed = parseRssXmlString(data && data.contents, url);
                    if (!parsed || !parsed.items || parsed.items.length === 0) throw new Error('Ungültiges XML von allorigins/get');
                    return parsed.items;
                })(),
                // 3. allorigins.win/raw (Raw XML)
                (async () => {
                    const res = await fetchWithTimeout(`https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`, 15000);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const xmlText = await res.text();
                    const parsed = parseRssXmlString(xmlText, url);
                    if (!parsed || !parsed.items || parsed.items.length === 0) throw new Error('Ungültiges XML von allorigins/raw');
                    return parsed.items;
                })(),
                // 4. codetabs proxy (Raw XML)
                (async () => {
                    const res = await fetchWithTimeout(`https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`, 12000);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const xmlText = await res.text();
                    const parsed = parseRssXmlString(xmlText, url);
                    if (!parsed || !parsed.items || parsed.items.length === 0) throw new Error('Ungültiges XML von codetabs');
                    return parsed.items;
                })(),
                // 5. cors.lol proxy (Raw XML)
                (async () => {
                    const res = await fetchWithTimeout(`https://api.cors.lol/?url=${encodeURIComponent(url)}`, 12000);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const xmlText = await res.text();
                    const parsed = parseRssXmlString(xmlText, url);
                    if (!parsed || !parsed.items || parsed.items.length === 0) throw new Error('Ungültiges XML von cors.lol');
                    return parsed.items;
                })(),
                // 6. rss2json.com via JSONP (<script>-Tag, frei von CORS-Blockaden auf file://)
                fetchRss2JsonViaJsonp(url, 12000)
            ];

            try {
                const winningItems = await Promise.any(racePromises);
                abortRemaining();
                if (winningItems && winningItems.length > 0) {
                    saveRssCacheToStorage(url, winningItems);
                    return winningItems;
                }
            } catch (err) {
                abortRemaining();
            }

            // Falls alle Netzwerk-Proxies gerade überlastet sind, aber noch ältere Einträge im Cache liegen, diese als Fallback nutzen!
            if (rssFeedCache.has(url)) {
                return rssFeedCache.get(url).items;
            }

            console.warn(`Konnte RSS-Feed nach mehreren Versuchen nicht laden: ${url}`);
            return [];
        }, highPriority);

        rssPendingRequests.set(url, requestPromise);
        try {
            return await requestPromise;
        } finally {
            rssPendingRequests.delete(url);
        }
    }

    // --- NEU: RSS-FEED-WIDGET FUNKTIONALITÄT ---
    function setupRssWidget(widget, options = {}) {
        const contentArea = widget.querySelector('.rss-content-area');
        const footerStatusEl = widget.querySelector('.rss-footer-status');

        // 1. Zustand des Widgets initialisieren
        widget.rssState = {
            feeds: options.feeds || [], // Liste der Feed-URLs
            intervalId: null,
            // Die fetchFeeds-Funktion wird am Zustand gespeichert, damit sie von außen (z.B. per Button) aufgerufen werden kann.
            fetchFeeds: null,
            setFooterStatus: null,
            updateEmptyState: null
        };
        const state = widget.rssState;

        let footerStatusTimeout = null;
        state.setFooterStatus = (msg, durationMs = 3500) => {
            if (!footerStatusEl) return;
            footerStatusEl.textContent = msg || '';
            clearTimeout(footerStatusTimeout);
            if (msg && durationMs > 0) {
                footerStatusTimeout = setTimeout(() => {
                    if (footerStatusEl.textContent === msg) {
                        footerStatusEl.textContent = '';
                    }
                }, durationMs);
            }
        };

        state.updateEmptyState = () => {
            const existingEmptyNote = contentArea.querySelector('.rss-all-hidden-note');
            const allItems = contentArea.querySelectorAll('.rss-item-widget');
            const visibleItems = contentArea.querySelectorAll('.rss-item-widget:not(.hidden-read)');
            if (allItems.length > 0 && visibleItems.length === 0) {
                if (!existingEmptyNote) {
                    const note = document.createElement('div');
                    note.className = 'rss-placeholder rss-all-hidden-note';
                    note.textContent = 'All read feeds have been hidden.';
                    contentArea.appendChild(note);
                }
            } else if (existingEmptyNote) {
                existingEmptyNote.remove();
            }
        };

        // NEU: Event-Listener: 1. Klick streicht die Nachricht durch (markiert als gelesen),
        // erst der 2. Klick auf eine bereits durchgestrichene Nachricht öffnet den Link im neuen Tab!
        contentArea.addEventListener('click', e => {
            const link = e.target.closest('a');
            if (link && link.href) {
                const itemWidget = link.closest('.rss-item-widget');
                if (itemWidget && !itemWidget.classList.contains('read')) {
                    // 1. Klick: Öffnen des Links verhindern, stattdessen nur durchstreichen & speichern
                    e.preventDefault();
                    itemWidget.classList.add('read');

                    // Speichere den gelesenen Status persistent
                    let readLinks = JSON.parse(localStorage.getItem('clavisRssReadLinks')) || [];
                    if (!readLinks.includes(link.href)) {
                        readLinks.push(link.href);
                        // Begrenze die Liste, um den Speicher nicht zu überlasten (letzte 500)
                        if (readLinks.length > 500) {
                            readLinks = readLinks.slice(readLinks.length - 500);
                        }
                        localStorage.setItem('clavisRssReadLinks', JSON.stringify(readLinks));
                    }
                }
                // Wenn itemWidget bereits die Klasse 'read' hat (2. Klick), wird e.preventDefault() NICHT aufgerufen
                // und der Browser öffnet den Artikel ganz normal im neuen Tab.
            }
        });

        // 2. Funktion zum Darstellen der Nachrichten-Items
        const renderRssItems = (items) => {
            contentArea.innerHTML = ''; // Vorherigen Inhalt leeren
            if (items.length === 0) {
                contentArea.innerHTML = `<div class="rss-placeholder">No news items found.</div>`;
                return;
            }
            // NEU: Lade die Liste der gelesenen und ausgeblendeten Links EINMAL vor der Schleife
            const readLinks = JSON.parse(localStorage.getItem('clavisRssReadLinks')) || [];
            const hiddenLinks = JSON.parse(localStorage.getItem('clavisRssHiddenLinks')) || [];
            items.forEach(item => {
                const isRead = readLinks.includes(item.link);
                const isHidden = hiddenLinks.includes(item.link);
                const itemDiv = document.createElement('div');
                itemDiv.className = `rss-item-widget ${isRead ? 'read' : ''} ${isHidden ? 'hidden-read' : ''}`.trim();

                // Datum lesbar formatieren (mit Fallback, falls kein gültiges Datum im Feed vorhanden ist)
                const parsedDate = item.pubDate ? new Date(item.pubDate) : null;
                const dateHtml = (parsedDate && !isNaN(parsedDate.getTime()))
                    ? `<span class="rss-item-date">${parsedDate.toLocaleString('en-US', {
                        month: '2-digit', day: '2-digit', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true
                    })}</span>`
                    : '';

                itemDiv.innerHTML = `
                    <a href="${item.link}" target="_blank" rel="noopener noreferrer" title="${item.title}">
                        <span class="rss-item-source">${item.feedTitle}</span>
                        <strong class="rss-item-title">${item.title}</strong>
                        ${dateHtml}
                    </a>
                `;
                contentArea.appendChild(itemDiv);
            });
            state.updateEmptyState();
        };

        // 3. Die Hauptfunktion zum Abrufen und Verarbeiten der Feeds
        state.fetchFeeds = async (forceRefresh = false) => {
            contentArea.innerHTML = `<div class="rss-loading-message">Loading feeds...</div>`;
            if (!state.feeds || state.feeds.length === 0) {
                contentArea.innerHTML = `<div class="rss-placeholder">No feeds configured. Please manage via ☰.</div>`;
                return;
            }

            const fetchPromises = state.feeds.map(url => fetchSingleRssFeed(url, forceRefresh));

            const results = await Promise.all(fetchPromises);
            const allItems = results.flat(); // Macht aus [[item1, item2], [item3]] -> [item1, item2, item3]

            // Sortiert alle Nachrichten nach Datum, die neuesten zuerst (falls Datum vorhanden)
            allItems.sort((a, b) => {
                const timeA = a.pubDate ? new Date(a.pubDate).getTime() : 0;
                const timeB = b.pubDate ? new Date(b.pubDate).getTime() : 0;
                return (isNaN(timeB) ? 0 : timeB) - (isNaN(timeA) ? 0 : timeA);
            });

            renderRssItems(allItems);
        };

        // 4. Automatische Aktualisierung einrichten und initialen Abruf starten
        if (state.intervalId) clearInterval(state.intervalId);
        state.intervalId = setInterval(() => {
            const parentTabContent = widget.closest('.tab-content');
            if (!document.hidden && parentTabContent && parentTabContent.classList.contains('active')) {
                state.fetchFeeds(true);
            }
        }, 30 * 60 * 1000); // Alle 30 Minuten (nur wenn Tab sichtbar und aktiv ist)

        // Lazy-Loading: Wenn das Widget auf einem inaktiven Tab liegt (z.B. Tab "News"),
        // wird es erst abgerufen, sobald der Nutzer tatsächlich auf diesen Tab klickt.
        const parentTabContent = widget.closest('.tab-content');
        if (!parentTabContent || parentTabContent.classList.contains('active')) {
            state.needsInitialFetch = false;
            state.fetchFeeds(); // Sofort abrufen, da im aktiven Tab
        } else {
            state.needsInitialFetch = true;
            contentArea.innerHTML = `<div class="rss-loading-message">Loading feeds when tab is opened...</div>`;
        }
    }

    // --- NEW: YOUTUBE RSS FEED WIDGET (AUTO FEED DETECTION, INOREADER-STYLE PLAYER, MARK READ & HIDE) ---

    function escapeYtRssHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function getYtRssStoredIds(storageKey) {
        try {
            const parsed = JSON.parse(localStorage.getItem(storageKey));
            return Array.isArray(parsed) ? parsed : [];
        } catch (e) {
            return [];
        }
    }

    function saveYtRssStoredIds(storageKey, ids) {
        const clean = Array.isArray(ids) ? ids : [];
        const trimmed = clean.length > 800 ? clean.slice(clean.length - 800) : clean;
        try {
            localStorage.setItem(storageKey, JSON.stringify(trimmed));
        } catch (e) {}
        return trimmed;
    }

    function getYtVideoKey(item) {
        if (!item) return '';
        return item.videoId || item.link || '';
    }

    function extractYouTubeVideoId(raw) {
        if (!raw) return '';
        const text = String(raw).trim();
        const ytColonMatch = text.match(/^yt:video:([a-zA-Z0-9_-]{11})$/i);
        if (ytColonMatch) return ytColonMatch[1];
        try {
            const urlObj = new URL(text.startsWith('http') ? text : `https://${text}`);
            const host = urlObj.hostname.replace(/^www\./i, '').toLowerCase();
            if (host === 'youtu.be') {
                const seg = urlObj.pathname.replace(/^\/+/, '').split('/')[0];
                if (/^[a-zA-Z0-9_-]{11}$/.test(seg)) return seg;
            }
            const vParam = urlObj.searchParams.get('v');
            if (vParam && /^[a-zA-Z0-9_-]{11}$/.test(vParam)) return vParam;
            const pathMatch = urlObj.pathname.match(/^\/(?:shorts|live|embed|v)\/([a-zA-Z0-9_-]{11})/i);
            if (pathMatch) return pathMatch[1];
        } catch (e) {}
        const fallbackMatch = text.match(/(?:[?&]v=|youtu\.be\/|\/shorts\/|\/live\/|\/embed\/)([a-zA-Z0-9_-]{11})/i);
        return fallbackMatch ? fallbackMatch[1] : '';
    }

    function formatYtRssDate(pubDate) {
        if (!pubDate) return '';
        const parsed = new Date(pubDate);
        if (isNaN(parsed.getTime())) return '';
        return parsed.toLocaleString('en-US', {
            month: '2-digit', day: '2-digit', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true
        });
    }

    function formatYtRssViews(views) {
        const num = Number(views);
        if (!Number.isFinite(num) || num <= 0) return '';
        return `${num.toLocaleString('en-US')} ${num === 1 ? 'view' : 'views'}`;
    }

    function normalizeYouTubeFeedEntry(entry) {
        if (!entry) return null;
        if (typeof entry === 'string') {
            const url = entry.trim();
            if (!url) return null;
            const isPlaylist = /playlist_id=/i.test(url);
            return {
                url,
                title: isPlaylist ? 'YouTube Playlist' : 'YouTube Channel',
                kind: isPlaylist ? 'playlist' : 'channel',
                sourceInput: url
            };
        }
        if (typeof entry === 'object' && entry.url) {
            const url = String(entry.url).trim();
            if (!url) return null;
            const isPlaylist = entry.kind === 'playlist' || /playlist_id=/i.test(url);
            return {
                url,
                title: (entry.title && String(entry.title).trim()) || (isPlaylist ? 'YouTube Playlist' : 'YouTube Channel'),
                kind: isPlaylist ? 'playlist' : 'channel',
                sourceInput: entry.sourceInput ? String(entry.sourceInput).trim() : url
            };
        }
        return null;
    }

    function extractYouTubeChannelIdFromHtml(html) {
        if (!html || typeof html !== 'string') return '';
        const patterns = [
            /<link[^>]+rel=["']alternate["'][^>]+type=["']application\/rss\+xml["'][^>]+href=["'][^"']*channel_id=(UC[a-zA-Z0-9_-]{20,26})["']/i,
            /<link[^>]+type=["']application\/rss\+xml["'][^>]+href=["'][^"']*channel_id=(UC[a-zA-Z0-9_-]{20,26})["']/i,
            /feeds\/videos\.xml\?channel_id=(UC[a-zA-Z0-9_-]{20,26})/i,
            /<meta[^>]+itemprop=["']identifier["'][^>]+content=["'](UC[a-zA-Z0-9_-]{20,26})["']/i,
            /<link[^>]+rel=["']canonical["'][^>]+href=["']https?:\/\/(?:www\.)?youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{20,26})["']/i,
            /"externalId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,26})"/,
            /"channelId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,26})"/,
            /"browseId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,26})"/,
            /https?:\/\/(?:www\.)?youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{20,26})/i
        ];
        for (const regex of patterns) {
            const m = html.match(regex);
            if (m && m[1]) return m[1];
        }
        return '';
    }

    function extractYouTubeTitleFromHtml(html) {
        if (!html || typeof html !== 'string') return '';
        const metaPatterns = [
            /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i,
            /<meta[^>]+itemprop=["']name["'][^>]+content=["']([^"']+)["']/i,
            /<title>([^<]+)<\/title>/i
        ];
        for (const regex of metaPatterns) {
            const m = html.match(regex);
            if (m && m[1]) {
                const txt = document.createElement('textarea');
                txt.innerHTML = m[1].trim();
                const cleaned = txt.value.replace(/\s*-\s*YouTube\s*$/i, '').trim();
                if (cleaned && !/^before you continue/i.test(cleaned) && !/^bevor sie zu youtube/i.test(cleaned)) {
                    return cleaned;
                }
            }
        }
        return '';
    }

    const CLAVIS_YOUTUBE_RESOLVER_URL = 'https://clavis-yt-resolver.bennyclavis.workers.dev';

    async function resolveYouTubeChannelViaWorker(rawInput, timeoutMs = 8000) {
        const query = String(rawInput || '').trim();
        if (!query || !CLAVIS_YOUTUBE_RESOLVER_URL) return null;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(`${CLAVIS_YOUTUBE_RESOLVER_URL}/?q=${encodeURIComponent(query)}`, {
                signal: controller.signal,
                headers: { Accept: 'application/json' }
            });
            const data = await res.json().catch(() => null);
            if (res.ok && data && data.ok && typeof data.channelId === 'string' && /^UC[a-zA-Z0-9_-]{20,26}$/.test(data.channelId)) {
                return {
                    ok: true,
                    channelId: data.channelId,
                    title: (data.title && String(data.title).trim()) || data.channelId,
                    feedUrl: data.feedUrl || `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(data.channelId)}`,
                    source: data.source || 'worker'
                };
            }
            if (res.status === 404 && data && data.ok === false) {
                return {
                    ok: false,
                    notFound: true,
                    error: (data.error && String(data.error).trim()) || ''
                };
            }
            return null;
        } catch (e) {
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    async function fetchYouTubePageChannelInfoViaProxies(pageUrl) {
        const activeControllers = [];
        const fetchWithTimeout = async (targetUrl, timeoutMs = 13000) => {
            const controller = new AbortController();
            activeControllers.push(controller);
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
                return await fetch(targetUrl, { signal: controller.signal });
            } finally {
                clearTimeout(timer);
            }
        };
        const abortRemaining = () => {
            activeControllers.forEach(c => { try { c.abort(); } catch (e) {} });
        };

        const urlWithUcbcb = pageUrl.includes('?') ? `${pageUrl}&ucbcb=1` : `${pageUrl}?ucbcb=1`;
        const candidates = [
            { mode: 'raw', url: `https://api.allorigins.win/raw?url=${encodeURIComponent(urlWithUcbcb)}` },
            { mode: 'json', url: `https://api.allorigins.win/get?url=${encodeURIComponent(pageUrl)}` },
            { mode: 'raw', url: `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(urlWithUcbcb)}` },
            { mode: 'raw', url: `https://api.cors.lol/?url=${encodeURIComponent(pageUrl)}` },
            { mode: 'raw', url: `https://api.allorigins.win/raw?url=${encodeURIComponent(pageUrl)}` }
        ];

        const tasks = candidates.map(async (cand) => {
            const res = await fetchWithTimeout(cand.url, 13000);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            let html = '';
            if (cand.mode === 'json') {
                const json = await res.json();
                html = decodeProxyContents(json && json.contents);
            } else {
                html = decodeProxyContents(await res.text());
            }
            const channelId = extractYouTubeChannelIdFromHtml(html);
            if (!channelId) throw new Error('No channel_id found in HTML');
            return {
                channelId,
                title: extractYouTubeTitleFromHtml(html)
            };
        });

        try {
            const winner = await Promise.any(tasks);
            abortRemaining();
            return winner;
        } catch (err) {
            abortRemaining();
            return null;
        }
    }

    async function fetchYouTubeOembedInfo(videoUrl) {
        const oembedEndpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`;
        const urlsToTry = [
            { direct: true, url: oembedEndpoint },
            { direct: false, jsonWrap: true, url: `https://api.allorigins.win/get?url=${encodeURIComponent(oembedEndpoint)}` },
            { direct: false, jsonWrap: false, url: `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(oembedEndpoint)}` }
        ];
        for (const attempt of urlsToTry) {
            try {
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), 7000);
                const res = await fetch(attempt.url, { signal: ctrl.signal });
                clearTimeout(timer);
                if (!res.ok) continue;
                let data = null;
                if (attempt.jsonWrap) {
                    const wrapped = await res.json();
                    data = JSON.parse(decodeProxyContents(wrapped && wrapped.contents));
                } else {
                    data = await res.json();
                }
                if (data && (data.author_url || data.author_name)) {
                    return data;
                }
            } catch (e) {}
        }
        return null;
    }

    // Automatically resolves the official YouTube RSS feed URL for channels (@handle, /channel/, /user/, /c/, video links) and playlists
    async function resolveYouTubeFeedSource(rawInput) {
        const input = String(rawInput || '').trim();
        if (!input) {
            throw new Error('Please enter a YouTube channel URL, playlist URL, @handle, or ID.');
        }

        // 1. Direct channel ID (UC...)
        if (/^UC[a-zA-Z0-9_-]{20,26}$/.test(input)) {
            return {
                url: `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(input)}`,
                title: input,
                kind: 'channel',
                sourceInput: input
            };
        }

        // 2. Direct playlist ID (PL..., UU..., FL..., OLAK5uy_...)
        if (/^(?:PL|UU|FL|OLAK5uy_)[a-zA-Z0-9_-]{10,}$/.test(input)) {
            return {
                url: `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(input)}`,
                title: input,
                kind: 'playlist',
                sourceInput: input
            };
        }

        // 3. Shorthand @handle (e.g. "@NASA") -> build full YouTube URL
        let candidateUrl = input;
        if (/^@[^/?#\s]{2,}$/.test(input)) {
            candidateUrl = `https://www.youtube.com/${input}`;
        } else if (!/^https?:\/\//i.test(input)) {
            candidateUrl = `https://${input}`;
        }

        let urlObj;
        try {
            urlObj = new URL(candidateUrl);
        } catch (e) {
            throw new Error('Invalid input. Please paste a valid YouTube URL, @handle, or channel/playlist ID.');
        }

        const host = urlObj.hostname.replace(/^www\./i, '').toLowerCase();
        const isYouTubeHost = host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtu.be' || host === 'youtube-nocookie.com';
        if (!isYouTubeHost) {
            throw new Error('Please enter a YouTube link (youtube.com or youtu.be), @handle, or channel/playlist ID.');
        }

        // 4. Already a direct YouTube RSS feed URL
        if (urlObj.pathname.toLowerCase().includes('/feeds/videos.xml')) {
            const channelId = urlObj.searchParams.get('channel_id');
            const playlistId = urlObj.searchParams.get('playlist_id');
            const user = urlObj.searchParams.get('user');
            if (playlistId) {
                return {
                    url: `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(playlistId)}`,
                    title: playlistId,
                    kind: 'playlist',
                    sourceInput: input
                };
            }
            if (channelId) {
                return {
                    url: `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`,
                    title: channelId,
                    kind: 'channel',
                    sourceInput: input
                };
            }
            if (user) {
                return {
                    url: `https://www.youtube.com/feeds/videos.xml?user=${encodeURIComponent(user)}`,
                    title: user,
                    kind: 'channel',
                    sourceInput: input
                };
            }
        }

        // 5. Playlist URL (?list=...) - convert regular playlists directly (no proxy needed)
        const listParam = urlObj.searchParams.get('list');
        const isPlaylistPage = urlObj.pathname.toLowerCase().startsWith('/playlist');
        const isEphemeralMix = listParam && (/^(?:WL|LL|LM)$/i.test(listParam) || /^RD/i.test(listParam));
        if (listParam && (isPlaylistPage || !isEphemeralMix)) {
            return {
                url: `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(listParam)}`,
                title: `Playlist (${listParam})`,
                kind: 'playlist',
                sourceInput: input
            };
        }

        // 6. Direct channel ID in URL (/channel/UC...)
        const channelPathMatch = urlObj.pathname.match(/\/channel\/(UC[a-zA-Z0-9_-]{20,26})/i);
        if (channelPathMatch) {
            const channelId = channelPathMatch[1];
            return {
                url: `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`,
                title: channelId,
                kind: 'channel',
                sourceInput: input
            };
        }

        // 7. Legacy /user/NAME URL (tries to resolve channel_id first, falls back to ?user=NAME)
        const userPathMatch = urlObj.pathname.match(/^\/user\/([^/?#]+)/i);
        if (userPathMatch) {
            const username = decodeURIComponent(userPathMatch[1]);
            const userPageUrl = `https://www.youtube.com/user/${encodeURIComponent(username)}`;
            const workerRes = await resolveYouTubeChannelViaWorker(userPageUrl);
            if (workerRes && workerRes.ok) {
                return {
                    url: workerRes.feedUrl,
                    title: workerRes.title || username,
                    kind: 'channel',
                    sourceInput: input
                };
            }
            if (!(workerRes && workerRes.notFound)) {
                const resolved = await fetchYouTubePageChannelInfoViaProxies(userPageUrl);
                if (resolved && resolved.channelId) {
                    return {
                        url: `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(resolved.channelId)}`,
                        title: resolved.title || username,
                        kind: 'channel',
                        sourceInput: input
                    };
                }
            }
            return {
                url: `https://www.youtube.com/feeds/videos.xml?user=${encodeURIComponent(username)}`,
                title: username,
                kind: 'channel',
                sourceInput: input
            };
        }

        // 8. Single video link -> automatically resolve its channel
        const videoId = extractYouTubeVideoId(candidateUrl);
        if (videoId) {
            const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
            const workerRes = await resolveYouTubeChannelViaWorker(watchUrl);
            if (workerRes && workerRes.ok) {
                return {
                    url: workerRes.feedUrl,
                    title: workerRes.title || workerRes.channelId,
                    kind: 'channel',
                    sourceInput: input
                };
            }
            if (workerRes && workerRes.notFound) {
                throw new Error('No YouTube channel could be found for this video.');
            }
            const [oembed, directHtmlInfo] = await Promise.all([
                fetchYouTubeOembedInfo(watchUrl),
                fetchYouTubePageChannelInfoViaProxies(watchUrl)
            ]);
            if (directHtmlInfo && directHtmlInfo.channelId) {
                return {
                    url: `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(directHtmlInfo.channelId)}`,
                    title: (oembed && oembed.author_name) || directHtmlInfo.title || directHtmlInfo.channelId,
                    kind: 'channel',
                    sourceInput: input
                };
            }
            if (oembed && oembed.author_url) {
                const authorChMatch = oembed.author_url.match(/\/channel\/(UC[a-zA-Z0-9_-]{20,26})/i);
                if (authorChMatch) {
                    return {
                        url: `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(authorChMatch[1])}`,
                        title: oembed.author_name || authorChMatch[1],
                        kind: 'channel',
                        sourceInput: input
                    };
                }
                const authorInfo = await fetchYouTubePageChannelInfoViaProxies(oembed.author_url);
                if (authorInfo && authorInfo.channelId) {
                    return {
                        url: `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(authorInfo.channelId)}`,
                        title: oembed.author_name || authorInfo.title || authorInfo.channelId,
                        kind: 'channel',
                        sourceInput: input
                    };
                }
            }
            throw new Error(
                'Could not automatically resolve the channel ID from this video link right now. ' +
                'Tip: Open the channel on YouTube → Description ("...more") → "Share channel" → "Copy channel ID" and paste the UC... ID here.'
            );
        }

        // 9. Modern @handle URL (/@Name) or custom URL (/c/Name or /Name)
        let canonicalPageUrl = '';
        const handleMatch = urlObj.pathname.match(/^\/(@[^/?#]+)/);
        const customCMatch = urlObj.pathname.match(/^\/c\/([^/?#]+)/i);
        const genericSegMatch = urlObj.pathname.match(/^\/([^/?#]+)/);
        if (handleMatch) {
            canonicalPageUrl = `https://www.youtube.com/${handleMatch[1]}`;
        } else if (customCMatch) {
            canonicalPageUrl = `https://www.youtube.com/c/${customCMatch[1]}`;
        } else if (genericSegMatch && !['watch', 'results', 'feed', 'gaming', 'shorts', 'playlist'].includes(genericSegMatch[1].toLowerCase())) {
            canonicalPageUrl = `https://www.youtube.com/${genericSegMatch[1]}`;
        }

        if (!canonicalPageUrl) {
            throw new Error('Could not match this YouTube link to a channel or playlist.');
        }

        const workerPageRes = await resolveYouTubeChannelViaWorker(canonicalPageUrl);
        if (workerPageRes && workerPageRes.ok) {
            return {
                url: workerPageRes.feedUrl,
                title: workerPageRes.title || (handleMatch ? handleMatch[1] : input),
                kind: 'channel',
                sourceInput: input
            };
        }
        if (workerPageRes && workerPageRes.notFound) {
            throw new Error('No YouTube channel could be found for this link.');
        }

        const pageInfo = await fetchYouTubePageChannelInfoViaProxies(canonicalPageUrl);
        if (pageInfo && pageInfo.channelId) {
            return {
                url: `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(pageInfo.channelId)}`,
                title: pageInfo.title || (handleMatch ? handleMatch[1] : input),
                kind: 'channel',
                sourceInput: input
            };
        }

        throw new Error(
            'Could not automatically detect the RSS feed path for this channel link right now (YouTube temporarily blocks proxy requests). ' +
            'Tip: Open the channel on YouTube → Channel description ("...more") → "Share channel" → "Copy channel ID" and paste the copied ID (starts with UC...) here.'
        );
    }

    // Parses a YouTube Atom feed (videos.xml) including video ID, thumbnail, channel name, description, and view counts
    function parseYouTubeAtomXml(rawInput, feedUrl, feedKind = 'channel') {
        let xmlString = decodeProxyContents(rawInput);
        if (!xmlString || typeof xmlString !== 'string') return null;

        const firstBracket = xmlString.indexOf('<');
        if (firstBracket > 0) {
            xmlString = xmlString.substring(firstBracket);
        } else if (firstBracket === -1) {
            return null;
        }

        const parser = new DOMParser();
        let xmlDoc = parser.parseFromString(xmlString, 'text/xml');
        if (xmlDoc.getElementsByTagName('parsererror').length > 0) {
            const sanitizedXml = xmlString.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');
            xmlDoc = parser.parseFromString(sanitizedXml, 'text/xml');
        }

        let feedTitle = '';
        const feedNodes = xmlDoc.getElementsByTagName('feed');
        if (feedNodes.length > 0) {
            feedTitle = getFirstChildText(feedNodes[0], ['title']);
        }
        if (!feedTitle) {
            feedTitle = feedKind === 'playlist' ? 'YouTube Playlist' : 'YouTube Channel';
        }

        const items = [];
        const entryNodes = Array.from(xmlDoc.getElementsByTagName('entry'));
        entryNodes.forEach(node => {
            const title = getFirstChildText(node, ['title']);
            if (!title) return;

            let link = '';
            const linkNodes = Array.from(node.getElementsByTagName('link'));
            for (const ln of linkNodes) {
                const rel = ln.getAttribute('rel');
                const href = ln.getAttribute('href');
                if (href && (!rel || rel === 'alternate')) {
                    link = href.trim();
                    break;
                }
            }

            let videoId = getFirstChildText(node, ['videoid', 'yt:videoid']);
            if (!videoId) {
                videoId = extractYouTubeVideoId(link) || extractYouTubeVideoId(getFirstChildText(node, ['id']));
            }
            if (!link && videoId) {
                link = `https://www.youtube.com/watch?v=${videoId}`;
            }

            let author = '';
            const authorNodes = node.getElementsByTagName('author');
            if (authorNodes.length > 0) {
                author = getFirstChildText(authorNodes[0], ['name']);
            }
            if (!author) author = feedTitle;

            const pubDate = getFirstChildText(node, ['published', 'updated']);

            let thumbnail = '';
            let description = '';
            let views = 0;
            const allDescendants = Array.from(node.getElementsByTagName('*'));
            for (const el of allDescendants) {
                const lname = (el.localName || el.nodeName || '').toLowerCase();
                if (!thumbnail && (lname === 'thumbnail' || lname === 'media:thumbnail')) {
                    const thumbUrl = el.getAttribute('url');
                    if (thumbUrl) thumbnail = thumbUrl.trim();
                } else if (!description && (lname === 'description' || lname === 'media:description')) {
                    const descText = (el.textContent || '').trim();
                    if (descText) description = descText;
                } else if (!views && (lname === 'statistics' || lname === 'media:statistics')) {
                    const vAttr = el.getAttribute('views');
                    if (vAttr && !isNaN(Number(vAttr))) views = Number(vAttr);
                }
            }
            if (!thumbnail && videoId) {
                thumbnail = `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
            }

            const isShort = /\/shorts\//i.test(link);
            items.push({
                videoId,
                title,
                link: link || '#',
                pubDate,
                author,
                feedTitle,
                feedUrl,
                feedKind,
                thumbnail,
                description: description.length > 600 ? `${description.slice(0, 600)}…` : description,
                views,
                isShort
            });
        });

        // Regex fallback in case DOMParser returned no <entry> nodes despite sanitization
        if (items.length === 0) {
            const entryRegex = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
            let match;
            while ((match = entryRegex.exec(xmlString)) !== null) {
                const block = match[1];
                const titleM = block.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i);
                if (!titleM) continue;
                const txt = document.createElement('textarea');
                txt.innerHTML = titleM[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
                const title = txt.value.trim();
                if (!title) continue;

                const hrefM = block.match(/<link[^>]+href=["']([^"']+)["']/i);
                const vidM = block.match(/<yt:videoId>([^<]+)<\/yt:videoId>/i);
                const link = hrefM ? hrefM[1].trim() : (vidM ? `https://www.youtube.com/watch?v=${vidM[1].trim()}` : '#');
                const videoId = vidM ? vidM[1].trim() : extractYouTubeVideoId(link);
                const authorM = block.match(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/i);
                const pubM = block.match(/<(?:published|updated)>([^<]+)<\/(?:published|updated)>/i);
                const thumbM = block.match(/<media:thumbnail[^>]+url=["']([^"']+)["']/i);
                const descM = block.match(/<media:description>([\s\S]*?)<\/media:description>/i);

                let author = feedTitle;
                if (authorM && authorM[1]) {
                    txt.innerHTML = authorM[1].trim();
                    author = txt.value.trim() || feedTitle;
                }
                let description = '';
                if (descM && descM[1]) {
                    txt.innerHTML = descM[1].trim();
                    description = txt.value.trim();
                }

                items.push({
                    videoId,
                    title,
                    link,
                    pubDate: pubM ? pubM[1].trim() : '',
                    author,
                    feedTitle,
                    feedUrl,
                    feedKind,
                    thumbnail: thumbM ? thumbM[1].trim() : (videoId ? `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg` : ''),
                    description: description.length > 600 ? `${description.slice(0, 600)}…` : description,
                    views: 0,
                    isShort: /\/shorts\//i.test(link)
                });
            }
        }

        return items.length > 0 ? { feedTitle, items } : null;
    }

    function mapRss2JsonItemsToYouTube(data, feedUrl, feedKind = 'channel') {
        if (!data || data.status !== 'ok' || !Array.isArray(data.items) || data.items.length === 0) {
            return null;
        }
        const feedTitle = (data.feed && data.feed.title)
            ? data.feed.title.trim()
            : (feedKind === 'playlist' ? 'YouTube Playlist' : 'YouTube Channel');
        const items = data.items.map(item => {
            const link = item.link || '#';
            const videoId = extractYouTubeVideoId(link) || extractYouTubeVideoId(item.guid);
            const thumbnail = item.thumbnail || (videoId ? `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg` : '');
            const plainDesc = (item.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            return {
                videoId,
                title: item.title || 'YouTube Video',
                link,
                pubDate: item.pubDate || '',
                author: (item.author && item.author.trim()) || feedTitle,
                feedTitle,
                feedUrl,
                feedKind,
                thumbnail,
                description: plainDesc.length > 600 ? `${plainDesc.slice(0, 600)}…` : plainDesc,
                views: 0,
                isShort: /\/shorts\//i.test(link)
            };
        });
        return { feedTitle, items };
    }

    function fetchYouTubeRss2JsonViaJsonp(url, feedKind = 'channel', timeoutMs = 12000) {
        return new Promise((resolve, reject) => {
            const callbackName = `clavisYtRssJsonp_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
            const script = document.createElement('script');
            let timer = null;

            const cleanup = () => {
                if (timer) clearTimeout(timer);
                try { delete window[callbackName]; } catch (e) { window[callbackName] = undefined; }
                if (script.parentNode) script.parentNode.removeChild(script);
            };

            window[callbackName] = (data) => {
                cleanup();
                const mapped = mapRss2JsonItemsToYouTube(data, url, feedKind);
                if (mapped && mapped.items.length > 0) {
                    resolve(mapped);
                } else {
                    reject(new Error('JSONP returned no YouTube entries'));
                }
            };

            script.onerror = () => {
                cleanup();
                reject(new Error('JSONP script error'));
            };

            timer = setTimeout(() => {
                cleanup();
                reject(new Error('JSONP timeout'));
            }, timeoutMs);

            script.src = `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(url)}&callback=${callbackName}`;
            document.head.appendChild(script);
        });
    }

    function saveYtRssCacheToStorage(url, result) {
        const entry = {
            timestamp: Date.now(),
            feedTitle: result.feedTitle || '',
            items: (result.items || []).slice(0, 15)
        };
        ytRssFeedCache.set(url, entry);
        try {
            const existing = JSON.parse(localStorage.getItem('clavisYtRssItemCache')) || {};
            existing[url] = entry;
            const keys = Object.keys(existing);
            if (keys.length > 30) {
                delete existing[keys[0]];
            }
            localStorage.setItem('clavisYtRssItemCache', JSON.stringify(existing));
        } catch (e) {}
    }

    async function fetchSingleYouTubeFeed(feedEntry, forceRefresh = false) {
        const normalized = normalizeYouTubeFeedEntry(feedEntry);
        if (!normalized) return { feedTitle: '', items: [] };
        const url = normalized.url;
        const feedKind = normalized.kind;

        if (!forceRefresh && ytRssFeedCache.has(url)) {
            const cached = ytRssFeedCache.get(url);
            if (Date.now() - cached.timestamp < RSS_CACHE_DURATION_MS) {
                return { feedTitle: cached.feedTitle || normalized.title, items: cached.items };
            }
        }

        if (!forceRefresh && ytRssPendingRequests.has(url)) {
            return ytRssPendingRequests.get(url);
        }

        const requestPromise = enqueueRssTask(async () => {
            const activeControllers = [];
            const fetchWithTimeout = async (targetUrl, timeoutMs = 14000) => {
                const controller = new AbortController();
                activeControllers.push(controller);
                const timer = setTimeout(() => controller.abort(), timeoutMs);
                try {
                    return await fetch(targetUrl, { signal: controller.signal });
                } finally {
                    clearTimeout(timer);
                }
            };
            const abortRemaining = () => {
                activeControllers.forEach(c => { try { c.abort(); } catch (e) {} });
            };

            const racePromises = [
                // 1. allorigins/get (returns full YouTube Atom XML incl. yt:videoId & media:description)
                (async () => {
                    const res = await fetchWithTimeout(`https://api.allorigins.win/get?url=${encodeURIComponent(url)}`, 15000);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const data = await res.json();
                    const parsed = parseYouTubeAtomXml(data && data.contents, url, feedKind);
                    if (!parsed || !parsed.items.length) throw new Error('Invalid YouTube XML (allorigins/get)');
                    return parsed;
                })(),
                // 2. allorigins/raw
                (async () => {
                    const res = await fetchWithTimeout(`https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`, 15000);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const xmlText = await res.text();
                    const parsed = parseYouTubeAtomXml(xmlText, url, feedKind);
                    if (!parsed || !parsed.items.length) throw new Error('Invalid YouTube XML (allorigins/raw)');
                    return parsed;
                })(),
                // 3. codetabs proxy
                (async () => {
                    const res = await fetchWithTimeout(`https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`, 12000);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const xmlText = await res.text();
                    const parsed = parseYouTubeAtomXml(xmlText, url, feedKind);
                    if (!parsed || !parsed.items.length) throw new Error('Invalid YouTube XML (codetabs)');
                    return parsed;
                })(),
                // 4. cors.lol proxy
                (async () => {
                    const res = await fetchWithTimeout(`https://api.cors.lol/?url=${encodeURIComponent(url)}`, 12000);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const xmlText = await res.text();
                    const parsed = parseYouTubeAtomXml(xmlText, url, feedKind);
                    if (!parsed || !parsed.items.length) throw new Error('Invalid YouTube XML (cors.lol)');
                    return parsed;
                })(),
                // 5. rss2json (Fetch fallback)
                (async () => {
                    const res = await fetchWithTimeout(`https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(url)}`, 12000);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const data = await res.json();
                    const mapped = mapRss2JsonItemsToYouTube(data, url, feedKind);
                    if (!mapped || !mapped.items.length) throw new Error('rss2json returned no YouTube videos');
                    return mapped;
                })(),
                // 6. rss2json JSONP fallback
                fetchYouTubeRss2JsonViaJsonp(url, feedKind, 12000)
            ];

            try {
                const winner = await Promise.any(racePromises);
                abortRemaining();
                if (winner && winner.items && winner.items.length > 0) {
                    saveYtRssCacheToStorage(url, winner);
                    return winner;
                }
            } catch (err) {
                abortRemaining();
            }

            if (ytRssFeedCache.has(url)) {
                const stale = ytRssFeedCache.get(url);
                return { feedTitle: stale.feedTitle || normalized.title, items: stale.items };
            }

            console.warn(`Could not load YouTube RSS feed: ${url}`);
            return { feedTitle: normalized.title, items: [] };
        }, false);

        ytRssPendingRequests.set(url, requestPromise);
        try {
            return await requestPromise;
        } finally {
            ytRssPendingRequests.delete(url);
        }
    }

    // Permanently hides all YouTube videos marked as read (strikethrough) — trash can action
    function hideReadYouTubeRssItems(widget) {
        if (!widget || widget.dataset.widgetType !== 'youtube-rss' || !widget.ytRssState) return;
        const state = widget.ytRssState;
        const readIds = new Set(getYtRssStoredIds('clavisYtRssReadIds'));
        const hiddenIds = getYtRssStoredIds('clavisYtRssHiddenIds');
        const hiddenSet = new Set(hiddenIds);

        const visibleItems = state.getVisibleItems();
        let hiddenNowCount = 0;
        visibleItems.forEach(item => {
            const key = getYtVideoKey(item);
            if (key && readIds.has(key) && !hiddenSet.has(key)) {
                hiddenIds.push(key);
                hiddenSet.add(key);
                hiddenNowCount++;
            }
        });

        if (hiddenNowCount === 0) {
            state.setFooterStatus('No read videos to hide.');
            return;
        }

        saveYtRssStoredIds('clavisYtRssHiddenIds', hiddenIds);
        state.renderAllViews();
        state.setFooterStatus(
            hiddenNowCount === 1 ? '1 read video hidden.' : `${hiddenNowCount} read videos hidden.`
        );
    }

    // Resets read and hidden status for all videos in this YouTube widget
    function markAllYouTubeRssAsUnread(widget) {
        if (!widget || widget.dataset.widgetType !== 'youtube-rss' || !widget.ytRssState) return;
        const state = widget.ytRssState;
        const itemKeys = new Set(state.items.map(getYtVideoKey).filter(Boolean));
        if (itemKeys.size === 0) return;

        const newRead = getYtRssStoredIds('clavisYtRssReadIds').filter(id => !itemKeys.has(id));
        const newHidden = getYtRssStoredIds('clavisYtRssHiddenIds').filter(id => !itemKeys.has(id));
        saveYtRssStoredIds('clavisYtRssReadIds', newRead);
        saveYtRssStoredIds('clavisYtRssHiddenIds', newHidden);

        state.renderAllViews();
        state.setFooterStatus('All videos shown as unread again.');
    }

    // Modal for managing YouTube channels & playlists with automatic RSS path detection
    function openYouTubeRssFeedManager(widget) {
        if (!widget || !widget.ytRssState) return;
        const state = widget.ytRssState;

        const overlay = document.createElement('div');
        overlay.className = 'rss-manager-overlay yt-rss-manager-overlay';

        const modal = document.createElement('div');
        modal.className = 'rss-manager-modal yt-rss-manager-modal';
        modal.innerHTML = `
            <h3>Manage YouTube Channels &amp; Playlists</h3>
            <p>Simply paste a YouTube channel link (<code>@Name</code>, <code>/channel/...</code>), playlist link, video link, or channel/playlist ID — the matching RSS feed will be detected automatically.</p>
            <div class="yt-rss-manager-hint">
                <strong>Supported formats:</strong> <code>youtube.com/@Channel</code> · <code>@Channel</code> · <code>youtube.com/playlist?list=PL...</code> · <code>youtube.com/watch?v=...</code> · <code>UC...</code> / <code>PL...</code>
            </div>
            <div class="rss-manager-input-area">
                <input type="text" class="rss-manager-url-input yt-rss-manager-input" placeholder="Paste https://www.youtube.com/@... or playlist link">
                <button type="button" class="rss-manager-add-btn yt-rss-manager-add-btn">Add</button>
            </div>
            <div class="yt-rss-manager-status" role="status" aria-live="polite"></div>
            <div class="yt-rss-manager-list-toolbar">
                <span>Reorder by dragging (⋮⋮) or ▲/▼:</span>
                <button type="button" class="yt-rss-manager-sort-az-btn" title="Sort subscribed channels &amp; playlists alphabetically">🔤 Sort A–Z</button>
            </div>
            <ul class="rss-manager-list yt-rss-manager-list"></ul>
            <button type="button" class="rss-manager-close-btn">Done</button>
        `;

        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        const listEl = modal.querySelector('.yt-rss-manager-list');
        const inputEl = modal.querySelector('.yt-rss-manager-input');
        const addBtn = modal.querySelector('.yt-rss-manager-add-btn');
        const statusEl = modal.querySelector('.yt-rss-manager-status');
        const sortAzBtn = modal.querySelector('.yt-rss-manager-sort-az-btn');
        const closeBtn = modal.querySelector('.rss-manager-close-btn');

        let isResolving = false;
        let sortAzAscending = true;
        let draggedFeedIndex = null;

        const setStatus = (type, message) => {
            statusEl.className = `yt-rss-manager-status ${type ? `show ${type}` : ''}`.trim();
            statusEl.textContent = message || '';
        };

        const moveFeed = (fromIdx, toIdx) => {
            if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= state.feeds.length || toIdx >= state.feeds.length) {
                return;
            }
            const [moved] = state.feeds.splice(fromIdx, 1);
            state.feeds.splice(toIdx, 0, moved);
            renderList();
            markAsDirty();
            saveState();
        };

        const renderList = () => {
            listEl.innerHTML = '';
            if (!state.feeds || state.feeds.length === 0) {
                listEl.innerHTML = '<li class="rss-manager-empty">No YouTube channels or playlists added yet.</li>';
                return;
            }
            state.feeds.forEach((feed, idx) => {
                const li = document.createElement('li');
                li.draggable = true;
                li.dataset.index = String(idx);
                const badgeClass = feed.kind === 'playlist' ? 'playlist' : 'channel';
                const badgeLabel = feed.kind === 'playlist' ? 'Playlist' : 'Channel';
                li.innerHTML = `
                    <span class="yt-rss-manager-drag-handle" title="Drag to reorder">⋮⋮</span>
                    <div class="yt-rss-manager-item-info">
                        <div class="yt-rss-manager-item-header">
                            <span class="yt-rss-manager-badge ${badgeClass}">${badgeLabel}</span>
                            <span class="yt-rss-manager-item-title">${escapeYtRssHtml(feed.title || feed.url)}</span>
                        </div>
                        <span class="yt-rss-manager-item-url">${escapeYtRssHtml(feed.url)}</span>
                    </div>
                    <div class="yt-rss-manager-item-actions">
                        <button type="button" class="manager-move-btn" data-move="up" data-idx="${idx}" title="Move up" ${idx === 0 ? 'disabled' : ''}>▲</button>
                        <button type="button" class="manager-move-btn" data-move="down" data-idx="${idx}" title="Move down" ${idx === state.feeds.length - 1 ? 'disabled' : ''}>▼</button>
                        <button type="button" class="yt-rss-manager-copy-btn" data-url="${escapeYtRssHtml(feed.url)}" title="Copy RSS feed URL">📋</button>
                        <button type="button" class="rss-manager-delete-btn" data-idx="${idx}">Delete</button>
                    </div>
                `;
                listEl.appendChild(li);
            });
        };

        const handleAdd = async () => {
            if (isResolving) return;
            const rawVal = inputEl.value.trim();
            if (!rawVal) return;

            isResolving = true;
            addBtn.disabled = true;
            addBtn.textContent = 'Searching…';
            setStatus('info', '🔍 Automatically detecting YouTube RSS feed path…');

            try {
                const resolved = await resolveYouTubeFeedSource(rawVal);

                if (state.feeds.some(f => f.url === resolved.url)) {
                    setStatus('info', `This feed is already subscribed (${resolved.url}).`);
                    inputEl.value = '';
                    return;
                }

                // Test feed directly & fetch official channel/playlist name
                setStatus('info', '📡 RSS path found — loading channel/playlist title…');
                const testResult = await fetchSingleYouTubeFeed(resolved, true);
                if (testResult && testResult.feedTitle) {
                    resolved.title = testResult.feedTitle;
                }

                state.feeds.push(resolved);
                inputEl.value = '';
                renderList();
                markAsDirty();
                saveState();

                const foundCount = (testResult && testResult.items) ? testResult.items.length : 0;
                const kindLabel = resolved.kind === 'playlist' ? 'Playlist' : 'Channel';
                setStatus(
                    'success',
                    foundCount > 0
                        ? `✅ ${kindLabel} "${resolved.title}" added (${foundCount} ${foundCount === 1 ? 'video' : 'videos'} loaded).`
                        : `✅ ${kindLabel} "${resolved.title}" added (RSS path: ${resolved.url}).`
                );
            } catch (err) {
                setStatus('error', `⚠️ ${err && err.message ? err.message : 'Could not detect feed.'}`);
            } finally {
                isResolving = false;
                addBtn.disabled = false;
                addBtn.textContent = 'Add';
            }
        };

        addBtn.addEventListener('click', handleAdd);
        inputEl.addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                e.preventDefault();
                handleAdd();
            }
        });

        if (sortAzBtn) {
            sortAzBtn.addEventListener('click', () => {
                if (!state.feeds || state.feeds.length < 2) return;
                const dir = sortAzAscending ? 1 : -1;
                state.feeds.sort((a, b) => {
                    const nameA = (a.title || a.url || '').toLowerCase();
                    const nameB = (b.title || b.url || '').toLowerCase();
                    return nameA.localeCompare(nameB, 'en', { sensitivity: 'base' }) * dir;
                });
                sortAzAscending = !sortAzAscending;
                sortAzBtn.textContent = sortAzAscending ? '🔤 Sort A–Z' : '🔤 Sort Z–A';
                renderList();
                markAsDirty();
                saveState();
            });
        }

        listEl.addEventListener('dragstart', e => {
            const li = e.target.closest('li[data-index]');
            if (!li) return;
            draggedFeedIndex = parseInt(li.dataset.index, 10);
            li.classList.add('manager-item-dragging');
            if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', String(draggedFeedIndex));
            }
        });

        listEl.addEventListener('dragover', e => {
            const li = e.target.closest('li[data-index]');
            if (!li || draggedFeedIndex === null) return;
            e.preventDefault();
            listEl.querySelectorAll('.manager-item-dragover').forEach(el => el.classList.remove('manager-item-dragover'));
            li.classList.add('manager-item-dragover');
        });

        listEl.addEventListener('dragleave', e => {
            const li = e.target.closest('li[data-index]');
            if (li) li.classList.remove('manager-item-dragover');
        });

        listEl.addEventListener('drop', e => {
            const li = e.target.closest('li[data-index]');
            if (!li || draggedFeedIndex === null) return;
            e.preventDefault();
            const targetIndex = parseInt(li.dataset.index, 10);
            li.classList.remove('manager-item-dragover');
            if (!isNaN(targetIndex) && targetIndex !== draggedFeedIndex) {
                moveFeed(draggedFeedIndex, targetIndex);
            }
            draggedFeedIndex = null;
        });

        listEl.addEventListener('dragend', () => {
            draggedFeedIndex = null;
            listEl.querySelectorAll('.manager-item-dragging, .manager-item-dragover').forEach(el => {
                el.classList.remove('manager-item-dragging', 'manager-item-dragover');
            });
        });

        listEl.addEventListener('click', e => {
            const moveBtn = e.target.closest('.manager-move-btn');
            if (moveBtn) {
                const idx = parseInt(moveBtn.dataset.idx, 10);
                const dir = moveBtn.dataset.move;
                if (!isNaN(idx)) {
                    moveFeed(idx, dir === 'up' ? idx - 1 : idx + 1);
                }
                return;
            }
            const copyBtn = e.target.closest('.yt-rss-manager-copy-btn');
            if (copyBtn) {
                const urlToCopy = copyBtn.dataset.url || '';
                if (urlToCopy && navigator.clipboard) {
                    navigator.clipboard.writeText(urlToCopy).then(() => {
                        copyBtn.textContent = '✓';
                        setTimeout(() => { copyBtn.textContent = '📋'; }, 1400);
                    }).catch(() => {});
                }
                return;
            }
            const delBtn = e.target.closest('.rss-manager-delete-btn');
            if (delBtn) {
                const idx = parseInt(delBtn.dataset.idx, 10);
                if (!isNaN(idx) && idx >= 0 && idx < state.feeds.length) {
                    const removed = state.feeds.splice(idx, 1)[0];
                    if (removed && state.selectedFeedUrl === removed.url) {
                        state.selectedFeedUrl = 'all';
                    }
                    renderList();
                    markAsDirty();
                    saveState();
                }
            }
        });

        const closeModal = () => {
            document.removeEventListener('keydown', onEsc);
            if (overlay.parentNode) document.body.removeChild(overlay);
            markAsDirty();
            saveState();
            state.fetchFeeds(false);
        };

        const onEsc = (e) => {
            if (e.key === 'Escape') closeModal();
        };
        document.addEventListener('keydown', onEsc);
        closeBtn.addEventListener('click', closeModal);
        overlay.addEventListener('click', e => { if (e.target === overlay) closeModal(); });

        renderList();
        inputEl.focus();
    }

    function setupYouTubeRssWidget(widget, options = {}) {
        const filterSelect = widget.querySelector('.yt-rss-filter-select');
        const sortSelect = widget.querySelector('.yt-rss-sort-select');
        const shortsToggleBtn = widget.querySelector('.yt-rss-shorts-toggle-btn');
        const embedModeToggleBtn = widget.querySelector('.yt-rss-embed-mode-btn');
        const refreshBtn = widget.querySelector('.yt-rss-refresh-btn');
        const theaterBtn = widget.querySelector('.yt-rss-theater-btn');
        const manageBtn = widget.querySelector('.yt-rss-manage-btn');

        const playerPanel = widget.querySelector('.yt-rss-player-panel');
        const playerIframe = widget.querySelector('.yt-rss-player-iframe');
        const timeCurrentEl = widget.querySelector('.yt-rss-time-current');
        const timeTotalEl = widget.querySelector('.yt-rss-time-total');
        const seekSlider = widget.querySelector('.yt-rss-seek-slider');
        const playerNowPlaying = widget.querySelector('.yt-rss-player-now-playing');
        const inlineVolumeControls = widget.querySelector('.yt-rss-volume-controls');
        const prevBtn = widget.querySelector('.yt-rss-prev-btn');
        const playPauseBtn = widget.querySelector('.yt-rss-playpause-btn');
        const nextBtn = widget.querySelector('.yt-rss-next-btn');
        const expandPlayerBtn = widget.querySelector('.yt-rss-expand-player-btn');
        const openExtBtn = widget.querySelector('.yt-rss-open-ext-btn');
        const closePlayerBtn = widget.querySelector('.yt-rss-close-player-btn');

        const contentArea = widget.querySelector('.yt-rss-content-area');
        const footerStatusEl = widget.querySelector('.yt-rss-footer-status');
        const shuffleBtn = widget.querySelector('.yt-rss-shuffle-btn');
        const shuffleTooltipEl = widget.querySelector('.yt-rss-shuffle-tooltip');
        const autoplayBtn = widget.querySelector('.yt-rss-autoplay-btn');
        const autoplayTooltipEl = widget.querySelector('.yt-rss-autoplay-tooltip');

        const saved = options.ytRssData || {};
        const initialFeeds = Array.isArray(saved.feeds)
            ? saved.feeds.map(normalizeYouTubeFeedEntry).filter(Boolean)
            : [];
        const validSortOrders = ['newest', 'oldest', 'unread', 'feed-order', 'title'];
        const initialSortOrder = validSortOrders.includes(saved.sortOrder) ? saved.sortOrder : 'newest';
        const validPlayerModes = ['private', 'account', 'external'];
        const initialPlayerMode = validPlayerModes.includes(saved.playerMode)
            ? saved.playerMode
            : (saved.useStandardEmbed ? 'account' : 'private');
        const initialVolume = (typeof saved.volume === 'number' && !isNaN(saved.volume))
            ? Math.max(0, Math.min(100, Math.round(saved.volume)))
            : 80;

        const state = {
            feeds: initialFeeds,
            selectedFeedUrl: saved.selectedFeedUrl || 'all',
            sortOrder: initialSortOrder,
            hideShorts: Boolean(saved.hideShorts),
            playerMode: initialPlayerMode,
            useStandardEmbed: initialPlayerMode === 'account',
            shuffleEnabled: Boolean(saved.shuffleEnabled),
            autoplayEnabled: Boolean(saved.autoplayEnabled),
            volume: initialVolume,
            muted: Boolean(saved.muted),
            items: [],
            activeVideoKey: '',
            intervalId: null,
            needsInitialFetch: false,
            theaterOverlay: null,
            theaterRefs: null,
            fetchFeeds: null,
            renderAllViews: null,
            getVisibleItems: null,
            setFooterStatus: null,
            openTheater: null,
            closeTheater: null,
            cleanup: null,
            getSerializableState: () => ({
                feeds: state.feeds.map(f => ({
                    url: f.url,
                    title: f.title,
                    kind: f.kind,
                    sourceInput: f.sourceInput
                })),
                selectedFeedUrl: state.selectedFeedUrl,
                sortOrder: state.sortOrder,
                hideShorts: state.hideShorts,
                playerMode: state.playerMode,
                useStandardEmbed: state.playerMode === 'account',
                shuffleEnabled: state.shuffleEnabled,
                autoplayEnabled: state.autoplayEnabled,
                volume: state.volume,
                muted: state.muted
            })
        };
        widget.ytRssState = state;

        let footerStatusTimeout = null;
        const setFooterStatus = (msg, durationMs = 3500) => {
            const text = msg || '';
            if (footerStatusEl) footerStatusEl.textContent = text;
            if (state.theaterRefs && state.theaterRefs.footerStatusEl) {
                state.theaterRefs.footerStatusEl.textContent = text;
            }
            clearTimeout(footerStatusTimeout);
            if (text && durationMs > 0) {
                footerStatusTimeout = setTimeout(() => {
                    updateSummaryStatus();
                }, durationMs);
            }
        };
        state.setFooterStatus = setFooterStatus;

        const buildEmbedUrl = (videoId, showControls = true, startSeconds = 0) => {
            if (!videoId) return 'about:blank';
            const params = new URLSearchParams({
                autoplay: '1',
                playsinline: '1',
                rel: '0',
                modestbranding: '1',
                controls: showControls ? '1' : '0',
                enablejsapi: '1'
            });
            if (Number.isFinite(startSeconds) && startSeconds > 1) {
                params.set('start', String(Math.floor(startSeconds)));
            }
            if (window.location.origin && window.location.origin !== 'null' && /^https?:\/\//i.test(window.location.origin)) {
                params.set('origin', window.location.origin);
            }
            const embedHost = state.useStandardEmbed
                ? 'https://www.youtube.com'
                : 'https://www.youtube-nocookie.com';
            return `${embedHost}/embed/${encodeURIComponent(videoId)}?${params.toString()}`;
        };

        let inlineIsPaused = false;
        let inlineCurrentTime = 0;
        let inlineDuration = 0;
        let theaterCurrentTime = 0;
        let isSeekingInline = false;

        // Shuffle & Autoplay tracking
        let currentPlayId = 0;
        let hasCurrentVideoPlayed = false;
        let endedHandledForPlayId = -1;
        let autoAdvanceTimeout = null;
        let inlineIframeReady = false;
        let theaterIframeReady = false;
        const shufflePlayedKeys = new Set();
        const playHistoryKeys = [];

        const clearAutoAdvanceTimer = () => {
            if (autoAdvanceTimeout) {
                clearTimeout(autoAdvanceTimeout);
                autoAdvanceTimeout = null;
            }
        };

        const recordPlaybackHistory = (key, fromHistory = false) => {
            if (!key) return;
            shufflePlayedKeys.add(key);
            if (!fromHistory && playHistoryKeys[playHistoryKeys.length - 1] !== key) {
                playHistoryKeys.push(key);
                if (playHistoryKeys.length > 200) {
                    playHistoryKeys.shift();
                }
            }
        };

        const syncPlaybackModeUI = () => {
            const shufflePairs = [[shuffleBtn, shuffleTooltipEl]];
            const autoplayPairs = [[autoplayBtn, autoplayTooltipEl]];
            if (state.theaterRefs) {
                shufflePairs.push([state.theaterRefs.shuffleBtn, state.theaterRefs.shuffleTooltipEl]);
                autoplayPairs.push([state.theaterRefs.autoplayBtn, state.theaterRefs.autoplayTooltipEl]);
            }
            shufflePairs.forEach(([btn, tip]) => {
                if (btn) {
                    btn.classList.toggle('active', state.shuffleEnabled);
                    btn.setAttribute('aria-pressed', state.shuffleEnabled ? 'true' : 'false');
                }
                if (tip) {
                    tip.textContent = state.shuffleEnabled ? 'Shuffle: On' : 'Shuffle: Off';
                }
            });
            autoplayPairs.forEach(([btn, tip]) => {
                if (btn) {
                    btn.classList.toggle('active', state.autoplayEnabled);
                    btn.setAttribute('aria-pressed', state.autoplayEnabled ? 'true' : 'false');
                }
                if (tip) {
                    tip.textContent = state.autoplayEnabled ? 'Autoplay next: On' : 'Autoplay next: Off';
                }
            });
        };

        const toggleShuffleMode = () => {
            state.shuffleEnabled = !state.shuffleEnabled;
            shufflePlayedKeys.clear();
            if (state.activeVideoKey) {
                shufflePlayedKeys.add(state.activeVideoKey);
            }
            syncPlaybackModeUI();
            setFooterStatus(state.shuffleEnabled ? 'Shuffle playback: ON' : 'Shuffle playback: OFF', 2200);
            markAsDirty();
            saveState();
        };

        const toggleAutoplayMode = () => {
            state.autoplayEnabled = !state.autoplayEnabled;
            if (!state.autoplayEnabled) {
                clearAutoAdvanceTimer();
            }
            syncPlaybackModeUI();
            setFooterStatus(state.autoplayEnabled ? 'Autoplay next: ON' : 'Autoplay next: OFF', 2200);
            markAsDirty();
            saveState();
        };

        const getExternalYouTubeUrl = (item) => {
            if (item && item.link && /^https?:\/\//i.test(item.link)) {
                return item.link;
            }
            if (item && item.videoId) {
                return `https://www.youtube.com/watch?v=${encodeURIComponent(item.videoId)}`;
            }
            return '';
        };

        const renderTheaterExternalStage = (refs, item = null) => {
            if (!refs || !refs.stageEl) return;
            const targetUrl = getExternalYouTubeUrl(item);
            theaterIframeReady = false;
            refs.stageEl.innerHTML = `
                <div class="yt-rss-theater-empty-stage">
                    <span><strong>📱 YT App mode active</strong><br>Videos open directly in the YouTube app or on YouTube when tapped — ideal for ad-free YouTube Premium on iOS/iPadOS.</span>
                    ${targetUrl ? `<a class="yt-rss-tool-btn yt-rss-theater-open-app-btn" href="${escapeYtRssHtml(targetUrl)}" target="_blank" rel="noopener noreferrer">📱 Open video in YouTube ↗</a>` : ''}
                </div>
            `;
            const openAppBtn = refs.stageEl.querySelector('.yt-rss-theater-open-app-btn');
            if (openAppBtn && item) {
                openAppBtn.addEventListener('click', () => {
                    markVideoReadState(item, true);
                    state.renderAllViews();
                });
            }
            if (item) {
                refs.videoTitleEl.textContent = item.title;
                const metaParts = [];
                if (item.author) metaParts.push(item.author);
                if (item.feedTitle && item.feedTitle !== item.author) metaParts.push(`Playlist: ${item.feedTitle}`);
                const dateStr = formatYtRssDate(item.pubDate);
                if (dateStr) metaParts.push(dateStr);
                const viewsStr = formatYtRssViews(item.views);
                if (viewsStr) metaParts.push(viewsStr);
                refs.videoMetaEl.textContent = metaParts.join(' · ');
                refs.extLinkBtn.href = targetUrl || '#';
                refs.extLinkBtn.style.display = targetUrl ? 'inline-flex' : 'none';
                refs.toggleReadBtn.style.display = 'inline-flex';
                if (item.description) {
                    refs.descEl.textContent = item.description;
                    refs.descEl.style.display = 'block';
                } else {
                    refs.descEl.textContent = '';
                    refs.descEl.style.display = 'none';
                }
            }
        };

        const openVideoInYouTubeApp = (item, playOpts = {}) => {
            if (!item) return;
            clearAutoAdvanceTimer();
            clearIframeSyncTimers();
            const key = getYtVideoKey(item);
            state.activeVideoKey = key;
            recordPlaybackHistory(key, Boolean(playOpts.fromHistory));
            markVideoReadState(item, true);

            const targetUrl = getExternalYouTubeUrl(item);
            if (targetUrl) {
                // Temporary anchor click reliably triggers Universal Links into the native YouTube app on iOS/iPadOS
                const tempLink = document.createElement('a');
                tempLink.href = targetUrl;
                tempLink.target = '_blank';
                tempLink.rel = 'noopener noreferrer';
                tempLink.style.display = 'none';
                document.body.appendChild(tempLink);
                tempLink.click();
                document.body.removeChild(tempLink);
                setFooterStatus('Opening video in YouTube / YT App…', 2600);
            }

            if (state.theaterRefs) {
                renderTheaterExternalStage(state.theaterRefs, item);
            }
            state.renderAllViews();
        };

        const syncEmbedModeUI = () => {
            const buttons = [embedModeToggleBtn];
            if (state.theaterRefs && state.theaterRefs.embedModeToggleBtn) {
                buttons.push(state.theaterRefs.embedModeToggleBtn);
            }
            buttons.forEach(btn => {
                if (!btn) return;
                const mode = state.playerMode;
                btn.classList.toggle('active', mode === 'account');
                btn.classList.toggle('mode-external', mode === 'external');
                btn.setAttribute('aria-pressed', mode !== 'private' ? 'true' : 'false');
                if (mode === 'external') {
                    btn.textContent = '📱 YT App';
                    btn.title = 'Player mode: Open directly in the YouTube app / browser – reliably recognizes YouTube Premium ad-free on iOS/iPadOS. Click for Privacy-Enhanced Mode (🔒 Privacy)';
                } else if (mode === 'account') {
                    btn.textContent = '▶ YT Account';
                    btn.title = 'Player mode: YouTube Account / Premium in the embedded player (youtube.com – for PC & Android). Click to open directly in the YouTube app (📱 YT App, recommended for iOS/iPadOS)';
                } else {
                    btn.textContent = '🔒 Privacy';
                    btn.title = 'Player mode: Privacy-enhanced (youtube-nocookie.com) – click to switch to ▶ YT Account (PC/Android) or 📱 YT App (iOS/iPadOS Premium)';
                }
            });
        };

        const toggleEmbedMode = () => {
            const modeOrder = ['private', 'account', 'external'];
            const currentIdx = modeOrder.indexOf(state.playerMode);
            state.playerMode = modeOrder[(currentIdx + 1) % modeOrder.length];
            state.useStandardEmbed = state.playerMode === 'account';
            syncEmbedModeUI();
            if (state.playerMode === 'external') {
                setFooterStatus('Player mode: 📱 YT App (opens videos directly in YouTube – ideal for YT Premium on iOS)', 4200);
            } else if (state.playerMode === 'account') {
                setFooterStatus('Player mode: ▶ YT Account (youtube.com – PC & Android)', 3200);
            } else {
                setFooterStatus('Player mode: 🔒 Privacy (youtube-nocookie.com)', 3200);
            }
            markAsDirty();
            saveState();

            // Immediately switch the currently active player to the selected mode
            clearAutoAdvanceTimer();
            const activeItem = state.activeVideoKey
                ? state.items.find(it => getYtVideoKey(it) === state.activeVideoKey)
                : null;

            if (state.playerMode === 'external') {
                clearIframeSyncTimers();
                inlineIframeReady = false;
                theaterIframeReady = false;
                hasCurrentVideoPlayed = false;
                if (state.theaterRefs && state.theaterRefs.stageEl) {
                    renderTheaterExternalStage(state.theaterRefs, activeItem);
                } else if (playerPanel && playerPanel.classList.contains('active') && playerIframe) {
                    playerIframe.onload = null;
                    playerIframe.src = 'about:blank';
                    playerPanel.classList.remove('active');
                    resetInlineSeekUI();
                }
                state.renderAllViews();
                return;
            }

            if (state.theaterRefs && state.theaterRefs.stageEl) {
                const existingTheaterIframe = state.theaterRefs.stageEl.querySelector('.yt-rss-player-iframe');
                theaterIframeReady = false;
                if (activeItem && activeItem.videoId) {
                    const resumeAt = existingTheaterIframe ? Math.floor(theaterCurrentTime || 0) : 0;
                    hasCurrentVideoPlayed = false;
                    clearIframeSyncTimers();
                    state.theaterRefs.stageEl.innerHTML = `<iframe class="yt-rss-player-iframe" src="${escapeYtRssHtml(buildEmbedUrl(activeItem.videoId, true, resumeAt))}" title="${escapeYtRssHtml(activeItem.title)}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
                    const newTheaterIframe = state.theaterRefs.stageEl.querySelector('.yt-rss-player-iframe');
                    if (newTheaterIframe) {
                        syncIframeHandshakeAndVolume(newTheaterIframe);
                    }
                }
            } else if (playerPanel && playerPanel.classList.contains('active') && playerIframe && activeItem && activeItem.videoId) {
                const resumeAt = Math.floor(inlineCurrentTime || 0);
                inlineIframeReady = false;
                hasCurrentVideoPlayed = false;
                inlineIsPaused = false;
                updateInlinePlayPauseBtn();
                syncIframeHandshakeAndVolume(playerIframe);
                playerIframe.src = buildEmbedUrl(activeItem.videoId, false, resumeAt);
            } else {
                inlineIframeReady = false;
                theaterIframeReady = false;
            }
            state.renderAllViews();
        };

        const formatYtDuration = (sec) => {
            if (!Number.isFinite(sec) || sec < 0) return '00:00';
            const total = Math.floor(sec);
            const h = Math.floor(total / 3600);
            const m = Math.floor((total % 3600) / 60);
            const s = total % 60;
            if (h > 0) {
                return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
            }
            return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
        };

        const updateInlineSeekUI = () => {
            if (timeCurrentEl) timeCurrentEl.textContent = formatYtDuration(inlineCurrentTime);
            if (timeTotalEl) timeTotalEl.textContent = formatYtDuration(inlineDuration);
            if (seekSlider && !isSeekingInline) {
                const ratio = inlineDuration > 0 ? Math.max(0, Math.min(1, inlineCurrentTime / inlineDuration)) : 0;
                seekSlider.value = String(Math.round(ratio * 1000));
            }
        };

        const resetInlineSeekUI = () => {
            inlineCurrentTime = 0;
            inlineDuration = 0;
            isSeekingInline = false;
            updateInlineSeekUI();
        };

        const updateInlinePlayPauseBtn = () => {
            if (!playPauseBtn) return;
            playPauseBtn.textContent = inlineIsPaused ? '▶' : '⏸';
            playPauseBtn.title = inlineIsPaused ? 'Resume playback' : 'Pause';
        };

        // --- YouTube IFrame Volume Control (enablejsapi=1 + Mouse Wheel) ---
        let volumeSaveTimeout = null;
        let volumeTooltipTimeout = null;
        const iframeSyncTimers = new Set();

        const clearIframeSyncTimers = () => {
            iframeSyncTimers.forEach(t => clearTimeout(t));
            iframeSyncTimers.clear();
        };

        const getActivePlayerIframe = () => {
            if (state.theaterRefs && state.theaterRefs.stageEl) {
                const theaterIframe = state.theaterRefs.stageEl.querySelector('.yt-rss-player-iframe');
                if (theaterIframe) return theaterIframe;
            }
            if (playerPanel && playerPanel.classList.contains('active') && playerIframe) {
                return playerIframe;
            }
            return null;
        };

        const sendYouTubePlayerCommand = (iframe, func, args = []) => {
            if (!iframe || !iframe.contentWindow) return;
            try {
                iframe.contentWindow.postMessage(JSON.stringify({
                    event: 'command',
                    func,
                    args
                }), '*');
            } catch (e) {}
        };

        const applyVolumeToIframe = (iframe) => {
            if (!iframe || !iframe.contentWindow) return;
            const effectivePct = state.muted ? 0 : Math.max(0, Math.min(100, Math.round(state.volume)));
            if (effectivePct <= 0 || state.muted) {
                sendYouTubePlayerCommand(iframe, 'mute', []);
                sendYouTubePlayerCommand(iframe, 'setVolume', [0]);
            } else {
                sendYouTubePlayerCommand(iframe, 'unMute', []);
                sendYouTubePlayerCommand(iframe, 'setVolume', [effectivePct]);
            }
        };

        const syncIframeHandshakeAndVolume = (iframe) => {
            if (!iframe) return;
            clearIframeSyncTimers();
            const sendHandshake = () => {
                if (!iframe || !iframe.contentWindow) return;
                try {
                    iframe.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), '*');
                    iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'addEventListener', args: ['onStateChange'] }), '*');
                } catch (e) {}
                applyVolumeToIframe(iframe);
            };
            iframe.onload = () => {
                sendHandshake();
                const t1 = setTimeout(() => { iframeSyncTimers.delete(t1); sendHandshake(); }, 500);
                const t2 = setTimeout(() => { iframeSyncTimers.delete(t2); sendHandshake(); }, 1300);
                iframeSyncTimers.add(t1);
                iframeSyncTimers.add(t2);
            };
        };

        const onYouTubeWindowMessage = (event) => {
            if (!event || !event.source) return;
            const activeIframe = getActivePlayerIframe();
            if (!activeIframe || event.source !== activeIframe.contentWindow) return;
            if (typeof event.data !== 'string') return;
            try {
                const payload = JSON.parse(event.data);
                if (!payload || typeof payload !== 'object') return;
                if (activeIframe === playerIframe) {
                    inlineIframeReady = true;
                } else {
                    theaterIframeReady = true;
                }
                if (payload.event === 'onReady' || payload.event === 'initialDelivery') {
                    applyVolumeToIframe(activeIframe);
                }

                let detectedState = null;
                let isInitialEvent = false;
                if ((payload.event === 'infoDelivery' || payload.event === 'initialDelivery') && payload.info) {
                    isInitialEvent = payload.event === 'initialDelivery';
                    if (typeof payload.info.playerState === 'number') {
                        detectedState = payload.info.playerState;
                    }
                } else if (payload.event === 'onStateChange' && typeof payload.info === 'number') {
                    detectedState = payload.info;
                }

                if (detectedState === 1) {
                    hasCurrentVideoPlayed = true;
                }

                if (activeIframe === playerIframe) {
                    if (detectedState === 1) {
                        inlineIsPaused = false;
                        updateInlinePlayPauseBtn();
                    } else if (detectedState === 2 || detectedState === 0) {
                        inlineIsPaused = true;
                        updateInlinePlayPauseBtn();
                    }
                    if ((payload.event === 'infoDelivery' || payload.event === 'initialDelivery') && payload.info) {
                        const info = payload.info;
                        let timeChanged = false;
                        if (typeof info.duration === 'number' && info.duration > 0) {
                            inlineDuration = info.duration;
                            timeChanged = true;
                        } else if (info.progressState && typeof info.progressState.duration === 'number' && info.progressState.duration > 0) {
                            inlineDuration = info.progressState.duration;
                            timeChanged = true;
                        }
                        if (!isSeekingInline) {
                            if (typeof info.currentTime === 'number' && info.currentTime >= 0) {
                                inlineCurrentTime = info.currentTime;
                                timeChanged = true;
                            } else if (info.progressState && typeof info.progressState.current === 'number' && info.progressState.current >= 0) {
                                inlineCurrentTime = info.progressState.current;
                                timeChanged = true;
                            }
                        }
                        if (timeChanged) {
                            updateInlineSeekUI();
                        }
                    }
                } else if ((payload.event === 'infoDelivery' || payload.event === 'initialDelivery') && payload.info) {
                    const info = payload.info;
                    if (typeof info.currentTime === 'number' && info.currentTime >= 0) {
                        theaterCurrentTime = info.currentTime;
                    } else if (info.progressState && typeof info.progressState.current === 'number' && info.progressState.current >= 0) {
                        theaterCurrentTime = info.progressState.current;
                    }
                }

                if (
                    detectedState === 0 &&
                    !isInitialEvent &&
                    state.autoplayEnabled &&
                    hasCurrentVideoPlayed &&
                    endedHandledForPlayId !== currentPlayId
                ) {
                    endedHandledForPlayId = currentPlayId;
                    clearAutoAdvanceTimer();
                    autoAdvanceTimeout = setTimeout(() => {
                        autoAdvanceTimeout = null;
                        if (state.autoplayEnabled && getActivePlayerIframe()) {
                            playAdjacentVideo(1, { isAuto: true });
                        }
                    }, 220);
                }
            } catch (e) {}
        };
        window.addEventListener('message', onYouTubeWindowMessage);

        const updateVolumeUI = (showBriefPopup = false) => {
            const pct = state.muted ? 0 : Math.max(0, Math.min(100, Math.round(state.volume)));
            const icon = (state.muted || pct === 0) ? '🔇' : (pct < 35 ? '🔈' : (pct < 70 ? '🔉' : '🔊'));
            const controlsList = [inlineVolumeControls];
            if (state.theaterRefs && state.theaterRefs.volumeControls) {
                controlsList.push(state.theaterRefs.volumeControls);
            }
            controlsList.forEach(wrap => {
                if (!wrap) return;
                const iconEl = wrap.querySelector('.yt-rss-vol-icon');
                const pctEl = wrap.querySelector('.yt-rss-vol-pct-label');
                const tipEl = wrap.querySelector('.yt-rss-vol-tooltip');
                if (iconEl) iconEl.textContent = icon;
                if (pctEl) pctEl.textContent = `${pct}%`;
                if (tipEl) tipEl.textContent = `${pct}%`;
                if (showBriefPopup) {
                    wrap.classList.add('show-vol-tooltip');
                }
            });
            if (showBriefPopup) {
                clearTimeout(volumeTooltipTimeout);
                volumeTooltipTimeout = setTimeout(() => {
                    controlsList.forEach(wrap => {
                        if (wrap) wrap.classList.remove('show-vol-tooltip');
                    });
                }, 1100);
            }
        };

        const setVolumePercent = (newPct, showBriefPopup = true) => {
            const clamped = Math.max(0, Math.min(100, Math.round(newPct)));
            state.volume = clamped;
            state.muted = clamped === 0;
            updateVolumeUI(showBriefPopup);
            applyVolumeToIframe(getActivePlayerIframe());
            clearTimeout(volumeSaveTimeout);
            volumeSaveTimeout = setTimeout(() => {
                markAsDirty();
                saveState();
            }, 350);
        };

        const toggleMuteVolume = () => {
            if (state.muted || state.volume === 0) {
                state.muted = false;
                if (state.volume === 0) state.volume = 50;
            } else {
                state.muted = true;
            }
            updateVolumeUI(true);
            applyVolumeToIframe(getActivePlayerIframe());
            markAsDirty();
            saveState();
        };

        const bindVolumeControlGroup = (wrap) => {
            if (!wrap) return;
            const btnDown = wrap.querySelector('.yt-rss-vol-down');
            const btnUp = wrap.querySelector('.yt-rss-vol-up');
            const speakerBox = wrap.querySelector('.yt-rss-vol-speaker-box');

            if (btnDown) {
                btnDown.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const base = state.muted ? 0 : state.volume;
                    setVolumePercent(base - 5, true);
                });
            }
            if (btnUp) {
                btnUp.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const base = state.muted ? 0 : state.volume;
                    setVolumePercent(base + 5, true);
                });
            }
            if (speakerBox) {
                speakerBox.addEventListener('click', (e) => {
                    e.stopPropagation();
                    toggleMuteVolume();
                });
                speakerBox.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggleMuteVolume();
                    }
                });
            }
            wrap.addEventListener('wheel', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const step = e.deltaY < 0 ? 5 : -5;
                const base = state.muted ? 0 : state.volume;
                setVolumePercent(base + step, true);
            }, { passive: false });
        };

        bindVolumeControlGroup(inlineVolumeControls);
        updateVolumeUI(false);

        const markVideoReadState = (item, shouldBeRead) => {
            const key = getYtVideoKey(item);
            if (!key) return;
            const readIds = getYtRssStoredIds('clavisYtRssReadIds');
            const idx = readIds.indexOf(key);
            if (shouldBeRead && idx === -1) {
                readIds.push(key);
                saveYtRssStoredIds('clavisYtRssReadIds', readIds);
            } else if (!shouldBeRead && idx !== -1) {
                readIds.splice(idx, 1);
                saveYtRssStoredIds('clavisYtRssReadIds', readIds);
            }
        };

        const toggleVideoReadState = (item) => {
            const key = getYtVideoKey(item);
            if (!key) return false;
            const readIds = getYtRssStoredIds('clavisYtRssReadIds');
            const isNowRead = !readIds.includes(key);
            markVideoReadState(item, isNowRead);
            state.renderAllViews();
            return isNowRead;
        };

        const getVisibleItems = () => {
            const hiddenSet = new Set(getYtRssStoredIds('clavisYtRssHiddenIds'));
            const filtered = state.items.filter(item => {
                const key = getYtVideoKey(item);
                if (key && hiddenSet.has(key)) return false;
                if (state.selectedFeedUrl !== 'all' && item.feedUrl !== state.selectedFeedUrl) return false;
                if (state.hideShorts && item.isShort) return false;
                return true;
            });

            const getTime = (it) => {
                const t = it.pubDate ? new Date(it.pubDate).getTime() : 0;
                return isNaN(t) ? 0 : t;
            };

            if (state.sortOrder === 'oldest') {
                filtered.sort((a, b) => getTime(a) - getTime(b));
            } else if (state.sortOrder === 'title') {
                filtered.sort((a, b) => (a.title || '').localeCompare(b.title || '', 'en', { sensitivity: 'base' }));
            } else if (state.sortOrder === 'unread') {
                const readSet = new Set(getYtRssStoredIds('clavisYtRssReadIds'));
                filtered.sort((a, b) => {
                    const ra = readSet.has(getYtVideoKey(a)) ? 1 : 0;
                    const rb = readSet.has(getYtVideoKey(b)) ? 1 : 0;
                    if (ra !== rb) return ra - rb;
                    return getTime(b) - getTime(a);
                });
            } else if (state.sortOrder === 'feed-order') {
                const feedIndexMap = new Map();
                state.feeds.forEach((f, idx) => feedIndexMap.set(f.url, idx));
                filtered.sort((a, b) => {
                    const ia = feedIndexMap.has(a.feedUrl) ? feedIndexMap.get(a.feedUrl) : 9999;
                    const ib = feedIndexMap.has(b.feedUrl) ? feedIndexMap.get(b.feedUrl) : 9999;
                    if (ia !== ib) return ia - ib;
                    return getTime(b) - getTime(a);
                });
            } else {
                // 'newest' (default)
                filtered.sort((a, b) => getTime(b) - getTime(a));
            }

            return filtered;
        };
        state.getVisibleItems = getVisibleItems;

        const updateSummaryStatus = () => {
            if (!state.feeds.length) {
                if (footerStatusEl) footerStatusEl.textContent = '';
                if (state.theaterRefs && state.theaterRefs.footerStatusEl) state.theaterRefs.footerStatusEl.textContent = '';
                return;
            }
            const visible = getVisibleItems();
            const readSet = new Set(getYtRssStoredIds('clavisYtRssReadIds'));
            const unreadCount = visible.filter(it => !readSet.has(getYtVideoKey(it))).length;
            const summary = `${visible.length} ${visible.length === 1 ? 'video' : 'videos'} · ${unreadCount} unread`;
            if (footerStatusEl) footerStatusEl.textContent = summary;
            if (state.theaterRefs && state.theaterRefs.footerStatusEl) {
                state.theaterRefs.footerStatusEl.textContent = summary;
            }
        };

        const syncFilterSelects = () => {
            const selects = [filterSelect];
            if (state.theaterRefs && state.theaterRefs.filterSelect) {
                selects.push(state.theaterRefs.filterSelect);
            }
            const validSelected = state.selectedFeedUrl === 'all' || state.feeds.some(f => f.url === state.selectedFeedUrl);
            if (!validSelected) state.selectedFeedUrl = 'all';

            selects.forEach(sel => {
                if (!sel) return;
                sel.innerHTML = '<option value="all">All Channels &amp; Playlists</option>';
                state.feeds.forEach(feed => {
                    const opt = document.createElement('option');
                    opt.value = feed.url;
                    const prefix = feed.kind === 'playlist' ? '📑 ' : '📺 ';
                    opt.textContent = `${prefix}${feed.title || feed.url}`;
                    sel.appendChild(opt);
                });
                sel.value = state.selectedFeedUrl;
            });

            if (shortsToggleBtn) {
                shortsToggleBtn.classList.toggle('active', state.hideShorts);
                shortsToggleBtn.textContent = state.hideShorts ? 'No Shorts' : 'Shorts';
                shortsToggleBtn.title = state.hideShorts
                    ? 'Shorts are hidden – click to show'
                    : 'Hide YouTube Shorts';
            }
            if (state.theaterRefs && state.theaterRefs.shortsToggleBtn) {
                state.theaterRefs.shortsToggleBtn.classList.toggle('active', state.hideShorts);
                state.theaterRefs.shortsToggleBtn.textContent = state.hideShorts ? 'No Shorts' : 'Shorts';
                state.theaterRefs.shortsToggleBtn.title = state.hideShorts
                    ? 'Shorts are hidden – click to show'
                    : 'Hide YouTube Shorts';
            }

            const sortSelects = [sortSelect];
            if (state.theaterRefs && state.theaterRefs.sortSelect) {
                sortSelects.push(state.theaterRefs.sortSelect);
            }
            sortSelects.forEach(sel => {
                if (sel) sel.value = state.sortOrder;
            });
        };

        const closeInlinePlayer = () => {
            clearAutoAdvanceTimer();
            clearIframeSyncTimers();
            inlineIframeReady = false;
            hasCurrentVideoPlayed = false;
            resetInlineSeekUI();
            if (playerIframe) {
                playerIframe.onload = null;
                playerIframe.src = 'about:blank';
            }
            if (playerPanel) playerPanel.classList.remove('active');
            if (!state.theaterOverlay) {
                state.activeVideoKey = '';
                state.renderAllViews();
            }
        };

        const playVideoInInlinePlayer = (item, playOpts = {}) => {
            if (!item) return;
            if (state.playerMode === 'external') {
                openVideoInYouTubeApp(item, playOpts);
                return;
            }
            clearAutoAdvanceTimer();
            currentPlayId += 1;
            hasCurrentVideoPlayed = false;
            const key = getYtVideoKey(item);
            state.activeVideoKey = key;
            recordPlaybackHistory(key, Boolean(playOpts.fromHistory));
            markVideoReadState(item, true);

            if (item.videoId && playerIframe && playerPanel) {
                const expectedEmbedOrigin = state.useStandardEmbed
                    ? 'https://www.youtube.com/'
                    : 'https://www.youtube-nocookie.com/';
                const canReuseIframe = (
                    playerPanel.classList.contains('active') &&
                    inlineIframeReady &&
                    playerIframe.src &&
                    playerIframe.src !== 'about:blank' &&
                    playerIframe.src.startsWith(expectedEmbedOrigin)
                );
                playerPanel.classList.add('active');
                inlineIsPaused = false;
                resetInlineSeekUI();
                updateInlinePlayPauseBtn();
                if (canReuseIframe) {
                    const expectedPlayId = currentPlayId;
                    clearIframeSyncTimers();
                    sendYouTubePlayerCommand(playerIframe, 'loadVideoById', [item.videoId]);
                    applyVolumeToIframe(playerIframe);
                    const tPlay = setTimeout(() => {
                        iframeSyncTimers.delete(tPlay);
                        if (currentPlayId === expectedPlayId && !hasCurrentVideoPlayed) {
                            sendYouTubePlayerCommand(playerIframe, 'playVideo', []);
                        }
                    }, 260);
                    const tVol = setTimeout(() => {
                        iframeSyncTimers.delete(tVol);
                        if (currentPlayId === expectedPlayId) {
                            applyVolumeToIframe(playerIframe);
                        }
                    }, 550);
                    iframeSyncTimers.add(tPlay);
                    iframeSyncTimers.add(tVol);
                } else {
                    inlineIframeReady = false;
                    syncIframeHandshakeAndVolume(playerIframe);
                    playerIframe.src = buildEmbedUrl(item.videoId, false);
                }
                updateVolumeUI(false);
                if (playerNowPlaying) {
                    playerNowPlaying.textContent = `${item.author ? `${item.author}: ` : ''}${item.title}`;
                    playerNowPlaying.title = item.title;
                }
                if (openExtBtn) {
                    openExtBtn.href = item.link || `https://www.youtube.com/watch?v=${item.videoId}`;
                }
            } else if (item.link && item.link !== '#') {
                window.open(item.link, '_blank', 'noopener,noreferrer');
            }
            state.renderAllViews();
        };

        const playVideoInTheater = (item, playOpts = {}) => {
            if (!state.theaterRefs || !item) return;
            if (state.playerMode === 'external') {
                openVideoInYouTubeApp(item, playOpts);
                return;
            }
            clearAutoAdvanceTimer();
            currentPlayId += 1;
            hasCurrentVideoPlayed = false;
            theaterCurrentTime = 0;
            const key = getYtVideoKey(item);
            state.activeVideoKey = key;
            recordPlaybackHistory(key, Boolean(playOpts.fromHistory));
            markVideoReadState(item, true);

            const refs = state.theaterRefs;
            if (item.videoId) {
                const expectedEmbedOrigin = state.useStandardEmbed
                    ? 'https://www.youtube.com/'
                    : 'https://www.youtube-nocookie.com/';
                const existingIframe = refs.stageEl.querySelector('.yt-rss-player-iframe');
                if (existingIframe && theaterIframeReady && existingIframe.src && existingIframe.src.startsWith(expectedEmbedOrigin)) {
                    const expectedPlayId = currentPlayId;
                    clearIframeSyncTimers();
                    existingIframe.title = item.title || 'YouTube Video Player';
                    sendYouTubePlayerCommand(existingIframe, 'loadVideoById', [item.videoId]);
                    applyVolumeToIframe(existingIframe);
                    const tPlay = setTimeout(() => {
                        iframeSyncTimers.delete(tPlay);
                        if (currentPlayId === expectedPlayId && !hasCurrentVideoPlayed) {
                            sendYouTubePlayerCommand(existingIframe, 'playVideo', []);
                        }
                    }, 260);
                    const tVol = setTimeout(() => {
                        iframeSyncTimers.delete(tVol);
                        if (currentPlayId === expectedPlayId) {
                            applyVolumeToIframe(existingIframe);
                        }
                    }, 550);
                    iframeSyncTimers.add(tPlay);
                    iframeSyncTimers.add(tVol);
                } else {
                    theaterIframeReady = false;
                    refs.stageEl.innerHTML = `<iframe class="yt-rss-player-iframe" src="${escapeYtRssHtml(buildEmbedUrl(item.videoId, true))}" title="${escapeYtRssHtml(item.title)}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
                    const theaterIframe = refs.stageEl.querySelector('.yt-rss-player-iframe');
                    if (theaterIframe) {
                        syncIframeHandshakeAndVolume(theaterIframe);
                    }
                }
            } else {
                theaterIframeReady = false;
                refs.stageEl.innerHTML = `<div class="yt-rss-theater-empty-stage">This video could not be embedded.<br><a href="${escapeYtRssHtml(item.link)}" target="_blank" rel="noopener noreferrer" style="color:#ff6b6b;">Watch directly on YouTube ↗</a></div>`;
            }

            refs.videoTitleEl.textContent = item.title;
            const metaParts = [];
            if (item.author) metaParts.push(item.author);
            if (item.feedTitle && item.feedTitle !== item.author) metaParts.push(`Playlist: ${item.feedTitle}`);
            const dateStr = formatYtRssDate(item.pubDate);
            if (dateStr) metaParts.push(dateStr);
            const viewsStr = formatYtRssViews(item.views);
            if (viewsStr) metaParts.push(viewsStr);
            refs.videoMetaEl.textContent = metaParts.join(' · ');

            refs.extLinkBtn.href = item.link || (item.videoId ? `https://www.youtube.com/watch?v=${item.videoId}` : '#');
            refs.extLinkBtn.style.display = 'inline-flex';
            refs.toggleReadBtn.style.display = 'inline-flex';

            if (item.description) {
                refs.descEl.textContent = item.description;
                refs.descEl.style.display = 'block';
            } else {
                refs.descEl.textContent = '';
                refs.descEl.style.display = 'none';
            }

            state.renderAllViews();
        };

        const playAdjacentVideo = (delta, playOpts = {}) => {
            const isAuto = Boolean(playOpts.isAuto);
            const visible = getVisibleItems();
            const pool = isAuto ? visible.filter(it => Boolean(it.videoId)) : visible;
            if (!pool.length) return;

            let targetItem = null;
            let fromHistory = false;

            if (state.shuffleEnabled) {
                if (delta < 0) {
                    const poolByKey = new Map(pool.map(it => [getYtVideoKey(it), it]));
                    for (let i = playHistoryKeys.length - 1; i >= 0; i--) {
                        const histKey = playHistoryKeys[i];
                        if (histKey !== state.activeVideoKey && poolByKey.has(histKey)) {
                            targetItem = poolByKey.get(histKey);
                            playHistoryKeys.splice(i + 1);
                            fromHistory = true;
                            break;
                        }
                    }
                    if (!targetItem) {
                        const others = pool.filter(it => getYtVideoKey(it) !== state.activeVideoKey);
                        targetItem = others.length ? others[Math.floor(Math.random() * others.length)] : pool[0];
                    }
                } else {
                    let candidates = pool.filter(it => {
                        const k = getYtVideoKey(it);
                        return k !== state.activeVideoKey && !shufflePlayedKeys.has(k);
                    });
                    if (!candidates.length) {
                        shufflePlayedKeys.clear();
                        if (state.activeVideoKey) {
                            shufflePlayedKeys.add(state.activeVideoKey);
                        }
                        candidates = pool.filter(it => getYtVideoKey(it) !== state.activeVideoKey);
                    }
                    if (!candidates.length) {
                        if (isAuto) {
                            setFooterStatus('Autoplay: No other video in list', 3000);
                            return;
                        }
                        targetItem = pool[0];
                    } else {
                        targetItem = candidates[Math.floor(Math.random() * candidates.length)];
                    }
                }
            } else {
                if (delta > 0 && state.sortOrder === 'unread') {
                    const readSet = new Set(getYtRssStoredIds('clavisYtRssReadIds'));
                    const nextUnread = pool.find(it => {
                        const k = getYtVideoKey(it);
                        return k !== state.activeVideoKey && !readSet.has(k);
                    });
                    if (nextUnread) {
                        targetItem = nextUnread;
                    }
                }
                if (!targetItem) {
                    const currentIdx = pool.findIndex(it => getYtVideoKey(it) === state.activeVideoKey);
                    if (isAuto) {
                        if (currentIdx === -1) {
                            targetItem = pool[0];
                        } else if (currentIdx + 1 < pool.length) {
                            targetItem = pool[currentIdx + 1];
                        } else {
                            setFooterStatus('Autoplay: End of video list reached', 3500);
                            return;
                        }
                    } else {
                        let nextIdx = currentIdx === -1 ? 0 : currentIdx + delta;
                        if (nextIdx < 0) nextIdx = pool.length - 1;
                        if (nextIdx >= pool.length) nextIdx = 0;
                        targetItem = pool[nextIdx];
                    }
                }
            }

            if (!targetItem) return;
            if (state.theaterOverlay) {
                playVideoInTheater(targetItem, { fromHistory });
            } else {
                playVideoInInlinePlayer(targetItem, { fromHistory });
            }
        };

        const buildVideoCardElement = (item, isRead, isPlaying, isTheater) => {
            const card = document.createElement('div');
            const key = getYtVideoKey(item);
            card.className = `yt-rss-item${isRead ? ' read' : ''}${isPlaying ? ' playing' : ''}`;
            card.dataset.videoKey = key;

            const dateStr = formatYtRssDate(item.pubDate);
            const viewsStr = formatYtRssViews(item.views);
            const metaText = [dateStr, viewsStr].filter(Boolean).join(' · ');
            const sourceLabel = item.feedKind === 'playlist' && item.feedTitle && item.feedTitle !== item.author
                ? `📑 ${item.feedTitle} · ${item.author}`
                : (item.author || item.feedTitle || 'YouTube');
            const thumbSrc = item.thumbnail || (item.videoId ? `https://i.ytimg.com/vi/${item.videoId}/mqdefault.jpg` : '');

            card.innerHTML = `
                <button type="button" class="yt-rss-thumb-btn" title="${state.playerMode === 'external' ? 'Open directly in YouTube / YT App' : 'Play in player'}">
                    ${thumbSrc ? `<img class="yt-rss-thumb-img" src="${escapeYtRssHtml(thumbSrc)}" alt="" loading="lazy">` : ''}
                    <span class="yt-rss-thumb-play">${isPlaying ? '❚❚' : '▶'}</span>
                    ${item.isShort ? '<span class="yt-rss-shorts-badge">SHORTS</span>' : ''}
                </button>
                <div class="yt-rss-item-body" title="${escapeYtRssHtml(item.title)}">
                    <span class="yt-rss-item-source">${escapeYtRssHtml(sourceLabel)}</span>
                    <span class="yt-rss-item-title">${escapeYtRssHtml(item.title)}</span>
                    ${metaText ? `<span class="yt-rss-item-meta">${escapeYtRssHtml(metaText)}</span>` : ''}
                </div>
                <div class="yt-rss-item-actions">
                    <button type="button" class="yt-rss-item-action-btn yt-rss-mark-read-btn" title="${isRead ? 'Mark as unread' : 'Mark as read (strikethrough)'}">${isRead ? '↺' : '✓'}</button>
                    <a class="yt-rss-item-action-btn yt-rss-ext-link" href="${escapeYtRssHtml(item.link)}" target="_blank" rel="noopener noreferrer" title="Open directly on YouTube">↗</a>
                </div>
            `;

            const playHandler = () => {
                if (isTheater) {
                    playVideoInTheater(item);
                } else {
                    playVideoInInlinePlayer(item);
                }
            };

            card.querySelector('.yt-rss-thumb-btn').addEventListener('click', playHandler);
            card.querySelector('.yt-rss-item-body').addEventListener('click', playHandler);
            card.querySelector('.yt-rss-mark-read-btn').addEventListener('click', (e) => {
                e.stopPropagation();
                toggleVideoReadState(item);
            });
            card.querySelector('.yt-rss-ext-link').addEventListener('click', () => {
                markVideoReadState(item, true);
                state.renderAllViews();
            });

            return card;
        };

        const renderVideoListInto = (container, isTheater) => {
            if (!container) return;
            container.innerHTML = '';

            if (!state.feeds || state.feeds.length === 0) {
                const ph = document.createElement('div');
                ph.className = 'yt-rss-placeholder';
                ph.innerHTML = `
                    <span>No YouTube channels or playlists subscribed yet.</span>
                    <button type="button" class="yt-rss-placeholder-btn">+ Add Channel / Playlist</button>
                `;
                ph.querySelector('.yt-rss-placeholder-btn').addEventListener('click', () => openYouTubeRssFeedManager(widget));
                container.appendChild(ph);
                return;
            }

            const visibleItems = getVisibleItems();
            if (visibleItems.length === 0) {
                const ph = document.createElement('div');
                ph.className = 'yt-rss-placeholder';
                ph.textContent = state.items.length > 0
                    ? 'All videos in this view have been hidden or filtered out.'
                    : 'No videos found. Try clicking "Refresh".';
                container.appendChild(ph);
                return;
            }

            const readSet = new Set(getYtRssStoredIds('clavisYtRssReadIds'));
            const frag = document.createDocumentFragment();
            visibleItems.forEach(item => {
                const key = getYtVideoKey(item);
                const isRead = readSet.has(key);
                const isPlaying = Boolean(state.activeVideoKey && state.activeVideoKey === key);
                frag.appendChild(buildVideoCardElement(item, isRead, isPlaying, isTheater));
            });
            container.appendChild(frag);
        };

        const renderAllViews = () => {
            syncFilterSelects();
            renderVideoListInto(contentArea, false);
            if (state.theaterRefs) {
                renderVideoListInto(state.theaterRefs.listEl, true);
                if (state.activeVideoKey && state.theaterRefs.toggleReadBtn) {
                    const readSet = new Set(getYtRssStoredIds('clavisYtRssReadIds'));
                    const isActiveRead = readSet.has(state.activeVideoKey);
                    state.theaterRefs.toggleReadBtn.textContent = isActiveRead ? '↺ Unread' : '✓ Read';
                }
            }
            updateSummaryStatus();
        };
        state.renderAllViews = renderAllViews;

        const closeTheater = () => {
            if (!state.theaterOverlay) return;
            clearAutoAdvanceTimer();
            clearIframeSyncTimers();
            theaterIframeReady = false;
            theaterCurrentTime = 0;
            hasCurrentVideoPlayed = false;
            if (state.theaterRefs && state.theaterRefs.onKeyDown) {
                document.removeEventListener('keydown', state.theaterRefs.onKeyDown);
            }
            if (state.theaterOverlay.parentNode) {
                state.theaterOverlay.parentNode.removeChild(state.theaterOverlay);
            }
            state.theaterOverlay = null;
            state.theaterRefs = null;
            state.activeVideoKey = '';
            renderAllViews();
        };
        state.closeTheater = closeTheater;

        const openTheater = (initialItem = null) => {
            if (state.theaterOverlay) {
                if (initialItem) playVideoInTheater(initialItem);
                return;
            }

            // Pause/clear inline player to avoid duplicate audio
            clearAutoAdvanceTimer();
            inlineIframeReady = false;
            theaterIframeReady = false;
            theaterCurrentTime = 0;
            const currentInlineItem = initialItem || state.items.find(it => getYtVideoKey(it) === state.activeVideoKey) || null;
            if (playerIframe) {
                playerIframe.onload = null;
                playerIframe.src = 'about:blank';
            }
            if (playerPanel) playerPanel.classList.remove('active');

            const widgetTitle = (widget.querySelector('.widget-name') && widget.querySelector('.widget-name').textContent) || 'YouTube RSS Feeds';
            const overlay = document.createElement('div');
            overlay.className = 'yt-rss-theater-overlay';
            overlay.innerHTML = `
                <div class="yt-rss-theater-box" role="dialog" aria-modal="true" aria-label="YouTube RSS Player">
                    <div class="yt-rss-theater-header">
                        <h3 class="yt-rss-theater-title">▶ ${escapeYtRssHtml(widgetTitle)}</h3>
                        <div class="yt-rss-theater-header-controls">
                            <select class="yt-rss-filter-select yt-rss-theater-filter" title="Filter by channel or playlist"></select>
                            <select class="yt-rss-sort-select yt-rss-theater-sort" title="Sort videos">
                                <option value="newest">🕒 Newest first</option>
                                <option value="oldest">🕒 Oldest first</option>
                                <option value="unread">✨ Unread first</option>
                                <option value="feed-order">📋 Subscription order</option>
                                <option value="title">🔤 Title (A–Z)</option>
                            </select>
                            <button type="button" class="yt-rss-tool-btn yt-rss-theater-shorts-btn" title="Show / hide YouTube Shorts">Shorts</button>
                            <button type="button" class="yt-rss-tool-btn yt-rss-embed-mode-btn yt-rss-theater-embed-mode-btn" title="Player mode: Privacy-enhanced (youtube-nocookie.com) – click to switch to YouTube Account / Premium (youtube.com)" aria-pressed="false">🔒 Privacy</button>
                            <button type="button" class="yt-rss-tool-btn yt-rss-theater-refresh-btn" title="Refresh">🔄</button>
                            <button type="button" class="yt-rss-tool-btn yt-rss-theater-unread-btn" title="Show all hidden &amp; read videos again">↺ Show All</button>
                            <button type="button" class="yt-rss-tool-btn yt-rss-theater-manage-btn" title="Manage and sort channels &amp; playlists">⚙️ Channels</button>
                            <button type="button" class="yt-rss-theater-close-btn" title="Close (Esc)" aria-label="Close">×</button>
                        </div>
                    </div>
                    <div class="yt-rss-theater-body">
                        <div class="yt-rss-theater-main">
                            <div class="yt-rss-theater-stage">
                                <div class="yt-rss-theater-empty-stage">
                                    <span>Select a video from your subscribed list on the right to play it here.</span>
                                </div>
                            </div>
                            <div class="yt-rss-theater-stage-bar">
                                <div class="yt-rss-volume-controls yt-rss-theater-volume-controls" title="Scroll mouse wheel for volume (Click speaker = Mute)">
                                    <button type="button" class="yt-rss-vol-btn yt-rss-vol-down" title="Volume down (-5%)">−</button>
                                    <div class="yt-rss-vol-speaker-box" role="button" tabindex="0" title="Scroll mouse wheel for volume · Click = Mute">
                                        <span class="yt-rss-vol-icon">🔊</span>
                                        <span class="yt-rss-vol-pct-label">80%</span>
                                        <span class="yt-rss-vol-tooltip">80%</span>
                                    </div>
                                    <button type="button" class="yt-rss-vol-btn yt-rss-vol-up" title="Volume up (+5%)">+</button>
                                </div>
                                <div class="yt-rss-theater-video-actions">
                                    <button type="button" class="yt-rss-tool-btn yt-rss-theater-prev-btn" title="Previous video">⏮ Previous</button>
                                    <button type="button" class="yt-rss-tool-btn yt-rss-theater-next-btn" title="Next video">Next ⏭</button>
                                    <button type="button" class="yt-rss-tool-btn yt-rss-theater-read-btn" style="display:none;" title="Mark as read / unread">✓ Read</button>
                                    <a class="yt-rss-tool-btn yt-rss-theater-ext-btn" href="#" target="_blank" rel="noopener noreferrer" style="display:none;" title="Open on YouTube">YouTube ↗</a>
                                </div>
                            </div>
                            <div class="yt-rss-theater-video-info">
                                <h4 class="yt-rss-theater-video-title">No video selected</h4>
                                <div class="yt-rss-theater-video-meta-row">
                                    <span class="yt-rss-theater-video-meta"></span>
                                </div>
                                <div class="yt-rss-theater-desc" style="display:none;"></div>
                            </div>
                        </div>
                        <div class="yt-rss-theater-sidebar">
                            <div class="yt-rss-theater-sidebar-list"></div>
                            <div class="yt-rss-theater-sidebar-footer">
                                <span class="yt-rss-footer-status yt-rss-theater-footer-status"></span>
                                <div class="yt-rss-footer-actions">
                                    <div class="yt-rss-footer-btn-wrapper">
                                        <button type="button" class="yt-rss-footer-icon-btn yt-rss-theater-shuffle-btn" aria-label="Toggle shuffle playback" aria-pressed="false">
                                            <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"></polyline><line x1="4" y1="20" x2="21" y2="3"></line><polyline points="21 16 21 21 16 21"></polyline><line x1="15" y1="15" x2="21" y2="21"></line><line x1="4" y1="4" x2="9" y2="9"></line></svg>
                                        </button>
                                        <span class="yt-rss-footer-tooltip yt-rss-theater-shuffle-tooltip">Shuffle: Off</span>
                                    </div>
                                    <div class="yt-rss-footer-btn-wrapper">
                                        <button type="button" class="yt-rss-footer-icon-btn yt-rss-theater-autoplay-btn" aria-label="Toggle autoplay next video" aria-pressed="false">
                                            <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><polyline points="21 3 21 9 15 9"></polyline><polygon points="10 8.5 15.5 12 10 15.5 10 8.5" fill="currentColor" stroke="none"></polygon></svg>
                                        </button>
                                        <span class="yt-rss-footer-tooltip yt-rss-theater-autoplay-tooltip">Autoplay next: Off</span>
                                    </div>
                                    <div class="yt-rss-hide-read-wrapper">
                                        <button type="button" class="yt-rss-hide-read-btn yt-rss-theater-trash-btn" aria-label="Hide videos marked as read">
                                            <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>
                                        </button>
                                        <span class="yt-rss-hide-read-tooltip">Hide videos marked as read</span>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            `;

            document.body.appendChild(overlay);
            const onKeyDown = (e) => {
                if (e.key === 'Escape' && !document.querySelector('.yt-rss-manager-overlay')) {
                    closeTheater();
                }
            };
            document.addEventListener('keydown', onKeyDown);

            const refs = {
                filterSelect: overlay.querySelector('.yt-rss-theater-filter'),
                sortSelect: overlay.querySelector('.yt-rss-theater-sort'),
                shortsToggleBtn: overlay.querySelector('.yt-rss-theater-shorts-btn'),
                embedModeToggleBtn: overlay.querySelector('.yt-rss-theater-embed-mode-btn'),
                refreshBtn: overlay.querySelector('.yt-rss-theater-refresh-btn'),
                unreadBtn: overlay.querySelector('.yt-rss-theater-unread-btn'),
                manageBtn: overlay.querySelector('.yt-rss-theater-manage-btn'),
                closeBtn: overlay.querySelector('.yt-rss-theater-close-btn'),
                stageEl: overlay.querySelector('.yt-rss-theater-stage'),
                volumeControls: overlay.querySelector('.yt-rss-theater-volume-controls'),
                videoTitleEl: overlay.querySelector('.yt-rss-theater-video-title'),
                videoMetaEl: overlay.querySelector('.yt-rss-theater-video-meta'),
                prevBtn: overlay.querySelector('.yt-rss-theater-prev-btn'),
                nextBtn: overlay.querySelector('.yt-rss-theater-next-btn'),
                toggleReadBtn: overlay.querySelector('.yt-rss-theater-read-btn'),
                extLinkBtn: overlay.querySelector('.yt-rss-theater-ext-btn'),
                descEl: overlay.querySelector('.yt-rss-theater-desc'),
                listEl: overlay.querySelector('.yt-rss-theater-sidebar-list'),
                footerStatusEl: overlay.querySelector('.yt-rss-theater-footer-status'),
                shuffleBtn: overlay.querySelector('.yt-rss-theater-shuffle-btn'),
                shuffleTooltipEl: overlay.querySelector('.yt-rss-theater-shuffle-tooltip'),
                autoplayBtn: overlay.querySelector('.yt-rss-theater-autoplay-btn'),
                autoplayTooltipEl: overlay.querySelector('.yt-rss-theater-autoplay-tooltip'),
                trashBtn: overlay.querySelector('.yt-rss-theater-trash-btn'),
                onKeyDown
            };

            state.theaterOverlay = overlay;
            state.theaterRefs = refs;
            bindVolumeControlGroup(refs.volumeControls);
            updateVolumeUI(false);
            syncPlaybackModeUI();
            syncEmbedModeUI();

            refs.closeBtn.addEventListener('click', closeTheater);
            overlay.addEventListener('click', (e) => { if (e.target === overlay) closeTheater(); });
            refs.filterSelect.addEventListener('change', () => {
                state.selectedFeedUrl = refs.filterSelect.value;
                markAsDirty();
                saveState();
                renderAllViews();
            });
            if (refs.sortSelect) {
                refs.sortSelect.addEventListener('change', () => {
                    state.sortOrder = refs.sortSelect.value;
                    markAsDirty();
                    saveState();
                    renderAllViews();
                });
            }
            refs.shortsToggleBtn.addEventListener('click', () => {
                state.hideShorts = !state.hideShorts;
                markAsDirty();
                saveState();
                renderAllViews();
            });
            if (refs.embedModeToggleBtn) refs.embedModeToggleBtn.addEventListener('click', toggleEmbedMode);
            refs.refreshBtn.addEventListener('click', () => state.fetchFeeds(true));
            refs.unreadBtn.addEventListener('click', () => markAllYouTubeRssAsUnread(widget));
            refs.manageBtn.addEventListener('click', () => openYouTubeRssFeedManager(widget));
            if (refs.shuffleBtn) refs.shuffleBtn.addEventListener('click', toggleShuffleMode);
            if (refs.autoplayBtn) refs.autoplayBtn.addEventListener('click', toggleAutoplayMode);
            refs.trashBtn.addEventListener('click', () => hideReadYouTubeRssItems(widget));
            refs.prevBtn.addEventListener('click', () => playAdjacentVideo(-1));
            refs.nextBtn.addEventListener('click', () => playAdjacentVideo(1));
            refs.toggleReadBtn.addEventListener('click', () => {
                const activeItem = state.items.find(it => getYtVideoKey(it) === state.activeVideoKey);
                if (activeItem) toggleVideoReadState(activeItem);
            });

            renderAllViews();

            const visibleForTheater = getVisibleItems();
            const autoPlayTarget = currentInlineItem || (
                state.shuffleEnabled && visibleForTheater.length
                    ? visibleForTheater[Math.floor(Math.random() * visibleForTheater.length)]
                    : visibleForTheater[0]
            ) || null;
            if (autoPlayTarget) {
                if (state.playerMode === 'external') {
                    state.activeVideoKey = getYtVideoKey(autoPlayTarget);
                    renderTheaterExternalStage(refs, autoPlayTarget);
                    renderAllViews();
                } else {
                    playVideoInTheater(autoPlayTarget);
                }
            } else if (state.playerMode === 'external') {
                renderTheaterExternalStage(refs, null);
            }
        };
        state.openTheater = openTheater;

        state.fetchFeeds = async (forceRefresh = false) => {
            syncFilterSelects();
            if (!state.feeds || state.feeds.length === 0) {
                state.items = [];
                renderAllViews();
                return;
            }

            contentArea.innerHTML = '<div class="yt-rss-loading-message">Loading YouTube videos…</div>';
            if (state.theaterRefs && state.theaterRefs.listEl) {
                state.theaterRefs.listEl.innerHTML = '<div class="yt-rss-loading-message">Loading YouTube videos…</div>';
            }

            const results = await Promise.all(state.feeds.map(feed => fetchSingleYouTubeFeed(feed, forceRefresh)));
            let titlesUpdated = false;
            const merged = [];
            const seenInFeed = new Set();

            results.forEach((res, idx) => {
                const feedObj = state.feeds[idx];
                if (feedObj && res && res.feedTitle && feedObj.title !== res.feedTitle) {
                    feedObj.title = res.feedTitle;
                    titlesUpdated = true;
                }
                if (res && Array.isArray(res.items)) {
                    res.items.forEach(item => {
                        const dedupeKey = `${item.feedUrl}::${getYtVideoKey(item)}`;
                        if (!seenInFeed.has(dedupeKey)) {
                            seenInFeed.add(dedupeKey);
                            merged.push(item);
                        }
                    });
                }
            });

            merged.sort((a, b) => {
                const timeA = a.pubDate ? new Date(a.pubDate).getTime() : 0;
                const timeB = b.pubDate ? new Date(b.pubDate).getTime() : 0;
                return (isNaN(timeB) ? 0 : timeB) - (isNaN(timeA) ? 0 : timeA);
            });

            state.items = merged;
            if (titlesUpdated) {
                saveState();
            }
            renderAllViews();
        };

        state.cleanup = () => {
            if (state.intervalId) {
                clearInterval(state.intervalId);
                state.intervalId = null;
            }
            clearAutoAdvanceTimer();
            clearIframeSyncTimers();
            clearTimeout(volumeSaveTimeout);
            clearTimeout(volumeTooltipTimeout);
            window.removeEventListener('message', onYouTubeWindowMessage);
            inlineIframeReady = false;
            theaterIframeReady = false;
            if (playerIframe) {
                playerIframe.onload = null;
                playerIframe.src = 'about:blank';
            }
            closeTheater();
        };

        // Wire up widget toolbar & inline player events
        syncPlaybackModeUI();
        syncEmbedModeUI();
        if (shuffleBtn) {
            shuffleBtn.addEventListener('click', toggleShuffleMode);
        }
        if (autoplayBtn) {
            autoplayBtn.addEventListener('click', toggleAutoplayMode);
        }
        if (filterSelect) {
            filterSelect.addEventListener('change', () => {
                state.selectedFeedUrl = filterSelect.value;
                markAsDirty();
                saveState();
                renderAllViews();
            });
        }
        if (sortSelect) {
            sortSelect.addEventListener('change', () => {
                state.sortOrder = sortSelect.value;
                markAsDirty();
                saveState();
                renderAllViews();
            });
        }
        if (shortsToggleBtn) {
            shortsToggleBtn.addEventListener('click', () => {
                state.hideShorts = !state.hideShorts;
                markAsDirty();
                saveState();
                renderAllViews();
            });
        }
        if (embedModeToggleBtn) {
            embedModeToggleBtn.addEventListener('click', toggleEmbedMode);
        }
        if (refreshBtn) {
            refreshBtn.addEventListener('click', () => state.fetchFeeds(true));
        }
        if (theaterBtn) {
            theaterBtn.addEventListener('click', () => openTheater());
        }
        if (manageBtn) {
            manageBtn.addEventListener('click', () => openYouTubeRssFeedManager(widget));
        }
        if (prevBtn) {
            prevBtn.addEventListener('click', () => playAdjacentVideo(-1));
        }
        if (playPauseBtn) {
            playPauseBtn.addEventListener('click', () => {
                if (!playerIframe || !playerPanel || !playerPanel.classList.contains('active')) return;
                if (inlineIsPaused) {
                    sendYouTubePlayerCommand(playerIframe, 'playVideo', []);
                    inlineIsPaused = false;
                } else {
                    sendYouTubePlayerCommand(playerIframe, 'pauseVideo', []);
                    inlineIsPaused = true;
                }
                updateInlinePlayPauseBtn();
            });
        }
        if (nextBtn) {
            nextBtn.addEventListener('click', () => playAdjacentVideo(1));
        }
        if (expandPlayerBtn) {
            expandPlayerBtn.addEventListener('click', () => openTheater());
        }
        if (closePlayerBtn) {
            closePlayerBtn.addEventListener('click', closeInlinePlayer);
        }
        if (seekSlider) {
            const startSeek = () => { isSeekingInline = true; };
            seekSlider.addEventListener('mousedown', startSeek);
            seekSlider.addEventListener('touchstart', startSeek, { passive: true });
            seekSlider.addEventListener('input', () => {
                isSeekingInline = true;
                if (inlineDuration > 0 && timeCurrentEl) {
                    const previewSec = (Number(seekSlider.value) / 1000) * inlineDuration;
                    timeCurrentEl.textContent = formatYtDuration(previewSec);
                }
            });
            const commitSeek = () => {
                if (inlineDuration > 0 && playerIframe) {
                    const targetSec = (Number(seekSlider.value) / 1000) * inlineDuration;
                    inlineCurrentTime = targetSec;
                    sendYouTubePlayerCommand(playerIframe, 'seekTo', [targetSec, true]);
                    updateInlineSeekUI();
                }
                isSeekingInline = false;
            };
            seekSlider.addEventListener('change', commitSeek);
            seekSlider.addEventListener('mouseup', () => { setTimeout(() => { isSeekingInline = false; }, 120); });
            seekSlider.addEventListener('touchend', () => { setTimeout(() => { isSeekingInline = false; }, 120); });
        }

        // Auto-refresh every 30 minutes (only when tab is active & visible)
        state.intervalId = setInterval(() => {
            const parentTabContent = widget.closest('.tab-content');
            if (!document.hidden && parentTabContent && parentTabContent.classList.contains('active')) {
                state.fetchFeeds(true);
            }
        }, 30 * 60 * 1000);

        // Lazy-loading matching the regular RSS widget
        const parentTabContent = widget.closest('.tab-content');
        if (!parentTabContent || parentTabContent.classList.contains('active')) {
            state.needsInitialFetch = false;
            state.fetchFeeds();
        } else {
            state.needsInitialFetch = true;
            contentArea.innerHTML = '<div class="yt-rss-loading-message">Loading YouTube videos when tab is opened…</div>';
        }
    }

    // --- YOUTUBE CHANNEL-ID FINDER WIDGET ---
    async function copyYtTextToClipboard(text) {
        const str = String(text || '');
        if (!str) return false;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && window.isSecureContext) {
            try {
                await navigator.clipboard.writeText(str);
                return true;
            } catch (e) {}
        }
        // iOS / Safari / non-HTTPS fallback using a temporary selectable textarea
        try {
            const ta = document.createElement('textarea');
            ta.value = str;
            ta.setAttribute('readonly', '');
            ta.contentEditable = 'true';
            ta.style.position = 'fixed';
            ta.style.top = '0';
            ta.style.left = '-9999px';
            ta.style.fontSize = '16px';
            document.body.appendChild(ta);
            ta.focus();
            ta.select();
            ta.setSelectionRange(0, str.length);
            const ok = document.execCommand('copy');
            document.body.removeChild(ta);
            return Boolean(ok);
        } catch (e) {
            return false;
        }
    }

    async function resolveYouTubeChannelId(rawInput) {
        const input = String(rawInput || '').trim();
        if (!input) {
            throw new Error('Please paste a YouTube channel URL, @handle, or video link.');
        }

        const fetchOptionalChannelTitle = async (channelId) => {
            try {
                const workerRes = await resolveYouTubeChannelViaWorker(channelId, 4500);
                if (workerRes && workerRes.ok && workerRes.title && workerRes.title !== channelId) {
                    return workerRes.title;
                }
                const info = await Promise.race([
                    fetchYouTubePageChannelInfoViaProxies(`https://www.youtube.com/channel/${encodeURIComponent(channelId)}`),
                    new Promise(resolve => setTimeout(() => resolve(null), 3500))
                ]);
                return (info && info.title) || 'YouTube Channel';
            } catch (e) {
                return 'YouTube Channel';
            }
        };

        // 1. Direct UC... Channel-ID
        if (/^UC[a-zA-Z0-9_-]{20,26}$/.test(input)) {
            return {
                channelId: input,
                title: await fetchOptionalChannelTitle(input),
                sourceInput: input
            };
        }

        // 2. Build full URL for @handle or domain-only input
        let candidateUrl = input;
        if (/^@[^/?#\s]{2,}$/.test(input)) {
            candidateUrl = `https://www.youtube.com/${input}`;
        } else if (!/^https?:\/\//i.test(input)) {
            candidateUrl = `https://${input}`;
        }

        let urlObj;
        try {
            urlObj = new URL(candidateUrl);
        } catch (e) {
            throw new Error('Invalid URL. Please paste a valid YouTube channel link, @handle, or video link.');
        }

        const host = urlObj.hostname.replace(/^www\./i, '').toLowerCase();
        const isYouTubeHost = host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtu.be' || host === 'youtube-nocookie.com';
        if (!isYouTubeHost) {
            throw new Error('Please paste a YouTube link (youtube.com or youtu.be) or @handle.');
        }

        // 3. Direct RSS feed URL (?channel_id=UC...)
        const rssChannelId = urlObj.searchParams.get('channel_id');
        if (rssChannelId && /^UC[a-zA-Z0-9_-]{20,26}$/.test(rssChannelId)) {
            return {
                channelId: rssChannelId,
                title: await fetchOptionalChannelTitle(rssChannelId),
                sourceInput: input
            };
        }

        // 4. Direct /channel/UC... URL
        const channelPathMatch = urlObj.pathname.match(/\/channel\/(UC[a-zA-Z0-9_-]{20,26})/i);
        if (channelPathMatch) {
            const channelId = channelPathMatch[1];
            return {
                channelId,
                title: await fetchOptionalChannelTitle(channelId),
                sourceInput: input
            };
        }

        // 5. Video / Shorts link (works even when ?list=... is present)
        const videoId = extractYouTubeVideoId(candidateUrl);
        if (videoId) {
            const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
            const workerRes = await resolveYouTubeChannelViaWorker(watchUrl);
            if (workerRes && workerRes.ok) {
                return {
                    channelId: workerRes.channelId,
                    title: workerRes.title || workerRes.channelId,
                    sourceInput: input
                };
            }
            if (workerRes && workerRes.notFound) {
                throw new Error('No YouTube channel could be found for this video.');
            }
            const [oembed, directHtmlInfo] = await Promise.all([
                fetchYouTubeOembedInfo(watchUrl),
                fetchYouTubePageChannelInfoViaProxies(watchUrl)
            ]);
            if (directHtmlInfo && directHtmlInfo.channelId) {
                return {
                    channelId: directHtmlInfo.channelId,
                    title: (oembed && oembed.author_name) || directHtmlInfo.title || directHtmlInfo.channelId,
                    sourceInput: input
                };
            }
            if (oembed && oembed.author_url) {
                const authorChMatch = oembed.author_url.match(/\/channel\/(UC[a-zA-Z0-9_-]{20,26})/i);
                if (authorChMatch) {
                    return {
                        channelId: authorChMatch[1],
                        title: oembed.author_name || authorChMatch[1],
                        sourceInput: input
                    };
                }
                const authorInfo = await fetchYouTubePageChannelInfoViaProxies(oembed.author_url);
                if (authorInfo && authorInfo.channelId) {
                    return {
                        channelId: authorInfo.channelId,
                        title: oembed.author_name || authorInfo.title || authorInfo.channelId,
                        sourceInput: input
                    };
                }
            }
            throw new Error(
                'Could not resolve the Channel-ID from this video link right now. ' +
                'Tip: On YouTube open the channel → "...more" → "Share channel" → "Copy channel ID".'
            );
        }

        // 6. @handle, /user/, /c/, or custom channel path
        let canonicalPageUrl = '';
        const handleMatch = urlObj.pathname.match(/^\/(@[^/?#]+)/);
        const userMatch = urlObj.pathname.match(/^\/user\/([^/?#]+)/i);
        const customCMatch = urlObj.pathname.match(/^\/c\/([^/?#]+)/i);
        const genericSegMatch = urlObj.pathname.match(/^\/([^/?#]+)/);

        if (handleMatch) {
            canonicalPageUrl = `https://www.youtube.com/${handleMatch[1]}`;
        } else if (userMatch) {
            canonicalPageUrl = `https://www.youtube.com/user/${userMatch[1]}`;
        } else if (customCMatch) {
            canonicalPageUrl = `https://www.youtube.com/c/${customCMatch[1]}`;
        } else if (genericSegMatch && !['watch', 'results', 'feed', 'gaming', 'shorts', 'playlist'].includes(genericSegMatch[1].toLowerCase())) {
            canonicalPageUrl = `https://www.youtube.com/${genericSegMatch[1]}`;
        }

        if (!canonicalPageUrl) {
            throw new Error('This link does not point to a YouTube channel or video.');
        }

        const workerPageRes = await resolveYouTubeChannelViaWorker(canonicalPageUrl);
        if (workerPageRes && workerPageRes.ok) {
            return {
                channelId: workerPageRes.channelId,
                title: workerPageRes.title || (handleMatch ? handleMatch[1] : 'YouTube Channel'),
                sourceInput: input
            };
        }
        if (workerPageRes && workerPageRes.notFound) {
            throw new Error('No YouTube channel could be found for this link.');
        }

        const pageInfo = await fetchYouTubePageChannelInfoViaProxies(canonicalPageUrl);
        if (pageInfo && pageInfo.channelId) {
            return {
                channelId: pageInfo.channelId,
                title: pageInfo.title || (handleMatch ? handleMatch[1] : 'YouTube Channel'),
                sourceInput: input
            };
        }

        throw new Error(
            'Could not automatically look up the Channel-ID right now (YouTube temporarily limited proxy requests). ' +
            'Tip: On YouTube open the channel → "...more" → "Share channel" → "Copy channel ID".'
        );
    }

    function setupYouTubeChannelIdWidget(widget, options = {}) {
        const inputEl = widget.querySelector('.yt-cid-input');
        const inputClearBtn = widget.querySelector('.yt-cid-input-clear-btn');
        const pasteBtn = widget.querySelector('.yt-cid-paste-btn');
        const findBtn = widget.querySelector('.yt-cid-find-btn');
        const statusEl = widget.querySelector('.yt-cid-status');
        const resultCard = widget.querySelector('.yt-cid-result-card');
        const resultTitleEl = widget.querySelector('.yt-cid-result-title');
        const resultExtLink = widget.querySelector('.yt-cid-result-ext-link');
        const resultIdEl = widget.querySelector('.yt-cid-result-id');
        const copyBtn = widget.querySelector('.yt-cid-copy-btn');
        const historyHeadingEl = widget.querySelector('.yt-cid-history-heading');
        const clearHistoryBtn = widget.querySelector('.yt-cid-clear-history-btn');
        const historyListEl = widget.querySelector('.yt-cid-history-list');

        const saved = options.ytCidData || {};
        const initialHistory = Array.isArray(saved.history)
            ? saved.history
                .filter(entry => entry && typeof entry.channelId === 'string' && /^UC[a-zA-Z0-9_-]{20,26}$/.test(entry.channelId.trim()))
                .map(entry => ({
                    channelId: entry.channelId.trim(),
                    title: (entry.title && String(entry.title).trim()) || 'YouTube Channel',
                    sourceInput: (entry.sourceInput && String(entry.sourceInput).trim()) || '',
                    timestamp: typeof entry.timestamp === 'number' ? entry.timestamp : Date.now()
                }))
                .slice(0, 50)
            : [];

        const state = {
            history: initialHistory,
            currentResult: null,
            isLoading: false,
            clearCurrent: null,
            clearHistory: null,
            getSerializableState: () => ({
                history: state.history.slice(0, 50).map(item => ({
                    channelId: item.channelId,
                    title: item.title,
                    sourceInput: item.sourceInput,
                    timestamp: item.timestamp
                }))
            })
        };
        widget.ytCidState = state;

        let statusTimer = null;
        const setStatus = (msg, kind = 'info', autoHideMs = 0) => {
            clearTimeout(statusTimer);
            if (!statusEl) return;
            if (!msg) {
                statusEl.textContent = '';
                statusEl.className = 'yt-cid-status';
                return;
            }
            statusEl.textContent = msg;
            statusEl.className = `yt-cid-status show ${kind}`;
            if (autoHideMs > 0) {
                statusTimer = setTimeout(() => {
                    statusEl.textContent = '';
                    statusEl.className = 'yt-cid-status';
                }, autoHideMs);
            }
        };

        const updateInputClearVisibility = () => {
            if (inputClearBtn && inputEl) {
                inputClearBtn.style.display = inputEl.value.length > 0 ? 'inline-flex' : 'none';
            }
        };

        const renderResult = (result) => {
            state.currentResult = result || null;
            if (!resultCard) return;
            if (!result || !result.channelId) {
                resultCard.style.display = 'none';
                return;
            }
            resultCard.style.display = 'flex';
            if (resultTitleEl) {
                resultTitleEl.textContent = result.title || 'YouTube Channel';
                resultTitleEl.title = result.title || result.channelId;
            }
            if (resultIdEl) {
                resultIdEl.textContent = result.channelId;
                resultIdEl.title = result.channelId;
            }
            if (resultExtLink) {
                resultExtLink.href = `https://www.youtube.com/channel/${encodeURIComponent(result.channelId)}`;
            }
            if (copyBtn) {
                copyBtn.textContent = 'Copy ID';
                copyBtn.classList.remove('copied');
            }
        };

        const renderHistory = () => {
            if (historyHeadingEl) {
                historyHeadingEl.textContent = state.history.length > 0
                    ? `History (${state.history.length})`
                    : 'History';
            }
            if (clearHistoryBtn) {
                clearHistoryBtn.style.display = state.history.length > 0 ? 'inline-flex' : 'none';
            }
            if (!historyListEl) return;
            historyListEl.innerHTML = '';

            if (state.history.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'yt-cid-history-empty';
                empty.textContent = 'No lookups yet. Paste a YouTube channel link above to find its UC… Channel-ID.';
                historyListEl.appendChild(empty);
                return;
            }

            const frag = document.createDocumentFragment();
            state.history.forEach((entry, idx) => {
                const row = document.createElement('div');
                row.className = 'yt-cid-history-item';

                const infoEl = document.createElement('div');
                infoEl.className = 'yt-cid-history-info';
                infoEl.title = `${entry.title} (${entry.channelId})`;
                infoEl.innerHTML = `
                    <span class="yt-cid-history-title">${escapeYtRssHtml(entry.title || 'YouTube Channel')}</span>
                    <code class="yt-cid-history-id">${escapeYtRssHtml(entry.channelId)}</code>
                `;
                infoEl.addEventListener('click', () => {
                    renderResult(entry);
                });

                const actionsEl = document.createElement('div');
                actionsEl.className = 'yt-cid-history-actions';

                const rowCopyBtn = document.createElement('button');
                rowCopyBtn.type = 'button';
                rowCopyBtn.className = 'yt-cid-history-btn yt-cid-history-copy-btn';
                rowCopyBtn.title = 'Copy Channel-ID';
                rowCopyBtn.setAttribute('aria-label', `Copy ${entry.channelId}`);
                rowCopyBtn.textContent = '📋';
                rowCopyBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const ok = await copyYtTextToClipboard(entry.channelId);
                    if (ok) {
                        rowCopyBtn.textContent = '✓';
                        rowCopyBtn.classList.add('copied');
                        setStatus(`Copied ${entry.channelId} to clipboard.`, 'success', 2400);
                        setTimeout(() => {
                            rowCopyBtn.textContent = '📋';
                            rowCopyBtn.classList.remove('copied');
                        }, 1400);
                    } else {
                        setStatus('Could not copy automatically – tap and copy the ID manually.', 'error', 3200);
                    }
                });

                const rowDelBtn = document.createElement('button');
                rowDelBtn.type = 'button';
                rowDelBtn.className = 'yt-cid-history-btn yt-cid-history-del-btn';
                rowDelBtn.title = 'Remove from history';
                rowDelBtn.setAttribute('aria-label', `Remove ${entry.title || entry.channelId} from history`);
                rowDelBtn.textContent = '×';
                rowDelBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    state.history.splice(idx, 1);
                    renderHistory();
                    markAsDirty();
                    saveState();
                });

                actionsEl.appendChild(rowCopyBtn);
                actionsEl.appendChild(rowDelBtn);
                row.appendChild(infoEl);
                row.appendChild(actionsEl);
                frag.appendChild(row);
            });

            historyListEl.appendChild(frag);
        };

        const addOrUpdateHistory = (entry) => {
            if (!entry || !entry.channelId) return;
            const existingIdx = state.history.findIndex(it => it.channelId === entry.channelId);
            if (existingIdx !== -1) {
                state.history.splice(existingIdx, 1);
            }
            state.history.unshift({
                channelId: entry.channelId,
                title: entry.title || 'YouTube Channel',
                sourceInput: entry.sourceInput || '',
                timestamp: Date.now()
            });
            if (state.history.length > 50) {
                state.history.length = 50;
            }
            renderHistory();
            markAsDirty();
            saveState();
        };

        const performLookup = async (rawText = null) => {
            if (state.isLoading) return;
            const query = rawText !== null ? String(rawText).trim() : (inputEl ? inputEl.value.trim() : '');
            if (!query) {
                setStatus('Please paste a YouTube channel URL, @handle, or video link first.', 'error', 3200);
                if (inputEl) inputEl.focus();
                return;
            }
            state.isLoading = true;
            if (findBtn) {
                findBtn.disabled = true;
                findBtn.textContent = '…';
            }
            setStatus('Looking up YouTube Channel-ID…', 'info');
            try {
                const resolved = await resolveYouTubeChannelId(query);
                renderResult(resolved);
                addOrUpdateHistory(resolved);
                setStatus(`Found Channel-ID for ${resolved.title}.`, 'success', 3200);
            } catch (err) {
                setStatus((err && err.message) || 'Could not find Channel-ID for this link.', 'error', 6500);
            } finally {
                state.isLoading = false;
                if (findBtn) {
                    findBtn.disabled = false;
                    findBtn.textContent = 'Find';
                }
            }
        };

        const clearCurrent = () => {
            if (inputEl) inputEl.value = '';
            updateInputClearVisibility();
            renderResult(null);
            setStatus('');
        };
        state.clearCurrent = clearCurrent;

        const clearHistory = () => {
            if (!state.history.length) return;
            state.history = [];
            renderHistory();
            setStatus('History cleared.', 'info', 2200);
            markAsDirty();
            saveState();
        };
        state.clearHistory = clearHistory;

        if (inputEl) {
            inputEl.addEventListener('input', updateInputClearVisibility);
            inputEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    performLookup();
                }
            });
        }
        if (inputClearBtn) {
            inputClearBtn.addEventListener('click', () => {
                clearCurrent();
                if (inputEl) inputEl.focus();
            });
        }
        if (pasteBtn) {
            pasteBtn.addEventListener('click', async () => {
                if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
                    try {
                        const clipText = (await navigator.clipboard.readText() || '').trim();
                        if (clipText) {
                            if (inputEl) inputEl.value = clipText;
                            updateInputClearVisibility();
                            performLookup(clipText);
                            return;
                        }
                        setStatus('Clipboard is empty.', 'info', 2200);
                        return;
                    } catch (e) {}
                }
                if (inputEl) {
                    inputEl.focus();
                    inputEl.select();
                }
                setStatus('Tap and paste the YouTube URL into the input field.', 'info', 2800);
            });
        }
        if (findBtn) {
            findBtn.addEventListener('click', () => performLookup());
        }
        if (copyBtn) {
            copyBtn.addEventListener('click', async () => {
                if (!state.currentResult || !state.currentResult.channelId) return;
                const ok = await copyYtTextToClipboard(state.currentResult.channelId);
                if (ok) {
                    copyBtn.textContent = '✓ Copied';
                    copyBtn.classList.add('copied');
                    setStatus(`Copied ${state.currentResult.channelId} to clipboard.`, 'success', 2400);
                    setTimeout(() => {
                        if (copyBtn) {
                            copyBtn.textContent = 'Copy ID';
                            copyBtn.classList.remove('copied');
                        }
                    }, 1600);
                } else {
                    setStatus('Could not copy automatically – tap and copy the ID manually.', 'error', 3200);
                }
            });
        }
        if (clearHistoryBtn) {
            clearHistoryBtn.addEventListener('click', clearHistory);
        }

        updateInputClearVisibility();
        renderHistory();
    }

    // --- NEU: RADIO-WIDGET FUNKTIONALITÄT (BASIEREND AUF PROCREATE-SKIZZE) ---
    function setupRadioWidget(widget, options = {}) {
        const tabsListEl = widget.querySelector('.radio-tabs-list');
        const addTabBtn = widget.querySelector('.radio-add-tab-btn');
        const stationsListEl = widget.querySelector('.radio-stations-list');
        const statusTextEl = widget.querySelector('.radio-status-text');
        const statusClearBtn = widget.querySelector('.radio-status-clear-btn');
        const recBadgeEl = widget.querySelector('.radio-recording-badge');
        const recTimeEl = widget.querySelector('.radio-rec-time');
        const controlsBar = widget.querySelector('.radio-controls-bar');
        const volumeControls = widget.querySelector('.radio-volume-controls');
        const speakerBox = widget.querySelector('.radio-vol-speaker-box');
        const volIconEl = widget.querySelector('.radio-vol-icon');
        const volTooltipEl = widget.querySelector('.radio-vol-tooltip');
        const qualityBadgeEl = widget.querySelector('.radio-quality-badge');
        const settingsBtn = widget.querySelector('.radio-settings-btn');

        const playBtn = widget.querySelector('[data-radio-action="play"]');
        const pauseBtn = widget.querySelector('[data-radio-action="pause"]');
        const recordBtn = widget.querySelector('[data-radio-action="record"]');

        // Standard-Tabs ([Tab 1], [Tab 2]), falls noch keine gespeichert wurden
        const defaultTabs = [
            { id: 'radio-tab-1', name: 'Tab 1', stations: [] },
            { id: 'radio-tab-2', name: 'Tab 2', stations: [] }
        ];

        const loadedRadio = options.radioData || {};
        const initialTabs = (Array.isArray(loadedRadio.tabs) && loadedRadio.tabs.length > 0)
            ? loadedRadio.tabs.map((t, idx) => ({
                id: t.id || `radio-tab-${Date.now()}-${idx}`,
                name: t.name || `Tab ${idx + 1}`,
                stations: Array.isArray(t.stations) ? t.stations.map(s => (
                    typeof s === 'string'
                        ? { name: '', url: s, bitrate: '' }
                        : { name: s.name || '', url: s.url || '', bitrate: s.bitrate || '' }
                )).filter(s => s.url) : []
            }))
            : defaultTabs;

        const audio = new Audio();
        audio.preload = 'none';

        widget.radioState = {
            tabs: initialTabs,
            activeTabId: loadedRadio.activeTabId && initialTabs.some(t => t.id === loadedRadio.activeTabId)
                ? loadedRadio.activeTabId
                : initialTabs[0].id,
            selectedStationIndex: typeof loadedRadio.selectedStationIndex === 'number' ? loadedRadio.selectedStationIndex : 0,
            playingTabId: null,
            playingStationIndex: -1,
            isPlaying: false,
            isPaused: false,
            volume: typeof loadedRadio.volume === 'number' ? Math.max(0, Math.min(1, loadedRadio.volume)) : 0.8,
            isMuted: false,
            audio: audio,
            // Aufnahme-Status
            isRecording: false,
            recordAbortController: null,
            mediaRecorder: null,
            recordedChunks: [],
            recordMimeType: 'audio/mpeg',
            recordStartTime: 0,
            recordTimerInterval: null,
            recordStationName: '',
            // Methoden für externen Zugriff (z.B. Modal & Löschen)
            renderTabs: null,
            renderStations: null,
            cleanup: null
        };

        const state = widget.radioState;
        audio.volume = state.volume;

        const getActiveTab = () => {
            return state.tabs.find(t => t.id === state.activeTabId) || state.tabs[0];
        };

        const getStationDisplayName = (station, index) => {
            if (station.name && station.name.trim()) return station.name.trim();
            try {
                const u = new URL(station.url);
                const pathPart = u.pathname && u.pathname !== '/' ? u.pathname.split('/').filter(Boolean).pop() : '';
                return pathPart ? `${u.hostname.replace(/^www\./, '')} (${pathPart})` : u.hostname.replace(/^www\./, '');
            } catch (e) {
                return station.url || `Radio Station ${index + 1}`;
            }
        };

        const setStatus = (text, showClear = null) => {
            if (statusTextEl) {
                statusTextEl.textContent = text || '';
                statusTextEl.title = text || '';
            }
            if (statusClearBtn) {
                const shouldShow = showClear !== null ? showClear : (Boolean(text && text.trim()) && !state.isRecording);
                statusClearBtn.style.display = shouldShow ? 'inline-flex' : 'none';
            }
        };

        if (statusClearBtn) {
            statusClearBtn.addEventListener('click', () => {
                setStatus('', false);
            });
        }

        // Lautstärke-Anzeige aktualisieren (Boxsymbol zeigt beim Darüberzeigen & beim Mausrad-Drehen die Lautstärke)
        let wheelTooltipTimeout = null;
        const updateVolumeUI = (showBriefPopup = false) => {
            const pct = state.isMuted ? 0 : Math.round(state.volume * 100);
            if (volTooltipEl) {
                volTooltipEl.textContent = `${pct}%`;
            }
            if (volIconEl) {
                if (pct === 0) volIconEl.textContent = '🔇';
                else if (pct < 45) volIconEl.textContent = '🔉';
                else volIconEl.textContent = '🔊';
            }
            if (showBriefPopup && volumeControls) {
                volumeControls.classList.add('show-vol-tooltip');
                clearTimeout(wheelTooltipTimeout);
                wheelTooltipTimeout = setTimeout(() => {
                    volumeControls.classList.remove('show-vol-tooltip');
                }, 1200);
            }
        };

        const setVolume = (newVol, showPopup = true) => {
            const clamped = Math.max(0, Math.min(1, Math.round(newVol * 100) / 100));
            state.volume = clamped;
            if (clamped > 0 && state.isMuted) {
                state.isMuted = false;
                audio.muted = false;
            }
            audio.volume = clamped;
            updateVolumeUI(showPopup);
            markAsDirty();
            clearTimeout(widget.radioVolSaveTimeout);
            widget.radioVolSaveTimeout = setTimeout(saveState, 400);
        };

        updateVolumeUI(false);

        // Interne Tabgruppe rendern ([Tab 1] [Tab 2] +)
        const renderTabs = () => {
            tabsListEl.innerHTML = '';
            state.tabs.forEach(tabObj => {
                const tabBtn = document.createElement('div');
                tabBtn.className = `radio-tab ${tabObj.id === state.activeTabId ? 'active' : ''}`;
                tabBtn.dataset.radioTabId = tabObj.id;
                tabBtn.title = 'Click: Switch tab | Double-click: Rename tab';

                const nameSpan = document.createElement('span');
                nameSpan.className = 'radio-tab-name';
                nameSpan.textContent = tabObj.name;
                tabBtn.appendChild(nameSpan);

                // Klick wechselt den internen Radio-Tab
                tabBtn.addEventListener('click', (e) => {
                    if (tabBtn.querySelector('input')) return;
                    if (state.activeTabId !== tabObj.id) {
                        state.activeTabId = tabObj.id;
                        // Wenn in diesem Tab gerade ein Sender läuft, diesen als ausgewählt markieren, sonst Index 0
                        if (state.playingTabId === tabObj.id && state.playingStationIndex >= 0) {
                            state.selectedStationIndex = state.playingStationIndex;
                        } else {
                            state.selectedStationIndex = 0;
                        }
                        renderTabs();
                        renderStations();
                        markAsDirty();
                        saveState();
                    }
                });

                // Doppelklick macht den Tabnamen direkt änderbar (wie in der Skizze gefordert)
                tabBtn.addEventListener('dblclick', (e) => {
                    e.stopPropagation();
                    if (tabBtn.querySelector('input')) return;
                    const originalName = tabObj.name;
                    const input = document.createElement('input');
                    input.type = 'text';
                    input.value = originalName;
                    input.className = 'radio-tab-rename-input';

                    nameSpan.textContent = '';
                    nameSpan.appendChild(input);
                    input.focus();
                    input.select();

                    let finished = false;
                    const finishRename = (save) => {
                        if (finished) return;
                        finished = true;
                        const trimmed = input.value.trim();
                        if (save && trimmed) {
                            tabObj.name = trimmed;
                            markAsDirty();
                            saveState();
                        }
                        renderTabs();
                    };

                    input.addEventListener('blur', () => finishRename(true));
                    input.addEventListener('keydown', (ke) => {
                        if (ke.key === 'Enter') {
                            ke.preventDefault();
                            finishRename(true);
                        } else if (ke.key === 'Escape') {
                            ke.preventDefault();
                            finishRename(false);
                        }
                    });
                });

                tabsListEl.appendChild(tabBtn);
            });
        };

        // Senderliste im aktuellen Radio-Tab rendern
        const renderStations = () => {
            const activeTab = getActiveTab();
            stationsListEl.innerHTML = '';

            if (!activeTab || !activeTab.stations || activeTab.stations.length === 0) {
                stationsListEl.innerHTML = `
                    <div class="radio-placeholder">
                        No stations in <strong>${activeTab ? activeTab.name : 'this tab'}</strong> yet.<br>
                        Click <strong>⚙️</strong> at the bottom right to add radio URLs.
                    </div>
                `;
                return;
            }

            if (state.selectedStationIndex >= activeTab.stations.length) {
                state.selectedStationIndex = Math.max(0, activeTab.stations.length - 1);
            }

            activeTab.stations.forEach((station, idx) => {
                const item = document.createElement('div');
                const isSelected = idx === state.selectedStationIndex;
                const isCurrentlyPlaying = state.isPlaying && !state.isPaused && state.playingTabId === activeTab.id && state.playingStationIndex === idx;

                item.className = `radio-station-item ${isSelected ? 'selected' : ''} ${isCurrentlyPlaying ? 'playing' : ''}`;
                item.title = `${getStationDisplayName(station, idx)}\n${station.url}`;

                const nameSpan = document.createElement('span');
                nameSpan.className = 'radio-station-name';
                nameSpan.textContent = getStationDisplayName(station, idx);

                const indicatorSpan = document.createElement('span');
                indicatorSpan.className = 'radio-station-indicator';
                indicatorSpan.textContent = isCurrentlyPlaying ? '▶ Playing' : (isSelected ? '•' : '');

                item.appendChild(nameSpan);
                item.appendChild(indicatorSpan);

                item.addEventListener('click', () => {
                    state.selectedStationIndex = idx;
                    playSelectedStation();
                });

                stationsListEl.appendChild(item);
            });
        };

        const updateTransportButtonsUI = () => {
            if (playBtn) {
                playBtn.classList.toggle('active-state', state.isPlaying && !state.isPaused);
            }
            if (pauseBtn) {
                pauseBtn.classList.toggle('active-state', state.isPaused);
            }
            if (recordBtn) {
                recordBtn.classList.toggle('recording', state.isRecording);
            }
            if (recBadgeEl) {
                recBadgeEl.classList.toggle('active', state.isRecording);
            }
        };

        // Hilfsfunktion: Falls jemand eine .m3u oder .pls Playlist-URL eingibt, ersten echten Stream extrahieren
        const resolveStreamUrl = async (rawUrl) => {
            const trimmed = (rawUrl || '').trim();
            if (!trimmed) return '';
            const lower = trimmed.toLowerCase();
            if (lower.endsWith('.m3u') || lower.endsWith('.m3u8') || lower.endsWith('.pls')) {
                try {
                    const res = await fetch(trimmed);
                    if (res.ok) {
                        const text = await res.text();
                        const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
                        for (const line of lines) {
                            if (line.startsWith('http://') || line.startsWith('https://')) {
                                return line;
                            }
                            const plsMatch = line.match(/^File\d+=(https?:\/\/.+)$/i);
                            if (plsMatch) {
                                return plsMatch[1].trim();
                            }
                        }
                    }
                } catch (e) {
                    // Falls CORS das Lesen der .m3u verhindert, direkt ans Audio-Element übergeben
                }
            }
            return trimmed;
        };

        // Aufnahme stoppen und Datei speichern
        const stopRecording = (saveFile = true) => {
            if (!state.isRecording) return;
            state.isRecording = false;

            if (state.recordTimerInterval) {
                clearInterval(state.recordTimerInterval);
                state.recordTimerInterval = null;
            }
            if (state.recordAbortController) {
                try { state.recordAbortController.abort(); } catch (e) {}
                state.recordAbortController = null;
            }
            if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
                try { state.mediaRecorder.stop(); } catch (e) {}
            }
            state.mediaRecorder = null;

            updateTransportButtonsUI();

            if (saveFile && state.recordedChunks && state.recordedChunks.length > 0) {
                const blob = new Blob(state.recordedChunks, { type: state.recordMimeType || 'audio/mpeg' });
                state.recordedChunks = [];
                if (blob.size > 0) {
                    const ext = (state.recordMimeType || '').includes('webm') ? 'webm'
                        : (state.recordMimeType || '').includes('ogg') ? 'ogg'
                        : (state.recordMimeType || '').includes('aac') ? 'aac' : 'mp3';
                    const safeName = (state.recordStationName || 'Radio').replace(/[^a-zA-Z0-9_-]/g, '_');
                    const timestamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
                    const filename = `Radio-Recording_${safeName}_${timestamp}.${ext}`;

                    const downloadUrl = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = downloadUrl;
                    a.download = filename;
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                    setTimeout(() => URL.revokeObjectURL(downloadUrl), 5000);
                    setStatus(`Recording saved (${filename})`);
                }
            } else {
                state.recordedChunks = [];
            }
        };

        // Aufnahme starten ("wenn möglich" - per Direkt-Stream-Fetch oder MediaRecorder-Fallback)
        const startRecording = async () => {
            if (state.isRecording) {
                stopRecording(true);
                return;
            }

            const activeTab = getActiveTab();
            const stationIdx = (state.playingTabId === activeTab.id && state.playingStationIndex >= 0)
                ? state.playingStationIndex
                : state.selectedStationIndex;
            const station = activeTab && activeTab.stations ? activeTab.stations[stationIdx] : null;

            if (!station || !station.url) {
                setStatus('Please select a station to record first.');
                return;
            }

            // Falls der Sender noch nicht läuft, starten wir ihn gleichzeitig
            if (!state.isPlaying || state.isPaused) {
                await playSelectedStation();
            }

            const streamUrl = await resolveStreamUrl(station.url);
            state.recordedChunks = [];
            state.recordStationName = getStationDisplayName(station, stationIdx);
            state.recordStartTime = Date.now();
            state.isRecording = true;
            if (recTimeEl) recTimeEl.textContent = '00:00';
            updateTransportButtonsUI();

            state.recordTimerInterval = setInterval(() => {
                const elapsedSec = Math.floor((Date.now() - state.recordStartTime) / 1000);
                const mins = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
                const secs = String(elapsedSec % 60).padStart(2, '0');
                if (recTimeEl) recTimeEl.textContent = `${mins}:${secs}`;
            }, 1000);

            // Methode 1: Direkter Stream-Mitschnitt via Fetch ReadableStream (speichert Original-MP3/AAC-Daten)
            const abortCtrl = new AbortController();
            state.recordAbortController = abortCtrl;

            try {
                const response = await fetch(streamUrl, { signal: abortCtrl.signal });
                if (!response.ok || !response.body) {
                    throw new Error(`HTTP ${response.status}`);
                }
                const contentType = response.headers.get('content-type');
                if (contentType && contentType.startsWith('audio/')) {
                    state.recordMimeType = contentType.split(';')[0].trim();
                } else {
                    state.recordMimeType = 'audio/mpeg';
                }

                setStatus(`Recording: ${state.recordStationName}`);
                const reader = response.body.getReader();
                while (state.isRecording) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value && value.byteLength > 0) {
                        state.recordedChunks.push(new Uint8Array(value));
                    }
                }
                return;
            } catch (fetchErr) {
                if (abortCtrl.signal.aborted) {
                    // Regulär durch Nutzer gestoppt
                    return;
                }
                console.info('Direkter Stream-Mitschnitt durch CORS blockiert, versuche MediaRecorder-Fallback...', fetchErr);
            }

            // Methode 2: Fallback über audio.captureStream() + MediaRecorder
            try {
                const captureFn = audio.captureStream || audio.mozCaptureStream;
                if (typeof captureFn === 'function') {
                    const mediaStream = captureFn.call(audio);
                    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
                        ? 'audio/webm;codecs=opus'
                        : 'audio/webm';
                    state.recordMimeType = mimeType;
                    const recorder = new MediaRecorder(mediaStream, { mimeType });
                    state.mediaRecorder = recorder;

                    recorder.ondataavailable = (ev) => {
                        if (ev.data && ev.data.size > 0) {
                            state.recordedChunks.push(ev.data);
                        }
                    };
                    recorder.onerror = () => {
                        stopRecording(false);
                        setStatus('Recording is technically blocked for this station (CORS protection).');
                    };
                    recorder.start(1000);
                    setStatus(`Recording: ${state.recordStationName}`);
                    return;
                }
            } catch (recErr) {
                console.warn('MediaRecorder-Fallback nicht möglich:', recErr);
            }

            // Wenn beide Methoden vom Radiosender-Server per CORS gesperrt werden:
            stopRecording(false);
            setStatus('Recording is not possible for this station (station CORS protection).');
        };

        // Aktualisiert die Anzeige im Streamqualität-Feld (z.B. "128kb")
        let bitrateProbeAbortController = null;
        const setQualityBadge = (text) => {
            if (qualityBadgeEl) {
                qualityBadgeEl.textContent = text || '---';
            }
        };

        // Extrahiert die Bitrate aus einem URL-String, falls sie dort bereits codiert ist (z.B. /mp3-128, _192k, /320/)
        const extractBitrateFromUrl = (urlStr) => {
            if (!urlStr) return null;
            const validRates = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
            // Suche nach Mustern wie 128k, 128kbps, mp3-128, aac-64, _192, /128/
            const regex = /(?:^|[\/_\-.=]|mp3|aac|ogg|opus|stream)(320|256|224|192|160|128|112|96|80|64|56|48|40|32)(?:k|kb|kbps)?(?:$|[\/_\-.?&])/i;
            const match = urlStr.match(regex);
            if (match && match[1]) {
                const num = parseInt(match[1], 10);
                if (validRates.includes(num)) return `${num}kb`;
            }
            return null;
        };

        // Parst echte MP3-Audioframe-Header (oder Ogg/Vorbis Header) aus den ersten Stream-Bytes, um die exakte Bitrate zu bestimmen
        const parseBitrateFromStreamBytes = (bytes) => {
            if (!bytes || bytes.length < 16) return null;

            // 1. Prüfe auf Ogg Vorbis ("\x01vorbis" Header enthält nominale Bitrate als 32-Bit Little-Endian bei Offset +20)
            for (let i = 0; i < Math.min(bytes.length - 28, 4096); i++) {
                if (bytes[i] === 0x01 && bytes[i + 1] === 0x76 && bytes[i + 2] === 0x6F &&
                    bytes[i + 3] === 0x72 && bytes[i + 4] === 0x62 && bytes[i + 5] === 0x69 && bytes[i + 6] === 0x73) {
                    const nominalBps = (bytes[i + 20]) | (bytes[i + 21] << 8) | (bytes[i + 22] << 16) | (bytes[i + 23] << 24);
                    if (nominalBps >= 24000 && nominalBps <= 500000) {
                        return `${Math.round(nominalBps / 1000)}kb`;
                    }
                }
            }

            // 2. Prüfe auf MPEG Audio (MP3 / Layer III & Layer II) durch Verifikation von 2 aufeinanderfolgenden gültigen Frame-Syncs
            const mpeg1Layer3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
            const mpeg1Layer2 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384];
            const mpeg2Layer3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
            const sampleRatesMpeg1 = [44100, 48000, 32000];
            const sampleRatesMpeg2 = [22050, 24000, 16000];
            const sampleRatesMpeg25 = [11025, 12000, 8000];

            for (let i = 0; i < bytes.length - 8; i++) {
                if (bytes[i] !== 0xFF || (bytes[i + 1] & 0xE0) !== 0xE0) continue;
                const b1 = bytes[i + 1];
                const b2 = bytes[i + 2];
                const versionBits = (b1 >> 3) & 0x03; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
                const layerBits = (b1 >> 1) & 0x03;   // 1 = Layer III, 2 = Layer II
                const brIdx = (b2 >> 4) & 0x0F;
                const srIdx = (b2 >> 2) & 0x03;
                const padding = (b2 >> 1) & 0x01;

                if (versionBits === 1 || layerBits === 0 || layerBits === 3 || brIdx === 0 || brIdx === 15 || srIdx === 3) {
                    continue;
                }

                let bitrate = 0;
                let sampleRate = 0;
                if (versionBits === 3) {
                    bitrate = layerBits === 1 ? mpeg1Layer3[brIdx] : mpeg1Layer2[brIdx];
                    sampleRate = sampleRatesMpeg1[srIdx];
                } else {
                    bitrate = mpeg2Layer3[brIdx];
                    sampleRate = versionBits === 2 ? sampleRatesMpeg2[srIdx] : sampleRatesMpeg25[srIdx];
                }

                if (!bitrate || !sampleRate) continue;

                const coeff = (versionBits === 3) ? 144 : (layerBits === 1 ? 72 : 144);
                const frameLen = Math.floor((coeff * bitrate * 1000) / sampleRate) + padding;
                if (frameLen < 24 || i + frameLen + 2 >= bytes.length) continue;

                const nextIdx = i + frameLen;
                if (bytes[nextIdx] === 0xFF && (bytes[nextIdx + 1] & 0xE0) === 0xE0) {
                    return `${bitrate}kb`;
                }
            }
            return null;
        };

        // Ermittelt die aktuelle Streamingqualität (Bitrate, z.B. "128kb") mehrstufig:
        // 1) Direkt-Stream-Probe (ICY-Header & MP3/Ogg-Frame-Header), 2) Radio-Browser-Datenbank, 3) URL-Muster
        const detectStreamBitrate = async (station, resolvedUrl) => {
            if (bitrateProbeAbortController) {
                try { bitrateProbeAbortController.abort(); } catch (e) {}
            }
            const abortCtrl = new AbortController();
            bitrateProbeAbortController = abortCtrl;

            // Falls bereits bekannt, sofort anzeigen (wird im Hintergrund ggf. noch verifiziert)
            const urlHint = extractBitrateFromUrl(resolvedUrl) || extractBitrateFromUrl(station.url);
            if (station.bitrate) {
                setQualityBadge(station.bitrate);
            } else if (urlHint) {
                setQualityBadge(urlHint);
            } else {
                setQualityBadge('...');
            }

            // Stufe 1: Kurzer Direkt-Stream-Probe (liest max. ~12 KB und bricht sofort wieder ab)
            try {
                const probeTimer = setTimeout(() => {
                    try { abortCtrl.abort(); } catch (e) {}
                }, 4500);

                const res = await fetch(resolvedUrl, { signal: abortCtrl.signal });
                clearTimeout(probeTimer);

                if (res.ok) {
                    // 1a. ICY / Icecast Header prüfen, falls vom Server exponiert
                    const icyBr = res.headers.get('icy-br') || res.headers.get('x-audiocast-bitrate');
                    if (icyBr) {
                        const brNum = parseInt(icyBr.split(',')[0].trim(), 10);
                        if (brNum >= 16 && brNum <= 1000) {
                            try { abortCtrl.abort(); } catch (e) {}
                            const formatted = `${brNum}kb`;
                            station.bitrate = formatted;
                            setQualityBadge(formatted);
                            return;
                        }
                    }
                    const iceInfo = res.headers.get('ice-audio-info');
                    if (iceInfo) {
                        const m = iceInfo.match(/bitrate=(\d+)/i);
                        if (m && m[1]) {
                            try { abortCtrl.abort(); } catch (e) {}
                            const formatted = `${parseInt(m[1], 10)}kb`;
                            station.bitrate = formatted;
                            setQualityBadge(formatted);
                            return;
                        }
                    }

                    // 1b. Erste ~12 KB des Audio-Streams lesen und MP3/Ogg Frame-Header auswerten
                    if (res.body) {
                        const reader = res.body.getReader();
                        let totalBytes = 0;
                        const chunks = [];
                        while (totalBytes < 12288) {
                            const { done, value } = await reader.read();
                            if (done || !value) break;
                            chunks.push(value);
                            totalBytes += value.byteLength;
                        }
                        try { reader.cancel(); } catch (e) {}
                        try { abortCtrl.abort(); } catch (e) {}

                        if (totalBytes > 0) {
                            const combined = new Uint8Array(totalBytes);
                            let offset = 0;
                            for (const c of chunks) {
                                combined.set(c, offset);
                                offset += c.byteLength;
                            }
                            const detectedFromBytes = parseBitrateFromStreamBytes(combined);
                            if (detectedFromBytes) {
                                station.bitrate = detectedFromBytes;
                                setQualityBadge(detectedFromBytes);
                                return;
                            }
                        }
                    }
                }
            } catch (e) {
                // Falls CORS den direkten Stream-Zugriff blockiert, weiter mit Stufe 2
            }

            // Stufe 2: Öffentliche Radio-Browser API (CORS-frei) nach Stream-URL oder Sendername abfragen
            const apiEndpoints = [
                `https://de1.api.radio-browser.info/json/stations/byurl?url=${encodeURIComponent(station.url)}`,
                resolvedUrl !== station.url ? `https://de1.api.radio-browser.info/json/stations/byurl?url=${encodeURIComponent(resolvedUrl)}` : null,
                station.name ? `https://de1.api.radio-browser.info/json/stations/byname/${encodeURIComponent(station.name.trim())}?limit=5` : null
            ].filter(Boolean);

            for (const apiUrl of apiEndpoints) {
                if (bitrateProbeAbortController !== abortCtrl) return;
                try {
                    const apiRes = await fetch(apiUrl);
                    if (apiRes.ok) {
                        const list = await apiRes.json();
                        if (Array.isArray(list) && list.length > 0) {
                            const matchStation = list.find(item => item && item.bitrate && item.bitrate > 0);
                            if (matchStation && matchStation.bitrate > 0) {
                                const formatted = `${matchStation.bitrate}kb`;
                                station.bitrate = formatted;
                                setQualityBadge(formatted);
                                return;
                            }
                        }
                    }
                } catch (e) {}
            }

            // Stufe 3: URL-Hinweis oder Standardwert beibehalten
            if (urlHint) {
                station.bitrate = urlHint;
                setQualityBadge(urlHint);
            } else if (!station.bitrate) {
                setQualityBadge('128kb');
            }
        };

        // Ausgewählten Sender abspielen
        const playSelectedStation = async () => {
            const activeTab = getActiveTab();
            if (!activeTab || !activeTab.stations || activeTab.stations.length === 0) {
                setStatus('No stations in the current tab.');
                return;
            }

            if (state.selectedStationIndex < 0 || state.selectedStationIndex >= activeTab.stations.length) {
                state.selectedStationIndex = 0;
            }

            const station = activeTab.stations[state.selectedStationIndex];
            const displayName = getStationDisplayName(station, state.selectedStationIndex);

            // Falls genau dieser Sender nur pausiert war, einfach fortsetzen
            if (state.isPaused && state.playingTabId === activeTab.id && state.playingStationIndex === state.selectedStationIndex && audio.src) {
                try {
                    await audio.play();
                    state.isPlaying = true;
                    state.isPaused = false;
                    setStatus(`Playing: ${displayName}`);
                    if (station.bitrate) setQualityBadge(station.bitrate);
                    renderStations();
                    updateTransportButtonsUI();
                    return;
                } catch (e) {}
            }

            // Falls während einer laufenden Aufnahme der Sender gewechselt wird, vorherige Aufnahme speichern
            if (state.isRecording && (state.playingTabId !== activeTab.id || state.playingStationIndex !== state.selectedStationIndex)) {
                stopRecording(true);
            }

            setStatus(`Connecting to ${displayName}...`);
            const streamUrl = await resolveStreamUrl(station.url);

            // Streamqualität (z.B. 128kb) für diesen Sender ermitteln und im Feld anzeigen
            detectStreamBitrate(station, streamUrl);

            try {
                audio.pause();
                audio.src = streamUrl;
                audio.volume = state.volume;
                audio.muted = state.isMuted;
                state.playingTabId = activeTab.id;
                state.playingStationIndex = state.selectedStationIndex;
                state.isPlaying = true;
                state.isPaused = false;
                renderStations();
                updateTransportButtonsUI();

                await audio.play();
                setStatus(`Playing: ${displayName}`);
                renderStations();
                updateTransportButtonsUI();
            } catch (err) {
                console.error('Fehler beim Abspielen des Radiosenders:', err);
                state.isPlaying = false;
                state.isPaused = false;
                setQualityBadge('---');
                setStatus(`Error loading: ${displayName}`);
                renderStations();
                updateTransportButtonsUI();
            }
        };

        const pausePlayback = () => {
            if (state.isPlaying && !state.isPaused) {
                audio.pause();
                state.isPaused = true;
                setStatus('Paused');
                renderStations();
                updateTransportButtonsUI();
            }
        };

        const stopPlayback = () => {
            if (state.isRecording) {
                stopRecording(true);
            }
            if (bitrateProbeAbortController) {
                try { bitrateProbeAbortController.abort(); } catch (e) {}
                bitrateProbeAbortController = null;
            }
            audio.pause();
            audio.removeAttribute('src');
            audio.load();
            state.isPlaying = false;
            state.isPaused = false;
            state.playingStationIndex = -1;
            setQualityBadge('---');
            setStatus('Stopped');
            renderStations();
            updateTransportButtonsUI();
        };

        const stepStation = (direction) => {
            const activeTab = getActiveTab();
            if (!activeTab || !activeTab.stations || activeTab.stations.length === 0) {
                setStatus('No stations in the current tab.');
                return;
            }
            const count = activeTab.stations.length;
            state.selectedStationIndex = (state.selectedStationIndex + direction + count) % count;
            playSelectedStation();
        };

        // Event-Listener: + Neuen Radio-Tab hinzufügen
        addTabBtn.addEventListener('click', () => {
            const nextNum = state.tabs.length + 1;
            const newTabObj = {
                id: `radio-tab-${Date.now()}`,
                name: `Tab ${nextNum}`,
                stations: []
            };
            state.tabs.push(newTabObj);
            state.activeTabId = newTabObj.id;
            state.selectedStationIndex = 0;
            renderTabs();
            renderStations();
            markAsDirty();
            saveState();
        });

        // Event-Listener: Steuerleiste (□ || < ▷ > ☉ und - +)
        controlsBar.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-radio-action]');
            if (!btn) return;
            const action = btn.dataset.radioAction;

            switch (action) {
                case 'stop':
                    stopPlayback();
                    break;
                case 'pause':
                    pausePlayback();
                    break;
                case 'prev':
                    stepStation(-1);
                    break;
                case 'play':
                    playSelectedStation();
                    break;
                case 'next':
                    stepStation(1);
                    break;
                case 'record':
                    startRecording();
                    break;
                case 'vol-down':
                    setVolume(state.volume - 0.05, true);
                    break;
                case 'vol-up':
                    setVolume(state.volume + 0.05, true);
                    break;
            }
        });

        // Klick auf das Lautsprecher-Boxsymbol schaltet Stumm/Aktiv um
        speakerBox.addEventListener('click', () => {
            state.isMuted = !state.isMuted;
            audio.muted = state.isMuted;
            updateVolumeUI(true);
        });

        // Mausrad über dem Lautstärke-Bereich ändert die Lautstärke (wie in der Skizze gewünscht)
        volumeControls.addEventListener('wheel', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const delta = e.deltaY < 0 ? 0.05 : -0.05;
            setVolume(state.volume + delta, true);
        }, { passive: false });

        // Zahnrad-Button unten rechts öffnet das Verwaltungs-Menü für den aktuellen Radio-Tab
        settingsBtn.addEventListener('click', () => {
            openRadioStationManager(widget);
        });

        // Audio-Events synchronisieren
        audio.addEventListener('playing', () => {
            state.isPlaying = true;
            state.isPaused = false;
            renderStations();
            updateTransportButtonsUI();
        });

        audio.addEventListener('error', () => {
            if (state.isPlaying) {
                state.isPlaying = false;
                state.isPaused = false;
                setStatus('Stream unavailable or format not supported.');
                renderStations();
                updateTransportButtonsUI();
            }
        });

        // Aufräumfunktion, falls das Widget gelöscht wird
        state.cleanup = () => {
            stopPlayback();
        };

        state.renderTabs = renderTabs;
        state.renderStations = renderStations;

        // Initiale Darstellung
        renderTabs();
        renderStations();
        updateTransportButtonsUI();
    }

    // --- NEU: ZAHNRADMENÜ / MODAL ZUM HINZUFÜGEN VON RADIO-URLs ZUM JEWEILIGEN TAB ---
    function openRadioStationManager(widget) {
        if (!widget || !widget.radioState) return;
        const state = widget.radioState;
        const activeTab = state.tabs.find(t => t.id === state.activeTabId) || state.tabs[0];
        if (!activeTab) return;

        const overlay = document.createElement('div');
        overlay.className = 'rss-manager-overlay';

        const modal = document.createElement('div');
        modal.className = 'rss-manager-modal';
        modal.innerHTML = `
            <div class="manager-header-row">
                <h3>📻 Manage Stations – "${activeTab.name}"</h3>
                <button type="button" class="manager-sort-az-btn" title="Sort radio stations alphabetically (A–Z / Z–A)">A–Z ⇅</button>
            </div>
            <ul class="rss-manager-list"></ul>
            <div class="radio-manager-input-group">
                <div class="radio-manager-input-row">
                    <input type="text" class="radio-manager-name-input" placeholder="Station name (optional, e.g. NPR News)">
                </div>
                <div class="radio-manager-input-row">
                    <input type="url" class="radio-manager-url-input" placeholder="Stream URL (e.g. https://...)">
                    <button type="button" class="radio-manager-add-btn">Add</button>
                    <button type="button" class="radio-manager-cancel-edit-btn" style="display: none;">Cancel</button>
                </div>
            </div>
            <div class="radio-manager-tab-actions">
                ${state.tabs.length > 1 ? '<button type="button" class="radio-delete-tab-btn" title="Delete this radio tab">Delete This Tab</button>' : '<span></span>'}
                <button type="button" class="rss-manager-close-btn" style="margin-top: 0;">Done</button>
            </div>
        `;

        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        const listElement = modal.querySelector('.rss-manager-list');
        const sortAzBtn = modal.querySelector('.manager-sort-az-btn');
        const nameInput = modal.querySelector('.radio-manager-name-input');
        const urlInput = modal.querySelector('.radio-manager-url-input');
        const addBtn = modal.querySelector('.radio-manager-add-btn');
        const cancelEditBtn = modal.querySelector('.radio-manager-cancel-edit-btn');
        const closeBtn = modal.querySelector('.rss-manager-close-btn');
        const deleteTabBtn = modal.querySelector('.radio-delete-tab-btn');

        let editingIndex = null;
        let dragSrcIndex = null;
        let sortAscending = true;

        const moveStation = (fromIdx, toIdx) => {
            if (!activeTab.stations || fromIdx === toIdx) return;
            if (fromIdx < 0 || fromIdx >= activeTab.stations.length || toIdx < 0 || toIdx >= activeTab.stations.length) return;
            const selectedObj = (state.selectedStationIndex >= 0 && activeTab.stations[state.selectedStationIndex]) ? activeTab.stations[state.selectedStationIndex] : null;
            const playingObj = (state.playingTabId === activeTab.id && state.playingStationIndex >= 0 && activeTab.stations[state.playingStationIndex]) ? activeTab.stations[state.playingStationIndex] : null;
            const editingObj = (editingIndex !== null && activeTab.stations[editingIndex]) ? activeTab.stations[editingIndex] : null;

            const [moved] = activeTab.stations.splice(fromIdx, 1);
            activeTab.stations.splice(toIdx, 0, moved);

            if (selectedObj) state.selectedStationIndex = activeTab.stations.indexOf(selectedObj);
            if (playingObj) state.playingStationIndex = activeTab.stations.indexOf(playingObj);
            if (editingObj) editingIndex = activeTab.stations.indexOf(editingObj);

            renderList();
            if (typeof state.renderStations === 'function') state.renderStations();
            markAsDirty();
            saveState();
        };

        if (sortAzBtn) {
            sortAzBtn.addEventListener('click', () => {
                if (!activeTab.stations || activeTab.stations.length < 2) return;
                const selectedObj = (state.selectedStationIndex >= 0 && activeTab.stations[state.selectedStationIndex]) ? activeTab.stations[state.selectedStationIndex] : null;
                const playingObj = (state.playingTabId === activeTab.id && state.playingStationIndex >= 0 && activeTab.stations[state.playingStationIndex]) ? activeTab.stations[state.playingStationIndex] : null;
                const editingObj = (editingIndex !== null && activeTab.stations[editingIndex]) ? activeTab.stations[editingIndex] : null;

                activeTab.stations.sort((a, b) => {
                    const nameA = (a.name || a.url || '').trim();
                    const nameB = (b.name || b.url || '').trim();
                    return sortAscending
                        ? nameA.localeCompare(nameB, 'en', { sensitivity: 'base' })
                        : nameB.localeCompare(nameA, 'en', { sensitivity: 'base' });
                });
                sortAscending = !sortAscending;

                if (selectedObj) state.selectedStationIndex = activeTab.stations.indexOf(selectedObj);
                if (playingObj) state.playingStationIndex = activeTab.stations.indexOf(playingObj);
                if (editingObj) editingIndex = activeTab.stations.indexOf(editingObj);

                renderList();
                if (typeof state.renderStations === 'function') state.renderStations();
                markAsDirty();
                saveState();
            });
        }

        const exitEditMode = () => {
            editingIndex = null;
            nameInput.value = '';
            urlInput.value = '';
            addBtn.textContent = 'Add';
            if (cancelEditBtn) cancelEditBtn.style.display = 'none';
            renderList();
        };

        const renderList = () => {
            listElement.innerHTML = '';
            if (!activeTab.stations || activeTab.stations.length === 0) {
                listElement.innerHTML = '<li class="rss-manager-empty">No radio URLs in this tab yet.</li>';
                return;
            }

            activeTab.stations.forEach((station, idx) => {
                const li = document.createElement('li');
                if (editingIndex === idx) {
                    li.classList.add('radio-manager-item-editing');
                }
                const displayTitle = (station.name && station.name.trim()) ? station.name.trim() : `Radio Station ${idx + 1}`;
                li.innerHTML = `
                    <div class="radio-manager-station-info">
                        <span class="radio-manager-station-name">${escapeHtmlForFinder(displayTitle)}</span>
                        <span class="radio-manager-station-url" title="${escapeHtmlForFinder(station.url)}">${escapeHtmlForFinder(station.url)}</span>
                    </div>
                    <div class="radio-manager-item-actions">
                        <button type="button" class="manager-move-btn" data-move="up" data-index="${idx}" title="Move up" ${idx === 0 ? 'disabled' : ''}>▲</button>
                        <button type="button" class="manager-move-btn" data-move="down" data-index="${idx}" title="Move down" ${idx === activeTab.stations.length - 1 ? 'disabled' : ''}>▼</button>
                        <button type="button" class="radio-manager-edit-btn" data-index="${idx}">Edit</button>
                        <button type="button" class="rss-manager-delete-btn" data-index="${idx}">Delete</button>
                    </div>
                `;
                listElement.appendChild(li);
            });
        };

        const saveOrAddStation = () => {
            const rawUrl = urlInput.value.trim();
            const rawName = nameInput.value.trim();
            if (!rawUrl) {
                urlInput.focus();
                return;
            }

            if (editingIndex !== null && activeTab.stations[editingIndex]) {
                activeTab.stations[editingIndex] = {
                    name: rawName,
                    url: rawUrl
                };
                exitEditMode();
            } else {
                activeTab.stations.push({
                    name: rawName,
                    url: rawUrl
                });
                nameInput.value = '';
                urlInput.value = '';
                renderList();
            }

            if (typeof state.renderStations === 'function') state.renderStations();
            markAsDirty();
            saveState();
            nameInput.focus();
        };

        addBtn.addEventListener('click', saveOrAddStation);
        if (cancelEditBtn) {
            cancelEditBtn.addEventListener('click', exitEditMode);
        }
        urlInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                saveOrAddStation();
            } else if (e.key === 'Escape' && editingIndex !== null) {
                e.preventDefault();
                exitEditMode();
            }
        });
        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                if (urlInput.value.trim()) {
                    saveOrAddStation();
                } else {
                    urlInput.focus();
                }
            } else if (e.key === 'Escape' && editingIndex !== null) {
                e.preventDefault();
                exitEditMode();
            }
        });

        listElement.addEventListener('click', (e) => {
            const moveBtn = e.target.closest('.manager-move-btn');
            if (moveBtn) {
                const idx = parseInt(moveBtn.dataset.index, 10);
                const dir = moveBtn.dataset.move;
                if (!isNaN(idx)) {
                    moveStation(idx, dir === 'up' ? idx - 1 : idx + 1);
                }
                return;
            }
            const editBtn = e.target.closest('.radio-manager-edit-btn');
            if (editBtn) {
                const idx = parseInt(editBtn.dataset.index, 10);
                if (!isNaN(idx) && activeTab.stations[idx]) {
                    editingIndex = idx;
                    nameInput.value = activeTab.stations[idx].name || '';
                    urlInput.value = activeTab.stations[idx].url || '';
                    addBtn.textContent = 'Save';
                    if (cancelEditBtn) cancelEditBtn.style.display = 'inline-block';
                    renderList();
                    nameInput.focus();
                    nameInput.select();
                }
                return;
            }

            const deleteBtn = e.target.closest('.rss-manager-delete-btn');
            if (deleteBtn) {
                const idx = parseInt(deleteBtn.dataset.index, 10);
                if (!isNaN(idx)) {
                    activeTab.stations.splice(idx, 1);
                    if (editingIndex === idx) {
                        exitEditMode();
                    } else if (editingIndex !== null && idx < editingIndex) {
                        editingIndex--;
                    }
                    renderList();
                    if (typeof state.renderStations === 'function') state.renderStations();
                    markAsDirty();
                    saveState();
                }
            }
        });

        if (deleteTabBtn) {
            deleteTabBtn.addEventListener('click', () => {
                if (state.tabs.length <= 1) return;
                if (confirm(`Are you sure you want to delete the radio tab "${activeTab.name}"?`)) {
                    state.tabs = state.tabs.filter(t => t.id !== activeTab.id);
                    state.activeTabId = state.tabs[0].id;
                    state.selectedStationIndex = 0;
                    if (typeof state.renderTabs === 'function') state.renderTabs();
                    if (typeof state.renderStations === 'function') state.renderStations();
                    markAsDirty();
                    saveState();
                    document.body.removeChild(overlay);
                }
            });
        }

        const closeModal = () => {
            if (typeof state.renderTabs === 'function') state.renderTabs();
            if (typeof state.renderStations === 'function') state.renderStations();
            markAsDirty();
            saveState();
            if (overlay.parentNode) {
                document.body.removeChild(overlay);
            }
        };

        closeBtn.addEventListener('click', closeModal);
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeModal();
        });

        renderList();
        urlInput.focus();
    }

    // --- KORREKTUR: WIKIPEDIA-WIDGET FUNKTIONALITÄT ---
    function setupWikipediaWidget(widget) {
        const titleElement = widget.querySelector('.wiki-title');
        const summaryElement = widget.querySelector('.wiki-summary');
        const imageContainer = widget.querySelector('.wiki-image-container');
        const readMoreBtn = widget.querySelector('.wiki-read-more-btn');
        const reloadBtn = widget.querySelector('.wiki-reload-btn');

        const loadArticle = async () => {
            // 1. Setzt den Ladezustand in der UI
            titleElement.textContent = 'Loading article...';
            summaryElement.innerHTML = '';
            imageContainer.style.display = 'none';
            imageContainer.innerHTML = '';
            readMoreBtn.href = '#';

            // 2. Ruft die Daten von der API ab
            const article = await fetchRandomWikipediaArticle();

            // 3. Befüllt die UI mit den neuen Daten
            titleElement.textContent = article.title;
            summaryElement.innerHTML = article.summary; // .innerHTML, da die API HTML zurückgeben kann
            readMoreBtn.href = article.link;

            if (article.imageUrl) {
                const img = document.createElement('img');
                img.src = article.imageUrl;
                img.alt = `Preview image for ${article.title}`;
                imageContainer.appendChild(img);
                imageContainer.style.display = 'block';
            }
        };

        reloadBtn.addEventListener('click', loadArticle);
        loadArticle(); // Lädt den ersten Artikel, wenn das Widget erstellt wird
    }

    // --- NEU: API-LOGIK FÜR WIKIPEDIA-WIDGET ---
    async function fetchRandomWikipediaArticle() {
        const apiUrl = 'https://en.wikipedia.org/api/rest_v1/page/random/summary';
        try {
            const response = await fetch(apiUrl, {
                headers: {
                    // Einige APIs benötigen einen User-Agent. Es ist eine gute Praxis, einen zu setzen.
                    'Api-User-Agent': `ClavisExplorer/1.0 (${window.location.href}; User)`
                }
            });
            if (!response.ok) {
                throw new Error(`Network response was not ok. Status: ${response.status}`);
            }
            const data = await response.json();

            // Gibt ein sauberes Objekt mit den benötigten Daten zurück
            return {
                title: data.title,
                summary: data.extract_html || data.extract, // Bevorzuge HTML, wenn verfügbar
                link: data.content_urls.desktop.page,
                imageUrl: data.thumbnail ? data.thumbnail.source : null
            };
        } catch (error) {
            console.error("Fehler beim Abrufen des Wikipedia-Artikels:", error);
            // Gibt ein Fehlerobjekt zurück, das die UI verarbeiten kann
            return {
                title: 'Loading Error',
                summary: 'The article could not be loaded. Please check your internet connection and try again.',
                link: '#',
                imageUrl: null
            };
        }
    }

    // --- NEU: TODO-WIDGET FUNKTIONALITÄT ---
    function setupTodoWidget(widget) {
        const input = widget.querySelector('.todo-new-task-input');
        const addButton = widget.querySelector('.todo-add-btn');
        const todoList = widget.querySelector('.todo-list');

        const addTask = () => {
            const taskText = input.value.trim();
            if (taskText) {
                unlockAlarmAudioPool('Alarmton2.mp3');
                addTodoItem(todoList, { text: taskText });
                input.value = '';
                input.focus();
                markAsDirty();
                saveState();
            }
        };

        addButton.addEventListener('click', addTask);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                addTask();
            }
        });

        // Event Delegation für Klicks auf Status und Löschen
        todoList.addEventListener('click', (e) => {
            const item = e.target.closest('.todo-item');
            if (!item) return;

            // Status ändern (erledigt/offen)
            if (e.target.classList.contains('todo-status-indicator')) {
                item.classList.toggle('completed');
                markAsDirty();
                saveState();
            }

            // Aufgabe löschen
            if (e.target.classList.contains('todo-delete-btn')) {
                item.remove();
                markAsDirty();
                saveState();
            }
        });

        // Speichern, wenn Datum oder Zeit geändert wird
        todoList.addEventListener('change', (e) => {
            if (e.target.type === 'date' || e.target.type === 'time') {
                // KORREKTUR: Setze den Alarmstatus zurück, damit er erneut auslösen kann.
                const item = e.target.closest('.todo-item');
                if (item) {
                    // Entfernt das 'data-alarm-triggered'-Attribut, falls es existiert.
                    delete item.dataset.alarmTriggered;
                }

                // Frage nach Erlaubnis, falls noch nicht geschehen (iOS-sicher).
                unlockAlarmAudioPool('Alarmton2.mp3');
                requestDesktopNotificationPermissionIfNeeded();
                markAsDirty();
                saveState();
            }
        });
    }

    function addTodoItem(listElement, todoData) {
        const { text, date = '', time = '', completed = false, alarmTriggered = false } = todoData;
        const item = document.createElement('li');
        item.className = `todo-item ${completed ? 'completed' : ''}`;
        // NEU: Füge das Data-Attribut hinzu, wenn der Alarm bereits ausgelöst wurde (beim Laden)
        if (alarmTriggered) {
            item.dataset.alarmTriggered = 'true';
        }
        item.innerHTML = `
            <span class="todo-status-indicator" title="Toggle status"></span>
            <div class="todo-details">
                <span class="todo-text">${text}</span>
                <div class="todo-datetime">
                    <input type="date" value="${date}" title="Select date">
                    <input type="time" value="${time}" title="Select time">
                </div>
            </div>
            <button class="todo-delete-btn" title="Delete task">X</button>
        `;
        listElement.appendChild(item);
    }

    // --- NEU: KALENDER-WIDGET FUNKTIONALITÄT (M: Monat | D: Tag 00-23 Uhr | Glocke: Alle Termine | +: Termin anlegen) ---
    function getIsoWeekNumber(dateObj) {
        const d = new Date(Date.UTC(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate()));
        const dayNum = d.getUTCDay() || 7;
        d.setUTCDate(d.getUTCDate() + 4 - dayNum);
        const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
        return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    }

    function toIsoDateStr(dateObj) {
        const y = dateObj.getFullYear();
        const m = String(dateObj.getMonth() + 1).padStart(2, '0');
        const d = String(dateObj.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }

    function parseIsoDateStr(isoStr) {
        if (!isoStr || typeof isoStr !== 'string') return new Date();
        const parts = isoStr.split('-').map(n => parseInt(n, 10));
        if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
            return new Date(parts[0], parts[1] - 1, parts[2]);
        }
        return new Date();
    }

    function formatGermanDateShort(isoStr) {
        if (!isoStr || !isoStr.includes('-')) return isoStr || '';
        const [y, m, d] = isoStr.split('-');
        return `${m}/${d}/${y}`;
    }

    function formatGermanDayHeader(isoStr) {
        const d = parseIsoDateStr(isoStr);
        const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        return `${weekdays[d.getDay()]}, ${formatGermanDateShort(isoStr)}`;
    }

    function setupCalendarWidget(widget, options = {}) {
        const btnMonth = widget.querySelector('.cal-btn-month');
        const btnDay = widget.querySelector('.cal-btn-day');
        const btnBell = widget.querySelector('.cal-btn-bell');
        const btnAdd = widget.querySelector('.cal-btn-add');
        const bellCountEl = widget.querySelector('.cal-bell-count');

        const panelMonth = widget.querySelector('.cal-panel-month');
        const panelDay = widget.querySelector('.cal-panel-day');
        const panelList = widget.querySelector('.cal-panel-list');
        const panelAdd = widget.querySelector('.cal-panel-add');

        const monthTitleEl = widget.querySelector('.cal-month-title');
        const monthPrevBtn = widget.querySelector('.cal-month-prev');
        const monthTodayBtn = widget.querySelector('.cal-month-today');
        const monthNextBtn = widget.querySelector('.cal-month-next');
        const monthGridEl = widget.querySelector('.cal-month-grid');

        const dayPrevBtn = widget.querySelector('.cal-day-prev');
        const dayNextBtn = widget.querySelector('.cal-day-next');
        const dayTitleEl = widget.querySelector('.cal-day-title');
        const dayQuickAddBtn = widget.querySelector('.cal-day-quick-add');
        const dayScrollEl = widget.querySelector('.cal-day-scroll');
        const dayHoursListEl = widget.querySelector('.cal-day-hours-list');

        const listAddBtn = widget.querySelector('.cal-list-add-btn');
        const allAppointmentsListEl = widget.querySelector('.cal-appointments-list');

        const addTitleInput = widget.querySelector('.cal-add-title-input');
        const addDateInput = widget.querySelector('.cal-add-date-input');
        const addTimeInput = widget.querySelector('.cal-add-time-input');
        const addSubmitBtn = widget.querySelector('.cal-add-submit-btn');
        const dayAppointmentsListEl = widget.querySelector('.cal-day-appointments-list');

        const todayNow = new Date();
        const todayIso = toIsoDateStr(todayNow);
        const saved = options.calendarData || {};

        const loadedAppointments = Array.isArray(saved.appointments)
            ? saved.appointments
                .filter(a => a && a.title && a.date)
                .map(a => ({
                    id: a.id || `cal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                    title: String(a.title).trim(),
                    date: String(a.date).trim(),
                    time: (a.time && /^\d{2}:\d{2}$/.test(String(a.time).trim())) ? String(a.time).trim() : '09:00',
                    completed: !!a.completed,
                    alarmTriggered: !!a.alarmTriggered
                }))
            : [];

        // Beim Laden immer auf den aktuellen Tag und Monat setzen, damit die blaue Hervorhebung
        // nicht auf einem veralteten Tag aus der vorherigen Sitzung hängen bleibt.
        const state = {
            view: ['month', 'day', 'list', 'add'].includes(saved.view) ? saved.view : 'month',
            viewYear: todayNow.getFullYear(),
            viewMonth: todayNow.getMonth(),
            selectedDate: todayIso,
            lastTodayIso: todayIso,
            appointments: loadedAppointments
        };
        widget.calendarState = state;

        const MONTH_NAMES_DE = [
            'January', 'February', 'March', 'April', 'May', 'June',
            'July', 'August', 'September', 'October', 'November', 'December'
        ];

        function sortAppointmentsChronologically(list) {
            return [...list].sort((a, b) => {
                const dtA = `${a.date}T${a.time || '00:00'}`;
                const dtB = `${b.date}T${b.time || '00:00'}`;
                return dtA.localeCompare(dtB);
            });
        }

        function updateBellCounter() {
            if (!bellCountEl) return;
            bellCountEl.textContent = String(state.appointments.length);
        }

        function setView(newView, optionsView = {}) {
            state.view = ['month', 'day', 'list', 'add'].includes(newView) ? newView : 'month';
            if (btnMonth) btnMonth.classList.toggle('active', state.view === 'month');
            if (btnDay) btnDay.classList.toggle('active', state.view === 'day');
            if (btnBell) btnBell.classList.toggle('active', state.view === 'list');
            if (btnAdd) btnAdd.classList.toggle('active', state.view === 'add');

            if (panelMonth) panelMonth.style.display = state.view === 'month' ? 'flex' : 'none';
            if (panelDay) panelDay.style.display = state.view === 'day' ? 'flex' : 'none';
            if (panelList) panelList.style.display = state.view === 'list' ? 'flex' : 'none';
            if (panelAdd) panelAdd.style.display = state.view === 'add' ? 'flex' : 'none';

            if (state.view === 'month') {
                renderMonthView();
            } else if (state.view === 'day') {
                renderDayView(optionsView.scrollToHour !== undefined ? optionsView.scrollToHour : 6);
            } else if (state.view === 'list') {
                renderAllAppointmentsList();
            } else if (state.view === 'add') {
                if (addDateInput) addDateInput.value = state.selectedDate;
                if (optionsView.prefillTime && addTimeInput) {
                    addTimeInput.value = optionsView.prefillTime;
                } else if (addTimeInput && !addTimeInput.value) {
                    addTimeInput.value = '09:00';
                }
                renderDayAppointmentsInAddPanel();
                if (optionsView.focusTitle && addTitleInput) {
                    setTimeout(() => addTitleInput.focus(), 20);
                }
            }
        }

        function renderMonthView() {
            if (!monthGridEl || !monthTitleEl) return;
            monthTitleEl.textContent = `${MONTH_NAMES_DE[state.viewMonth]} ${state.viewYear}`;
            monthGridEl.innerHTML = '';

            const firstOfMonth = new Date(state.viewYear, state.viewMonth, 1);
            const daysInMonth = new Date(state.viewYear, state.viewMonth + 1, 0).getDate();
            // Sunday = 0 ... Saturday = 6 (US calendar layout matching Su-Sa headers)
            const startWeekday = firstOfMonth.getDay();

            const currentTodayIso = toIsoDateStr(new Date());
            const apptCountByDate = new Map();
            state.appointments.forEach(a => {
                apptCountByDate.set(a.date, (apptCountByDate.get(a.date) || 0) + 1);
            });

            const totalCells = Math.ceil((startWeekday + daysInMonth) / 7) * 7;
            const weeksCount = totalCells / 7;

            for (let w = 0; w < weeksCount; w++) {
                const rowEl = document.createElement('div');
                rowEl.className = 'cal-week-row';

                // Bestimme das Datum für die KW-Berechnung dieser Zeile (Donnerstag oder erster gültiger Tag der Woche)
                const firstDayOffset = w * 7 - startWeekday + 1;
                const kwRefDate = new Date(state.viewYear, state.viewMonth, firstDayOffset + 4);
                const kwNum = getIsoWeekNumber(kwRefDate);

                const kwCell = document.createElement('span');
                kwCell.className = 'cal-kw-cell';
                kwCell.textContent = String(kwNum);
                rowEl.appendChild(kwCell);

                for (let dow = 0; dow < 7; dow++) {
                    const cellIndex = w * 7 + dow;
                    const dayNum = cellIndex - startWeekday + 1;
                    const isWeekend = dow === 0 || dow === 6;
                    const isSunday = dow === 0;

                    if (dayNum < 1 || dayNum > daysInMonth) {
                        const emptyCell = document.createElement('span');
                        emptyCell.className = `cal-day-cell cal-day-empty ${isWeekend ? 'cal-day-wknd' : ''}`;
                        rowEl.appendChild(emptyCell);
                    } else {
                        const cellIso = `${state.viewYear}-${String(state.viewMonth + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
                        const dayBtn = document.createElement('button');
                        dayBtn.type = 'button';
                        const isToday = cellIso === currentTodayIso;
                        const isSelected = cellIso === state.selectedDate;
                        const apptCount = apptCountByDate.get(cellIso) || 0;

                        dayBtn.className = [
                            'cal-day-cell',
                            isWeekend ? 'cal-day-wknd' : '',
                            isSunday ? 'cal-day-sunday' : '',
                            isToday ? 'cal-day-today' : '',
                            isSelected ? 'cal-day-selected' : '',
                            apptCount > 0 ? 'cal-day-has-events' : ''
                        ].filter(Boolean).join(' ');

                        dayBtn.title = apptCount > 0
                            ? `${formatGermanDateShort(cellIso)} (${apptCount} ${apptCount === 1 ? 'event' : 'events'} – Double-click for day view)`
                            : `${formatGermanDateShort(cellIso)} (Click = select, Double-click = day view)`;

                        dayBtn.innerHTML = `
                            <span class="cal-day-num">${dayNum}</span>
                            ${apptCount > 0 ? `<span class="cal-day-dot" title="${apptCount} ${apptCount === 1 ? 'event' : 'events'}"></span>` : ''}
                        `;

                        dayBtn.addEventListener('click', () => {
                            state.selectedDate = cellIso;
                            if (addDateInput) addDateInput.value = cellIso;
                            renderMonthView();
                            markAsDirty();
                            saveState();
                        });

                        dayBtn.addEventListener('dblclick', (e) => {
                            e.stopPropagation();
                            state.selectedDate = cellIso;
                            setView('day', { scrollToHour: 6 });
                            markAsDirty();
                            saveState();
                        });

                        rowEl.appendChild(dayBtn);
                    }
                }
                monthGridEl.appendChild(rowEl);
            }
        }

        function renderDayView(scrollToHour = null) {
            if (!dayHoursListEl || !dayTitleEl) return;
            dayTitleEl.textContent = formatGermanDayHeader(state.selectedDate);
            dayHoursListEl.innerHTML = '';

            const dayEvents = sortAppointmentsChronologically(
                state.appointments.filter(a => a.date === state.selectedDate)
            );

            const HOUR_ROW_HEIGHT = 44;
            for (let h = 0; h < 24; h++) {
                const hourStr = `${String(h).padStart(2, '0')}:00`;
                const row = document.createElement('div');
                row.className = 'cal-hour-row';
                row.dataset.hour = String(h);

                const timeLabel = document.createElement('div');
                timeLabel.className = 'cal-hour-label';
                timeLabel.textContent = hourStr;
                timeLabel.title = `Click to add an event at ${hourStr}`;
                timeLabel.addEventListener('click', () => {
                    setView('add', { prefillTime: hourStr, focusTitle: true });
                });

                const slotArea = document.createElement('div');
                slotArea.className = 'cal-hour-slot';
                slotArea.addEventListener('click', (e) => {
                    if (e.target === slotArea) {
                        setView('add', { prefillTime: hourStr, focusTitle: true });
                    }
                });

                const matchingEvents = dayEvents.filter(ev => {
                    const evHour = parseInt((ev.time || '00:00').split(':')[0], 10);
                    return evHour === h;
                });

                matchingEvents.forEach(ev => {
                    const mins = parseInt((ev.time || '00:00').split(':')[1] || '0', 10) || 0;
                    // Versatz passend zur genauen Minute innerhalb des Stundenabschnitts
                    const offsetTopPx = Math.min(26, Math.round((mins / 60) * 26));
                    const chip = document.createElement('div');
                    chip.className = `cal-day-event-chip ${ev.completed ? 'completed' : ''}`;
                    if (offsetTopPx > 0) {
                        chip.style.marginTop = `${offsetTopPx}px`;
                    }
                    chip.innerHTML = `
                        <span class="cal-event-status-dot" title="Toggle status (open/completed)"></span>
                        <span class="cal-event-time-badge">${escapeHtmlForFinder(ev.time)}</span>
                        <span class="cal-event-title" title="Double-click to rename">${escapeHtmlForFinder(ev.title)}</span>
                        <button type="button" class="cal-event-del-btn" title="Delete event">✕</button>
                    `;

                    const statusDot = chip.querySelector('.cal-event-status-dot');
                    if (statusDot) {
                        statusDot.addEventListener('click', (e) => {
                            e.stopPropagation();
                            ev.completed = !ev.completed;
                            renderDayView(null);
                            updateBellCounter();
                            markAsDirty();
                            saveState();
                        });
                    }

                    const titleSpan = chip.querySelector('.cal-event-title');
                    if (titleSpan) {
                        titleSpan.addEventListener('dblclick', (e) => {
                            e.stopPropagation();
                            const updated = prompt('Edit event:', ev.title);
                            if (updated !== null && updated.trim()) {
                                ev.title = updated.trim();
                                renderDayView(null);
                                markAsDirty();
                                saveState();
                            }
                        });
                    }

                    const delBtn = chip.querySelector('.cal-event-del-btn');
                    if (delBtn) {
                        delBtn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            state.appointments = state.appointments.filter(item => item.id !== ev.id);
                            updateBellCounter();
                            renderDayView(null);
                            markAsDirty();
                            saveState();
                        });
                    }

                    slotArea.appendChild(chip);
                });

                row.appendChild(timeLabel);
                row.appendChild(slotArea);
                dayHoursListEl.appendChild(row);
            }

            if (scrollToHour !== null && dayScrollEl) {
                requestAnimationFrame(() => {
                    dayScrollEl.scrollTop = scrollToHour * HOUR_ROW_HEIGHT;
                });
            }
        }

        function createAppointmentListItemElement(ev, showDateBadge = true) {
            const li = document.createElement('li');
            li.className = `cal-appt-item ${ev.completed ? 'completed' : ''}`;
            li.innerHTML = `
                <span class="cal-appt-status" title="Toggle status (open / completed)"></span>
                <div class="cal-appt-body">
                    <span class="cal-appt-title" title="Click for day view / Double-click to rename">${escapeHtmlForFinder(ev.title)}</span>
                    <div class="cal-appt-datetime">
                        <input type="date" class="cal-appt-date-input" value="${escapeHtmlForFinder(ev.date)}" title="Change date">
                        <input type="time" class="cal-appt-time-input" value="${escapeHtmlForFinder(ev.time)}" title="Change time">
                    </div>
                </div>
                <button type="button" class="cal-appt-delete-btn" title="Delete event">X</button>
            `;

            const statusBtn = li.querySelector('.cal-appt-status');
            if (statusBtn) {
                statusBtn.addEventListener('click', () => {
                    ev.completed = !ev.completed;
                    li.classList.toggle('completed', ev.completed);
                    markAsDirty();
                    saveState();
                });
            }

            const titleEl = li.querySelector('.cal-appt-title');
            if (titleEl) {
                titleEl.addEventListener('click', () => {
                    state.selectedDate = ev.date;
                    const dObj = parseIsoDateStr(ev.date);
                    state.viewYear = dObj.getFullYear();
                    state.viewMonth = dObj.getMonth();
                    const evHour = parseInt((ev.time || '06:00').split(':')[0], 10);
                    setView('day', { scrollToHour: isNaN(evHour) ? 6 : Math.max(0, evHour - 1) });
                });
                titleEl.addEventListener('dblclick', (e) => {
                    e.stopPropagation();
                    const updated = prompt('Rename event:', ev.title);
                    if (updated !== null && updated.trim()) {
                        ev.title = updated.trim();
                        titleEl.textContent = ev.title;
                        markAsDirty();
                        saveState();
                    }
                });
            }

            const dateInp = li.querySelector('.cal-appt-date-input');
            const timeInp = li.querySelector('.cal-appt-time-input');
            const onDateTimeChange = () => {
                if (dateInp && dateInp.value) ev.date = dateInp.value;
                if (timeInp && timeInp.value) ev.time = timeInp.value;
                ev.alarmTriggered = false;
                unlockAlarmAudioPool('Alarmton2.mp3');
                requestDesktopNotificationPermissionIfNeeded();
                if (state.view === 'list') renderAllAppointmentsList();
                if (state.view === 'add') renderDayAppointmentsInAddPanel();
                markAsDirty();
                saveState();
            };
            if (dateInp) dateInp.addEventListener('change', onDateTimeChange);
            if (timeInp) timeInp.addEventListener('change', onDateTimeChange);

            const delBtn = li.querySelector('.cal-appt-delete-btn');
            if (delBtn) {
                delBtn.addEventListener('click', () => {
                    state.appointments = state.appointments.filter(item => item.id !== ev.id);
                    updateBellCounter();
                    if (state.view === 'list') renderAllAppointmentsList();
                    if (state.view === 'add') renderDayAppointmentsInAddPanel();
                    markAsDirty();
                    saveState();
                });
            }

            return li;
        }

        function renderAllAppointmentsList() {
            if (!allAppointmentsListEl) return;
            allAppointmentsListEl.innerHTML = '';
            const sorted = sortAppointmentsChronologically(state.appointments);
            if (sorted.length === 0) {
                allAppointmentsListEl.innerHTML = '<li class="cal-empty-msg">No events scheduled yet.<br><small>Click <b>+</b> above to create a new event.</small></li>';
                return;
            }
            sorted.forEach(ev => {
                allAppointmentsListEl.appendChild(createAppointmentListItemElement(ev, true));
            });
        }

        function renderDayAppointmentsInAddPanel() {
            if (!dayAppointmentsListEl) return;
            dayAppointmentsListEl.innerHTML = '';
            const targetDate = (addDateInput && addDateInput.value) ? addDateInput.value : state.selectedDate;
            const daySorted = sortAppointmentsChronologically(
                state.appointments.filter(a => a.date === targetDate)
            );
            if (daySorted.length === 0) {
                dayAppointmentsListEl.innerHTML = `<li class="cal-empty-msg">No events on ${formatGermanDateShort(targetDate)} yet.</li>`;
                return;
            }
            daySorted.forEach(ev => {
                dayAppointmentsListEl.appendChild(createAppointmentListItemElement(ev, false));
            });
        }

        function addNewAppointmentFromForm() {
            if (!addTitleInput) return;
            const titleVal = addTitleInput.value.trim();
            if (!titleVal) {
                addTitleInput.focus();
                return;
            }
            const dateVal = (addDateInput && addDateInput.value) ? addDateInput.value : state.selectedDate;
            const timeVal = (addTimeInput && addTimeInput.value) ? addTimeInput.value : '09:00';

            const newAppt = {
                id: `cal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                title: titleVal,
                date: dateVal,
                time: timeVal,
                completed: false,
                alarmTriggered: false
            };

            state.appointments.push(newAppt);
            state.selectedDate = dateVal;
            const dObj = parseIsoDateStr(dateVal);
            state.viewYear = dObj.getFullYear();
            state.viewMonth = dObj.getMonth();

            addTitleInput.value = '';
            addTitleInput.focus();

            unlockAlarmAudioPool('Alarmton2.mp3');
            requestDesktopNotificationPermissionIfNeeded();
            updateBellCounter();
            renderDayAppointmentsInAddPanel();
            markAsDirty();
            saveState();
        }

        // Event-Listener für die 4 oberen Modus-Buttons [M] [D] [Glocke] [+]
        if (btnMonth) btnMonth.addEventListener('click', () => { setView('month'); markAsDirty(); saveState(); });
        if (btnDay) btnDay.addEventListener('click', () => { setView('day', { scrollToHour: 6 }); markAsDirty(); saveState(); });
        if (btnBell) btnBell.addEventListener('click', () => { setView('list'); markAsDirty(); saveState(); });
        if (btnAdd) btnAdd.addEventListener('click', () => { setView('add', { focusTitle: true }); markAsDirty(); saveState(); });

        // Monatsnavigation
        if (monthPrevBtn) {
            monthPrevBtn.addEventListener('click', () => {
                state.viewMonth--;
                if (state.viewMonth < 0) {
                    state.viewMonth = 11;
                    state.viewYear--;
                }
                renderMonthView();
                markAsDirty();
                saveState();
            });
        }
        if (monthNextBtn) {
            monthNextBtn.addEventListener('click', () => {
                state.viewMonth++;
                if (state.viewMonth > 11) {
                    state.viewMonth = 0;
                    state.viewYear++;
                }
                renderMonthView();
                markAsDirty();
                saveState();
            });
        }
        const jumpToToday = () => {
            const nowD = new Date();
            state.viewYear = nowD.getFullYear();
            state.viewMonth = nowD.getMonth();
            state.selectedDate = toIsoDateStr(nowD);
            if (state.view === 'month') renderMonthView();
            else if (state.view === 'day') renderDayView(6);
            else if (state.view === 'add') {
                if (addDateInput) addDateInput.value = state.selectedDate;
                renderDayAppointmentsInAddPanel();
            }
            markAsDirty();
            saveState();
        };
        if (monthTodayBtn) monthTodayBtn.addEventListener('click', jumpToToday);
        if (monthTitleEl) monthTitleEl.addEventListener('click', jumpToToday);

        // Tagesnavigation
        if (dayPrevBtn) {
            dayPrevBtn.addEventListener('click', () => {
                const d = parseIsoDateStr(state.selectedDate);
                d.setDate(d.getDate() - 1);
                state.selectedDate = toIsoDateStr(d);
                state.viewYear = d.getFullYear();
                state.viewMonth = d.getMonth();
                renderDayView(null);
                markAsDirty();
                saveState();
            });
        }
        if (dayNextBtn) {
            dayNextBtn.addEventListener('click', () => {
                const d = parseIsoDateStr(state.selectedDate);
                d.setDate(d.getDate() + 1);
                state.selectedDate = toIsoDateStr(d);
                state.viewYear = d.getFullYear();
                state.viewMonth = d.getMonth();
                renderDayView(null);
                markAsDirty();
                saveState();
            });
        }
        if (dayQuickAddBtn) {
            dayQuickAddBtn.addEventListener('click', () => {
                setView('add', { focusTitle: true });
            });
        }
        if (listAddBtn) {
            listAddBtn.addEventListener('click', () => {
                setView('add', { focusTitle: true });
            });
        }

        if (addSubmitBtn) {
            addSubmitBtn.addEventListener('click', addNewAppointmentFromForm);
        }
        if (addTitleInput) {
            addTitleInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    addNewAppointmentFromForm();
                }
            });
        }
        if (addDateInput) {
            addDateInput.addEventListener('change', () => {
                if (addDateInput.value) {
                    state.selectedDate = addDateInput.value;
                    const d = parseIsoDateStr(state.selectedDate);
                    state.viewYear = d.getFullYear();
                    state.viewMonth = d.getMonth();
                    renderDayAppointmentsInAddPanel();
                    markAsDirty();
                    saveState();
                }
            });
        }

        state.setView = setView;
        state.goToToday = () => {
            jumpToToday();
            setView('month');
        };
        state.refreshViews = () => {
            updateBellCounter();
            if (state.view === 'month') renderMonthView();
            else if (state.view === 'day') renderDayView(null);
            else if (state.view === 'list') renderAllAppointmentsList();
            else if (state.view === 'add') renderDayAppointmentsInAddPanel();
        };
        state.syncTodayIfNeeded = (nowDate = new Date()) => {
            const currentTodayIso = toIsoDateStr(nowDate);
            if (state.lastTodayIso === currentTodayIso) return;
            const prevTodayIso = state.lastTodayIso;
            state.lastTodayIso = currentTodayIso;
            if (state.selectedDate === prevTodayIso) {
                state.selectedDate = currentTodayIso;
                state.viewYear = nowDate.getFullYear();
                state.viewMonth = nowDate.getMonth();
                if (addDateInput && addDateInput.value === prevTodayIso) {
                    addDateInput.value = currentTodayIso;
                }
            }
            state.refreshViews();
        };
        state.clearAllAppointments = () => {
            if (state.appointments.length === 0) return;
            if (!confirm('Are you sure you want to delete all scheduled events from this calendar widget?')) return;
            state.appointments = [];
            state.refreshViews();
            markAsDirty();
            saveState();
        };
        state.getSerializableState = () => ({
            view: state.view,
            viewYear: state.viewYear,
            viewMonth: state.viewMonth,
            selectedDate: state.selectedDate,
            appointments: state.appointments.map(a => ({
                id: a.id,
                title: a.title,
                date: a.date,
                time: a.time,
                completed: !!a.completed,
                alarmTriggered: !!a.alarmTriggered
            }))
        });

        updateBellCounter();
        setView(state.view, { scrollToHour: 6 });
    }

    // --- NEU: TASCHENRECHNER-WIDGET FUNKTIONALITÄT (Casio HL-4A Layout mit MRC/M-/M+/√/OFF) ---
    function setupCalculatorWidget(widget, options = {}) {
        const container = widget.querySelector('.calc-widget-container');
        const lcdScreen = widget.querySelector('.calc-lcd-screen');
        const indMinus = widget.querySelector('.calc-ind-minus');
        const indMemory = widget.querySelector('.calc-ind-memory');
        const indExpr = widget.querySelector('.calc-ind-expr');
        const lcdDigits = widget.querySelector('.calc-lcd-digits');

        const saved = options.calculatorData || {};
        const state = {
            displayValue: typeof saved.displayValue === 'string' ? saved.displayValue : '0',
            previousValue: typeof saved.previousValue === 'number' ? saved.previousValue : null,
            operator: saved.operator || null,
            waitingForOperand: false,
            memory: typeof saved.memory === 'number' ? saved.memory : 0,
            mrcPressedOnce: false,
            isOff: false,
            hasError: false
        };
        widget.calculatorState = state;

        const OP_SYMBOLS = {
            ADD: '+',
            SUB: '−',
            MUL: '×',
            DIV: '÷'
        };

        function formatNumberForLcd(num) {
            if (!isFinite(num) || isNaN(num)) {
                state.hasError = true;
                return 'Error';
            }
            // Runde auf max. 10 signifikante Stellen gegen Floating-Point-Artefakte (z.B. 0.1 + 0.2 = 0.3)
            const cleaned = Number(Math.round(Number(num + 'e10')) + 'e-10');
            let str = String(cleaned);
            if (str.length > 12) {
                str = cleaned.toPrecision(8).replace(/\.?0+e/, 'e');
            }
            return str;
        }

        function updateDisplay() {
            if (!lcdScreen || !lcdDigits) return;
            lcdScreen.classList.toggle('is-off', state.isOff);
            if (state.isOff) {
                lcdDigits.textContent = '';
                if (indMinus) indMinus.classList.remove('active');
                if (indMemory) indMemory.classList.remove('active');
                if (indExpr) indExpr.textContent = '';
                return;
            }

            const rawStr = state.displayValue || '0';
            const isNegative = rawStr.startsWith('-') && rawStr !== '-0' && !state.hasError;
            const visibleDigits = isNegative ? rawStr.slice(1) : rawStr;

            lcdDigits.textContent = visibleDigits;
            if (indMinus) indMinus.classList.toggle('active', isNegative);
            if (indMemory) indMemory.classList.toggle('active', state.memory !== 0);
            if (indExpr) {
                if (state.previousValue !== null && state.operator) {
                    indExpr.textContent = `${formatNumberForLcd(state.previousValue)} ${OP_SYMBOLS[state.operator] || ''}`;
                } else {
                    indExpr.textContent = '';
                }
            }
        }

        function inputDigit(digit) {
            if (state.isOff) {
                state.isOff = false;
                state.displayValue = '0';
            }
            if (state.hasError) {
                state.hasError = false;
                state.displayValue = String(digit);
                state.waitingForOperand = false;
                return;
            }
            if (state.waitingForOperand) {
                state.displayValue = String(digit);
                state.waitingForOperand = false;
            } else {
                const plainLen = state.displayValue.replace(/[-.]/g, '').length;
                if (plainLen >= 10) return;
                state.displayValue = state.displayValue === '0' ? String(digit) : state.displayValue + String(digit);
            }
        }

        function inputDecimal() {
            if (state.isOff) {
                state.isOff = false;
                state.displayValue = '0.';
                state.waitingForOperand = false;
                return;
            }
            if (state.hasError) {
                state.hasError = false;
                state.displayValue = '0.';
                state.waitingForOperand = false;
                return;
            }
            if (state.waitingForOperand) {
                state.displayValue = '0.';
                state.waitingForOperand = false;
                return;
            }
            if (!state.displayValue.includes('.')) {
                state.displayValue += '.';
            }
        }

        function calculate(left, right, op) {
            switch (op) {
                case 'ADD': return left + right;
                case 'SUB': return left - right;
                case 'MUL': return left * right;
                case 'DIV': return right === 0 ? NaN : left / right;
                default: return right;
            }
        }

        function handleOperator(nextOp) {
            if (state.isOff || state.hasError) return;
            const inputValue = parseFloat(state.displayValue);

            if (state.previousValue === null) {
                state.previousValue = isNaN(inputValue) ? 0 : inputValue;
            } else if (state.operator && !state.waitingForOperand) {
                const result = calculate(state.previousValue, inputValue, state.operator);
                const formatted = formatNumberForLcd(result);
                state.displayValue = formatted;
                state.previousValue = state.hasError ? null : parseFloat(formatted);
            }

            state.waitingForOperand = true;
            state.operator = nextOp;
        }

        function handleEquals() {
            if (state.isOff || state.hasError) return;
            if (state.operator === null || state.previousValue === null) return;
            const inputValue = parseFloat(state.displayValue);
            const result = calculate(state.previousValue, inputValue, state.operator);
            state.displayValue = formatNumberForLcd(result);
            state.previousValue = null;
            state.operator = null;
            state.waitingForOperand = true;
        }

        function handleKeyAction(key) {
            if (key !== 'MRC') {
                state.mrcPressedOnce = false;
            }

            if (/^[0-9]$/.test(key)) {
                inputDigit(key);
            } else {
                switch (key) {
                    case 'DOT':
                        inputDecimal();
                        break;
                    case 'AC':
                        state.isOff = false;
                        state.hasError = false;
                        state.displayValue = '0';
                        state.previousValue = null;
                        state.operator = null;
                        state.waitingForOperand = false;
                        break;
                    case 'C':
                        state.isOff = false;
                        state.hasError = false;
                        state.displayValue = '0';
                        state.waitingForOperand = false;
                        break;
                    case 'OFF':
                        state.isOff = true;
                        state.hasError = false;
                        state.displayValue = '0';
                        state.previousValue = null;
                        state.operator = null;
                        state.waitingForOperand = false;
                        break;
                    case 'SIGN':
                        if (state.isOff || state.hasError) break;
                        if (state.displayValue !== '0' && state.displayValue !== '0.') {
                            state.displayValue = state.displayValue.startsWith('-')
                                ? state.displayValue.slice(1)
                                : '-' + state.displayValue;
                        }
                        break;
                    case 'PERCENT':
                        if (state.isOff || state.hasError) break;
                        {
                            const curr = parseFloat(state.displayValue) || 0;
                            let pctVal;
                            if (state.previousValue !== null && (state.operator === 'ADD' || state.operator === 'SUB')) {
                                pctVal = state.previousValue * (curr / 100);
                            } else {
                                pctVal = curr / 100;
                            }
                            state.displayValue = formatNumberForLcd(pctVal);
                            state.waitingForOperand = false;
                        }
                        break;
                    case 'SQRT':
                        if (state.isOff || state.hasError) break;
                        {
                            const val = parseFloat(state.displayValue) || 0;
                            if (val < 0) {
                                state.hasError = true;
                                state.displayValue = 'Error';
                            } else {
                                state.displayValue = formatNumberForLcd(Math.sqrt(val));
                            }
                            state.waitingForOperand = true;
                        }
                        break;
                    case 'M+':
                        if (state.isOff || state.hasError) break;
                        state.memory = Number(Math.round(Number((state.memory + (parseFloat(state.displayValue) || 0)) + 'e10')) + 'e-10');
                        state.waitingForOperand = true;
                        break;
                    case 'M-':
                        if (state.isOff || state.hasError) break;
                        state.memory = Number(Math.round(Number((state.memory - (parseFloat(state.displayValue) || 0)) + 'e10')) + 'e-10');
                        state.waitingForOperand = true;
                        break;
                    case 'MRC':
                        if (state.isOff) state.isOff = false;
                        state.hasError = false;
                        if (state.mrcPressedOnce) {
                            state.memory = 0;
                            state.mrcPressedOnce = false;
                        } else {
                            state.displayValue = formatNumberForLcd(state.memory);
                            state.waitingForOperand = true;
                            state.mrcPressedOnce = true;
                        }
                        break;
                    case 'ADD':
                    case 'SUB':
                    case 'MUL':
                    case 'DIV':
                        handleOperator(key);
                        break;
                    case 'EQ':
                        handleEquals();
                        break;
                }
            }

            updateDisplay();
            markAsDirty();
            saveState();
        }

        widget.querySelectorAll('[data-calc-key]').forEach(btn => {
            btn.addEventListener('click', () => {
                handleKeyAction(btn.dataset.calcKey);
            });
        });

        if (container) {
            container.addEventListener('keydown', (e) => {
                if (e.ctrlKey || e.altKey || e.metaKey) return;
                const k = e.key;
                if (/^[0-9]$/.test(k)) { e.preventDefault(); handleKeyAction(k); }
                else if (k === '.' || k === ',') { e.preventDefault(); handleKeyAction('DOT'); }
                else if (k === '+') { e.preventDefault(); handleKeyAction('ADD'); }
                else if (k === '-') { e.preventDefault(); handleKeyAction('SUB'); }
                else if (k === '*') { e.preventDefault(); handleKeyAction('MUL'); }
                else if (k === '/') { e.preventDefault(); handleKeyAction('DIV'); }
                else if (k === '%') { e.preventDefault(); handleKeyAction('PERCENT'); }
                else if (k === 'Enter' || k === '=') { e.preventDefault(); handleKeyAction('EQ'); }
                else if (k === 'Escape') { e.preventDefault(); handleKeyAction('AC'); }
                else if (k === 'Backspace' || k === 'Delete') { e.preventDefault(); handleKeyAction('C'); }
            });
        }

        state.allClear = () => handleKeyAction('AC');
        state.copyDisplay = () => {
            if (state.isOff || state.hasError) return;
            navigator.clipboard?.writeText(state.displayValue).catch(() => {});
        };
        state.getSerializableState = () => ({
            displayValue: state.displayValue,
            previousValue: state.previousValue,
            operator: state.operator,
            memory: state.memory
        });

        updateDisplay();
    }

    // --- NEU: ZITAT DES TAGES-WIDGET (Live-Abruf von zitatdestages.net + Wikiquote + 65 kuratierte deutsche Zitate) ---
    function getCuratedGermanQuotes() {
        return [
            { text: "People, become great, for you can! Become great, for we are not there yet!", author: "Johann Michael Sailer" },
            { text: "It is not that we have a short time to live, but that we waste a lot of it.", author: "Lucius Annaeus Seneca" },
            { text: "Imagination is more important than knowledge, for knowledge is limited.", author: "Albert Einstein" },
            { text: "Out of the stones placed in one's path, one can build something beautiful.", author: "Johann Wolfgang von Goethe" },
            { text: "He who fights can lose. He who doesn't fight has already lost.", author: "Bertolt Brecht" },
            { text: "The happiness of your life depends upon the quality of your thoughts.", author: "Marcus Aurelius" },
            { text: "There is eternal summer in the grateful heart.", author: "Celia Thaxter" },
            { text: "Nothing in the world is as powerful as an idea whose time has come.", author: "Victor Hugo" },
            { text: "Whatever you can do, or dream you can, begin it!", author: "Johann Wolfgang von Goethe" },
            { text: "The best time to plant a tree was twenty years ago. The second best time is now.", author: "Chinese Proverb" },
            { text: "Music washes away from the soul the dust of everyday life.", author: "Berthold Auerbach" },
            { text: "Without music, life would be a mistake.", author: "Friedrich Nietzsche" },
            { text: "It is only with the heart that one can see rightly; what is essential is invisible to the eye.", author: "Antoine de Saint-Exupéry" },
            { text: "Every day is a new beginning. Take a deep breath, smile, and start again.", author: "Unknown" },
            { text: "It is not because things are difficult that we do not dare; it is because we do not dare that they are difficult.", author: "Lucius Annaeus Seneca" },
            { text: "If you always do what you've always done, you'll always get what you've always got.", author: "Henry Ford" },
            { text: "Happiness is the only thing that doubles when you share it.", author: "Albert Schweitzer" },
            { text: "Choose a job you love, and you will never have to work a day in your life.", author: "Confucius" },
            { text: "The future belongs to those who believe in the beauty of their dreams.", author: "Eleanor Roosevelt" },
            { text: "A kind word costs nothing, yet it is the finest of all gifts.", author: "Daphne du Maurier" },
            { text: "We cannot change the wind, but we can adjust the sails.", author: "Aristotle" },
            { text: "Give every day the chance to become the most beautiful day of your life.", author: "Mark Twain" },
            { text: "There is no path to happiness: happiness is the path.", author: "Buddha" },
            { text: "Those who would give up essential liberty to purchase a little temporary safety deserve neither liberty nor safety.", author: "Benjamin Franklin" },
            { text: "If there is any one secret of success, it lies in the ability to get the other person's point of view.", author: "Henry Ford" },
            { text: "In calmness lies strength.", author: "German Proverb" },
            { text: "Small steps are better than no steps.", author: "Unknown" },
            { text: "If you want to build a ship, don't drum up people to collect wood; instead, teach them to long for the endless immensity of the sea.", author: "Antoine de Saint-Exupéry" },
            { text: "All that we are is the result of what we have thought.", author: "Buddha" },
            { text: "Experience is the sum of all our mistakes.", author: "Thomas Alva Edison" },
            { text: "Have the courage to use your own understanding!", author: "Immanuel Kant" },
            { text: "The journey is the reward.", author: "Confucius" },
            { text: "Smile, and the world changes.", author: "Buddha" },
            { text: "Where words are scarce, they are seldom spent in vain.", author: "William Shakespeare" },
            { text: "Kindness is a language which the deaf can hear and the blind can see.", author: "Mark Twain" },
            { text: "No one knows what he can do until he tries.", author: "Publilius Syrus" },
            { text: "Patience is the trust that everything will come when the time is right.", author: "Unknown" },
            { text: "Be the change that you wish to see in the world.", author: "Mahatma Gandhi" },
            { text: "Those who want something find ways. Those who don't find excuses.", author: "Götz Werner" },
            { text: "The art is to get up one more time than you are knocked down.", author: "Winston Churchill" },
            { text: "A day without laughter is a day wasted.", author: "Charlie Chaplin" },
            { text: "Words only connect where our wavelengths already align.", author: "Max Frisch" },
            { text: "Don't dream your life, live your dream.", author: "Tommaso Campanella" },
            { text: "One must attempt the impossible to achieve the possible.", author: "Hermann Hesse" },
            { text: "Gratitude is the memory of the heart.", author: "Jean-Baptiste Massillon" }
        ];
    }

    function getDeterministicDailyQuote(dateObj = new Date()) {
        const quotes = getCuratedGermanQuotes();
        const daySeed = dateObj.getFullYear() * 10000 + (dateObj.getMonth() + 1) * 100 + dateObj.getDate();
        const idx = daySeed % quotes.length;
        return quotes[idx];
    }

    function parseQuoteFromZitatDesTagesHtml(htmlString) {
        if (!htmlString || typeof htmlString !== 'string') return null;
        try {
            const doc = new DOMParser().parseFromString(htmlString, 'text/html');
            // 1. Suche nach typischen Zitat-Elementen oder deutschen Anführungszeichen „...“
            const candidates = Array.from(doc.querySelectorAll('blockquote, .quote, .zitat, h1, h2, h3, p'));
            for (const el of candidates) {
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
                const m = txt.match(/„([^“]{12,260})“/);
                if (m && m[1]) {
                    const quoteText = m[1].trim();
                    // Prüfe, ob ein Autor im selben Block oder im nächsten Element steht
                    let author = '';
                    const afterQuote = txt.slice(txt.indexOf(m[0]) + m[0].length).replace(/^[\s\-–—,:]+/, '').trim();
                    if (afterQuote && afterQuote.length >= 3 && afterQuote.length <= 60) {
                        author = afterQuote;
                    }
                    return { text: quoteText, author: author || 'Zitat des Tages (zitatdestages.net)' };
                }
            }
            // 2. Fallback: Suche im gesamten Seitenquelltext nach „...“
            const rawMatch = htmlString.match(/„([^“<>]{12,240})“/);
            if (rawMatch && rawMatch[1]) {
                return {
                    text: rawMatch[1].replace(/\s+/g, ' ').trim(),
                    author: 'Zitat des Tages (zitatdestages.net)'
                };
            }
        } catch (e) {}
        return null;
    }

    async function fetchLiveQuoteFromZitatDesTages() {
        const todayIso = toIsoDateStr(new Date());
        try {
            const cached = JSON.parse(localStorage.getItem('clavisQotdDailyCache'));
            if (cached && cached.date === todayIso && cached.text) {
                return cached;
            }
        } catch (e) {}

        const targetUrl = 'https://zenquotes.io/api/today';
        const proxies = [
            `https://api.allorigins.win/get?url=${encodeURIComponent(targetUrl)}`,
            `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(targetUrl)}`
        ];

        for (const proxyUrl of proxies) {
            try {
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), 5000);
                const res = await fetch(proxyUrl, { signal: ctrl.signal });
                clearTimeout(timer);
                if (!res.ok) continue;
                let payloadText = '';
                if (proxyUrl.includes('allorigins.win')) {
                    const json = await res.json();
                    payloadText = json && json.contents ? json.contents : '';
                } else {
                    payloadText = await res.text();
                }
                const parsedJson = JSON.parse(payloadText);
                const item = Array.isArray(parsedJson) ? parsedJson[0] : parsedJson;
                if (item && item.q && typeof item.q === 'string' && !item.q.toLowerCase().includes('too many requests')) {
                    const entry = {
                        date: todayIso,
                        text: item.q.trim(),
                        author: (item.a && typeof item.a === 'string') ? item.a.trim() : 'Quote of the Day'
                    };
                    try {
                        localStorage.setItem('clavisQotdDailyCache', JSON.stringify(entry));
                    } catch (e) {}
                    return entry;
                }
            } catch (e) {}
        }
        return null;
    }

    function setupQuoteOfTheDayWidget(widget) {
        if (!widget.style.backgroundColor) {
            widget.style.backgroundColor = '#1a2837cc';
            widget.style.color = '#ffffff';
            const nameSpan = widget.querySelector('.widget-name');
            if (nameSpan) nameSpan.style.color = '#ffffff';
        }
        const modeBadgeEl = widget.querySelector('.qotd-mode-badge');
        const dateLabelEl = widget.querySelector('.qotd-date-label');
        const copyBtn = widget.querySelector('.qotd-copy-btn');
        const textEl = widget.querySelector('.qotd-text');
        const authorEl = widget.querySelector('.qotd-author');
        const btnDaily = widget.querySelector('.qotd-btn-daily');
        const btnRandom = widget.querySelector('.qotd-btn-random');

        const state = {
            mode: 'daily', // 'daily' | 'random'
            currentQuote: getDeterministicDailyQuote(new Date()),
            lastRandomIdx: -1
        };
        widget.qotdState = state;

        function renderQuote(quoteObj, isDaily = true) {
            if (!quoteObj) return;
            state.currentQuote = quoteObj;
            state.mode = isDaily ? 'daily' : 'random';

            if (textEl) textEl.textContent = quoteObj.text;
            if (authorEl) {
                authorEl.textContent = quoteObj.author ? `— ${quoteObj.author}` : '';
            }
            if (modeBadgeEl) {
                modeBadgeEl.textContent = isDaily ? '✨ Quote of the Day' : '🎲 Inspiration';
            }
            if (dateLabelEl) {
                const now = new Date();
                dateLabelEl.textContent = now.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });
            }
            if (btnDaily) btnDaily.classList.toggle('active', isDaily);
            if (btnRandom) btnRandom.classList.toggle('active', !isDaily);
        }

        async function showDailyQuote(forceLiveCheck = false) {
            const fallbackDaily = getDeterministicDailyQuote(new Date());
            // Prüfe zuerst den lokalen Tages-Cache
            const todayIso = toIsoDateStr(new Date());
            try {
                const cached = JSON.parse(localStorage.getItem('clavisQotdDailyCache'));
                if (cached && cached.date === todayIso && cached.text) {
                    renderQuote(cached, true);
                    return;
                }
            } catch (e) {}

            // Sofortiges Anzeigen des Tageszitats ohne Ladeverzögerung
            renderQuote(fallbackDaily, true);

            // Im Hintergrund Live-Zitat von zitatdestages.net abrufen
            const liveQuote = await fetchLiveQuoteFromZitatDesTages();
            if (liveQuote && liveQuote.text && (state.mode === 'daily' || forceLiveCheck)) {
                renderQuote(liveQuote, true);
            }
        }

        function showRandomQuote() {
            const list = getCuratedGermanQuotes();
            if (list.length === 0) return;
            let idx = Math.floor(Math.random() * list.length);
            if (list.length > 1 && idx === state.lastRandomIdx) {
                idx = (idx + 1) % list.length;
            }
            state.lastRandomIdx = idx;
            renderQuote(list[idx], false);
        }

        function copyQuote() {
            if (!state.currentQuote || !state.currentQuote.text) return;
            const fullText = state.currentQuote.author
                ? `"${state.currentQuote.text}" — ${state.currentQuote.author}`
                : `"${state.currentQuote.text}"`;
            navigator.clipboard?.writeText(fullText).then(() => {
                if (copyBtn) {
                    const orig = copyBtn.textContent;
                    copyBtn.textContent = '✓';
                    setTimeout(() => { copyBtn.textContent = orig; }, 1200);
                }
            }).catch(() => {});
        }

        if (btnDaily) btnDaily.addEventListener('click', () => showDailyQuote(true));
        if (btnRandom) btnRandom.addEventListener('click', showRandomQuote);
        if (copyBtn) copyBtn.addEventListener('click', copyQuote);

        state.showDailyQuote = showDailyQuote;
        state.showRandomQuote = showRandomQuote;
        state.copyQuote = copyQuote;

        showDailyQuote(false);
    }

    function checkDueCalendarEvents() {
        const now = new Date();
        document.querySelectorAll('.widget[data-widget-type="calendar"]').forEach(widget => {
            const state = widget.calendarState;
            if (!state) return;
            if (typeof state.syncTodayIfNeeded === 'function') {
                state.syncTodayIfNeeded(now);
            }
            if (!Array.isArray(state.appointments)) return;
            state.appointments.forEach(appt => {
                if (appt.completed || appt.alarmTriggered) return;
                if (appt.date && appt.time) {
                    const apptDateTime = new Date(`${appt.date}T${appt.time}`);
                    if (!isNaN(apptDateTime.getTime()) && now >= apptDateTime) {
                        triggerCalendarAlarm(widget, appt);
                    }
                }
            });
        });
    }

    function triggerCalendarAlarm(widget, appt) {
        appt.alarmTriggered = true;
        markAsDirty();
        saveState();

        let alarmHandle = null;
        let soundLoopInterval = null;
        let bannerDismissed = false;
        const notifTag = `clavis-calendar-${appt.id || Date.now()}`;

        const dateFormatted = formatGermanDateShort(appt.date);
        const scheduleInfo = `Event on <strong>${escapeHtmlForFinder(dateFormatted)}</strong> at <strong>${escapeHtmlForFinder(appt.time)}</strong>`;

        const container = ensureTimerAlarmModalContainer();
        const banner = document.createElement('div');
        banner.className = 'ts-alarm-banner';
        banner.innerHTML = `
            <div class="ts-alarm-banner-icon">📅</div>
            <div class="ts-alarm-banner-body">
                <div class="ts-alarm-banner-title">Calendar Event: <strong>${escapeHtmlForFinder(appt.title)}</strong></div>
                <div class="ts-alarm-banner-meta">${scheduleInfo}</div>
            </div>
            <div class="ts-alarm-banner-actions">
                <button type="button" class="ts-alarm-banner-sound-btn" title="Play alarm sound" hidden>🔊 Sound</button>
                <button type="button" class="ts-alarm-banner-jump-btn" title="Jump to event in calendar widget">Go to Event</button>
                <button type="button" class="ts-alarm-banner-dismiss-btn" title="Stop alarm sound & dismiss notification">✓ OK / Dismiss</button>
            </div>
        `;

        const soundBtn = banner.querySelector('.ts-alarm-banner-sound-btn');
        const setSoundBlocked = (blocked) => {
            if (soundBtn) soundBtn.hidden = !blocked;
        };

        const playOnce = () => {
            if (bannerDismissed) return;
            try {
                if (alarmHandle) {
                    stopAlarmAudioInstance(alarmHandle);
                }
                alarmHandle = playAlarmAudioFile('Alarmton2.mp3', {
                    onBlocked: () => setSoundBlocked(true),
                    onPlaying: () => setSoundBlocked(false)
                });
            } catch (e) {}
        };

        if (soundBtn) {
            soundBtn.addEventListener('click', () => {
                unlockAlarmAudioPool();
                playOnce();
                setSoundBlocked(false);
            });
        }

        playOnce();
        soundLoopInterval = setInterval(playOnce, 6000);

        const dismissCalBanner = () => {
            if (bannerDismissed) return;
            bannerDismissed = true;
            if (soundLoopInterval) {
                clearInterval(soundLoopInterval);
                soundLoopInterval = null;
            }
            if (alarmHandle) {
                stopAlarmAudioInstance(alarmHandle);
                alarmHandle = null;
            }
            closeAlarmSystemNotification(notifTag);
            if (banner && banner.parentNode) {
                banner.remove();
            }
            updateTitleBlinkState();
        };

        showAlarmSystemNotification(
            `📅 Event Due: ${appt.title}`,
            {
                body: `${dateFormatted} at ${appt.time}`,
                tag: notifTag,
                renotify: true,
                requireInteraction: true,
                data: { kind: 'calendar', apptId: appt.id, tag: notifTag }
            },
            () => {
                try { window.focus(); } catch (e) {}
                dismissCalBanner();
            }
        );

        const dismissBtn = banner.querySelector('.ts-alarm-banner-dismiss-btn');
        if (dismissBtn) {
            dismissBtn.addEventListener('click', dismissCalBanner);
        }

        const jumpBtn = banner.querySelector('.ts-alarm-banner-jump-btn');
        if (jumpBtn) {
            jumpBtn.addEventListener('click', () => {
                const tabContent = widget.closest('.tab-content');
                if (tabContent && tabContent.id) {
                    const tabEl = document.querySelector(`#tabs .tab[data-tab-id="${tabContent.id}"]`);
                    if (tabEl) switchTab(tabEl);
                }
                if (widget.calendarState) {
                    widget.calendarState.selectedDate = appt.date;
                    const d = parseIsoDateStr(appt.date);
                    widget.calendarState.viewYear = d.getFullYear();
                    widget.calendarState.viewMonth = d.getMonth();
                    const evHour = parseInt((appt.time || '06:00').split(':')[0], 10);
                    widget.calendarState.setView('day', { scrollToHour: isNaN(evHour) ? 6 : Math.max(0, evHour - 1) });
                }
                setTimeout(() => {
                    widget.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }, 60);
                dismissCalBanner();
            });
        }

        container.appendChild(banner);
        updateTitleBlinkState();
    }

    // --- NEU: TODO ALARM FUNKTIONALITÄT ---
    function setupTodoAlarms() {
        // Prüfe alle 15 Sekunden, ob Aufgaben oder Kalender-Termine fällig sind.
        setInterval(() => {
            checkDueTodos();
            checkDueCalendarEvents();
        }, 15000);
        // Führe eine erste Prüfung kurz nach dem Laden durch.
        setTimeout(() => {
            checkDueTodos();
            checkDueCalendarEvents();
        }, 2000);
    }

    function checkDueTodos() {
        const now = new Date();
        const allTodos = document.querySelectorAll('.todo-item');

        allTodos.forEach(item => {
            // Ignoriere erledigte oder bereits gemeldete Aufgaben
            if (item.classList.contains('completed') || item.dataset.alarmTriggered) {
                return;
            }

            const dateInput = item.querySelector('input[type="date"]');
            const timeInput = item.querySelector('input[type="time"]');

            // Nur prüfen, wenn Datum und Zeit vollständig gesetzt sind
            if (dateInput && timeInput && dateInput.value && timeInput.value) {
                const todoDateTime = new Date(`${dateInput.value}T${timeInput.value}`);

                // Prüfe, ob die Zeit erreicht oder überschritten ist
                if (now >= todoDateTime) {
                    triggerTodoAlarm(item);
                }
            }
        });
    }

    function triggerTodoAlarm(item) {
        const taskText = (item.querySelector('.todo-text')?.textContent || 'Task').trim();
        const dateVal = item.querySelector('input[type="date"]')?.value || '';
        const timeVal = item.querySelector('input[type="time"]')?.value || '';
        const notifTag = `clavis-todo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        let bannerDismissed = false;
        console.log(`Alarm für Aufgabe: "${taskText}"`);

        // 1. Markiere die Aufgabe, damit der Alarm nicht erneut ausgelöst wird
        item.dataset.alarmTriggered = 'true';
        markAsDirty();
        saveState(); // Speichere den neuen Status sofort

        // 2. Datum lesbar formatieren
        let dateFormatted = dateVal;
        if (dateVal && dateVal.includes('-')) {
            const parts = dateVal.split('-');
            if (parts.length === 3) dateFormatted = `${parts[1]}/${parts[2]}/${parts[0]}`;
        }
        const scheduleInfo = (dateFormatted && timeVal)
            ? `Due: ${dateFormatted} at <strong>${escapeHtmlForFinder(timeVal)}</strong>`
            : `Due now`;

        // 3. Wegklickbare Benachrichtigungs-Box im gleichen Stil wie beim Timer-Widget
        const container = ensureTimerAlarmModalContainer();
        const banner = document.createElement('div');
        banner.className = 'ts-alarm-banner';
        banner.innerHTML = `
            <div class="ts-alarm-banner-icon">📋</div>
            <div class="ts-alarm-banner-body">
                <div class="ts-alarm-banner-title">Task Due: <strong>${escapeHtmlForFinder(taskText)}</strong></div>
                <div class="ts-alarm-banner-meta">${scheduleInfo}</div>
            </div>
            <div class="ts-alarm-banner-actions">
                <button type="button" class="ts-alarm-banner-sound-btn" title="Play alarm sound" hidden>🔊 Sound</button>
                <button type="button" class="ts-alarm-banner-jump-btn" title="Jump to task in To-Do widget">Go to Task</button>
                <button type="button" class="ts-alarm-banner-dismiss-btn" title="Dismiss notification">✓ OK / Dismiss</button>
            </div>
        `;

        const soundBtn = banner.querySelector('.ts-alarm-banner-sound-btn');
        const setSoundBlocked = (blocked) => {
            if (soundBtn) soundBtn.hidden = !blocked;
        };

        // 4. Spiele den Alarmton über den zentralen Audio-Pool ab
        let alarmHandle = null;
        const playTodoSound = () => {
            if (bannerDismissed) return;
            try {
                if (alarmHandle) {
                    stopAlarmAudioInstance(alarmHandle);
                }
                alarmHandle = playAlarmAudioFile('Alarmton2.mp3', {
                    onBlocked: () => setSoundBlocked(true),
                    onPlaying: () => setSoundBlocked(false)
                });
            } catch (e) {
                console.error("Could not play 'Alarmton2.mp3':", e);
            }
        };

        if (soundBtn) {
            soundBtn.addEventListener('click', () => {
                unlockAlarmAudioPool();
                playTodoSound();
                setSoundBlocked(false);
            });
        }
        playTodoSound();

        const dismissTodoBanner = () => {
            if (bannerDismissed) return;
            bannerDismissed = true;
            if (alarmHandle) {
                stopAlarmAudioInstance(alarmHandle);
                alarmHandle = null;
            }
            closeAlarmSystemNotification(notifTag);
            if (banner && banner.parentNode) {
                banner.remove();
            }
            updateTitleBlinkState();
        };

        // 5. System- / Service-Worker-Benachrichtigung (mit requireInteraction: true)
        showAlarmSystemNotification(
            `📋 Task Due: ${taskText}`,
            {
                body: dateFormatted && timeVal ? `Due: ${dateFormatted} at ${timeVal}` : taskText,
                tag: notifTag,
                renotify: true,
                requireInteraction: true,
                data: { kind: 'todo', tag: notifTag }
            },
            () => {
                try { window.focus(); } catch (e) {}
                dismissTodoBanner();
            }
        );

        const dismissBtn = banner.querySelector('.ts-alarm-banner-dismiss-btn');
        if (dismissBtn) {
            dismissBtn.addEventListener('click', () => dismissTodoBanner());
        }

        const jumpBtn = banner.querySelector('.ts-alarm-banner-jump-btn');
        if (jumpBtn) {
            jumpBtn.addEventListener('click', () => {
                const tabContent = item.closest('.tab-content');
                if (tabContent && tabContent.id) {
                    const tabEl = document.querySelector(`#tabs .tab[data-tab-id="${tabContent.id}"]`);
                    if (tabEl) switchTab(tabEl);
                }
                setTimeout(() => {
                    item.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }, 60);
                dismissTodoBanner();
            });
        }

        container.appendChild(banner);
        updateTitleBlinkState();
    }

    function addBookmark(bookmarkArea, name = '', url = '', color = '') {
        const isNewBookmark = !name && !url;
        let bookmarkUrl = url;
        let bookmarkName = name;

        if (isNewBookmark) {
            bookmarkUrl = prompt('Enter the bookmark URL:');
            if (!bookmarkUrl) return;
            if (!bookmarkUrl.startsWith('http')) bookmarkUrl = 'https://' + bookmarkUrl;
            bookmarkName = prompt('Enter the bookmark name:') || bookmarkUrl;
        }

        const bookmark = document.createElement('div');
        bookmark.className = 'bookmark';
        bookmark.draggable = true; // NEU: Macht das Bookmark ziehbar
        const bookmarkId = `bookmark-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        bookmark.id = bookmarkId;
        const domain = new URL(bookmarkUrl).origin;
        const faviconSrc = `https://www.google.com/s2/favicons?domain=${domain}&sz=16`;

        bookmark.innerHTML = `
            <img src="${faviconSrc}" alt="Favicon" class="favicon" onerror="this.style.display='none'">
            <!-- WICHTIG: Verhindert, dass der Browser versucht, den Link selbst zu ziehen, anstatt des gesamten Bookmarks -->
            <a draggable="false" href="${bookmarkUrl}" target="_blank" class="bookmark-link">${bookmarkName}</a>
            <div class="menu-container">
                <button class="menu-btn bookmark-menu-btn">☰</button>
                <ul class="menu-dropdown">
                    <li data-action="rename-bookmark">Rename</li>
                    <li class="menu-color-picker-item" onclick="event.stopPropagation();">
                        <label for="bookmark-color-input-${bookmarkId}">Change Color</label>
                        <input type="color" class="bookmark-color-input" id="bookmark-color-input-${bookmarkId}">
                    </li>
                    <li data-action="delete-bookmark" class="menu-item-danger">Delete</li>
                </ul>
            </div>
        `;

        const linkElement = bookmark.querySelector('.bookmark-link');
        const colorInput = bookmark.querySelector('.bookmark-color-input');

        // KORREKTUR: Anfangsfarbe und Textfarbe anwenden, mit Transparenz-Logik
        if (color) {
            // Stellt sicher, dass die geladene Farbe die korrekte Transparenz hat.
            // Alte, opak gespeicherte Farben werden hier transparent gemacht.
            let colorToApply = color;
            const defaultBookmarkOpacity = 'e6'; // 90% Opazität, etwas deckender als Widgets
            if (!colorToApply.startsWith('rgba') && !(colorToApply.startsWith('#') && colorToApply.length === 9)) {
                const hex = rgbToHex(colorToApply) || colorToApply;
                if (hex.startsWith('#') && hex.length === 7) {
                    colorToApply = hex + defaultBookmarkOpacity;
                }
            }
            const contrastColor = getContrastingTextColor(color);
            bookmark.style.backgroundColor = colorToApply;
            bookmark.style.color = contrastColor;
            // Der Kontrast wird gegen die *ursprüngliche*, solide Farbe geprüft, nicht die transparente.
            linkElement.style.color = contrastColor;
        }

        // KORREKTUR: Farbwähler einrichten, um Transparenz hinzuzufügen.
        colorInput.value = rgbToHex(bookmark.style.backgroundColor) || '#f0f0f0';
        colorInput.addEventListener('input', (e) => {
            const opaqueColor = e.target.value;
            const contrastColor = getContrastingTextColor(opaqueColor);
            bookmark.style.backgroundColor = opaqueColor + 'e6'; // Fügt 90% Opazität hinzu
            bookmark.style.color = contrastColor;
            markAsDirty();
            // Der Kontrast wird gegen die *solide* Farbe geprüft, um korrekte Lesbarkeit zu gewährleisten.
            linkElement.style.color = contrastColor;
            clearTimeout(bookmark.colorSaveTimeout);
            bookmark.colorSaveTimeout = setTimeout(saveState, 300);
        });
        colorInput.addEventListener('click', (e) => e.stopPropagation());

        bookmarkArea.appendChild(bookmark);

        if (isNewBookmark) {
            markAsDirty();
            saveState();
        }
    }

    function toggleWidgetMenu(button) {
        const dropdown = button.nextElementSibling;
        const isVisible = dropdown.classList.contains('show');
        // Schließe zuerst alle anderen Menüs
        closeAllMenus();
        // Wenn es nicht sichtbar war, zeige es an
        if (!isVisible) {
            dropdown.classList.add('show');
            // NEU: Position des Menüs anpassen, damit es nicht aus dem Bildschirm ragt
            adjustMenuPosition(dropdown);
            // KORREKTUR: Hebt den übergeordneten Tab bzw. das Widget an, damit das Menü immer im Vordergrund liegt.
            const parentTab = button.closest('.tab');
            if (parentTab) {
                parentTab.classList.add('menu-active');
            }
            const parentWidget = button.closest('.widget');
            if (parentWidget) {
                parentWidget.classList.add('menu-active');
            }
        }
    }

    function closeAllMenus() {
        document.querySelectorAll('.menu-dropdown.show').forEach(menu => {
            menu.classList.remove('show');
            // NEU: Auch alle Submenüs darin explizit schließen, wenn das Hauptmenü geschlossen wird
            menu.querySelectorAll('.submenu.show').forEach(submenu => {
                submenu.classList.remove('show');
            });
            // NEU: Setzt die dynamisch hinzugefügten Positionsstile zurück.
            menu.style.left = '';
            menu.style.right = '';
            menu.style.top = '';
            menu.style.bottom = '';
        });
        // KORREKTUR: Setzt den Z-Index für den Tab und das Widget zurück, deren Menü geöffnet war.
        document.querySelectorAll('.tab.menu-active, .widget.menu-active').forEach(el => {
            el.classList.remove('menu-active');
        });
        // NEU: Schließt auch das Hauptmenü-Panel, falls es offen ist.
        // Wir setzen es auf 'none', um konsistent mit dem Umschalten zu sein.
        const mainMenuPanel = document.getElementById('main-menu-panel');
        if (mainMenuPanel) mainMenuPanel.style.display = 'none';
        const sePopup = document.getElementById('search-engine-popup');
        if (sePopup) sePopup.classList.remove('show');
    }

    // NEU: Stellt sicher, dass ein geöffnetes Menü weder links aus dem Bildschirm noch unten unter das RSS-Laufband ragt.
    function adjustMenuPosition(menuElement) {
        const rect = menuElement.getBoundingClientRect();

        // Prüft, ob das Menü links aus dem Bildschirm ragt
        if (rect.left < 0) {
            menuElement.style.left = '0';
            menuElement.style.right = 'auto';
        }

        // Prüft, ob das Menü unten in das RSS-Feed-Laufband (ca. 40px hoch) hineinragt
        const tickerEl = document.getElementById('rss-ticker-container');
        const tickerHeight = (tickerEl && tickerEl.offsetHeight) ? tickerEl.offsetHeight : 42;
        const maxBottom = window.innerHeight - tickerHeight - 8;
        if (rect.bottom > maxBottom) {
            const overflowY = Math.ceil(rect.bottom - maxBottom);
            menuElement.style.top = `calc(100% - ${overflowY}px)`;
        }
    }

    function renameWidget(widgetElement) {
        const nameSpan = widgetElement.querySelector('.widget-name');
        const oldName = nameSpan.textContent;
        const newName = prompt('New name for the widget:', oldName);
        if (newName && newName.trim() !== oldName) {
            nameSpan.textContent = newName.trim();
            markAsDirty();
            saveState();
        }
    }

    function renameBookmark(bookmarkElement) {
        const link = bookmarkElement.querySelector('.bookmark-link');
        const oldName = link.textContent;
        const newName = prompt('New name for the bookmark:', oldName);

        if (newName && newName.trim() !== oldName) {
            link.textContent = newName.trim();
            markAsDirty();
            saveState();
        }
    }

    // NEU: Liest den kompletten Zustand eines einzelnen Widget-Elements aus und gibt ihn als Objekt zurück.
    // Diese Logik wurde aus saveState() extrahiert, um sie wiederverwendbar zu machen (z.B. für das Klonen).
    function getWidgetState(widget) {
        const widgetType = widget.dataset.widgetType || 'bookmarks';
        const widgetData = {
            type: widgetType,
            name: widget.querySelector('.widget-name').textContent,
            color: widget.style.backgroundColor || '',
            height: widget.style.height,
        };

        if (widgetType === 'notes') {
            const richEditor = widget.querySelector('.notes-rich-editor');
            const legacyTextarea = widget.querySelector('textarea');
            widgetData.content = richEditor ? richEditor.innerHTML : (legacyTextarea ? legacyTextarea.value : '');
            widgetData.notesFontSize = richEditor && richEditor.style.fontSize ? richEditor.style.fontSize : '14px';
        } else if (widgetType === 'todo') {
            widgetData.todos = [];
            widget.querySelectorAll('.todo-item').forEach(item => {
                widgetData.todos.push({
                    text: item.querySelector('.todo-text').textContent,
                    date: item.querySelector('input[type="date"]').value,
                    time: item.querySelector('input[type="time"]').value,
                    completed: item.classList.contains('completed'),
                    alarmTriggered: !!item.dataset.alarmTriggered
                });
            });
        } else if (widgetType === 'slideshow') {
            if (widget.slideshowState) {
                widgetData.images = widget.slideshowState.images;
                widgetData.interval = widget.slideshowState.interval;
                widgetData.effect = widget.slideshowState.effect;
            }
        } else if (widgetType === 'browser-slideshow') {
            if (widget.browserSlideshowState) {
                widgetData.browserSlideshowData = {
                    interval: widget.browserSlideshowState.interval,
                    effect: widget.browserSlideshowState.effect,
                    dynamicPlacement: widget.browserSlideshowState.dynamicPlacement
                };
            }
        } else if (widgetType === 'ai-assistant') {
            if (widget.aiState && widget.aiState.history) {
                widgetData.history = widget.aiState.history.length > 1 ? widget.aiState.history : [];
            }
        } else if (widgetType === 'rss') {
            // Speichert die Feed-Liste für dieses Widget.
            // widget.rssState wird in einem späteren Schritt initialisiert.
            widgetData.feeds = widget.rssState ? widget.rssState.feeds : [];
        } else if (widgetType === 'youtube-rss') {
            if (widget.ytRssState && typeof widget.ytRssState.getSerializableState === 'function') {
                widgetData.ytRssData = widget.ytRssState.getSerializableState();
            }
        } else if (widgetType === 'youtube-channel-id') {
            if (widget.ytCidState && typeof widget.ytCidState.getSerializableState === 'function') {
                widgetData.ytCidData = widget.ytCidState.getSerializableState();
            }
        } else if (widgetType === 'radio') {
            if (widget.radioState) {
                widgetData.radioData = {
                    tabs: widget.radioState.tabs,
                    activeTabId: widget.radioState.activeTabId,
                    selectedStationIndex: widget.radioState.selectedStationIndex,
                    volume: widget.radioState.volume
                };
            }
        } else if (widgetType === 'audio-player') {
            if (widget.audioPlayerState && typeof widget.audioPlayerState.getSerializableState === 'function') {
                widgetData.audioPlayerData = widget.audioPlayerState.getSerializableState();
            }
        } else if (widgetType === 'dice') {
            if (widget.diceState) {
                widgetData.diceData = {
                    mode: widget.diceState.mode,
                    lastValue: widget.diceState.lastValue,
                    hasRolled: widget.diceState.hasRolled
                };
            }
        } else if (widgetType === 'timer-stopwatch') {
            if (widget.timerStopwatchState && typeof widget.timerStopwatchState.getSerializableState === 'function') {
                widgetData.timerStopwatchData = widget.timerStopwatchState.getSerializableState();
            }
        } else if (widgetType === 'translator') {
            if (widget.translatorState && typeof widget.translatorState.getSerializableState === 'function') {
                widgetData.translatorData = widget.translatorState.getSerializableState();
            }
        } else if (widgetType === 'video-player') {
            if (widget.videoPlayerState && typeof widget.videoPlayerState.getSerializableState === 'function') {
                widgetData.videoPlayerData = widget.videoPlayerState.getSerializableState();
            }
        } else if (widgetType === 'calendar') {
            if (widget.calendarState && typeof widget.calendarState.getSerializableState === 'function') {
                widgetData.calendarData = widget.calendarState.getSerializableState();
            }
        } else if (widgetType === 'calculator') {
            if (widget.calculatorState && typeof widget.calculatorState.getSerializableState === 'function') {
                widgetData.calculatorData = widget.calculatorState.getSerializableState();
            }
        } else if (widgetType === 'bookmark-finder' || widgetType === 'wikipedia' || widgetType === 'quote-of-the-day') {
            // Keine eigenen Bookmark-Einträge zu speichern
        } else { // 'bookmarks'
            widgetData.bookmarks = [];
            widget.querySelectorAll('.bookmark').forEach(bookmark => {
                const link = bookmark.querySelector('.bookmark-link');
                widgetData.bookmarks.push({
                    name: link.textContent,
                    url: link.href,
                    color: bookmark.style.backgroundColor || ''
                });
            });
        }
        return widgetData;
    }

    // In-Memory-Referenzen für RSS-Ticker und Hintergrund (verhindert Datenverlust & QuotaExceededError durch doppelte Speicherung)
    function getStoredTickerFeeds() {
        // WICHTIG: Prüfe auf Array.isArray statt .length > 0, damit auch eine komplett geleerte Liste ([])
        // akzeptiert wird und das Löschen des letzten Feeds funktioniert!
        if (Array.isArray(rssTickerFeeds)) return rssTickerFeeds;
        try {
            const savedRssData = JSON.parse(localStorage.getItem('clavisRssData'));
            if (savedRssData && Array.isArray(savedRssData.feeds)) {
                rssTickerFeeds = savedRssData.feeds;
                return rssTickerFeeds;
            }
        } catch (e) {}
        try {
            const legacyFeeds = JSON.parse(localStorage.getItem('clavisRssFeeds'));
            if (Array.isArray(legacyFeeds)) {
                rssTickerFeeds = legacyFeeds;
                return rssTickerFeeds;
            }
        } catch (e) {}
        rssTickerFeeds = [];
        return rssTickerFeeds;
    }

    // --- DATA PERSISTENCE (SAVE & LOAD) ---
    function saveState() {
        // Speichere Tab- und Widget-Daten
        const data = { tabs: [] };
        // WICHTIG: Iteriere über die Tabs in ihrer visuellen Reihenfolge,
        // um die korrekte Anordnung zu speichern.
        document.querySelectorAll('#tabs .tab').forEach(tabElement => {
            const tabId = tabElement.dataset.tabId;
            const content = document.getElementById(tabId);
            if (!content) return;
            const tabData = {
                id: tabId,
                name: tabElement.querySelector('.tab-name').textContent,
                color: tabElement.style.backgroundColor || '',
                isActive: tabElement.classList.contains('active'),
                savedMaxCols: parseInt(content.dataset.appliedMaxCols || '0', 10) || getMaxFittingWidgetColumns(),
                // NEU: Speichere die Spaltenstruktur
                columns: [],
            };

            content.querySelectorAll('.widget-column').forEach(column => {
                const columnData = {
                    widgets: []
                };
                column.querySelectorAll('.widget').forEach(widget => {
                    // KORREKTUR: Ruft die Hilfsfunktion auf, um den Zustand des Widgets zu holen.
                    const widgetData = getWidgetState(widget);
                    columnData.widgets.push(widgetData);
                });
                if (columnData.widgets.length > 0) {
                    tabData.columns.push(columnData);
                }
            });
            data.tabs.push(tabData);
        });

        try {
            localStorage.setItem('clavisExplorerData', JSON.stringify(data));
        } catch (e) {
            console.error('Fehler beim Speichern von clavisExplorerData:', e);
        }

        // NEU: RSS-Daten separat speichern (inkl. Sichtbarkeit des RSS-Laufbands)
        const rssData = {
            feeds: getStoredTickerFeeds(),
            hidden: !!rssTickerHidden
        };
        try {
            localStorage.setItem('clavisRssData', JSON.stringify(rssData));
            localStorage.setItem('clavisRssFeeds', JSON.stringify(rssData.feeds));
        } catch (e) {
            console.error('Fehler beim Speichern von clavisRssData:', e);
        }

        // NEU: Hintergrund-Daten separat speichern (nur noch einmal in clavisBackgroundData statt doppelt!)
        const backgroundData = {
            image: currentBgImage,
            color: currentBgColor || '#070708'
        };
        try {
            localStorage.setItem('clavisBackgroundData', JSON.stringify(backgroundData));
        } catch (e) {
            console.error('Fehler beim Speichern von clavisBackgroundData:', e);
        }

        // NEU: Status-Indikator auf "gespeichert" setzen
        if (statusIndicator) {
            statusIndicator.className = 'saved';
            statusIndicator.title = 'All changes saved';
        }

        // NEU: Speicherplatz-Anzeige aktualisieren
        updateLocalStorageUsage();

        // NEU: Alle Bookmark-Finder-Widgets aktualisieren, falls Lesezeichen oder Tabs geändert wurden
        refreshAllBookmarkFinderWidgets();
    }

    function loadState() {
        // 1. Redundante Alt-Einträge bereinigen, falls sie den 5MB-Speicherplatz blockieren
        let savedBackgroundData = null;
        try {
            savedBackgroundData = JSON.parse(localStorage.getItem('clavisBackgroundData'));
        } catch (e) {}

        const legacyBgImage = localStorage.getItem('clavisBgImage');
        const legacyBgColor = localStorage.getItem('clavisBgColor');

        if (savedBackgroundData) {
            currentBgColor = savedBackgroundData.color || legacyBgColor || '#070708';
            currentBgImage = (savedBackgroundData.image && savedBackgroundData.image !== 'none')
                ? savedBackgroundData.image
                : (legacyBgImage && legacyBgImage !== 'none' ? legacyBgImage : null);
        } else {
            currentBgColor = legacyBgColor || '#070708';
            currentBgImage = (legacyBgImage && legacyBgImage !== 'none') ? legacyBgImage : null;
        }

        // Doppelten Speicherfresser 'clavisBgImage' entfernen, wenn das Bild bereits in clavisBackgroundData liegt
        if (legacyBgImage && savedBackgroundData && savedBackgroundData.image) {
            try { localStorage.removeItem('clavisBgImage'); } catch (e) {}
        }

        // Hintergrund anwenden
        if (currentBgColor) {
            applyBackgroundColor(currentBgColor);
            const bgColorInput = document.getElementById('bg-color-input');
            if (bgColorInput) bgColorInput.value = currentBgColor;
        }
        if (currentBgImage) {
            applyBackgroundImage(currentBgImage);
        } else {
            applyBackgroundImage('none');
        }

        // 2. RSS-Laufband-Feeds & Sichtbarkeit laden und Laufband starten (falls eingeblendet)
        try {
            const savedRssObj = JSON.parse(localStorage.getItem('clavisRssData'));
            if (savedRssObj && typeof savedRssObj.hidden === 'boolean') {
                rssTickerHidden = savedRssObj.hidden;
            }
        } catch (e) {}
        applyRssTickerVisibility(rssTickerHidden);
        getStoredTickerFeeds();
        try {
            localStorage.setItem('clavisRssFeeds', JSON.stringify(rssTickerFeeds));
        } catch (e) {}
        renderRssFeedList();
        if (!rssTickerHidden) {
            fetchAndDisplayFeeds();
        }

        // 3. AI & Wetter API-Schlüssel laden
        const savedAiApiKey = localStorage.getItem('clavisAiApiKey');
        if (savedAiApiKey) {
            const aiInput = document.getElementById('ai-api-key-input');
            if (aiInput) aiInput.value = savedAiApiKey;
        }
        const savedWeatherApiKey = localStorage.getItem('clavisWeatherApiKey');
        if (savedWeatherApiKey) {
            const weatherInput = document.getElementById('weather-api-key-input');
            if (weatherInput) weatherInput.value = savedWeatherApiKey;
        }

        // 4. Tabs & Widgets laden
        let savedData = null;
        try {
            savedData = JSON.parse(localStorage.getItem('clavisExplorerData'));
        } catch (e) {
            console.error('Fehler beim Lesen von clavisExplorerData:', e);
        }

        if (!savedData || !savedData.tabs || savedData.tabs.length === 0) {
            loadInitialStandardJsonOrDefaultTab();
            return;
        }

        isInitializingState = true;
        const currentMaxCols = getMaxFittingWidgetColumns();

        savedData.tabs.forEach(tabData => {
            const { newContent } = addTab(tabData.name, tabData.id, tabData.isActive, tabData.color);
            const widgetsContainer = newContent.querySelector('.widgets');
            widgetsContainer.innerHTML = ''; // Leere die Standard-Spalten

            // NEU: Lade die Spaltenstruktur exakt in die jeweilige Zielspalte ({ targetColumn: columnElement })
            if (tabData.columns && tabData.columns.length > 0) {
                tabData.columns.forEach(columnData => {
                    const columnElement = document.createElement('div');
                    columnElement.className = 'widget-column';
                    widgetsContainer.appendChild(columnElement);

                    columnData.widgets.forEach(widgetData => {
                        try {
                            // KORREKTUR: Übergibt { targetColumn: columnElement }, damit das Widget garantiert in seiner gespeicherten Spalte landet!
                            addWidget(newContent, {
                                type: widgetData.type,
                                name: widgetData.name,
                                color: widgetData.color,
                                height: widgetData.height,
                                content: widgetData.content, // für Notizen
                                notesFontSize: widgetData.notesFontSize, // für Notizen-Schriftgröße
                                bookmarks: widgetData.bookmarks, // für Lesezeichen
                                todos: widgetData.todos,
                                images: widgetData.images,
                                interval: widgetData.interval,
                                effect: widgetData.effect,
                                browserSlideshowData: widgetData.browserSlideshowData, // für Browser-Slideshow
                                history: widgetData.history, // für AI-Assistent
                                feeds: widgetData.feeds, // für RSS-Widget
                                ytRssData: widgetData.ytRssData, // YouTube RSS Feed Widget
                                ytCidData: widgetData.ytCidData, // YouTube Channel-ID Finder Widget
                                radioData: widgetData.radioData, // für Radio-Widget
                                audioPlayerData: widgetData.audioPlayerData, // für Audioplayer-Widget
                                diceData: widgetData.diceData, // für Frag den Würfel-Widget
                                timerStopwatchData: widgetData.timerStopwatchData, // für Timer/Stoppuhr-Widget
                                translatorData: widgetData.translatorData, // für Translator-Widget
                                videoPlayerData: widgetData.videoPlayerData, // für Videoplayer-Widget
                                calendarData: widgetData.calendarData, // für Kalender-Widget
                                calculatorData: widgetData.calculatorData // für Taschenrechner-Widget
                            }, { targetColumn: columnElement });
                        } catch (err) {
                            console.error("Fehler beim Wiederherstellen eines Widgets:", err);
                        }
                    });
                });
            } else if (tabData.widgets) { // Fallback für alte Daten ohne Spalten
                const columns = Array.from({ length: currentMaxCols }, () => {
                    const col = document.createElement('div');
                    col.className = 'widget-column';
                    widgetsContainer.appendChild(col);
                    return col;
                });
                tabData.widgets.forEach((widgetData, index) => {
                    const targetColumn = columns[index % currentMaxCols];
                    addWidget(newContent, {
                        type: 'bookmarks', // Alte Daten sind immer Lesezeichen-Widgets
                        name: widgetData.name,
                        color: widgetData.color,
                        height: widgetData.height,
                        bookmarks: widgetData.bookmarks
                    }, { targetColumn });
                });
            }

            // Kanonische Reihenfolge erfassen und Spalten an die aktuelle Bildschirmbreite anpassen
            // (Behebt auch bestehende Layouts, die zuvor bei schmalem 3-Spalten-Fenster gespeichert wurden und nun auf 4K geöffnet werden)
            const loadedColCount = tabData.savedMaxCols || (tabData.columns ? tabData.columns.length : currentMaxCols);
            syncCanonicalWidgets(newContent, loadedColCount);
            if (!tabData.savedMaxCols || tabData.savedMaxCols !== currentMaxCols) {
                rebalanceTabColumns(newContent, currentMaxCols);
            } else {
                ensureColumnElements(widgetsContainer, currentMaxCols);
                newContent.dataset.appliedMaxCols = String(currentMaxCols);
            }
        });

        isInitializingState = false;
        saveState();

        // Ensure at least one tab is active
        if (!document.querySelector('.tab.active')) {
            const firstTab = document.querySelector('.tab');
            if (firstTab) switchTab(firstTab);
        }

        // NEU: Status-Indikator initial auf "gespeichert" setzen
        if (statusIndicator) {
            statusIndicator.className = 'saved';
            statusIndicator.title = 'All changes saved';
        }

        // NEU: Speicherplatz-Anzeige initialisieren
        updateLocalStorageUsage();

        // WICHTIG: Header-Abstand sofort und nach dem nächsten Render-Frame aktualisieren (z.B. wenn Standard.json 2 Tab-Zeilen erzeugt hat)
        adjustContentForFixedHeader();
        requestAnimationFrame(() => {
            adjustContentForFixedHeader();
        });
    }

    // NEU: Lädt beim allerersten Start (wenn localStorage noch komplett leer ist) automatisch die Standard.json aus dem Hauptverzeichnis.
    // Ist Standard.json noch ein leerer Platzhalter (oder lokal per file:// blockiert), wird stattdessen ein normaler "Tab 1" angelegt.
    async function loadInitialStandardJsonOrDefaultTab() {
        const skipStandardLayout = localStorage.getItem('clavisSkipStandardJson') === 'true';
        if (skipStandardLayout) {
            try { localStorage.removeItem('clavisSkipStandardJson'); } catch (e) {}
            addTab('', '', true);
            adjustContentForFixedHeader();
            updateLocalStorageUsage();
            return;
        }
        try {
            const res = await fetch('Standard.json', { cache: 'no-store' });
            if (res.ok) {
                const stdData = await res.json();
                const hasFullExplorerData = stdData && stdData.explorerData && Array.isArray(stdData.explorerData.tabs) && stdData.explorerData.tabs.length > 0;
                const hasLegacyTabsData = stdData && Array.isArray(stdData.tabs) && stdData.tabs.length > 0;

                if (hasFullExplorerData || hasLegacyTabsData) {
                    const explorerPayload = hasFullExplorerData ? stdData.explorerData : { tabs: stdData.tabs };
                    localStorage.setItem('clavisExplorerData', JSON.stringify(explorerPayload));
                    if (stdData.rssData) {
                        localStorage.setItem('clavisRssData', JSON.stringify(stdData.rssData));
                        localStorage.setItem('clavisRssFeeds', JSON.stringify(stdData.rssData.feeds || []));
                        rssTickerFeeds = Array.isArray(stdData.rssData.feeds) ? stdData.rssData.feeds : null;
                    }
                    if (stdData.backgroundData) {
                        localStorage.setItem('clavisBackgroundData', JSON.stringify(stdData.backgroundData));
                    }
                    if (stdData.searchData) {
                        localStorage.setItem('clavisSearchData', JSON.stringify(stdData.searchData));
                    }
                    // WICHTIG: API-Schlüssel (aiApiKey / weatherApiKey) aus einer öffentlichen Standard.json werden bewusst NICHT übernommen!
                    loadState();
                    return;
                }
            }
        } catch (e) {
            // Falls Standard.json noch nicht befüllt ist oder per file:// geöffnet wurde, normal mit Standard-Tab starten
        }
        addTab('', '', true);
        updateLocalStorageUsage();
    }

    // --- NEU: HAUPTMENÜ & HINTERGRUND-STEUERUNG ---
    function setupMainMenuAndBackground() {
        const importInput = document.getElementById('import-data-input');
        const bgImageInput = document.getElementById('bg-image-input');
        const bgColorInput = document.getElementById('bg-color-input');
        const removeBgImageBtn = document.querySelector('[data-action="remove-bg-image"]');
        const aiApiKeyInput = document.getElementById('ai-api-key-input');

        importInput.addEventListener('change', importData);

        // Hintergrundbild ändern
        bgImageInput.addEventListener('change', (event) => {
            const file = event.target.files[0];
            if (!file) return;

            // NEU: Größenprüfung für das Hintergrundbild (Limit: 6000 KB = 6 MB)
            const maxSizeInBytes = 6000 * 1024;
            if (file.size > maxSizeInBytes) {
                alert(`The image is too large (${(file.size / 1024 / 1024).toFixed(2)} MB). The maximum allowed size is ${maxSizeInBytes / 1024 / 1024} MB.`);
                // Wichtig: Das Input-Feld zurücksetzen, damit dieselbe (zu große) Datei erneut ausgewählt werden kann, was sonst nicht ginge.
                bgImageInput.value = '';
                return;
            }

            const reader = new FileReader();
            reader.onload = (e) => {
                const imageUrl = e.target.result;
                const previousImage = currentBgImage;
                try {
                    // KORREKTUR: Nur noch einmal in clavisBackgroundData speichern statt doppelt!
                    localStorage.removeItem('clavisBgImage');
                    currentBgImage = imageUrl;
                    localStorage.setItem('clavisBackgroundData', JSON.stringify({
                        image: currentBgImage,
                        color: currentBgColor || '#070708'
                    }));
                    markAsDirty();
                    applyBackgroundImage(imageUrl);
                    saveState();
                } catch (error) {
                    console.error("Fehler beim Speichern des Hintergrundbildes:", error);
                    alert("The background image could not be saved. Your browser's storage may be full. Try using a smaller image or removing other data (e.g., from the slideshow).");
                    currentBgImage = previousImage;
                    applyBackgroundImage(previousImage || 'none');
                }
            };
            reader.readAsDataURL(file);
        });

        // RSS-Laufband ein-/ausblenden
        const rssTickerToggle = document.getElementById('rss-ticker-visible-toggle');
        if (rssTickerToggle) {
            rssTickerToggle.checked = !rssTickerHidden;
            rssTickerToggle.addEventListener('change', () => {
                rssTickerHidden = !rssTickerToggle.checked;
                applyRssTickerVisibility(rssTickerHidden);
                markAsDirty();
                saveState();
                if (!rssTickerHidden) {
                    fetchAndDisplayFeeds();
                }
            });
        }

        // Hintergrundfarbe ändern
        bgColorInput.addEventListener('input', (event) => {
            const color = event.target.value;
            currentBgColor = color;
            try { localStorage.setItem('clavisBgColor', color); } catch (e) {}
            applyBackgroundColor(color);
            markAsDirty();
            saveState();
        });

        // Hintergrundbild entfernen
        removeBgImageBtn.addEventListener('click', () => {
            currentBgImage = null;
            try { localStorage.removeItem('clavisBgImage'); } catch (e) {}
            applyBackgroundImage('none'); // Setzt das Bild zurück
            markAsDirty();
            saveState();
        });

        // NEU: API-Schlüssel sofort im localStorage aktualisieren (bzw. komplett entfernen, wenn das Feld geleert wird)
        aiApiKeyInput.addEventListener('input', () => {
            const val = aiApiKeyInput.value.trim();
            try {
                if (val) localStorage.setItem('clavisAiApiKey', val);
                else localStorage.removeItem('clavisAiApiKey');
            } catch (e) {}
            updateLocalStorageUsage();
        });

        // NEU: OpenWeatherMap API-Schlüssel sofort aktualisieren (bzw. entfernen, wenn geleert) und Wetteranzeige aktualisieren
        const weatherApiKeyInput = document.getElementById('weather-api-key-input');
        if (weatherApiKeyInput) {
            weatherApiKeyInput.addEventListener('input', () => {
                const val = weatherApiKeyInput.value.trim();
                try {
                    if (val) localStorage.setItem('clavisWeatherApiKey', val);
                    else localStorage.removeItem('clavisWeatherApiKey');
                } catch (e) {}
                updateLocalStorageUsage();
                clearTimeout(weatherApiKeyInput.saveTimeout);
                weatherApiKeyInput.saveTimeout = setTimeout(() => {
                    if (typeof window.refreshClavisWeather === 'function') {
                        window.refreshClavisWeather();
                    }
                }, 400);
            });
        }
    }

    function toggleMainMenu() {
        const panel = document.getElementById('main-menu-panel');
        const isVisible = panel.style.display === 'block';
        closeAllMenus(); // Schließt zuerst alle anderen Menüs
        panel.style.display = isVisible ? 'none' : 'block';

        // NEU: Speicherplatz-Anzeige aktualisieren, wenn das Menü geöffnet wird
        if (!isVisible) {
            updateLocalStorageUsage();
        }
    }

    // NEU: Funktion zur Berechnung und Anzeige des belegten Speicherplatzes
    function updateLocalStorageUsage() {
        const displayElement = document.getElementById('storage-usage-display');
        if (!displayElement) return;

        let totalBytes = 0;
        // Iteriere über alle Einträge im localStorage
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            const value = localStorage.getItem(key);
            if (key && value) {
                // JavaScript-Strings sind UTF-16, also 2 Bytes pro Zeichen.
                totalBytes += (key.length + value.length) * 2;
            }
        }

        const totalKB = totalBytes / 1024;
        const totalMB = totalKB / 1024;
        // Konservative Schätzung des Limits (meist 5-10 MB). Wir zeigen es gegen 5 MB an.
        const limitMB = 5;

        displayElement.textContent = totalMB >= 1 ? `${totalMB.toFixed(2)} MB / ~${limitMB} MB` : `${totalKB.toFixed(1)} KB / ~${limitMB * 1024} KB`;
    }

    function exportData() {
        // Ensure latest state (including YouTube feeds, sorting, volume) is saved to localStorage
        saveState();

        // Collect all relevant data from localStorage
        const explorerData = localStorage.getItem('clavisExplorerData');
        const rssData = localStorage.getItem('clavisRssData');
        const backgroundData = localStorage.getItem('clavisBackgroundData');
        const aiApiKey = localStorage.getItem('clavisAiApiKey');
        const weatherApiKey = localStorage.getItem('clavisWeatherApiKey');
        const ytRssReadIds = localStorage.getItem('clavisYtRssReadIds');
        const ytRssHiddenIds = localStorage.getItem('clavisYtRssHiddenIds');

        if (!explorerData) {
            alert('There is no main data available to export.');
            return;
        }

        // Create a comprehensive backup object
        const searchDataRaw = localStorage.getItem('clavisSearchData');
        const fullBackup = {
            explorerData: JSON.parse(explorerData),
            rssData: rssData ? JSON.parse(rssData) : { feeds: getStoredTickerFeeds() },
            backgroundData: backgroundData ? JSON.parse(backgroundData) : { image: currentBgImage, color: currentBgColor },
            searchData: searchDataRaw ? JSON.parse(searchDataRaw) : null,
            aiApiKey: aiApiKey || null,
            weatherApiKey: weatherApiKey || null,
            ytRssReadIds: ytRssReadIds ? JSON.parse(ytRssReadIds) : [],
            ytRssHiddenIds: ytRssHiddenIds ? JSON.parse(ytRssHiddenIds) : []
        };

        const blob = new Blob([JSON.stringify(fullBackup, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `clavis_explorer_backup_${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
        closeAllMenus();
    }

    function importData(event) {
        const file = event.target.files[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = function(e) {
            try {
                const importedData = JSON.parse(e.target.result);

                // NEUE LOGIK: Prüfe, ob es sich um ein neues, umfassendes Backup handelt
                if (importedData && importedData.explorerData) {
                    // Entferne doppelten Speicherfresser vor dem Import
                    try { localStorage.removeItem('clavisBgImage'); } catch (err) {}
                    localStorage.setItem('clavisExplorerData', JSON.stringify(importedData.explorerData));
                    if (importedData.rssData) {
                        localStorage.setItem('clavisRssData', JSON.stringify(importedData.rssData));
                        localStorage.setItem('clavisRssFeeds', JSON.stringify(importedData.rssData.feeds || []));
                    }
                    if (importedData.backgroundData) localStorage.setItem('clavisBackgroundData', JSON.stringify(importedData.backgroundData));
                    if (importedData.searchData) localStorage.setItem('clavisSearchData', JSON.stringify(importedData.searchData));
                    if (importedData.aiApiKey) localStorage.setItem('clavisAiApiKey', importedData.aiApiKey);
                    if (importedData.weatherApiKey) localStorage.setItem('clavisWeatherApiKey', importedData.weatherApiKey);
                    if (Array.isArray(importedData.ytRssReadIds)) localStorage.setItem('clavisYtRssReadIds', JSON.stringify(importedData.ytRssReadIds));
                    if (Array.isArray(importedData.ytRssHiddenIds)) localStorage.setItem('clavisYtRssHiddenIds', JSON.stringify(importedData.ytRssHiddenIds));
                    alert('Full backup imported successfully! The page will now reload.');
                    location.reload();
                } else if (importedData && importedData.tabs) {
                    // FALLBACK: Es handelt sich um ein altes Backup, das nur Tab-Daten enthält
                    localStorage.setItem('clavisExplorerData', e.target.result);
                    alert('Legacy backup format (tabs & widgets only) imported. RSS and background settings remain unchanged. The page will now reload.');
                    location.reload();
                } else {
                    throw new Error("Unknown backup format.");
                }
            } catch (error) {
                alert('Import error: The file is not a valid JSON file or browser storage is insufficient.');
            }
        };
        reader.readAsText(file);
    }

    // NEU: Funktion zum Zurücksetzen auf Werkseinstellungen
    function resetAllSettings() {
        const confirmation = confirm(
            "Are you sure you want to permanently delete all settings, tabs, widgets, and data?\n\n" +
            "This action resets Clavis Explorer to factory defaults and cannot be undone."
        );

        if (confirmation) {
            // Alle Daten aus dem localStorage löschen und markieren, dass beim Neustart ein leerer Tab (ohne Standard.json) geladen wird.
            localStorage.clear();
            try { localStorage.setItem('clavisSkipStandardJson', 'true'); } catch (e) {}

            // Seite neu laden, um den Reset abzuschließen und mit einem sauberen Zustand zu starten.
            alert("All data has been deleted. The page will now reload.");
            location.reload();
        } else {
            closeAllMenus(); // Schließt das Menü, wenn der Vorgang abgebrochen wird.
        }
    }

    // NEU: Hilfsfunktionen zum Anwenden der Hintergrundstile
    function applyBackgroundImage(imageUrl) {
        // KORREKTUR: Zielt jetzt auf den body, um den Hintergrund global zu setzen.
        document.body.style.backgroundImage = (!imageUrl || imageUrl === 'none') ? 'none' : `url('${imageUrl}')`;
    }

    function applyBackgroundColor(color) {
        // KORREKTUR: Zielt jetzt auf den body, um den Hintergrund global zu setzen.
        document.body.style.backgroundColor = color;
    }

    function applyRssTickerVisibility(hidden) {
        document.body.classList.toggle('rss-ticker-hidden', !!hidden);
        const rssTickerToggle = document.getElementById('rss-ticker-visible-toggle');
        if (rssTickerToggle) {
            rssTickerToggle.checked = !hidden;
        }
    }

    // --- NEU: RSS TICKER FUNCTIONALITY ---
    function setupRssTicker() {
        const settingsBtn = document.getElementById('rss-settings-btn');
        const settingsPanel = document.getElementById('rss-settings-panel');
        const addBtn = document.getElementById('rss-add-btn');
        const urlInput = document.getElementById('rss-url-input');

        settingsBtn.addEventListener('click', () => {
            settingsPanel.classList.toggle('show');
        });

        addBtn.addEventListener('click', () => {
            const url = urlInput.value.trim();
            if (url) {
                addRssFeed(url);
                urlInput.value = '';
            }
        });

        urlInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                const url = urlInput.value.trim();
                if (url) {
                    addRssFeed(url);
                    urlInput.value = '';
                }
            }
        });

        // NEU: Event-Listener für die Sichtbarkeit des Tabs (inkl. pageshow für iOS App-Switcher / BFCache).
        const handleAppReturnedVisible = () => {
            document.body.classList.toggle('tab-is-hidden', document.hidden);
            if (!document.hidden) {
                alarmAudioManager.resumeIfPossible();
                syncAllRunningTimers();
                checkDueTodos();
                checkDueCalendarEvents();
            }
        };
        document.addEventListener('visibilitychange', handleAppReturnedVisible);
        window.addEventListener('pageshow', handleAppReturnedVisible);

        // NEU: Event-Listener für den Fokus des Browser-Fensters.
        // Pausiert die Animation, wenn der Nutzer zu einem anderen Browserfenster oder Programm wechselt (spart CPU/GPU & Energie).
        window.addEventListener('blur', () => {
            document.body.classList.add('window-is-blurred');
        });
        window.addEventListener('focus', () => {
            document.body.classList.remove('window-is-blurred');
        });

        // Initialen Fokus- und Sichtbarkeits-Zustand direkt beim Laden prüfen
        document.body.classList.toggle('tab-is-hidden', document.hidden);
        document.body.classList.toggle('window-is-blurred', !document.hasFocus());

        // Automatische Aktualisierung des Laufbands alle 30 Minuten (nur wenn Tab sichtbar ist)
        setInterval(() => {
            if (!document.hidden) {
                fetchAndDisplayFeeds(true);
            }
        }, 30 * 60 * 1000);
    }

    function addRssFeed(url) {
        const feeds = getStoredTickerFeeds();
        if (!feeds.includes(url)) {
            feeds.push(url);
            rssTickerFeeds = feeds;
            saveState(); // Zuerst Zustand speichern (aktualisiert clavisRssData & clavisRssFeeds)
            renderRssFeedList();
            fetchAndDisplayFeeds(); // Feeds sofort neu laden
        }
    }

    function removeRssFeed(url) {
        let feeds = getStoredTickerFeeds();
        feeds = feeds.filter(feed => feed !== url);
        rssTickerFeeds = feeds;
        saveState(); // Zuerst Zustand speichern, damit auch eine leere Liste ([]) gespeichert bleibt
        renderRssFeedList();
        fetchAndDisplayFeeds(); // Feeds sofort neu laden
    }

    function renderRssFeedList() {
        const listElement = document.getElementById('rss-feed-list');
        if (!listElement) return;
        const feeds = getStoredTickerFeeds();
        listElement.innerHTML = '';
        feeds.forEach(url => {
            const li = document.createElement('li');
            li.textContent = url;
            const removeBtn = document.createElement('button');
            removeBtn.textContent = 'X';
            removeBtn.onclick = () => removeRssFeed(url);
            li.appendChild(removeBtn);
            listElement.appendChild(li);
        });
    }

    // Berechnet die Animationsdauer anhand einer konstanten Geschwindigkeit (70 Pixel pro Sekunde, wie in der Slideshow)
    function updateRssSpeed() {
        const tickerContent = document.getElementById('rss-ticker-content');
        if (!tickerContent) return;

        // Prüfe, ob der Ticker Inhalt hat und eine Breite > 0, um Fehler zu vermeiden
        if (tickerContent.children.length > 0 && tickerContent.scrollWidth > 0) {
            const pixelsPerSecond = 70; // Konstante Geschwindigkeit wie in der Slideshow

            // Distanz ist die Hälfte der Gesamtbreite (da die Einträge für eine nahtlose Schleife verdoppelt sind)
            const distance = tickerContent.scrollWidth / 2;
            const duration = distance / pixelsPerSecond;

            // WICHTIG: Ändere nur die Dauer, nicht die gesamte 'animation'-Eigenschaft.
            // So bleibt der 'animation-play-state' (z.B. bei Hover oder Fokusverlust) unberührt.
            tickerContent.style.animationDuration = `${duration}s`;

            // Stelle sicher, dass die Animation läuft, falls sie vorher (z.B. beim Laden) gestoppt war.
            if (tickerContent.style.animationName === 'none' || !tickerContent.style.animationName) {
                tickerContent.style.animationName = 'scroll-left';
            }
        }
    }

    async function fetchAndDisplayFeeds(forceRefresh = false) {
        const tickerContent = document.getElementById('rss-ticker-content');
        if (!tickerContent) return;

        if (rssRetryTimeoutId) {
            clearTimeout(rssRetryTimeoutId);
            rssRetryTimeoutId = null;
        }

        const feeds = getStoredTickerFeeds();
        if (feeds.length === 0) {
            tickerContent.innerHTML = 'No RSS feeds configured. Add one via the ⚙️ menu.';
            tickerContent.style.animationName = 'none'; // Animation stoppen
            return;
        }

        const renderTickerItems = (itemsToRender) => {
            const duplicatedItems = [...itemsToRender, ...itemsToRender];
            tickerContent.innerHTML = duplicatedItems
                .map(item => `<a href="${item.link}" target="_blank" rel="noopener noreferrer" class="rss-item"><span class="rss-source">[${item.feedTitle}]</span>${item.title}</a>`)
                .join('');
            requestAnimationFrame(() => {
                updateRssSpeed();
            });
        };

        // Falls bereits gecachte Nachrichten im Speicher (localStorage) vorhanden sind, zeige diese SOFORT an!
        let cachedPreviewItems = [];
        feeds.forEach(rawUrl => {
            const normUrl = normalizeRssUrl(rawUrl);
            if (rssFeedCache.has(normUrl)) {
                const cached = rssFeedCache.get(normUrl);
                if (cached && Array.isArray(cached.items)) {
                    cachedPreviewItems.push(...cached.items.map(item => ({
                        title: item.title,
                        link: item.link,
                        feedTitle: item.feedTitle || 'RSS'
                    })));
                }
            }
        });

        let hasRenderedInitialBatch = false;
        if (cachedPreviewItems.length > 0) {
            hasRenderedInitialBatch = true;
            cachedPreviewItems.sort(() => Math.random() - 0.5);
            renderTickerItems(cachedPreviewItems);
        } else {
            tickerContent.innerHTML = 'Loading news...';
            tickerContent.style.animationName = 'none'; // Animation pausieren während des Ladens
        }

        let allItems = [];

        // Lade die Feeds mit hoher Priorität (true) und zeige sofort die ersten eintreffenden Nachrichten an
        await Promise.all(feeds.map(async (url) => {
            try {
                const items = await fetchSingleRssFeed(url, forceRefresh, true);
                if (items && items.length > 0) {
                    const mapped = items.map(item => ({
                        title: item.title,
                        link: item.link,
                        feedTitle: item.feedTitle || 'RSS'
                    }));
                    allItems.push(...mapped);

                    // Sofort beim ersten erfolgreichen Feed das Laufband starten
                    if (!hasRenderedInitialBatch) {
                        hasRenderedInitialBatch = true;
                        renderTickerItems(allItems);
                    }
                }
            } catch (e) {
                console.error(`Fehler beim Abrufen des Feeds: ${url}`, e);
            }
        }));

        if (allItems.length === 0) {
            if (!hasRenderedInitialBatch) {
                tickerContent.innerHTML = 'Connecting to news feeds (automatic retry in 10 seconds)...';
                tickerContent.style.animationName = 'none';
                // Automatisch alle 10 Sekunden erneut versuchen, falls der Proxy-Server gerade langsam antwortet
                rssRetryTimeoutId = setTimeout(() => {
                    if (!document.hidden) {
                        fetchAndDisplayFeeds(true);
                    }
                }, 10000);
            }
            return;
        }

        // Nachdem alle Feeds geladen sind, alle Nachrichten für mehr Abwechslung mischen und final darstellen
        allItems.sort(() => Math.random() - 0.5);
        renderTickerItems(allItems);
    }

    // --- PWA: INSTALL PROMPT, SERVICE WORKER REGISTRATION & UPDATE BANNER ---
    function isRunningAsStandalonePwa() {
        return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    }

    function updatePwaInstallButtonVisibility() {
        const installBtn = document.querySelector('[data-action="install-pwa"]');
        if (!installBtn) return;
        installBtn.hidden = !deferredPwaInstallPrompt || isRunningAsStandalonePwa();
    }

    async function triggerPwaInstall() {
        const mainMenuPanel = document.getElementById('main-menu-panel');
        if (mainMenuPanel) {
            mainMenuPanel.style.display = 'none';
        }
        if (!deferredPwaInstallPrompt) {
            updatePwaInstallButtonVisibility();
            return;
        }
        try {
            deferredPwaInstallPrompt.prompt();
            await deferredPwaInstallPrompt.userChoice;
        } catch (err) {
            console.warn('PWA install prompt could not be completed:', err);
        } finally {
            deferredPwaInstallPrompt = null;
            earlyDeferredPwaInstallPrompt = null;
            updatePwaInstallButtonVisibility();
        }
    }

    function setupPwa() {
        const updateBanner = document.getElementById('pwa-update-banner');
        const updateReloadBtn = document.getElementById('pwa-update-reload-btn');
        const updateDismissBtn = document.getElementById('pwa-update-dismiss-btn');

        const showUpdateBanner = (worker) => {
            if (worker) {
                waitingServiceWorker = worker;
            }
            const updateNewsBanner = document.getElementById('update-news-banner');
            if (updateNewsBanner) {
                updateNewsBanner.hidden = true;
            }
            if (updateBanner) {
                updateBanner.hidden = false;
            }
        };

        const hideUpdateBanner = () => {
            if (updateBanner) {
                updateBanner.hidden = true;
            }
        };

        // Install prompt listeners
        updatePwaInstallButtonVisibility();
        window.addEventListener('beforeinstallprompt', (event) => {
            event.preventDefault();
            deferredPwaInstallPrompt = event;
            earlyDeferredPwaInstallPrompt = event;
            updatePwaInstallButtonVisibility();
        });

        window.addEventListener('appinstalled', () => {
            deferredPwaInstallPrompt = null;
            earlyDeferredPwaInstallPrompt = null;
            updatePwaInstallButtonVisibility();
        });

        if (updateReloadBtn) {
            updateReloadBtn.addEventListener('click', () => {
                const targetWorker = waitingServiceWorker || (pwaSwRegistration && pwaSwRegistration.waiting);
                if (targetWorker) {
                    updateReloadBtn.disabled = true;
                    targetWorker.postMessage({ type: 'SKIP_WAITING' });
                } else {
                    window.location.reload();
                }
            });
        }

        if (updateDismissBtn) {
            updateDismissBtn.addEventListener('click', () => {
                hideUpdateBanner();
            });
        }

        // Only register the Service Worker over HTTPS or localhost
        const hostname = window.location.hostname;
        const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
        const isSecureOrigin = window.location.protocol === 'https:' || isLocalhost;

        if (!('serviceWorker' in navigator) || !isSecureOrigin) {
            return;
        }

        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (isReloadingForPwaUpdate) return;
            isReloadingForPwaUpdate = true;
            window.location.reload();
        });

        const registerServiceWorker = async () => {
            try {
                const registration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
                pwaSwRegistration = registration;

                // Show update banner if a new worker is already waiting
                if (registration.waiting && navigator.serviceWorker.controller) {
                    showUpdateBanner(registration.waiting);
                }

                // Listen for newly installed updates
                registration.addEventListener('updatefound', () => {
                    const newWorker = registration.installing;
                    if (!newWorker) return;

                    newWorker.addEventListener('statechange', () => {
                        if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                            showUpdateBanner(newWorker);
                        }
                    });
                });

                // Check for updates whenever the user returns to the app/tab
                document.addEventListener('visibilitychange', () => {
                    if (document.visibilityState === 'visible') {
                        registration.update().catch(() => {});
                    }
                });
            } catch (err) {
                console.warn('Service Worker registration failed:', err);
            }
        };

        if (document.readyState === 'complete') {
            registerServiceWorker();
        } else {
            window.addEventListener('load', registerServiceWorker, { once: true });
        }
    }

    function setupUpdateNews() {
        const STORAGE_KEY = 'clavisLastSeenUpdateNewsId';
        const entries = Array.isArray(window.CLAVIS_UPDATE_NEWS) ? window.CLAVIS_UPDATE_NEWS : [];
        const latestEntry = entries.length > 0 && entries[0] && typeof entries[0] === 'object' ? entries[0] : null;
        const latestId = latestEntry && latestEntry.id ? String(latestEntry.id) : '';

        const mainMenuBtn = document.getElementById('main-menu-btn');
        const mainMenuPanel = document.getElementById('main-menu-panel');
        const menuLink = document.getElementById('menu-update-news-link');
        const menuBadge = document.getElementById('menu-update-news-badge');
        const newsBanner = document.getElementById('update-news-banner');
        const newsBannerText = document.getElementById('update-news-banner-text');
        const newsBannerOpenBtn = document.getElementById('update-news-banner-open-btn');
        const newsBannerDismissBtn = document.getElementById('update-news-banner-dismiss-btn');
        const pwaUpdateBanner = document.getElementById('pwa-update-banner');
        const modal = document.getElementById('update-news-modal');
        const modalBody = document.getElementById('update-news-modal-body');
        const modalCloseBtn = document.getElementById('update-news-modal-close-btn');
        const modalOkBtn = document.getElementById('update-news-modal-ok-btn');

        const getStorageItem = (key) => {
            try {
                return localStorage.getItem(key);
            } catch (err) {
                return null;
            }
        };

        const setStorageItem = (key, value) => {
            try {
                localStorage.setItem(key, value);
            } catch (err) {
                // Ignore storage write errors in restricted contexts
            }
        };

        const formatNewsDate = (isoDate) => {
            if (typeof isoDate !== 'string' || !isoDate.trim()) {
                return '';
            }
            const match = isoDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
            if (!match) {
                return isoDate.trim();
            }
            const year = Number(match[1]);
            const month = Number(match[2]) - 1;
            const day = Number(match[3]);
            const parsed = new Date(year, month, day);
            if (Number.isNaN(parsed.getTime())) {
                return isoDate.trim();
            }
            try {
                return parsed.toLocaleDateString('en-US', {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric'
                });
            } catch (err) {
                return isoDate.trim();
            }
        };

        const clearUnreadIndicators = () => {
            if (mainMenuBtn) {
                mainMenuBtn.classList.remove('has-update-news');
            }
            if (menuBadge) {
                menuBadge.hidden = true;
            }
            if (newsBanner) {
                newsBanner.hidden = true;
            }
        };

        const markLatestAsSeen = () => {
            if (latestId) {
                setStorageItem(STORAGE_KEY, latestId);
            }
            clearUnreadIndicators();
        };

        let isModalRendered = false;
        const renderModalEntries = () => {
            if (!modalBody || isModalRendered) {
                return;
            }
            modalBody.textContent = '';

            if (entries.length === 0) {
                const emptyState = document.createElement('p');
                emptyState.className = 'update-news-empty';
                emptyState.textContent = 'No update news available yet.';
                modalBody.appendChild(emptyState);
                isModalRendered = true;
                return;
            }

            entries.forEach((entry, index) => {
                if (!entry || typeof entry !== 'object') {
                    return;
                }

                const article = document.createElement('article');
                article.className = index === 0 ? 'update-news-entry is-latest' : 'update-news-entry';

                const meta = document.createElement('div');
                meta.className = 'update-news-entry-meta';

                if (entry.version) {
                    const versionPill = document.createElement('span');
                    versionPill.className = 'update-news-version-pill';
                    versionPill.textContent = String(entry.version);
                    meta.appendChild(versionPill);
                }

                if (index === 0) {
                    const latestTag = document.createElement('span');
                    latestTag.className = 'update-news-latest-tag';
                    latestTag.textContent = 'Latest';
                    meta.appendChild(latestTag);
                }

                const formattedDate = formatNewsDate(entry.date);
                if (formattedDate) {
                    const dateSpan = document.createElement('span');
                    dateSpan.className = 'update-news-entry-date';
                    dateSpan.textContent = formattedDate;
                    meta.appendChild(dateSpan);
                }

                article.appendChild(meta);

                if (entry.title) {
                    const titleEl = document.createElement('h4');
                    titleEl.className = 'update-news-entry-title';
                    titleEl.textContent = String(entry.title);
                    article.appendChild(titleEl);
                }

                if (Array.isArray(entry.items) && entry.items.length > 0) {
                    const listEl = document.createElement('ul');
                    listEl.className = 'update-news-entry-list';
                    entry.items.forEach((itemText) => {
                        if (typeof itemText !== 'string' || !itemText.trim()) {
                            return;
                        }
                        const li = document.createElement('li');
                        li.textContent = itemText;
                        listEl.appendChild(li);
                    });
                    if (listEl.childNodes.length > 0) {
                        article.appendChild(listEl);
                    }
                }

                modalBody.appendChild(article);
            });

            isModalRendered = true;
        };

        const openUpdateNewsModal = () => {
            if (mainMenuPanel) {
                mainMenuPanel.style.display = 'none';
            }
            renderModalEntries();
            if (modal) {
                modal.hidden = false;
            }
            if (modalBody) {
                modalBody.scrollTop = 0;
            }
            markLatestAsSeen();
            if (modalCloseBtn) {
                modalCloseBtn.focus();
            }
        };

        const closeUpdateNewsModal = () => {
            if (modal) {
                modal.hidden = true;
            }
        };

        if (menuLink) {
            menuLink.addEventListener('click', (event) => {
                // Keep Ctrl/Cmd/Shift/Alt-click and middle-click opening update-news.html in a new tab
                if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
                    return;
                }
                event.preventDefault();
                openUpdateNewsModal();
            });
        }

        if (newsBannerOpenBtn) {
            newsBannerOpenBtn.addEventListener('click', () => {
                openUpdateNewsModal();
            });
        }

        if (newsBannerDismissBtn) {
            newsBannerDismissBtn.addEventListener('click', () => {
                markLatestAsSeen();
            });
        }

        if (modalCloseBtn) {
            modalCloseBtn.addEventListener('click', closeUpdateNewsModal);
        }

        if (modalOkBtn) {
            modalOkBtn.addEventListener('click', closeUpdateNewsModal);
        }

        if (modal) {
            modal.addEventListener('click', (event) => {
                if (event.target === modal) {
                    closeUpdateNewsModal();
                }
            });
        }

        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && modal && !modal.hidden) {
                closeUpdateNewsModal();
            }
        });

        window.addEventListener('storage', (event) => {
            if (event.key === STORAGE_KEY && latestId && event.newValue === latestId) {
                clearUnreadIndicators();
            }
        });

        // Unread detection (runs BEFORE loadState() writes clavisExplorerData for brand-new users)
        if (latestId) {
            const lastSeenId = getStorageItem(STORAGE_KEY);
            const hasExistingUserData = getStorageItem('clavisExplorerData') !== null;

            if (!lastSeenId && !hasExistingUserData) {
                // Brand-new user: store latest ID silently so no badge or banner appears on first visit
                setStorageItem(STORAGE_KEY, latestId);
                clearUnreadIndicators();
            } else if (lastSeenId !== latestId) {
                if (mainMenuBtn) {
                    mainMenuBtn.classList.add('has-update-news');
                }
                if (menuBadge) {
                    menuBadge.hidden = false;
                }
                if (newsBanner && (!pwaUpdateBanner || pwaUpdateBanner.hidden)) {
                    if (newsBannerText) {
                        const summaryParts = [];
                        if (latestEntry.version) {
                            summaryParts.push(String(latestEntry.version));
                        }
                        if (latestEntry.title) {
                            summaryParts.push(String(latestEntry.title));
                        }
                        newsBannerText.textContent = summaryParts.length > 0
                            ? `Update News (${summaryParts.join(' – ')})`
                            : 'New Update News available.';
                    }
                    newsBanner.hidden = false;
                }
            } else {
                clearUnreadIndicators();
            }
        }
    }
});
