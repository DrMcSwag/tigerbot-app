# TigerBot

Tee-time finder for Houston / SE Texas golf courses. It checks public tee sheets and sends you the link. **It never books or pays.**

- **App:** https://drmcswag.github.io/tigerbot-app/ (add it to your phone's home screen)
- **Check now:** pick courses, dates, a tee-time window and players; results in 1–3 minutes.
- **Watch & alert:** rechecks every 15 minutes and pings your phone on each new opening, including a time that was taken and reopens.

## How it runs

| Piece | What it does |
|---|---|
| `docs/` | The app (served by GitHub Pages) |
| `courses.json` | The course list: booking sites, phones, quirks. Fix a course here. |
| `src/` | The engine: one reader per booking site, filters, alerts |
| `.github/workflows/` | 0 one-time setup · 1 spot check · 2 start a watch · 3 stop watches · 4 the checker |
| `watches.json`, `state/` | Running watches and what each has already alerted on |

The checker keeps its own beat: starting a watch launches it within seconds; it checks, waits 15 minutes, checks again, and hands off to a fresh run every ~5 hours. GitHub's timer is only a safety net.

## One-time setup (owner)

1. **Settings → Pages:** deploy from branch `main`, folder `/docs`.
2. **Settings → Secrets and variables → Actions → New repository secret:** name `TIGERBOT_KEY`, value any long private phrase (25+ characters). It locks everyone's alert details.
3. **Actions → "0. One-time setup" → Run workflow.**
4. Make yourself a key: Settings → Developer settings → Fine-grained tokens → this repository only → *Actions: Read and write*. Paste it into the app's Setup tab.

To add a buddy: make another key the same way and send it with the app's **Invite a buddy** button. Revoke a key any time on GitHub.

## Privacy

This repo is public. Watch entries (courses, dates, times, player count) are visible. Alert channels and emails are locked on the phone with the public key in `pubkey.json`; only the engine can open them.

## Rules baked in

- Never books, pays, creates accounts, or gets past a login or robot check.
- Courses that hide their tee sheet from cloud servers (Memorial Park, Sharpstown, Highland Pines) return a tap-to-check link, and watches send timed nudges.
- Never guesses dates. Book link on every hit.

## Home PC helper (`helper/`)

Memorial Park, Sharpstown and Highland Pines hide their tee sheets from cloud servers. The helper is a small Chrome extension for the owner's PC: about every 15 minutes, for live watches that include those courses, it opens the public tee sheet in the PC's own Chrome, reads it, and sends the reading to the engine (workflow "Home PC report"), which alerts on new openings. It never books or logs in. If a site shows a robot check, it stops and asks the person at the PC to pass it.

Install: `chrome://extensions` → Developer mode → **Load unpacked** → choose the `helper` folder → paste your TigerBot key.
