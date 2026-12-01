import { waitUntil } from "@vercel/functions";
import { emailView, handleInbound, invitationView, startRun, summaryOf } from "./engine";
import { bool, error, json, num, safe } from "./http";
import { backgroundPollLoop, imapConfigured } from "./inbox";
import { emailMode } from "./mailer";
import { MAX_FILE_BYTES, validateJson, validateWorkbook, type RosterResult } from "./roster";
import { loadRun } from "./store";

const FILE_FIELDS = ["file", "roster", "xlsx", "upload", "excel", "workbook", "input", "template"];

interface Parsed {
  roster?: RosterResult;
  fields: Record<string, unknown>;
  noFile?: string;
  tooLarge?: boolean;
  source: string;
}

function isFile(v: unknown): v is Blob {
  return typeof v === "object" && v !== null && typeof (v as Blob).arrayBuffer === "function";
}

async function parseRequest(req: Request): Promise<Parsed> {
  const url = new URL(req.url);
  const fields: Record<string, unknown> = Object.fromEntries(url.searchParams.entries());
  const ct = (req.headers.get("content-type") || "").toLowerCase();
  const len = Number(req.headers.get("content-length") || 0);
  if (len > MAX_FILE_BYTES + 512 * 1024) return { fields, tooLarge: true, source: "unknown" };

  if (ct.includes("multipart/form-data") || ct.includes("application/x-www-form-urlencoded")) {
    let fd: FormData;
    try {
      fd = await req.formData();
    } catch {
      return { fields, noFile: "The multipart body could not be read.", source: "multipart" };
    }
    let file: Blob | null = null;
    for (const name of FILE_FIELDS) {
      const v = fd.get(name);
      if (isFile(v)) {
        file = v;
        break;
      }
    }
    for (const [k, v] of fd.entries()) {
      if (!file && isFile(v)) file = v;
      if (typeof v === "string") fields[k] = v;
    }
    if (!file) {
      // allow creators/invitations as JSON strings inside a form
      if (typeof fields.creators === "string" || typeof fields.invitations === "string") {
        try {
          const creators = typeof fields.creators === "string" ? JSON.parse(fields.creators) : undefined;
          const invitations = typeof fields.invitations === "string" ? JSON.parse(fields.invitations) : undefined;
          return { roster: validateJson({ creators, invitations }), fields, source: "form-json" };
        } catch {
          return { fields, noFile: "creators/invitations fields are not valid JSON.", source: "form-json" };
        }
      }
      return { fields, noFile: "No file was uploaded. Send the roster as multipart/form-data in a field named 'file'.", source: "multipart" };
    }
    if (file.size === 0) return { fields, noFile: "The uploaded file is empty.", source: "multipart" };
    if (file.size > MAX_FILE_BYTES) return { fields, tooLarge: true, source: "multipart" };
    const buf = new Uint8Array(await file.arrayBuffer());
    return { roster: validateWorkbook(buf), fields, source: `multipart:${(file as File).name || "file"}` };
  }

  if (ct.includes("application/json") || ct.includes("text/json")) {
    let text = "";
    try {
      text = await req.text();
    } catch {
      return { fields, noFile: "The request body could not be read.", source: "json" };
    }
    if (!text.trim()) return { fields, noFile: "The request body is empty.", source: "json" };
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text);
    } catch {
      return { fields, noFile: "The JSON body is not valid JSON.", source: "json" };
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return { fields, noFile: "The JSON body must be an object.", source: "json" };
    Object.assign(fields, body);
    const b64 = (body.file_base64 ?? body.file ?? body.xlsx_base64) as unknown;
    if (typeof b64 === "string" && b64.length > 20) {
      const clean = b64.replace(/^data:[^,]*,/, "");
      const buf = new Uint8Array(Buffer.from(clean, "base64"));
      if (buf.length > MAX_FILE_BYTES) return { fields, tooLarge: true, source: "json-base64" };
      return { roster: validateWorkbook(buf), fields, source: "json-base64" };
    }
    if (body.creators === undefined && body.invitations === undefined) {
      return { fields, noFile: "No roster found. Send an xlsx file, or JSON with 'creators' and 'invitations' arrays.", source: "json" };
    }
    return { roster: validateJson({ creators: body.creators, invitations: body.invitations }), fields, source: "json" };
  }

  // Raw body: xlsx / octet-stream / anything else
  let buf: Uint8Array;
  try {
    buf = new Uint8Array(await req.arrayBuffer());
  } catch {
    return { fields, noFile: "The request body could not be read.", source: "raw" };
  }
  if (buf.length === 0) return { fields, noFile: "No file was uploaded (empty body).", source: "raw" };
  if (buf.length > MAX_FILE_BYTES) return { fields, tooLarge: true, source: "raw" };
  return { roster: validateWorkbook(buf), fields, source: "raw" };
}

