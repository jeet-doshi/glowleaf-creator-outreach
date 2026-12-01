import { json, options, safe } from "@/lib/http";
import { pollAndAdvance } from "@/lib/inbox";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const handler = safe(async () => {
  const r = await pollAndAdvance(2_000);
  return json({ ok: true, at: new Date().toISOString(), ...r });
});
export const GET = handler;
export const POST = handler;
export const OPTIONS = options;
