Snail Mail (Open Source Overview)

Snail Mail is a local-first email workflow tool:
- unified inbox for multiple providers
- local categorization and prioritization
- optional AI-assisted draft generation

Repository layout:
- `backend/`: local server + web UI
- `desktop/`: Electron desktop wrapper
- `assets/`: app icons and branding files

Local runtime data (not committed):
- `~/Library/Application Support/SnailMail/accounts.json`
- `~/Library/Application Support/SnailMail/google_tokens.json`
- `~/Library/Application Support/SnailMail/settings.json`
- `backend/data/` (local SQLite and runtime state)

Quick start:
1) Install backend dependencies:
   `cd backend && npm install`
2) Copy env template:
   `cp .env.example .env`
3) Start backend:
   `npm run dev`
4) Open setup:
   `http://127.0.0.1:4242/setup`

Desktop wrapper (optional):
1) `cd desktop && npm install`
2) `npm start`

Security note:
- Do not commit `.env`, `accounts.json`, token files, or local database files.
- This repo includes example config files only.
