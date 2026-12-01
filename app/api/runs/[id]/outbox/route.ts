import { emailView, mutateRun } from "@/lib/engine";
import { error, json, options, safe } from "@/lib/http";
import { pollInbox } from "@/lib/inbox";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export const GET = safe(async (_req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  await pollInbox({ minGapMs: 10_000 }).catch(() => undefined);
  const res = await mutateRun(id, () => undefined);
  if (!res) return error(404, "run_not_found", `No run with id ${id}.`);
  return json({ ok: true, run_id: id, count: res.run.outbox.length, emails: res.run.outbox.map(emailView) });
});
export const OPTIONS = options;
