import { json, options, safe } from "@/lib/http";
import { inboxEvents, pollAndAdvance } from "@/lib/inbox";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const handler = safe(async () => {
  const r = await pollAndAdvance(2_000);
  return json({ ok: true, ...r, recent_inbox_events: await inboxEvents(20) });
});
export const GET = handler;
export const POST = handler;
export const OPTIONS = options;
