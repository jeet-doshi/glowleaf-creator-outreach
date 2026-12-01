import { advanceRunById, emailView, invitationView, summaryOf } from "@/lib/engine";
import { bool, error, json, options, readBodyObject, safe } from "@/lib/http";
import { pollInbox } from "@/lib/inbox";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export const POST = safe(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  const url = new URL(req.url);
  const { obj } = req.method === "POST" ? await readBodyObject(req) : { obj: null };
  const force = bool(obj?.force ?? url.searchParams.get("force"));
  await pollInbox({ minGapMs: 10_000 }).catch(() => undefined);
  const res = await advanceRunById(id, force);
  if (!res) return error(404, "run_not_found", `No run with id ${id}.`);
  return json({
    ok: true,
    run_id: id,
    forced: force,
    status: res.run.status,
    invitations: res.run.invitations.map(invitationView),
    emails: res.newEmails.map(emailView),
    summary: summaryOf(res.run),
  });
});
export const GET = POST;
export const OPTIONS = options;
