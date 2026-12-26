<div align="center">

<img src="site/sourceicon.jpg" width="120" alt="CyanSource icon" />

# CyanSource · Resource Distribution Management System

**A personal iOS app source station — one dataset for every signing tool.**

[中文](README.md) | [English](README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Platform](https://img.shields.io/badge/Platform-iOS-lightgrey.svg)
![Deploy](https://img.shields.io/badge/Deploy-Cloudflare%20Workers-orange.svg)
![Status](https://img.shields.io/badge/Status-Release-brightgreen.svg)
![Version](https://img.shields.io/badge/Version-1.2-blue.svg)
![Tests](https://img.shields.io/badge/Tests-167%20passing-brightgreen.svg)

</div>

CyanSource is an app source running on Cloudflare Worker + D1,
with a mobile-friendly bilingual (Chinese/English) admin panel (PWA: add to home screen for full-screen use). The same app data is served in one merged dual-compatible format, so eSign, AltStore, SideStore, Feather, and similar tools can all subscribe to a single URL. It deploys as an empty site with no third-party app data;
you add or import your own apps from the admin panel.

> **Everything runs from a single web browser**: open the admin URL to manage apps, import and sync, run checks and cleanup, and change settings — on a phone browser too, or add it to your home screen and open it full-screen like an app. No client to install.

## Preview

| Sign in | Overview |
| --- | --- |
| ![Sign in](docs/preview/en-01-login-dark.png) | ![Overview](docs/preview/en-02-overview-dark.png) |

| Apps (dark) | Apps (light) |
| --- | --- |
| ![Apps dark](docs/preview/en-03-apps-dark.png) | ![Apps light](docs/preview/en-04-apps-light.png) |

## Table of Contents

- [Preview](#preview)
- [Features](#features)
- [Quick Start](#quick-start)
- [Usage](#usage)
- [Configuration](#configuration)
- [Project Structure](#project-structure)
- [FAQ](#faq)
- [Contributing](#contributing)
- [License](#license)

## Features

### One universal address for both tool families

- `/source.json` — merged dual-compatible format (recommended): the top level and every app carry both eSign fields and AltStore fields, so eSign-style tools and AltStore / SideStore / Feather all subscribe to the same URL
- `/altstore.json` — the same merged format, kept for compatibility; existing subscriptions keep working
- Both endpoints share the private key check, UDID blocklist, and pull cache; if the database
  the database is unavailable, a fallback copy is served so clients can still pull the source.
  Apps are sorted newest first, with pinned apps on top
- The source icon shown in clients can be customized in the admin: pick a local image to upload (auto-cropped square, compressed, stored on your site) or set a source icon URL in Basic settings; blank uses the default, separate from the project logo

### App management

- Search and category filters (Games / Social / Media / Productivity / Other,
  auto-classified by keywords, manually adjustable)
- Pin featured apps, bulk-assign categories, bulk delete, one-click duplicate cleanup
  (keeps the highest version)
- Import preview: see what will be added or skipped and the estimated row writes
  before anything touches the database

### Import and sync

- Paste JSON, fetch from a source URL, or batch-upload local files / folders
  (`.json` / `.txt` / `.ipa`)
- Compatible with mainstream source formats: plain arrays, `{apps}`, `{data}`,
  AltStore `versions[]`, and automatic field-alias mapping
- Fetch directly from a GitHub repository URL (looks for a source file first,
  otherwise collects `.ipa` assets from Releases, keeping only the highest version per app)
- Scheduled auto-sync for up to 50 sources: one failing source doesn't affect the rest,
  older versions never overwrite newer ones, dead sources are flagged in red

### File hosting

- Upload IPAs to **GitHub Releases** or **Cloudflare R2**;
  download links are registered into the source automatically
- Uploading a newer version of the same app updates its entry in place;
  older versions are kept for rollback
- Files over 95MB upload in chunks automatically (up to 2GB);
  downloads are reassembled on the fly with Range support

### Automated source maintenance

- Dead-link and dead-icon detection: parallel full scans from the admin panel
  (done in minutes), daily automatic scans, conservative verdicts to avoid false positives
- One-click removal of dead apps plus a blocklist (sync won't re-add them);
  sync-confirmed dead entries are deleted automatically
- Apps not updated for a long time are hidden automatically (configurable in months;
  data is kept and they reappear once updated)

### Security and backups

- Private source key, UDID monitoring with auto-blocking, login brute-force protection,
  and an operation log
- One-click backup export, with optional daily automatic backups to a private GitHub repo
- The overview page shows estimated daily usage (D1 / Workers / Queues)

## Quick Start

### Prerequisites

- A Cloudflare account
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/) installed locally

### Deploy

```bash
npm i -g wrangler
wrangler login
wrangler d1 create my-source-db        # put the printed database_id into wrangler.toml
wrangler d1 execute my-source-db --remote --file=d1_seed.sql
wrangler queues create my-source-link-scan
wrangler deploy
```

After deploying, open `https://<your-domain>/admin` and set the admin password on first
visit (there is no default password). Then set your source name and announcement in the
admin panel, and add or import your apps.

## Usage

| Path | Purpose |
|---|---|
| `/admin` | Admin panel (mobile-friendly) |
| `/source.json` | Universal subscription URL (recommended, both tool families) |
| `/altstore.json` | Same universal data (legacy address kept) |

With private mode enabled, subscription URLs must carry the key; copy the full URL
from "Source Settings → Client Source URLs" in the admin panel.

Day-to-day maintenance is mostly automatic: scheduled sync updates apps, daily scans
detect dead links, and dead entries are cleaned up. You only need to check the overview
and operation log now and then.

## Configuration

Almost everything is configured in the admin panel — no code changes needed:

| Setting | Location | Notes |
|---|---|---|
| Source name / announcement / subtitle / theme color | Source Settings → Basic | Announcement supports placeholders like `{udid}` and `{appsCount}` |
| Private source key | Source Settings → Private Mode | Pulls without the key return 403 |
| Auto-sync | Source Settings → Scheduled Sync | Up to 50 sources, every 2–72 hours |
| GitHub fetch token | Source Settings → Scheduled Sync | Read-only public repos; avoids repo-fetch rate limits |
| GitHub file hosting | Source Settings → GitHub Hosting | Public repo + Contents read/write token |
| Automatic backups | Source Settings → Auto Backup | Private repo + dedicated token, daily backups |
| Hide stale apps | Source Settings | 6 months by default; can be disabled or set to 1–36 months |
| Daily automatic scan | Apps → Link Check | 3 AM by default; can be disabled or set to another hour |

Tokens are stored only in the database, never shown again in the admin panel, and never
included in backup exports. Never paste a token into chat or a public repository.

## Project Structure

### Architecture

```mermaid
flowchart LR
    subgraph Clients["Signing-tool clients"]
        A["eSign-style tools"]
        B["AltStore / SideStore / Feather"]
    end
    subgraph CF["Cloudflare"]
        W["Worker<br/>admin + dual-format source"]
        DB[("D1 database<br/>apps / settings / logs")]
        Q["Queues<br/>parallel link scanning"]
        C["Cache<br/>source cache + fallback copy"]
        W <--> DB
        W --> Q
        W <--> C
    end
    subgraph GH["GitHub (optional)"]
        R["Releases file hosting"]
        BK["Private-repo auto backup"]
    end
    S["External app sources<br/>scheduled sync"]
    Admin["Owner phone<br/>admin panel"]
    A -->|"/source.json"| W
    B -->|"/altstore.json"| W
    Admin -->|"/admin"| W
    S -->|"scheduled sync"| W
    W -->|"upload IPA"| R
    W -->|"daily backup"| BK
```

```
wrangler.toml      Deployment config (fill in database_id)
src/index.js       Routing + scheduled tasks + queue consumer
src/admin.js       Admin API under /api/*
src/sync.js        Source fetching / import / sync
src/source.js      Dual-format source output + UDID monitoring + cache
src/linkcheck.js   Dead-link / dead-icon detection
src/github.js      GitHub Releases file hosting
src/normalize.js   Mainstream source format compatibility
site/              Admin panel pages + source icon
test/              Unit tests
d1_seed.sql        Database initialization
```

## FAQ

**Which Cloudflare resources are required?**

One Worker, one D1 database, and one Queues queue, created with the commands in Quick Start.

**If the original source goes down, is mine affected?**

App listings and download links are copied into your own database, so pulls and
downloads keep working. Only links that die themselves stop working, and dead-link
detection plus the blocklist clean those entries up automatically.

**Is it safe to host files in a public GitHub repo?**

Anyone with a download link can download the file, so only put your own public apps
there — never private packages.

**How do I test locally?**

```bash
node --test test/*.test.mjs
wrangler dev --local
```

## Contributing

[Issues](../../issues) and [pull requests](../../pulls) are welcome.

1. [Fork this repository](../../fork) and branch off `main`
2. Run the unit tests before changing anything: `node --test test/*.test.mjs`
3. Add tests for new features; describe how to reproduce fixed bugs
4. Explain what changed and why when you [open a pull request](../../compare)

For source-format compatibility changes, please attach a redacted sample of the source JSON.

## License

[MIT](LICENSE) © ren

## Disclaimer

- This project is for learning and technical research only. Users must comply with the
  laws and regulations of their country or region.
- This project ships as an empty site and does not bundle or provide any third-party
  app data. All apps on a deployed site are added, imported, or synced by the operator,
  who is solely responsible for their origin and legality.
- Users must ensure they have the right to distribute the apps on their site and must
  not use this project to spread pirated, cracked, infringing, or otherwise unlawful
  content. Any legal liability arising from use of this project rests solely with the
  user, not the project author.
- This project is provided "as is", without any express or implied warranty of
  availability or data integrity. Operators should keep their own backups and bear
  the risk of data loss.
- Rights holders who believe content on a deployed site infringes their rights should
  contact that site's operator. The project author is not responsible for operators'
  activities.
- UDID risk control: signing tools may include the device UDID when pulling the source. This project records the UDID, IP, and pull time for abuse monitoring and blocking, stored only in the deployer's own database and never uploaded to third parties. Deployers running a public source should disclose this recording to users and handle the data lawfully.
