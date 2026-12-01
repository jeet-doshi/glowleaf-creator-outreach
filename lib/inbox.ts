import { ImapFlow } from "imapflow";
import { simpleParser, type ParsedMail } from "mailparser";
import { handleInbound, inviteIdFromSubject, tickAll } from "./engine";
import { ownAddresses } from "./mailer";
import { kv, pointer, setPointer, tryLock, releaseLock, recentRunIds } from "./store";

/** Reading real replies: poll the mailbox over IMAP, route each new message, mark it seen only after processing. */

export function imapConfigured(): boolean {
  return Boolean((process.env.IMAP_USER || process.env.SMTP_USER) && (process.env.IMAP_PASS || process.env.SMTP_PASS));
}

function imapClient() {
  return new ImapFlow({
    host: process.env.IMAP_HOST || "imap.gmail.com",
    port: Number(process.env.IMAP_PORT || 993),
    secure: true,
    auth: { user: (process.env.IMAP_USER || process.env.SMTP_USER) as string, pass: (process.env.IMAP_PASS || process.env.SMTP_PASS) as string },
    logger: false,
    socketTimeout: 30_000,
    greetingTimeout: 10_000,
    connectionTimeout: 10_000,
  });
}

export async function verifyImap(): Promise<string> {
  if (!imapConfigured()) return "failed: not configured";
  const c = imapClient();
  c.on("error", () => undefined);
  try {
    await Promise.race([c.connect(), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 10_000))]);
    await c.logout().catch(() => undefined);
    return "ok";
  } catch (e) {
    try {
      c.close();
    } catch {
      /* ignore */
    }
    const pass = process.env.IMAP_PASS || process.env.SMTP_PASS || "\u0000";
    return `failed: ${String((e as Error & { responseText?: string })?.responseText || (e as Error)?.message || e).replace(pass, "***").slice(0, 160)}`;
  }
}

/* ---------------------------------------------------------- text extraction */

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h\d|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n");
}

/** Keep only the creator's new text: drop quoted history, "On ... wrote:" blocks, forwarded headers and signatures. */
export function extractNewText(text: string): string {
  let t = String(text || "").replace(/\r\n/g, "\n");
  const cutters = [
    /\n[^\n]*\bOn\b[^\n]{0,300}?\bwrote:\s*\n/i, // Gmail / Apple: "On Tue, ... wrote:" (may wrap)
    /\nOn [^\n]*\n[^\n]*wrote:\s*\n/i,
    /\n-{2,}\s*Original Message\s*-{2,}/i,
    /\n_{8,}\s*\n/,
    /\nFrom:\s[^\n]+\n(Sent|Date):/i,
    /\n\s*From:\s[^\n]*\n[^\n]*\n?[^\n]*Subject:/i,
    /\n-- \n/,
    /\n--\s*\n/,
    /\nSent from my (iPhone|iPad|Android|phone|mobile)/i,
    /\nGet Outlook for/i,
  ];
  t = "\n" + t;
  for (const re of cutters) {
    const m = re.exec(t);
    if (m && m.index > 0) t = t.slice(0, m.index);
  }
  t = t
    .split("\n")
    .filter((l) => !/^\s*>/.test(l))
    .join("\n")
    .trim();
  return t;
}

/* ---------------------------------------------------------- classification of incoming mail */

export function isAutoReply(m: { subject?: string; headers?: Map<string, unknown> | Record<string, unknown> }): boolean {
  const subj = String(m.subject || "");
  if (/(out of (the )?office|auto-?reply|automatic reply|autoreply|away from (the )?office|on vacation|on leave)/i.test(subj)) return true;
  const h = m.headers;
  const get = (k: string) => (h instanceof Map ? h.get(k) : h ? (h as Record<string, unknown>)[k] : undefined);
  const autoSub = String(get("auto-submitted") ?? "").toLowerCase();
  if (autoSub && autoSub !== "no") return true;
  if (get("x-autoreply") || get("x-autorespond") || get("x-auto-response-suppress") === "All") return true;
  const prec = String(get("precedence") ?? "").toLowerCase();
  if (["bulk", "auto_reply", "junk", "list"].includes(prec)) return true;
  return false;
}

