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
 * 3. IMPORTANT: Also bump CACHE_NAME in sw.js (e.g., 'clavis-explorer-en-v8' -> 'v9')
 *    so installed PWAs immediately pick up the updated changelog and app files.
 * ============================================================================
 */

window.CLAVIS_UPDATE_NEWS = [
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
