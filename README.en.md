# Bookmark Radar

> Scan your browser bookmarks, extract the latest chapters of novels/manga, detect dead links and duplicates, and generate a categorized briefing report.

[中文版](README.md) | [English](README.en.md)

![Manifest V3](https://img.shields.io/badge/Manifest-V3-blue)
![Chrome Extension](https://img.shields.io/badge/Chrome-Extension-green)
![License](https://img.shields.io/badge/license-MIT-blue)

## Screenshots

| Scan | Report | Cleanup |
|:---:|:---:|:---:|
| ![Scan](promo/screenshots/en/1-scan.png) | ![Report](promo/screenshots/en/2-report.png) | ![Cleanup](promo/screenshots/en/3-cleanup.png) |

## Features

- **Full scan + concurrency** — Reads all bookmarks and checks them with 1/3/5/10 concurrent tabs (default 1, last choice remembered); the toolbar badge shows live progress percentage
- **Smart cache** — Ordinary pages expire after 30 days and missing pages after 3 days. Retry temporary failures on the next scan. Force bypasses the cache. Cache and duplicate checks distinguish trailing slashes.
- **Directory protection** — Recheck saved directories every scan. On network errors, challenges, missing pages or failed detection, show the saved chapter with a warning. Hover for timestamps, reason and failure count. Use **Remove directory protection** to reclassify the URL on the next scan. Only unprotected missing pages count as possibly broken.
- **Chapter update detection** — Compares against the previous chapter snapshot; bookmarks with new chapters are highlighted, and the report page can filter "updates only"
- **Silent background** — Worker tabs live in a collapsed tab group and never interrupt your browsing
- **Directory detection** — Automatically recognizes novel/manga directory pages (Chinese / English / Japanese chapter patterns) and extracts the last chapter with smart ordering detection
- **Grouped report** — Results grouped by status: success / network error / access denied / server error / timeout / human verification; viewable full-width in a dedicated report tab
- **Bookmark cleanup** — Detects dead links, load timeouts, duplicate bookmarks and empty folders; entries are clickable for manual confirmation, with batch deletion
- **Selective rescan** — Check entries on the report page (Shift range-select supported) to bypass the cache and rescan; results merge into the report in place
- **Reliable interruption** — Stop a scan at any time and instantly see partial results; auto-aborts (keeping progress) if a worker tab is closed accidentally
- **Configurable timeout** — Page load timeout is user-configurable (default 30s, 5–300s)
- **Human verification** — Detect Cloudflare and Chinese firewall pages. Check once per second through redirects until the configured timeout. Human verify brings the tab to the foreground. Uncheck it to wait in the background.
- **Export** — Copy as text / export JSON
- **Bilingual UI** — Automatically switches between Chinese and English based on the browser language

## Installation

1. Clone this repository:
   ```bash
   git clone https://github.com/firzen/bookmark-radar.git
   ```
2. Open `chrome://extensions/` and enable **Developer mode** (top right)
3. Click **Load unpacked** and select the project directory

## Usage

1. Click the toolbar icon and configure concurrency / timeout seconds (check **Force** to bypass the cache and re-scan; **Human verify** is checked by default — uncheck it to wait in the background)
2. Click **Start Scan**; you can **Stop** at any time to view partial results; the toolbar badge shows live progress
3. The popup shows a quick list of **extracted chapters**; click **Open Full Report ↗** for the full-width report and bookmark cleanup
4. In the report page, **check entries to rescan**, filter "updates only", or **Copy Text** / **Export JSON** to save the results

## Report Groups

| Group | Meaning |
|-------|---------|
| Directories including saved chapters | Current chapters or saved chapters with warnings |
| Success – not a directory | Page loaded fine but is not a directory page |
| Network error | DNS failure, connection refused/reset, etc. |
| Access denied / not found | 403 / 404 |
| Server error | 5xx server-side failures |
| Timeout | Page load exceeded the configured seconds (default 30; not cached, re-checked next scan) |
| HTTP access needs confirmation | When HTTP works, HTTPS fails and Chrome blocks navigation, the tab comes forward. Review the warning yourself. If you proceed within the configured timeout, scanning resumes. Otherwise rescan later. This result is neither cached for skipping nor marked as broken. |
| Human verification | Verification page (not cached; can be passed manually) |
| Unparseable | Blocked by CSP or unrecognized structure |

## Comparison with Bookmarks Clean Up

[Bookmarks Clean Up](https://chromewebstore.google.com/detail/bookmarks-clean-up/oncbjlgldmiagjophlhobkogeladjijl) is a pure cleanup tool; Bookmark Radar **combines content tracking and cleanup**.

| | Bookmarks Clean Up | Bookmark Radar |
|---|---|---|
| **Core** | Remove duplicates / dead links / empty folders | Latest-chapter tracking + cleanup in one |
| **Dead link detection** | HTTP status code only | Full page load + content analysis (catches "200 but dead" pages) |
| **Concurrency / cache** | None | Multi-tab concurrency + 30-day cache |
| **Output** | Cleanup list | Chapter briefing + cleanup suggestions (one-click delete) |
| **Typical user** | People with messy bookmarks | Novel/manga followers who also want healthy bookmarks |

**Latest chapter selection** favors the main series. The scanner uses consecutive numbers and common link patterns to filter isolated high numbers. Extras remain eligible when no regular chapters exist. Switching from an extra to the main series resets the baseline without an update badge.

## Filtering, selection and recovery

Click a summary card to filter by status. Search bookmark names, URLs, page titles and chapters. Shift selection and **Select visible** include only rows in expanded groups that match the filters. Hidden selections remain active for deletion and rescanning. Check the hidden count before deleting. Rescans skip folders and check each URL once.

The popup lists updates first, followed by entries with historical chapters and a failed check. Both views remember concurrency and timeout settings, show elapsed time and cache hits, and let you stop a scan.

The extension saves new results every 10 URLs or 3 seconds and saves the remainder on manual stop. After an unexpected shutdown it rebuilds a partial report from saved batches and caches. Rescan the last unsaved batch. If recovery fails, the extension keeps the checkpoint and retries before the next scan.

## Batch deletion and blog archives

Deletion runs once per ID. The report counts deleted, missing and failed items separately. Failed items stay selected with an explanation. Only empty folders can be deleted. Chapter detection skips blog archives, calendars and date-only labels. Scans discard date-only chapter histories and snapshots.

The popup chapter list places historical chapter entries with network errors or timeouts at the end.

## Network errors and backup domains

Full scans and selective rescans check one URL per hostname at a time. Temporary connection errors, timeouts and server errors no longer trigger automatic retries of the original URL. HTTP prompts and 404s do not trigger failover.

Expand **Backup domains** in the popup. Enter one pair per line, e.g. `books.example.com=mirror.example.com`. Save to apply on the next scan. The default is empty. Clear and save to disable. Use trusted sites only because the alternate host receives the path. URLs with credentials, non-default ports, query strings or fragments are excluded. When the original site has a temporary failure, human verification times out or redirects loop, the extension checks the configured backup once and accepts only valid chapters. The bookmark and cache key keep the original URL.

Report **Details** lists the time, duration, background HTTP code when available, and outcome of each original and backup check. Loading stops after four commits of the same top-level URL within eight seconds. After verification times out, up to one tab per host per scan stays open for inspection. Rescan the bookmark after manual verification.

## How HTTP bookmarks are checked

The extension fetches the HTML of HTTP bookmarks and parses it in an offscreen document without running site scripts. A valid chapter from a static directory completes the check and reduces HTTP prompts.

Ordinary pages, dynamic directories, verification pages and parsing failures continue in a real tab. You decide whether to proceed at Chrome security prompts. The offscreen document closes after the scan.

## Architecture

```
bookmark-radar/
├── manifest.json              # MV3 extension config
├── _locales/                  # Bilingual copy (chrome.i18n)
├── background/
│   ├── service-worker.js      # Entry: message routing and global config
│   ├── static-parser.js       # Offscreen document management
│   ├── checker.js             # Per-bookmark pipeline (static fetch → navigate → inject → challenge retry → fallback)
│   ├── scan-runner.js         # Concurrency scheduling & progress (shared by full scan and rescan)
│   ├── cache-store.js         # Directory protection and cache storage
│   └── report-store.js        # Report assembly and cleanup
├── offscreen/                 # Static HTML parsing
├── content/
│   └── extractor.js           # Injected script (chapter extraction + directory recognition)
├── shared/
│   ├── classifier.js          # Single source of truth for classification (challenge/error markers, cache rules)
│   ├── renderer.js            # Report rendering and text export
│   ├── scan-ui.js             # Shared scan controls
│   └── i18n.js                # i18n helpers
├── popup/                     # Popup UI (scan controls + chapter quick list)
├── report/                    # Full report page (selective rescan + cleanup + export)
└── icons/
```

### Core flow

```
Start scan (optionally bypass cache with Force)
    ↓
Load valid cache entries and count skipped bookmarks toward progress
    ↓
Create N background tabs + collapsed tab group; uncached bookmarks grouped by host
    ↓
Extract static HTTP chapters or load and inspect a real tab → checkpoint batches, then save caches at the end
    ↓
Compare chapter snapshots → mark entries with new chapters as chapterChanged
    ↓
Complete / stop / error → close tabs, clear badge → render report (popup + report page)
```

### Directory recognition algorithm

Multi-signal scoring:

| Signal | Condition | Weight |
|--------|-----------|--------|
| Chapter link ratio | >50% / >30% / >15% | +3 / +2 / +1 |
| Chapter link count | >50 / >20 / >10 | +3 / +2 / +1 |
| List container | ul/ol or class contains chapter/list | +1 |

Score ≥ 3 and ≥ 5 chapter links → directory page. Supported patterns: `第X章/话/回/集` (incl. Chinese numerals), `Chapter X`, `Vol.X`, `Ep.X`, `第X話`, plain numbers `001`, etc.

## Permissions

| Permission | Purpose |
|------------|---------|
| `bookmarks` | Read browser bookmarks |
| `storage` | Cache scan results |
| `tabGroups` | Create the collapsed tab group |
| `scripting` | Inject the extraction script into pages |
| `offscreen` | Parse HTTP bookmark HTML in an offscreen document |
| `webNavigation` | Watch tab navigation to capture network-layer errors (DNS / connection / SSL) |
| `<all_urls>` | Allow visiting any bookmarked URL |

> This extension never uploads any data; all processing happens locally.

## Development

No build tools required — plain vanilla JavaScript. Edit the source and hit refresh in `chrome://extensions/`.

Debug entry points:
- Service Worker: `chrome://extensions/` → click the "Service Worker" link
- Popup: right-click the popup → "Inspect"

## Repository

- GitHub: <https://github.com/firzen/bookmark-radar>

## License

MIT