export function isBounce(from: string, subject: string): boolean {
  return (
    /(mailer-daemon|postmaster)@/i.test(from) ||
    /(delivery status notification|undeliverable|undelivered|returned mail|delivery (has )?failed|failure notice|mail delivery (failed|subsystem)|could not be delivered)/i.test(subject)
  );
}

async function logEvent(type: string, detail: string, extra?: Record<string, unknown>) {
  try {
    await kv().lpush("inbox:events", JSON.stringify({ at: new Date().toISOString(), type, detail, ...extra }), 200);
  } catch {
    /* ignore */
  }
}

export async function inboxEvents(n = 50) {
  try {
    return (await kv().lrange("inbox:events", n)).map((s) => {
      try {
        return JSON.parse(s);
      } catch {
        return s;
      }
    });
  } catch {
    return [];
  }
}

/** Process one parsed email. Returns a short status string. Never throws. */
export async function processParsedMail(mail: ParsedMail | { from?: string; subject?: string; text?: string; html?: string; messageId?: string; inReplyTo?: string; references?: string[]; headers?: Map<string, unknown> }): Promise<string> {
  try {
    const anyMail = mail as ParsedMail;
    const fromAddr = (
      typeof (mail as { from?: unknown }).from === "string"
        ? ((mail as { from?: string }).from as string)
        : anyMail.from?.value?.[0]?.address || ""
    )
      .trim()
      .toLowerCase();
    const subject = String(mail.subject || "");
    const messageId = (mail.messageId || "").trim() || `nomsgid:${fromAddr}:${subject}:${String((anyMail as ParsedMail).date || "")}`;
    const refsRaw = (mail as ParsedMail).references;
    const references = Array.isArray(refsRaw) ? refsRaw : refsRaw ? String(refsRaw).split(/\s+/) : [];
    const inReplyTo = (mail as ParsedMail).inReplyTo || undefined;

    if (await kv().sismember("seen_msgids", messageId)) return "duplicate";

    let status: string;
    if (ownAddresses().includes(fromAddr)) status = "ignored_own_address";
    else if (isBounce(fromAddr, subject)) {
      status = "bounce";
      await logEvent("bounce", `${subject} from ${fromAddr}`, { invite_id: inviteIdFromSubject(subject) });
    } else if (isAutoReply({ subject, headers: (mail as ParsedMail).headers })) status = "ignored_auto_reply";
    else {
      const raw = mail.text && mail.text.trim() ? mail.text : mail.html ? htmlToText(String(mail.html)) : "";
      const body = extractNewText(raw);
      if (!body) status = "ignored_empty";
      else {
        const res = await handleInbound({ from: fromAddr, subject, body, message_id: messageId, in_reply_to: inReplyTo, references, source: "imap" });
        if (!res.ok) {
          status = "unmatched";
        } else {
          status = res.outcome.ignored ? `recorded_${res.outcome.reason}` : `processed ${res.invite.invite_id}: ${res.outcome.action}`;
        }
      }
    }
    await kv().sadd("seen_msgids", messageId);
    await logEvent("inbound", status, { from: fromAddr, subject, message_id: messageId });
    return status;
  } catch (e) {
    await logEvent("inbound_error", String((e as Error)?.message || e));
    return "error";
  }
}

/* ---------------------------------------------------------- the poller */

export const INBOX_LOOKBACK_DAYS = 3;

/** Cheap pre-filter on the envelope: is this plausibly a reply to Glowleaf outreach? */
export async function looksLikeOurs(subject: string, inReplyTo: string, from: string): Promise<boolean> {
  if (/\[\s*INV-[A-Za-z0-9_-]+\s*\]/i.test(subject)) return true;
  if (/<glowleaf\./i.test(inReplyTo)) return true;
  const addr = from.trim().toLowerCase();
  if (addr && (await pointer(`latest_run_for_creator_email:${addr}`))) return true;
  return false;
}

export interface PollResult {
  ok: boolean;
  skipped?: string;
  fetched?: number;
  results?: string[];
  error?: string;
}

