/*
 * ============================================================================
 * Clavis Explorer – Update News (Changelog)
 * ============================================================================
 *
 * HOW TO ADD A NEW UPDATE ENTRY (Copy-Paste Template):
 *
 * 1. Always insert new entries at the VERY TOP of the array below (newest first!).
 * 2. Copy the template block, uncomment it, and fill in id, date, version, title, and items:
 *
 *    {
 *        id: '2027-01-15-short-unique-slug',   // Unique ID (change for every update so the "NEW" badge appears)
 *        date: '2027-01-15',                   // Release date in YYYY-MM-DD format
 *        version: 'v1.0.5',                    // Version label shown in the pill badge
 *        title: 'Short headline for the update',
 *        items: [
 *            'First new feature or improvement.',
 *            'Second bug fix or adjustment.'
 *        ]
 *    },
 *
 * 3. IMPORTANT: Also bump CACHE_NAME in sw.js (e.g., 'clavis-explorer-en-v9' -> 'v10')
 *    so installed PWAs immediately pick up the updated changelog and app files.
 * ============================================================================
 */

window.CLAVIS_UPDATE_NEWS = [
    {
        id: '2026-12-25-yt-vmusic-flow-widget',
        date: '2026-12-25',
        version: 'v1.0.9',
        title: 'New YT-VMusic Flow Widget (YouTube-Video Music Flow Player) & Uninterrupted Playback',
        items: [
            'Added the new standalone "YT-VMusic Flow" music player widget (available via Tab menu → "Widget Templates") for endless music flows powered by the official YouTube Data API v3 and the official 16:9 YouTube IFrame Player (with iOS inline playback).',
            'Added a dedicated input field for your own free YouTube Data API v3 key directly in the main menu under "Menu Options" (including local storage, JSON backup export/import, and a smart 24-hour search cache to conserve daily API quota).',
            'Added a compact 3-way player mode toggle right in the widget header ("🔒 Privacy" via youtube-nocookie.com → "▶ YT Account" via youtube.com → "📱 YT App" to send the entire loaded Flow queue of up to 50 tracks directly to the YouTube app for background playback & YouTube Premium), alongside full transport, seekbar, and volume controls (including mouse wheel support).',
            'iOS/iPadOS Note (YT-App Mode): Because Safari and iOS PWAs block third-party cookies in embedded web players for privacy reasons (ITP), an active YouTube Premium subscription cannot be detected in \'YT Account\' mode on iOS. Using the new \'YT-App\' mode, you can open your entire loaded Flow queue (up to 50 tracks) directly in the native YouTube app for ad-free YouTube Premium playback, including background audio.',
            'Uninterrupted playback during layout changes: active YouTube widgets (YT-VMusic Flow & YouTube RSS Feed) now keep playing seamlessly—or resume at the exact saved timestamp on Safari/iOS—when maximizing/resizing the window, rotating the device, or rearranging widgets via drag & drop (including iOS/iPadOS touch drag).',
            'Collapsible Flow menus (compactly collapsed by default) for all 15 Moods & Occasions and all 26 Genres with multi-selection, diverse multi-genre & mood mixing (round-robin across multiple combinations), complexity buttons (1–5) next to all three shuffle buttons (🔀), and a clickable status indicator (Green/Amber/Red) to actively load and reshuffle.',
            'Built-in Flow extras: Discovery Mix slider (❤️ Favorites ↔ ✨ 100% New), track length filter (≤10m / ≤6m / All) to block hour-long mixes & Shorts with artist interleaving, optional AI music filter (AI / AI✕), local ❤️ Favorites list, 🚫 local blocklist for individual tracks or entire channels, and automatic skipping of non-embeddable videos.'
        ]
    },
    {
        id: '2026-12-23-ios-yt-app-mode-and-tv-toolbar-fix',
        date: '2026-12-23',
        version: 'v1.0.8',
        title: 'iOS/iPadOS Optimizations: New "📱 YT App" Mode for YouTube Premium & TV Widget Toolbar Fix',
        items: [
            'Added a third player mode ("📱 YT App") to the YouTube RSS Feed Widget (the toggle now cycles through three modes: "🔒 Privacy" ↔ "▶ YT Account" ↔ "📱 YT App", synced with the Expanded / Theater view and saved per widget).',
            'Background for iOS/iPadOS users: Due to Apple WebKit privacy and security restrictions (blocking third-party cookies in embedded iframes and isolated storage for Home Screen PWAs), an embedded YouTube player on iOS/iPadOS cannot technically detect an active YouTube Premium subscription reliably — unlike on PC or Android.',
            'With the new "📱 YT App" mode, tapping any video opens it directly in the native YouTube app (or on YouTube in the browser) so videos play reliably ad-free with your YouTube Premium subscription on iPhone and iPad — including Picture-in-Picture and background playback — while Clavis Explorer continues to automatically mark the video as read.',
            'TV/Video Player Widget: Fixed a display issue in the top button bar on iOS/iPadOS — the four buttons (+ Files, + Folder, 🎬 Videos, 📺 TV Channels) now scale cleanly to the widget width so "📺 TV Channels" is no longer cut off on the right.'
        ]
    },
    {
        id: '2026-12-19-youtube-player-mode-toggle',
        date: '2026-12-19',
        version: 'v1.0.7',
        title: 'YouTube RSS Feed Widget: Privacy Mode & YouTube Account / Premium Toggle',
        items: [
            'Added a new toggle button ("🔒 Privacy" ↔ "▶ YT Account") right next to the Shorts filter in the YouTube RSS Feed Widget, synced with the Expanded / Theater view.',
            'In the default "🔒 Privacy" mode, the player continues loading in Privacy-Enhanced Mode via youtube-nocookie.com without setting tracking cookies beforehand.',
            'In "▶ YT Account" mode, the player switches to the standard YouTube embed (youtube.com) so your browser YouTube login and YouTube Premium subscription are recognized — ideal for watching videos ad-free with YouTube Premium. The setting is saved per widget and automatically resumes playback at your current video position when switching.'
        ]
    },
    {
        id: '2026-12-18-youtube-shuffle-autoplay-channel-id',
        date: '2026-12-18',
        version: 'v1.0.6',
        title: 'YouTube Shuffle & Autoplay + New YouTube Channel-ID Finder Widget',
        items: [
            'Added Shuffle and Autoplay toggle buttons next to the trash can icon in the YouTube RSS Feed Widget footer (and synced in the Expanded / Theater view), complete with saved settings and smart playback history.',
            'Seamless video transitions via YouTube IFrame loadVideoById inside the active player so automatic next-video playback works smoothly without reloading the player — optimized for desktop, Android, and iOS/iPadOS foreground PWAs.',
            'Added the new standalone YouTube Channel-ID Finder widget (available via Tab menu → "Widget Templates"): paste any YouTube channel URL, @handle, or video link to look up its UC… Channel-ID, copy it to the clipboard with one tap, and manage or clear your saved lookup history.'
        ]
    },
    {
        id: '2026-12-17-youtube-rss-widget',
        date: '2026-12-17',
        version: 'v1.0.5',
        title: 'New YouTube RSS Feed Widget with Built-In Player',
        items: [
            'Added a new standalone YouTube RSS Feed Widget (available via the Tab menu → "Widget Templates"), keeping the existing RSS Feed Widget untouched.',
            'Automatic RSS feed detection for YouTube channels (@handle, /channel/, /user/, /c/, video links, or UC ID) and playlists (playlist links or PL ID) right inside the Channel & Playlist Manager — including drag-and-drop reordering and A–Z sorting.',
            'Built-in Inoreader-style YouTube player directly inside the widget plus a toggleable Expanded View (split-view with player, video description, and video list) with channel/playlist filtering, sorting options, Shorts filter, and iOS/iPadOS inline playback & safe-area support.',
            'Familiar read/unread controls: videos can be struck through (automatically when played or manually via checkmark), hidden using the trash can button, and restored as unread at any time.'
        ]
    },
    {
        id: '2026-12-15-simultaneous-alarms',
        date: '2026-12-15',
        version: 'v1.0.4',
        title: 'Simultaneous Alarms, Longer Calendar Alert & Update News',
        items: [
            'Improved simultaneous Timer, Calendar, and To-Do alarms using multi-channel Web Audio playback with a robust HTML5 Audio fallback and mobile keep-alive for reliable iOS/iPadOS and mobile browser compatibility.',
            'Extended the Calendar alarm repeat interval to 6 seconds so the complete alarm tone plays cleanly from start to finish without being cut off.',
            'Added the new Update News (Changelog) system directly in the main menu, complete with unread indicators, an in-app overview modal, and a standalone full-page view.'
        ]
    },
    {
        id: '2026-11-28-release-v1-0',
        date: '2026-11-28',
        version: 'v1.0',
        title: 'Initial Release of Clavis Explorer RE v1.0',
        items: [
            'Customizable startpage & installable PWA with multiple tabs, dynamic multi-column widget layouts, drag-and-drop organization, custom backgrounds and colors, and full offline support.',
            'Built-in productivity widgets including Bookmarks (with Bookmark Finder), formatted Notes, To-Do lists with alarms, Calendar with appointments and reminders, Timer & Stopwatch, and Calculator.',
            'Rich media & information widgets including Web Radio with local audio recording, TV/Video Player (live HLS streams & local video files), Browser Slideshow & Picture Frame, Audio Player, Weather display, RSS News Ticker & RSS Feed widgets, Wikipedia Random Article, Translator with text-to-speech, Quote of the Day, Ask the Dice, and AI Assistant.',
            'Privacy-first design with 100% local data storage in your browser (localStorage & IndexedDB) and full JSON backup export and import.'
        ]
    }
];
