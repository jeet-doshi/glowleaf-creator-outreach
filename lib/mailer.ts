import nodemailer from "nodemailer";
import type { Transporter } from "nodemailer";
import type { Email, Run } from "./types";
import { setPointer } from "./store";

/** Outbound email. Every email is recorded in the run's outbox first; real delivery never blocks the state machine. */

export const CREATOR_GAP_MS = 20_000;
export const MANAGER_KINDS = new Set(["escalation", "summary", "file_problems"]);

export function emailMode(): "smtp" | "resend" | "outbox_only" {
  if (process.env.EMAIL_MODE === "outbox_only") return "outbox_only";
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) return "smtp";
  if (process.env.RESEND_API_KEY && process.env.EMAIL_FROM) return "resend";
  if (process.env.SMTP_USER && process.env.SMTP_PASS) return "smtp"; // host defaults to Gmail
  return "outbox_only";
}

export function fromAddress(): string {
  const raw = (process.env.EMAIL_FROM || process.env.SMTP_USER || "partnerships@glowleaf.example").trim();
  const m = raw.match(/<([^>]+)>/);
  return (m ? m[1] : raw).toLowerCase();
}

export function fromHeader(): string {
  return `"Glowleaf Partnerships" <${fromAddress()}>`;
}

export function ownAddresses(): string[] {
  return [fromAddress(), (process.env.SMTP_USER || "").toLowerCase(), (process.env.IMAP_USER || "").toLowerCase()].filter(Boolean);
}

export function maskEmail(e: string): string {
  if (!e || !e.includes("@")) return "";
  const [u, d] = e.split("@");
  return `${u.slice(0, 1)}***@${d}`;
}

export function makeMessageId(runId: string, emailId: string): string {
  const domain = fromAddress().split("@")[1] || "glowleaf.example";
  return `<glowleaf.${runId}.${emailId}@${domain}>`;
}

const RESERVED = /(@|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/i;
export function isReservedAddress(to: string): boolean {
  return RESERVED.test(to.trim().toLowerCase());
}

let transporter: Transporter | null = null;
function smtp(): Transporter {
  if (transporter) return transporter;
  const port = Number(process.env.SMTP_PORT || 465);
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port,
    secure: port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return transporter;
}

async function sendOne(e: Email): Promise<void> {
  const mode = emailMode();
  const headers: Record<string, string> = {};
  if (e.in_reply_to) headers["In-Reply-To"] = e.in_reply_to;
  if (e.references?.length) headers["References"] = e.references.join(" ");
  if (mode === "smtp") {
    await smtp().sendMail({
      from: fromHeader(),
      to: e.to,
      replyTo: fromAddress(),
      subject: e.subject,
      text: e.body,
      messageId: e.message_id,
      inReplyTo: e.in_reply_to,
      references: e.references,
      headers: { "X-Glowleaf-Invite": e.invite_id || "", "Auto-Submitted": "auto-generated" },
    });
    return;
  }
  if (mode === "resend") {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: fromHeader(),
        to: [e.to],
        reply_to: fromAddress(),
        subject: e.subject,
        text: e.body,
        headers: { "Message-ID": e.message_id, ...headers },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`resend http ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return;
  }
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(n, queue.length) }, async () => {
      while (queue.length) await fn(queue.shift()!);
    }),
  );
}

/**
 * Deliver every 'pending' email and every 'queued' email whose time has come.
 * Enforces one real email per creator per 20 s (later ones are queued and flushed by the poller / tick).
 * Mutates the run; the caller saves it.
 */
export async function deliverRun(run: Run, now = Date.now()): Promise<{ sent: number; queued: number; failed: number }> {
  const stats = { sent: 0, queued: 0, failed: 0 };
  const mode = emailMode();
  const toSend: Email[] = [];
  const nextSlot = new Map<string, number>(); // invite_id -> earliest time for next creator email

  for (const inv of run.invitations) {
    nextSlot.set(inv.invite_id, inv.last_real_send_at ? Date.parse(inv.last_real_send_at) + CREATOR_GAP_MS : 0);
  }

  for (const e of run.outbox) {
    if (e.delivery !== "pending" && e.delivery !== "queued") continue;
    if (e.delivery === "queued" && e.not_before && Date.parse(e.not_before) > now) {
      // keep slot ordering: anything after a queued email for the same creator waits too
      if (e.invite_id && !MANAGER_KINDS.has(e.kind)) nextSlot.set(e.invite_id, Math.max(nextSlot.get(e.invite_id) || 0, Date.parse(e.not_before) + CREATOR_GAP_MS));
      continue;
    }
    if (run.settings.dry_run || mode === "outbox_only") {
      e.delivery = "outbox_only";
      e.delivery_note = run.settings.dry_run ? "dry run" : "no email transport configured";
      continue;
    }
    if (isReservedAddress(e.to)) {
      e.delivery = "outbox_only";
      e.delivery_note = "reserved test domain; not delivered";
      continue;
    }
    if (e.invite_id && !MANAGER_KINDS.has(e.kind)) {
      const slot = nextSlot.get(e.invite_id) || 0;
      if (slot > now) {
        e.delivery = "queued";
        e.not_before = new Date(slot).toISOString();
        e.delivery_note = "rate limit: one email per creator per 20 seconds";
        nextSlot.set(e.invite_id, slot + CREATOR_GAP_MS);
        stats.queued++;
        continue;
      }
      nextSlot.set(e.invite_id, now + CREATOR_GAP_MS);
    }
    toSend.push(e);
  }

  await pool(toSend, 5, async (e) => {
    try {
      await sendOne(e);
      e.delivery = "sent";
      e.sent_at = new Date().toISOString();
      e.delivery_note = undefined;
      e.not_before = undefined;
      stats.sent++;
      if (e.invite_id && !MANAGER_KINDS.has(e.kind)) {
        const inv = run.invitations.find((i) => i.invite_id === e.invite_id);
        if (inv) inv.last_real_send_at = e.sent_at;
      }
    } catch (err) {
      e.delivery = "failed";
      e.delivery_note = String((err as Error)?.message || err).slice(0, 300);
      stats.failed++;
      run.events.push({ at: new Date().toISOString(), type: "delivery_failed", invite_id: e.invite_id, detail: `${e.subject} → ${e.to}: ${e.delivery_note}` });
    }
  });

  // map outbound Message-IDs to the invitation so replies can be routed
  for (const e of toSend) {
    if (e.message_id && e.invite_id && e.delivery === "sent") {
      try {
        await setPointer(`msgid:${e.message_id}`, `${run.id}|${e.invite_id}`);
      } catch {
        /* ignore */
      }
    }
  }
  return stats;
}

export async function verifySmtp(): Promise<string> {
  if (emailMode() !== "smtp") return emailMode() === "resend" ? "ok (resend)" : "failed: not configured";
  try {
    await Promise.race([smtp().verify(), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 10_000))]);
    return "ok";
  } catch (e) {
    return `failed: ${String((e as Error)?.message || e).replace(process.env.SMTP_PASS || "\u0000", "***").slice(0, 160)}`;
  }
}
