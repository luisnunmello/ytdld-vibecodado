# YT → MP3

Small private web app: paste a YouTube link, get an MP3 (with tags and cover art).
TypeScript on Node 24 (runs `.ts` directly, no build), Express, built-in SQLite, yt-dlp + ffmpeg.

## Run with Docker
    cp .env.example .env   # set ADMIN_PASSWORD
    docker compose up -d --build
Open http://localhost:3039 and sign in as the admin. Under **Guests**, add a name and press
**Copy link**; send that link to the person. Opening it signs them in with no password, and the
login lasts a year (renewed on every visit). If they lose it (new phone, cleared browser) they just
open the link again. Under **Account** they can set their own password as a fallback, so they can
sign in without you if needed. **New link** replaces a link and signs that guest out; **Remove** deletes them.
If you leave ADMIN_PASSWORD blank, a random one is printed in `docker compose logs` on first start.

YouTube changes often; if downloads break, rebuild to pull the latest yt-dlp:
`docker compose build --no-cache && docker compose up -d`.

## Run locally
Needs Node 24+, `yt-dlp` and `ffmpeg` on PATH.
    npm install && npm start      # npm run typecheck to check types

## Config (env)
ADMIN_USER / ADMIN_PASSWORD (first start only), COOKIE_SECURE, TRUST_PROXY, PORT,
MAX_DURATION_SECONDS (default 3600), MAX_CONCURRENT (default 2), HEAVY_SECONDS (default 1200:
longer videos download one at a time), MAX_QUEUE_PER_USER (default 5), DB_PATH.

A ready-made nginx site config is in `deploy/nginx.conf` (plain HTTP reverse proxy; run `certbot --nginx` afterwards to add HTTPS).
With it, set `COOKIE_SECURE=true` and `TRUST_PROXY=true` in `.env`, and change the compose port to
`"127.0.0.1:3039:3039"` so only nginx can reach the app.

Put it behind HTTPS (and set COOKIE_SECURE=true) before exposing it to the internet.
Only download content you have the right to.