interface ReplyItem {
  invite_id?: string;
  body?: string;
  text?: string;
  reply?: string;
  from?: string;
  subject?: string;
}

function parseReplies(v: unknown): { items: ReplyItem[]; error?: string } {
  if (v === undefined || v === null || v === "") return { items: [] };
  let arr: unknown = v;
  if (typeof v === "string") {
    try {
      arr = JSON.parse(v);
    } catch {
      return { items: [], error: "replies is not valid JSON" };
    }
  }
  if (arr && typeof arr === "object" && !Array.isArray(arr) && Array.isArray((arr as { replies?: unknown }).replies)) arr = (arr as { replies: unknown[] }).replies;
  if (!Array.isArray(arr)) return { items: [], error: "replies must be an array of {invite_id, body}" };
  return { items: arr.filter((x) => x && typeof x === "object") as ReplyItem[] };
}

export const outreachPOST = safe(async (req: Request) => {
  const p = await parseRequest(req);
  if (p.tooLarge) return error(413, "file_too_large", `The file is too large. The limit is ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  if (p.noFile || !p.roster) return error(400, "no_file", p.noFile || "No file was uploaded.");

  const roster = p.roster;
  const fileLevelOnly = roster.problems.length > 0 && roster.problems.every((x) => x.code === "empty_file");
  if (fileLevelOnly) return error(400, "no_file", "The uploaded file is empty.", { problems: roster.problems });

  const dry = bool(p.fields.dry_run ?? p.fields.dryRun);
  const { run, newEmails, invalid, manager_notified } = await startRun(roster, {
    dry_run: dry,
    reminder_after_minutes: num(p.fields.reminder_after_minutes ?? p.fields.reminderAfterMinutes),
    final_after_minutes: num(p.fields.final_after_minutes ?? p.fields.finalAfterMinutes),
    source: p.source,
  });

  if (invalid) {
    return json(
      {
        ok: false,
        error: "invalid_file",
        message: "The file has problems, so nothing was sent to creators.",
        problems: roster.problems,
        manager_notified,
        run_id: run.id,
        emails: newEmails.map(emailView),
        creator_emails_sent: 0,
      },
      422,
    );
  }

  // Optional canned replies, processed in order right after the opening emails.
  const { items, error: repliesError } = parseReplies(p.fields.replies);
  const allEmails = [...newEmails];
  const replyResults: unknown[] = [];
  for (const r of items) {
    const body = String(r.body ?? r.text ?? r.reply ?? "");
    if (!body.trim()) {
      replyResults.push({ invite_id: r.invite_id ?? null, ok: false, error: "empty_reply" });
      continue;
    }
    const res = await handleInbound({ run_id: run.id, invite_id: r.invite_id, from: r.from, subject: r.subject, body, source: "upload" });
    if (!res.ok) {
      replyResults.push({ invite_id: r.invite_id ?? null, ok: false, error: res.error });
      continue;
    }
    allEmails.push(...res.newEmails);
    replyResults.push({
      invite_id: res.invite.invite_id,
      ok: true,
      ignored: res.outcome.ignored,
      action: res.outcome.action ?? res.outcome.reason,
      outcome: res.invite.outcome,
      state: res.invite.state,
      emails: res.newEmails.map(emailView),
    });
  }

  const final = (await loadRun(run.id)) ?? run;
  // Keep polling the real mailbox after we respond, so replies are handled within about a minute.
  if (!dry && imapConfigured() && emailMode() !== "outbox_only") {
    try {
      waitUntil(backgroundPollLoop(50_000, 5_000));
    } catch {
      /* not on Vercel */
    }
  }
  return json({
    ok: true,
    run_id: final.id,
    status: final.status,
    invitations: final.invitations.map(invitationView),
    emails: allEmails.map(emailView),
    summary: summaryOf(final),
    replies: replyResults,
    ...(repliesError ? { replies_error: repliesError } : {}),
    email_mode: dry ? "dry_run" : emailMode(),
    links: { run: `/api/runs/${final.id}`, outbox: `/api/runs/${final.id}/outbox`, advance: `/api/runs/${final.id}/advance` },
  });
});

export const outreachGET = safe(async () =>
  json({
    ok: true,
    message: "POST an xlsx roster here (multipart field 'file', raw xlsx body, or JSON {creators, invitations}).",
    optional_fields: ["replies", "reminder_after_minutes", "final_after_minutes", "dry_run"],
    sample: "/sample/Glowleaf_Sample_Input.xlsx",
  }),
);
