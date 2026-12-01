# Glowleaf Creator Outreach

Glowleaf is a Mumbai skincare brand that runs about four influencer campaigns a month. Locking 12 to 15 micro-creators per campaign used to take the brand manager about nine days of one-by-one emails, and about one deal in four closed above the approved rate.

This app takes the campaign roster (Excel), emails every creator, reads their replies, negotiates **only within the approved fee range**, escalates anything outside the brief to the manager, and sends the manager **one** summary when every invitation is closed.

- **Live:** https://glowleaf-creator-outreach-rust.vercel.app (no login)
- **Repo:** https://github.com/jeet-doshi/glowleaf-creator-outreach
- **Health:** `/api/health` (add `?deep=1` to test the SMTP and IMAP logins)

## Architecture

```
 Trigger            Input                Context               Processing                 AI                    Output
 ───────            ─────                ───────               ──────────                 ──                    ──────
 Upload (UI/API) ─▶ Excel roster ──────▶ validate (zod,     ─▶ state machine per    ──▶ (reply only)      ──▶ emails to creators
 IMAP poll       ─▶ creator reply ─────▶ tolerant parsing)     invitation:              LLM extracts          [INV-xxx] …
 Cron / refresh  ─▶ clock (timers) ───▶ run in Redis/memory   opt-out → escalate →     intent + fee as     ──▶ ESCALATION [INV-xxx]
                                         (roster, offers,      question → decline →     JSON; regex guards  ──▶ Creator outreach summary
                                          transcript)           accept → counter →       verify every fee    ──▶ JSON API + UI
                                                                unclear; timers          (heuristic fallback)
```

**Code decides, the AI only reads.** The LLM (Gemini or Claude, optional) only turns a reply into `{intent, stated_fee, flags…}`. It never sees `max_fee`. Deterministic code then:

1. checks that any fee the model reports literally appears in the reply text (regex fee parser), otherwise the reply is "unclear";
2. ORs in regex detectors for opt-out, exclusivity and ad-usage requests;
3. applies the decision policy and fills fixed email templates.

A final guard blocks any creator email that contains an amount above that creator's `max_fee`.

| File | What it does |
|---|---|
| `lib/roster.ts` | Tolerant Excel/JSON reading and validation (sheets, headers, fees, dates, emails) |
| `lib/engine.ts` | Decision policy, timers, summary, inbound routing |
| `lib/classifier.ts`, `lib/llm.ts` | LLM extraction, deterministic guards, heuristic fallback |
| `lib/money.ts` | Fee parser (`₹12,000`, `Rs 12000`, `12k`, `1.2 lakh`…) and `₹` formatting |
| `lib/templates.ts` | Every email the system can send |
| `lib/mailer.ts` | Outbox, SMTP (nodemailer) or Resend, rate limit, Message-IDs |
| `lib/inbox.ts` | IMAP polling (`imapflow` + `mailparser`), quote stripping, auto-reply/bounce filters |
| `lib/store.ts` | Upstash Redis (or in-memory fallback), pointers, locks |
| `app/page.tsx` | The one-page UI |

## Decision policy (summary)

| Situation | What happens |
|---|---|
| File invalid (missing sheet, unknown creator, creator without email, invitation without manager email, duplicate IDs, bad fees, empty, not xlsx…) | `422` with every problem; **nothing goes to creators**; each valid manager email gets `Creator outreach: input file problems` |
| Opening | `[INV-001] Collaboration invite: {campaign}` offering the **standard fee** (max never mentioned) |
| Creator asks not to be emailed | `DECLINED`, nothing more is ever sent |
| Exclusivity, ad usage, or another request the brief does not cover | `ESCALATED`; one `ESCALATION [INV-xxx]` email to the manager ("The system has neither agreed to nor declined this request."); one neutral holding note to the creator |
| Question about deliverables / deadline / fee / campaign | Answered from the roster; stays open |
| No | `DECLINED`, one polite thank-you |
| Yes (no fee) | `CONFIRMED` at the current offer (standard, or max after a max counter) |
| Fee ≤ max | `CONFIRMED` at that fee |
| Fee > max, first time | One email offering exactly `max_fee` |
| Fee > max after the max counter | Polite no, `DECLINED` |
| Unclear | One clarification; unclear again → `DECLINED` |
| Silence | One reminder after 15 min, `NO_RESPONSE` 30 min after that |
| Reply after an invitation is closed | Recorded, nothing sent |
| All invitations closed | One `Creator outreach summary` per manager, lines like `INV-001 \| CONFIRMED \| 12000` |

