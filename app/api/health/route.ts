import { json, options, safe } from "@/lib/http";
import { imapConfigured, inboxEvents, pollAndAdvance, verifyImap } from "@/lib/inbox";
import { llmProvider } from "@/lib/llm";
import { emailMode, fromAddress, maskEmail, verifySmtp } from "@/lib/mailer";
import { defaultSettings } from "@/lib/engine";
import { pointer, storeKind } from "@/lib/store";
import pkg from "@/package.json";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export const GET = safe(async (req: Request) => {
  const deep = ["1", "true", "yes"].includes(new URL(req.url).searchParams.get("deep") || "");
  const s = defaultSettings();
  const base = {
    ok: true,
    store: storeKind(),
    llm_provider: llmProvider(),
    email_mode: emailMode(),
    imap_configured: imapConfigured(),
    mailbox: maskEmail(fromAddress()),
    commit: process.env.VERCEL_GIT_COMMIT_SHA || null,
    version: pkg.version,
    timers: { reminder_after_minutes: s.reminder_after_min, final_after_minutes: s.final_after_min },
    time: new Date().toISOString(),
  };
  if (!deep) return json(base);
  const [smtp, imap] = await Promise.all([verifySmtp(), verifyImap()]);
  let storeCheck = "ok";
  try {
    await pointer("health:probe");
  } catch (e) {
    storeCheck = `failed: ${(e as Error)?.message}`;
  }
  let poll: unknown = null;
  try {
    poll = await pollAndAdvance(10_000);
  } catch (e) {
    poll = { error: String((e as Error)?.message || e) };
  }
  return json({
    ...base,
    smtp,
    imap,
    store_check: storeCheck,
    poll,
    last_poll_ok_at: await pointer("inbox:last_poll_ok_at").catch(() => null),
    recent_inbox_events: await inboxEvents(10),
  });
});
export const OPTIONS = options;
