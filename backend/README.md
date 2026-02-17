# Snail Mail (Local-First Email Manager)

This is a local-first app for:
- Unified inbox across Gmail + Zoho (via IMAP)
- Local "Pinned" and "Priority" sections
- Auto-categorization: invitations, notifications, newsletters, automated, warmup, mail
- Blocklist (hide mail from senders you block)

## Setup (non-technical)

1) Start the app and open the setup page:
- Run `npm run dev`
- Open `http://127.0.0.1:4242/setup`

This will save your config locally to:

`~/Library/Application Support/SnailMail/accounts.json`

AI settings are saved to:

`~/Library/Application Support/SnailMail/settings.json`

In Setup -> AI, you can also save a `Global calendar link` used for scheduling replies.
In Setup -> Keyboard Shortcuts, you can customize single-key actions for inbox list workflows.

2) (Optional) Create your `.env`:
- Copy `.env.example` to `.env`

3) Run it:
```bash
cd recruit-mail
npm run dev
```

4) Check it is working:
```bash
curl http://127.0.0.1:4242/health
curl http://127.0.0.1:4242/messages
```

## Phone/PWA (private)

Snail Mail now supports installable web app mode (PWA).

Recommended env settings:

- `APP_ACCESS_PASSWORD` (required for private phone use)
- `APP_ACCESS_SESSION_HOURS` (optional, default `168`)
- `BIND_HOST=0.0.0.0` (needed if you want other devices to connect)
- `PUBLIC_BASE_URL` (optional; set this if OAuth callback should use a non-local URL)

Then:
1. Open Snail Mail from your phone browser on your private network/VPN URL.
2. Sign in with your app password.
3. Use **Add to Home Screen** (Safari/Chrome) to install it like an app.

## Gmail OAuth setup (app-owned, no user client ID input)

The Setup page can use a one-click **Continue with Google** flow if the app owner sets:

- `GOOGLE_OAUTH_CLIENT_ID`
- `GOOGLE_OAUTH_CLIENT_SECRET`

in `backend/.env` (see `backend/.env.example`).

Google redirect URI:

`http://127.0.0.1:4242/auth/google/callback`

If you changed `PORT`, use the matching port in the redirect URI.

## Setup UI mode toggle

- `USE_SIMPLE_SETUP=1` (default): non-technical onboarding (`Continue with Google`, simple IMAP form)
- `USE_SIMPLE_SETUP=0`: legacy/manual setup mode

## Human-only primary inbox

Primary inbox (`mail`) is strict by default: system/generated messages are routed to `automated`.

Classification order:
1. warmup token
2. sender override
3. invitation / newsletter / notification
4. deterministic automated signals
5. AI fallback on ambiguous metadata only
6. mail

Optional env flags:
- `HUMAN_FILTER_AI_ENABLED` (default: `1` when OpenAI key exists)
- `TOP_AI_MODEL` (default: `gpt-5`, used by all AI flows unless per-flow override is set)
- `TOP_AI_FALLBACK_MODEL` (default: `gpt-4o-mini`, used when top model is unavailable for the key/account)
- `HUMAN_FILTER_AI_MODEL` (default: `TOP_AI_MODEL`)
- `HUMAN_FILTER_AI_FALLBACK_MODEL` (default: `TOP_AI_FALLBACK_MODEL`)
- `HUMAN_FILTER_AI_TIMEOUT_MS` (default: `3500`)
- `HUMAN_FILTER_AI_CONFIDENCE_MIN` (default: `0.70`)
- `HUMAN_FILTER_AI_MAX_PER_SYNC` (default: `20`)