## Setup

```bash
npm install
cp .env.example .env.local   # fill in what you have; everything is optional locally
npm run make-sample          # writes public/sample/*
npm test                     # 54 tests
npm run dev                  # http://localhost:3000
npm run smoke -- http://localhost:3000
```

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `EMAIL_FROM` | `SMTP_USER` | The dedicated mailbox; display name is "Glowleaf Partnerships" |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | `smtp.gmail.com` / `465` | Real sending (Gmail App Password) |
| `IMAP_HOST` / `IMAP_PORT` / `IMAP_USER` / `IMAP_PASS` | `imap.gmail.com` / `993` / SMTP values | Reading replies |
| `RESEND_API_KEY` | – | Alternative sender (needs a verified domain) |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` (or `KV_REST_API_URL` / `KV_REST_API_TOKEN`) | – | Persistent store. Without them the app uses memory and `/api/health` says `store: "memory"` |
| `LLM_PROVIDER` | first key found (Gemini, then Anthropic) | `gemini`, `anthropic` or `none` |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | `gemini-2.5-flash` | Reply extraction |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | `claude-haiku-5-5` | Reply extraction |
| `REMINDER_AFTER_MINUTES` / `FINAL_AFTER_MINUTES` | `15` / `30` | Timers |
| `SEND_HOLDING_REPLY` | `true` | Neutral note to a creator whose request was escalated |
| `MAX_EMAILS_PER_CREATOR` | `3` | Safety cap (see Assumptions) |
| `EMAIL_MODE=outbox_only` | – | Force no real delivery |

## API

All responses are JSON, CORS is open, there is no auth.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `{ok, store, llm_provider, email_mode, commit, version}`; `?deep=1` also returns `smtp`, `imap`, masked `mailbox` and polls the inbox |
| POST | `/api/outreach` (aliases `/api/upload`, `/api/run`, `/api/roster`, `/upload`) | Multipart file in `file` (or `roster`, `xlsx`, `upload`, or any file part), a raw xlsx body, base64 in JSON `file_base64`, or JSON `{creators, invitations}`. Optional: `replies`, `reminder_after_minutes`, `final_after_minutes`, `dry_run` |
| POST | `/api/inbound` | `{run_id?, invite_id?, from?, subject?, body \| text}` (JSON or form-encoded) |
| POST | `/api/runs/{id}/advance` | `{force:true}` simulates time: 1st call sends reminders, 2nd closes silent invitations |
| GET | `/api/runs/{id}` | Full run: invitations, outbox, events, summary |
| GET | `/api/runs/{id}/outbox` | All emails |
| GET | `/api/runs` | Recent runs |
| GET | `/api/cron/tick` | Polls the inbox and advances every open run (point cron-job.org here every minute) |
| GET | `/api/inbox/poll` | Same, plus recent inbound events (debugging) |

Status codes: `200` ok · `400 no_file / invalid_body / missing_body` · `404 invitation_not_found / run_not_found / not_found` · `413 file_too_large` · `422 invalid_file`.

### Examples

```bash
URL=https://glowleaf-creator-outreach-rust.vercel.app

# upload (real email unless dry_run=true)
curl -F file=@Glowleaf_Input_Template.xlsx -F dry_run=true $URL/api/outreach

# upload with canned replies processed in order
curl -F file=@public/sample/Glowleaf_Sample_Input.xlsx -F dry_run=true \
     -F 'replies=[{"invite_id":"INV-001","body":"Yes, happy to do it"}]' $URL/api/outreach

# a creator reply
curl -H 'content-type: application/json' \
     -d '{"run_id":"r_…","invite_id":"INV-003","body":"I charge ₹20,000"}' $URL/api/inbound

# simulate time passing
curl -H 'content-type: application/json' -d '{"force":true}' $URL/api/runs/r_…/advance