/**
 * Connect, fetch UNSEEN messages, process each, mark seen only after processing.
 * Throttled: does nothing if the last poll was less than `minGapMs` ago or another poll is running.
 */
export async function pollInbox(opts: { minGapMs?: number } = {}): Promise<PollResult> {
  if (!imapConfigured()) return { ok: true, skipped: "imap_not_configured" };
  const minGap = opts.minGapMs ?? 10_000;
  try {
    const last = Number((await pointer("inbox:last_poll_at")) || 0);
    if (Date.now() - last < minGap) return { ok: true, skipped: "recently_polled" };
    if (!(await tryLock("inbox:poll", 50))) return { ok: true, skipped: "poll_in_progress" };
  } catch {
    return { ok: false, error: "store_unavailable" };
  }
  await setPointer("inbox:last_poll_at", String(Date.now()));
  const client = imapClient();
  client.on("error", () => undefined);
  const results: string[] = [];
  let stage = "connect";
  try {
    await client.connect();
    stage = "open INBOX";
    const lock = await client.getMailboxLock("INBOX");
    try {
      // Shared-inbox safe: only recent unread mail, newest first; only mail that belongs to this app is
      // downloaded, and only mail matched to an invitation is marked as read. Everything else is left untouched.
      const since = new Date(Date.now() - INBOX_LOOKBACK_DAYS * 86_400_000);
      // The server does the filtering (unread + recent + "INV-" in the subject), so a busy inbox stays fast.
      stage = "search";
      const found = (await client.search({ seen: false, since, subject: "INV-" }, { uid: true })) || [];
      const uids = (found as number[]).sort((a, b) => b - a);
      let processed = 0;
      for (const uid of uids.slice(0, 40)) {
        if (processed >= 25) break;
        try {
          stage = `envelope ${uid}`;
          const head = await client.fetchOne(String(uid), { envelope: true }, { uid: true });
          if (!head || !head.envelope) continue;
          const env = head.envelope;
          const mid = (env.messageId || "").trim();
          if (mid && (await kv().sismember("seen_msgids", mid))) continue;
          if (!(await looksLikeOurs(env.subject || "", env.inReplyTo || "", env.from?.[0]?.address || ""))) {
            if (mid) await kv().sadd("seen_msgids", mid); // never look at it again, never mark it read
            continue;
          }
          stage = `source ${uid}`;
          const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
          if (!msg || !msg.source) continue;
          processed++;
          const parsed = await simpleParser(msg.source);
          const status = await processParsedMail(parsed);
          results.push(status);
          if (status.startsWith("processed") || status.startsWith("recorded")) {
            await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
          }
        } catch (e) {
          results.push(`error: ${(e as Error)?.message}`);
        }
      }
    } finally {
      lock.release();
    }
    await client.logout().catch(() => undefined);
    await setPointer("inbox:last_poll_ok_at", new Date().toISOString());
    return { ok: true, fetched: results.length, results };
  } catch (e) {
    try {
      client.close();
    } catch {
      /* ignore */
    }
    await logEvent("poll_error", `${stage}: ${String((e as Error)?.message || e)}`);
    return { ok: false, error: `${stage}: ${String((e as Error)?.message || e)}`.slice(0, 200) };
  } finally {
    await releaseLock("inbox:poll");
  }
}

/** Poll + advance all runs. Used by cron, the UI refresh and after-response loops. */
export async function pollAndAdvance(minGapMs = 10_000) {
  const poll = await pollInbox({ minGapMs });
  let tick: { runs: number; emails: number } | { error: string };
  try {
    tick = await tickAll();
  } catch (e) {
    tick = { error: String((e as Error)?.message || e) };
  }
  return { poll, tick };
}

/** Background loop used with waitUntil: poll every 5 s for up to ~50 s. */
export async function backgroundPollLoop(totalMs = 50_000, everyMs = 5_000) {
  const end = Date.now() + totalMs;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, everyMs));
    try {
      await pollAndAdvance(4_000);
    } catch {
      /* keep looping */
    }
  }
}

export { recentRunIds };
