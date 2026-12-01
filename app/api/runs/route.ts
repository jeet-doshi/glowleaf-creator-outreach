import { runView } from "@/lib/engine";
import { json, options, safe } from "@/lib/http";
import { loadRun, recentRunIds } from "@/lib/store";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export const GET = safe(async () => {
  const ids = await recentRunIds(15);
  const runs = [];
  for (const id of ids) {
    const r = await loadRun(id);
    if (r) {
      const v = runView(r);
      runs.push({ run_id: v.run_id, created_at: v.created_at, status: v.status, invitations: v.invitations.length, problems: v.problems.length });
    }
  }
  return json({ ok: true, runs });
});
export const OPTIONS = options;
