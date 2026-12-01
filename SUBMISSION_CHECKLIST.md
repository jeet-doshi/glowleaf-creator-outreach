# Submission checklist

| What | Link |
|---|---|
| Live app (Vercel production alias) | https://glowleaf-creator-outreach-rust.vercel.app |
| GitHub repo (public) | https://github.com/<your-username>/glowleaf-creator-outreach |
| Demo video | _paste your recording link here_ |

Before submitting, open **each link in a private/incognito window** and check:

- [ ] The app loads with no login page.
- [ ] `/api/health` returns `ok: true` and its `commit` matches the latest commit on GitHub.
- [ ] The GitHub repo opens without signing in.
- [ ] The video link is viewable by anyone with the link.
- [ ] `/api/health?deep=1` shows `smtp: "ok"` and `imap: "ok"` (after the Gmail setup).
- [ ] `store` in `/api/health` says `redis` (after adding Upstash).
- [ ] cron-job.org calls `/api/cron/tick` every minute.
- [ ] `npm run smoke -- https://glowleaf-creator-outreach-rust.vercel.app` prints "All smoke checks passed."
