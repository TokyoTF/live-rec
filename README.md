<div>

# <img src="https://github.com/user-attachments/assets/2978fd6b-6846-4ebb-9eb6-6e2b5386fd10" width="48" /> Live Rec

### _Record live streams from your favorite platforms — automatically._

[![Electron][Electron-badge]][Electron-url]
[![Svelte][Svelte-badge]][Svelte-url]
[![Vite][Vite-badge]][Vite-url]
[![License: MIT][license-badge]](#)

[![Windows][windows-badge]](#)
[![Camsoda][camsoda-badge]](#sites-supported)
[![Chaturbate][chaturbate-badge]](#sites-supported)

</div>

---

## About

**Live Rec** is a desktop application built with Electron that automatically monitors and records live streams from multiple cam platforms. It runs in the system tray, detects when models go online, and starts recording — no manual intervention needed.

Beyond the GUI, an optional **Web Dashboard** lets you control recordings from your phone/TV browser while the app keeps running in the tray. See [Web Dashboard](#web-dashboard).

<details>
<summary><b>Why use Live Rec?</b></summary>

- **Set it and forget it** — add models to your list and the app handles the rest.
- **Resilient recordings** — MKV format means partial files are still playable, and recordings are finalized gracefully so duration/seek work in players like Jellyfin.
- **Multi-platform** — supports several sites from a single interface.
- **Smart splitting** — segments recorded around private/public transitions are merged into one file **with chapters** at each transition.
- **Per-model rules** — resolution cap, max duration, recording hours and retention per model.
- **Runs everywhere** — GUI and Web Dashboard share the same recording engine.

</details>

---

## Features

<table>
<tr>
<td width="50%">

### Core

- **Auto Recording** — starts when models go live
- **Manual Recording** — one-click start/stop
- **Auto Resume** — reconnects after disconnections
- **System Tray** — runs in background
- **Graceful finalize** — recordings end cleanly (duration + seek index intact)

</td>
<td width="50%">

### Tools

- **Mini Player** — floating preview with stats
- **Recording Stats** — codec, bitrate, FPS, resolution
- **Session Stats** — tracks daily/total recordings
- **Smart Folders** — auto-organized by model & date
- **Web Dashboard** — control from any browser on your network

</td>
</tr>
<tr>
<td>

### Settings

- Custom FFmpeg parameters
- Adjustable status check intervals
- Max recording file size (auto-split)
- Pause on private shows
- Per-model rules (sliders icon on each card)
- Retention cleanup (global + per-model)
- Jellyfin integration (.nfo + poster + library refresh)
- Backup / restore (config + reclist + calendar)

</td>
<td>

### Advanced

- Local proxy for Camsoda streams (master-based, keeps audio)
- Cloudflare bypass for protected sites (impit)
- Stripchat local HLS proxy (hardcoded pkey)
- Chaturbate proxy with merged live-window + prefetch (no expired segments)
- Bongacams proxy with merged window + prefetch
- Chapters at private/public transitions when merging segments
- Resilient reconnect lifecycle (pause on private, force stop)
- Web Dashboard API for automation
- Configurable date formats

</td>
</tr>
</table>

---

## Stats Panel

The built-in **Stats** panel provides comprehensive insights into your recording activity:

<table>
<tr>
<td width="50%">

### Overview

- **Online Count** — models currently live
- **Recording Count** — active recordings
- **Current Size** — total data being recorded
- **Total Sessions** — all-time recording count

</td>
<td width="50%">

### Today's Session

- **Recordings Today** — sessions completed today
- **Total Duration** — time spent recording today
- **Active Time** — total app uptime

</td>
</tr>
<tr>
<td>

### All Time

- **Total Duration** — cumulative recording time
- **Average Duration** — mean session length
- **Unique Models** — distinct models recorded
- **Favorite Model** — most recorded model
- **Total Data Recorded** — total GB captured

</td>
<td>

### Breakdowns

- **By Provider** — recordings, duration & size per site
- **By Model** — individual stats with progress bars
- Persistent across sessions (stored in config)

</td>
</tr>
</table>

---

## Sites Supported

| Site           | Status | Auto-Record | Notes                                                                 |
| :------------- | :----: | :---------: | :-------------------------------------------------------------------- |
| **Bongacams**  |   ✅   |     ✅      | impit (Cloudflare bypass) + local proxy with merged window (BCVProxy) |
| **Cam4**       |   ✅   |     ✅      | —                                                                     |
| **Camsoda**    |   ✅   |     ✅      | Local proxy; records from the master playlist so audio is kept        |
| **Chaturbate** |   ✅   |     ✅      | impit + local proxy (CBProxy) with merged window & prefetch           |
| **Dreamcam**   |   ❌   |      —      | Not implemented                                                       |
| **Stripchat**  |   ✅   |     ✅      | Local HLS proxy (StripchatProxy, hardcoded pkey)                      |

## Per-Model Rules & Retention

Click the **setting icon** on any model card to set rules for that model (stored in `reclist[].rules`):

- **Max height** — cap auto-recordings to a resolution (manual selection is untouched)
- **Max minutes** — auto-stop after N minutes (overrides the global limit)
- **Recording hours** — only auto-record between two hours (wraps midnight; manual REC always works)
- **Retention days / Keep last N** — per-model cleanup, overriding the global retention in Settings

Merged segments (e.g. after a private pause) get **MKV chapters** at each segment boundary when concatenated with mkvmerge or ffmpeg.

---

## Web Dashboard

Enable the **Web Dashboard** in Settings (port + optional token) to control Live Rec from any browser on your network while the app runs in the tray:

**Web Dashboard** features: collapsible icon sidebar (**Models** / **Stats**), live status with recording/online models always on top, search + status filters, thumbnails and REC/STOP controls, and a small JSON API:

| Endpoint                                                     | Description                                   |
| :----------------------------------------------------------- | :-------------------------------------------- |
| `GET /api/state`                                             | All models with real status + recording state |
| `GET /api/models?status=online\|recording\|private\|offline` | Filtered model list                           |
| `GET /api/stats`                                             | Counts, active size, uptime                   |
| `POST /api/start` / `/api/stop`                              | `{ "nametag": "...", "provider": "..." }`     |
| `POST /api/add` / `/api/remove`                              | Manage the model list                         |
| `POST /api/shutdown`                                         | Quit the app                                  |

> [!TIP]
> Set `LIVE_REC_HOME` to relocate the data folder (config, calendar, logs) — handy for portable installs or running an isolated instance.

## Platform Support

| Platform                                                                              | Status |
| :------------------------------------------------------------------------------------ | :----: |
| <img src="https://cdn-icons-png.flaticon.com/512/220/220215.png" width="16"/> Windows |   ✅   |
| <img src="https://cdn-icons-png.flaticon.com/512/220/220221.png" width="16"/> Linux   |   🚧   |
| <img src="https://cdn-icons-png.flaticon.com/512/220/220213.png" width="16"/> macOS   |   🚧   |

---

## Prerequisites

> [!IMPORTANT]
> You **must** have FFmpeg to record streams.

1. Download FFmpeg from [BtbN Builds](https://github.com/BtbN/FFmpeg-Builds/releases) (latest `git-master` build recommended)
2. Extract `ffmpeg.exe` from the `bin` folder and place it anywhere you like
3. In the app, go to **Settings** and select the path to `ffmpeg.exe`

> [!TIP]
> You do **not** need to add FFmpeg to your system PATH. The app lets you select `ffmpeg.exe` directly from the settings.

<details>
<summary><b>Development Requirements</b></summary>

- [Node.js](https://nodejs.org/) 26+ or [Bun](https://bun.sh/)
- npm, yarn, or bun package manager

</details>

---

## Installation

```bash
# Clone the repository
git clone https://github.com/TokyoTF/live-rec.git
cd live-rec

# Install dependencies
npm install

# Start in development mode
npm run dev

# Build for production
npm run build

```

---

## Configuration

The app stores its configuration at `Documents/live-rec/config.json`.

<details>
<summary><b>Key Configuration Options</b></summary>

| Key                                   | Type                        | Description                                                                                                              |
| :------------------------------------ | :-------------------------- | :----------------------------------------------------------------------------------------------------------------------- |
| `savefolder`                          | `string`                    | Base path for recordings                                                                                                 |
| `recformat`                           | `string`                    | Output format: `mkv` (recommended), `mp4`, `mov`, `ts` (stream copy) or `webm` (live-transcodes to VP9+Opus — heavy CPU) |
| `dateformat`                          | `string`                    | Filename date format                                                                                                     |
| `autocreatefolder`                    | `boolean`                   | Auto-create subfolders                                                                                                   |
| `maxrecfilesize`                      | `number`                    | Max file size in MB before split                                                                                         |
| `pauseforprivate`                     | `boolean`                   | Pause recording during private shows                                                                                     |
| `useragent`                           | `string`                    | Custom User-Agent for requests                                                                                           |
| `ffmpegselect`                        | `string`                    | Path to ffmpeg binary                                                                                                    |
| `maxrecduration`                      | `number`                    | Global max recording length (minutes, 0 = off)                                                                           |
| `concatonresume`                      | `boolean`                   | Merge segments after private pauses                                                                                      |
| `retentiondays`                       | `number`                    | Auto-delete recordings older than N days (0 = off)                                                                       |
| `jellyfinenabled`                     | `boolean`                   | Write .nfo/poster and refresh Jellyfin library                                                                           |
| `jellyfinurl` / `jellyfinapikey`      | `string`                    | Jellyfin server URL and API key                                                                                          |
| `webenabled` / `webport` / `webtoken` | `boolean`/`number`/`string` | Web Dashboard toggle, port and access token                                                                              |

</details>

---

## Why MKV?

> [!TIP]
> MKV is the default format because it is **resilient**. If a recording is interrupted — whether by a network drop, a crash, or a model going private — the file remains playable. MP4 files, in contrast, often become completely unreadable if not finalized correctly.

> [!WARNING]
> **Pause on Private / Concatenation**
> If you enable **Pause on Private**, the app will pause the recording when a model goes private and resume when they come back public. After that, it concatenates all segments into a single file. This process **consumes CPU and disk I/O** — especially with large files or many segments.
>
> - If your PC struggles or you are low on storage, **consider disabling Pause on Private** to avoid heavy concatenation overhead.
> - For faster MKV concatenation, install [MKVToolNix](https://mkvtoolnix.download/) (`mkvmerge`). The app will automatically use it for MKV files instead of ffmpeg, which is significantly faster for large files. You can set the path in **Settings** or leave it auto-detected if `mkvmerge` is in your PATH.
> - For other formats (MP4, TS), ffmpeg is used by default.
> - Merged recordings get **chapters** at each segment boundary, marking where each public/private transition happened.

---

## Troubleshooting

<details>
<summary><b>Reset configuration</b></summary>

If you encounter issues with `config.json`:

1. Back up your current `reclist` array
2. Delete `Documents/live-rec/config.json`
3. Restart the app to generate a fresh config
4. Restore your `reclist` into the new file

</details>

<details>
<summary><b>Recording fails to start</b></summary>

- Verify FFmpeg is installed: `ffmpeg -version`
- Check the `config.json` has a valid `ffmpegselect` path
- Ensure the save folder exists and is writable

</details>

<details>
<summary><b>Bongacams not recording</b></summary>

Bongacams is protected by Cloudflare. The app uses `impit` (browser TLS fingerprint impersonation) to bypass it:

- Make sure the app can reach `bongacams.net` from your network
- If a model shows "not exist", double-check the username spelling

</details>

<details>
<summary><b>Camsoda not recording</b></summary>

Camsoda uses a local proxy to rewrite stream URLs (recording starts from the master playlist so audio is kept). If recording fails:

- Check that port `19337` is not in use by another process
- Ensure Cloudflare cookies are being captured correctly

</details>

<details>
<summary><b>Recordings show no duration / can't seek in Jellyfin (or other players)</b></summary>

Older recordings that were stopped abruptly may lack the MKV Duration/Cues index, so players can't show duration or seek. New recordings are finalized gracefully (and auto-remuxed if needed). To repair an old file without re-encoding:

```bash
ffmpeg -i file.mkv -c copy fixed.mkv
```

Then refresh the file's metadata in Jellyfin.

</details>

<details>
<summary><b>Web Dashboard can't connect</b></summary>

- Make sure the Web Dashboard is enabled in Settings and the app is running.
- Check the port/token in Settings (`webport` / `webtoken`) match what you're connecting with (`http://<your-ip>:8787?token=...`).

</details>

<details>
<summary><b>Stripchat not recording</b></summary>

Stripchat uses a local HLS proxy (StripchatProxy) to rewrite the master playlist and segments:

- Ensure the local port range is not blocked by a firewall
- The proxy starts/stops automatically with the recording; if a recording stalls, stop and restart it

</details>

</div>

<!-- MARKDOWN LINKS & IMAGES -->

[Electron-badge]: https://img.shields.io/badge/Electron-47848F?style=flat-square&logo=electron&logoColor=white&labelColor=47848F
[Electron-url]: https://electronjs.org/
[Svelte-badge]: https://img.shields.io/badge/Svelte-FF3E00?style=flat-square&logo=svelte&logoColor=white&labelColor=FF3E00
[Svelte-url]: https://svelte.dev/
[Vite-badge]: https://img.shields.io/badge/Vite-646CFF?style=flat-square&logo=vite&logoColor=white&labelColor=646CFF
[Vite-url]: https://vitejs.dev/
[license-badge]: https://img.shields.io/badge/License-MIT-green?style=flat-square
[windows-badge]: https://img.shields.io/badge/Windows-0078D4?style=flat-square&logo=windows&logoColor=white
[camsoda-badge]: https://img.shields.io/badge/Camsoda-ec4899?style=flat-square
[chaturbate-badge]: https://img.shields.io/badge/Chaturbate-f4731f?style=flat-square
