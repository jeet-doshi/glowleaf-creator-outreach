import { emailView, handleInbound, invitationView, summaryOf } from "@/lib/engine";
import { error, json, options, readBodyObject, safe } from "@/lib/http";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? undefined : String(v));

export const POST = safe(async (req: Request) => {
  const { obj, error: bodyError } = await readBodyObject(req);
  if (!obj) {
    return error(
      400,
      "invalid_body",
      bodyError === "empty_body" ? "The request body is empty." : "Send JSON {invite_id?, run_id?, from?, subject?, body}.",
    );
  }
  const body = str(obj.body ?? obj.text ?? obj.reply ?? obj.message ?? obj["body-plain"] ?? obj["stripped-text"]);
  if (!body || !body.trim()) return error(400, "missing_body", "The reply text is missing. Send it in 'body' (or 'text').");
  const res = await handleInbound({
    run_id: str(obj.run_id ?? obj.runId),
    invite_id: str(obj.invite_id ?? obj.inviteId),
    from: str(obj.from ?? obj.sender ?? obj.email),
    subject: str(obj.subject),
    body,
    source: "api",
  });
  if (!res.ok) {
    return error(
      404,
      "invitation_not_found",
      "No invitation matches this reply (check invite_id, run_id, the [INV-xxx] subject tag, or the sender email).",
    );
  }
  return json({
    ok: true,
    run_id: res.run.id,
    invite_id: res.invite.invite_id,
    outcome: res.invite.outcome,
    state: res.invite.state,
    agreed_fee: res.invite.agreed_fee,
    ignored: res.outcome.ignored,
    action: res.outcome.action ?? res.outcome.reason ?? null,
    classification: res.outcome.classification ?? null,
    matched_by: res.matchedBy,
    emails: res.newEmails.map(emailView),
    invitation: invitationView(res.invite),
    run_status: res.run.status,
    summary: summaryOf(res.run),
  });
});

export const GET = safe(async () => json({ ok: true, message: "POST a creator reply: {run_id?, invite_id?, from?, subject?, body}" }));
export const OPTIONS = options;