# JSON instead of a file
curl -H 'content-type: application/json' -d '{"creators":[{"creator_id":"C001","name":"Riya Kapoor","email":"riya@example.com","niche":"Skincare","standard_fee":10000,"max_fee":14000}],"invitations":[{"invite_id":"INV-001","creator_id":"C001","campaign":"Glow Serum Launch","deliverables":"1 Reel and 2 Stories","post_deadline":"2026-12-15","manager_email":"manager@example.com"}]}' $URL/api/outreach
```

## Real email: how replies are read

- Outbound mail goes through SMTP (Gmail App Password) from "Glowleaf Partnerships", with `Reply-To` set to the same mailbox, stable `Message-ID`s, and `In-Reply-To`/`References` on follow-ups so threads stay together.
- `pollInbox()` connects over IMAP, reads UNSEEN messages, processes each, and marks it seen only afterwards. Message-IDs are de-duplicated in the store.
- A message is matched by `[INV-xxx]` in the subject (with the sender), then by `In-Reply-To`/`References`, then by sender address. Unmatched mail is logged and ignored.
- Only the new text is used (quoted history, "On … wrote:", forwarded headers and signatures are stripped; HTML-only mail is converted to text).
- Mail from our own address, auto-replies and bounces is never answered. Mail from a manager is never treated as a creator reply.
- Polling runs (a) for ~50 s after every upload via `waitUntil`, (b) on every `/api/runs/*` request and the UI's 5-second refresh (at most every 10 s), (c) on `/api/cron/tick` (cron-job.org every minute), and (d) a daily Vercel cron as backup.
- Safety: at most one email per creator per 20 s (later ones are queued and flushed by the poller), never to an opted-out creator, never after an invitation is closed except its one closing email, and never to an address that is not in the uploaded file. Addresses on reserved test domains (`example.com`, `.test`…) are kept in the outbox and not delivered.

## Tests

`npm test` runs 54 vitest tests: every scenario in the brief, once with the heuristic classifier and once with a mocked LLM (including a hallucinated fee, a broken LLM, garbage JSON, and an LLM that tries to accept 90,000), plus API tests for every invalid file, routing, status codes and the exact summary format. `npm run smoke -- <URL>` runs the same story end to end against any deployment.

## Assumptions

1. **Timers:** 15 min to the reminder and 30 min from the reminder to `NO_RESPONSE`, both measured from the last email sent to that creator (section 0B overrides the 45/90 defaults). A question answered from the brief restarts the clock but does not grant a second reminder.
2. **Fee named below the standard fee** is confirmed at the creator's figure (they named it). A fee equal to the current offer counts as acceptance.
3. **"Yes, if you pay ₹X"** is treated as a counter at ₹X (the creator named a specific fee), not as unclear.
4. When a reply has several amounts, the creator's ask is the largest amount that is not our current offer ("12k is too low, I need 25,000" → 25,000).
5. **Out-of-brief requests** besides exclusivity and ad usage (advance/upfront payment, extra or free products, changed deliverables, travel, commission) are escalated. If the deliverables text already covers the topic (e.g. it mentions usage rights), the reply is answered from the brief instead.
6. When a request is escalated, any acceptance in the same email is not acted on: the manager decides.
7. **Per-creator email cap:** at most 3 "chasing" emails (opening, reminder, clarification, max counter, answer). The single closing email at a terminal state (confirmation, polite no, thank-you) and the single holding note are exempt, because a deal must be confirmed in writing. A chasing email beyond the cap is kept in the outbox as `suppressed` instead of being sent.
8. **Validation:** `niche` is optional; every other template column is required. Empty campaign / deliverables / deadline, or a deadline that is not a date, are problems. Fee and duplicate checks apply to every creator row; the missing-email check applies to creators who have an invitation. Dates written `dd/mm/yyyy` are read day-first (India).
9. `400 no_file` is used for no file or an empty file; a file that is not a workbook gets `422 invalid_file` with a `not_xlsx` problem (nothing can be emailed to a manager because the file could not be read).
10. If several managers appear in one file, each gets their own summary with only their invitations; the API's `summary` combines all lines in file order.
11. Invite IDs repeat across uploads, so inbound routing prefers the newest run where both the invite ID and the sender match.
12. The Anthropic call does not send `temperature` because current Claude models reject non-default sampling values; Gemini uses `temperature: 0`. Determinism comes from the strict schema plus the deterministic guards.
13. Node 20 is end-of-life on Vercel, so `engines` is `>=20.9.0` and Vercel uses its current Node LTS.

## Limits

- Without Upstash Redis the store is per-instance memory: fine for a demo and for single-request flows (upload with `replies`), but state can be lost between serverless instances. Add Redis for real use.
- Timers depend on something calling the app (the UI, cron-job.org, or the daily Vercel cron).
- Up to 200 invitations and 5 MB per upload.
- Gmail limits a personal account to roughly 500 recipients a day.
