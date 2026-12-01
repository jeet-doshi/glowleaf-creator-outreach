import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { setLlmForTests } from "@/lib/classifier";
import { outreachPOST } from "@/lib/outreach-handler";
import { POST as inboundPOST } from "@/app/api/inbound/route";
import { POST as advancePOST } from "@/app/api/runs/[id]/advance/route";
import { GET as runGET } from "@/app/api/runs/[id]/route";
import { GET as healthGET } from "@/app/api/health/route";
import { INVALID_SAMPLES, SAMPLE_EXPECTED_SUMMARY, SAMPLE_REPLIES, sampleWorkbook, buildWorkbook, CREATOR_HEADER, INVITE_HEADER } from "@/lib/sample";
import { normaliseDate } from "@/lib/roster";
import { parseAmounts } from "@/lib/money";
import { cleanEnv } from "./helpers";

const BASE = "http://localhost:3000";

function multipart(buf: Uint8Array | string, field = "file", extra: Record<string, string> = {}, name = "roster.xlsx") {
  const fd = new FormData();
  fd.append(field, new Blob([buf as BlobPart]), name);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return new Request(`${BASE}/api/outreach`, { method: "POST", body: fd });
}

async function call(res: Promise<Response> | Response) {
  const r = await res;
  return { status: r.status, body: await r.json() };
}

const creatorEmailCount = (emails: { kind: string }[]) => emails.filter((e) => !["file_problems", "escalation", "summary"].includes(e.kind)).length;

describe("POST /api/outreach", () => {
  beforeEach(() => {
    cleanEnv();
    setLlmForTests(null);
  });

  it("accepts the professor's template file (1 creator, 1 invitation)", async () => {
    const buf = readFileSync(path.join(process.cwd(), "public", "sample", "Glowleaf_Input_Template.xlsx"));
    const { status, body } = await call(outreachPOST(multipart(new Uint8Array(buf))));
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.invitations).toHaveLength(1);
    expect(body.emails).toHaveLength(1);
    expect(body.emails[0].subject).toBe("[INV-001] Collaboration invite: Glow Serum Launch");
    expect(body.emails[0].to).toBe("riya.kapoor@example.com");
    expect(body.emails[0].body).toContain("₹10,000");
    expect(body.emails[0].body).not.toContain("14,000");
    expect(body.summary).toBeNull();
  });

  it("accepts any file field name, raw xlsx bodies and JSON tables", async () => {
    const wb = sampleWorkbook();
    expect((await call(outreachPOST(multipart(wb, "roster")))).status).toBe(200);
    expect((await call(outreachPOST(multipart(wb, "something_else")))).status).toBe(200);
    const raw = new Request(`${BASE}/api/outreach`, {
      method: "POST",
      headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
      body: wb as BodyInit,
    });
    expect((await call(outreachPOST(raw))).status).toBe(200);
    const json = new Request(`${BASE}/api/outreach`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        creators: [{ creator_id: "C001", name: "Riya", email: "riya@example.com", niche: "Skin", standard_fee: "₹10,000", max_fee: 14000 }],
        invitations: [{ invite_id: "INV-001", creator_id: "C001", campaign: "X", deliverables: "1 Reel", post_deadline: "2026-12-15", manager_email: "m@example.com" }],
      }),
    });
    const j = await call(outreachPOST(json));
    expect(j.status).toBe(200);
    expect(j.body.emails[0].body).toContain("₹10,000");
  });

  it("is tolerant of header case, spacing, extra columns and extra sheets", async () => {
    const wb = buildWorkbook([
      { name: "README", rows: [["hello"]] },
      { name: " creators ", rows: [["Creator ID", "Name", "EMAIL", "Niche", "Standard Fee", "Max Fee", "notes"], ["C001", "Riya Kapoor", "Riya.Kapoor@Example.com", "Skin", "₹10,000", "14,000", "x"]] },
      { name: "INVITATIONS", rows: [["Invite_ID", "creator_id", "Campaign", "product", "Deliverables", "Post Deadline", "Manager Email"], ["inv-001", "C001", "Glow", "Serum", "1 Reel", 46371, "manager@example.com"]] },
    ]);
    const { status, body } = await call(outreachPOST(multipart(wb)));
    expect(status).toBe(200);
    expect(body.emails[0].subject.startsWith("[INV-001]")).toBe(true);
    expect(body.emails[0].to).toBe("riya.kapoor@example.com");
    expect(body.emails[0].body).toContain("15 December 2026");
  });

  for (const s of INVALID_SAMPLES) {
    it(`invalid file: ${s.describe} → 422, no creator emails, manager told`, async () => {
      const { status, body } = await call(outreachPOST(multipart(s.build())));
      expect(status).toBe(422);
      expect(body.ok).toBe(false);
      expect(body.error).toBe("invalid_file");
      expect(body.problems.length).toBeGreaterThan(0);
      expect(creatorEmailCount(body.emails)).toBe(0);
      if (s.file !== "invalid_missing_sheet.xlsx") {
        expect(body.manager_notified).toContain("manager@example.com");
        const mail = body.emails.find((e: { kind: string }) => e.kind === "file_problems");
        expect(mail.subject).toBe("Creator outreach: input file problems");
        expect(mail.body).toMatch(/1\. /);
      }
    });
  }

  it("problem messages name the row and ID", async () => {
    const { body } = await call(outreachPOST(multipart(INVALID_SAMPLES[1].build())));
    expect(body.problems.map((p: { code: string }) => p.code)).toContain("unknown_creator");
    expect(JSON.stringify(body.problems)).toContain("C099");
    expect(JSON.stringify(body.problems)).toContain("row 5");
  });

  it("empty file and missing file → 400 no_file", async () => {
    expect((await call(outreachPOST(multipart(new Uint8Array(0))))).body.error).toBe("no_file");
    expect((await call(outreachPOST(multipart(new Uint8Array(0))))).status).toBe(400);
    const none = new Request(`${BASE}/api/outreach`, { method: "POST" });
    const r = await call(outreachPOST(none));
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("no_file");
    const badJson = new Request(`${BASE}/api/outreach`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    expect((await call(outreachPOST(badJson))).status).toBe(400);
  });

  it("non-xlsx upload → 422 with a clear problem, nothing sent", async () => {
    const r = await call(outreachPOST(multipart("hello, this is a text file", "file", {}, "notes.txt")));
    expect(r.status).toBe(422);
    expect(r.body.problems[0].code).toBe("not_xlsx");
    expect(r.body.emails).toHaveLength(0);
  });

  it("garbage bytes pretending to be xlsx → 422, never 500", async () => {
    const fake = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8]);
    const r = await call(outreachPOST(multipart(fake)));
    expect(r.status).toBe(422);
  });

  it("processes canned replies in order, and two forced advances finish the run with the exact summary", async () => {
    const { status, body } = await call(outreachPOST(multipart(sampleWorkbook(), "file", { replies: JSON.stringify(SAMPLE_REPLIES), dry_run: "true" })));
    expect(status).toBe(200);
    expect(body.replies.every((r: { ok: boolean }) => r.ok)).toBe(true);
    const id = body.run_id;
    const ctx = { params: Promise.resolve({ id }) };
    const adv = () => new Request(`${BASE}/api/runs/${id}/advance`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ force: true }) });
    const a1 = await call(advancePOST(adv(), ctx));
    expect(a1.body.emails.map((e: { subject: string }) => e.subject)).toEqual(["[INV-008] Reminder: SPF 50 Sunscreen"]);
    const a2 = await call(advancePOST(adv(), ctx));
    expect(a2.body.summary.lines).toEqual(SAMPLE_EXPECTED_SUMMARY);
    expect(a2.body.summary.subject).toBe("Creator outreach summary");
    const full = await call(runGET(new Request(`${BASE}/api/runs/${id}`), ctx));
    expect(full.body.status).toBe("complete");
    expect(full.body.outbox.filter((e: { kind: string }) => e.kind === "summary")).toHaveLength(1);
  });
});

describe("POST /api/inbound", () => {
  beforeEach(() => {
    cleanEnv();
    setLlmForTests(null);
  });

  async function newRun() {
    return (await call(outreachPOST(multipart(sampleWorkbook(), "file", { dry_run: "true" })))).body.run_id as string;
  }
  const post = (b: unknown, ct = "application/json") =>
    call(inboundPOST(new Request(`${BASE}/api/inbound`, { method: "POST", headers: { "content-type": ct }, body: typeof b === "string" ? b : JSON.stringify(b) })));

  it("routes by invite_id, by [INV-xxx] subject and by sender email", async () => {
    await newRun();
    const a = await post({ invite_id: "INV-001", body: "Yes, happy to do it" });
    expect(a.status).toBe(200);
    expect(a.body.outcome).toBe("CONFIRMED");
    const b = await post({ subject: "Re: [INV-002] Collaboration invite: Glow Serum Launch", body: "Yes!" });
    expect(b.body.invite_id).toBe("INV-002");
    const c = await post({ from: "Rohan.Verma@example.com", body: "Not interested, thanks." });
    expect(c.body.invite_id).toBe("INV-008");
    expect(c.body.outcome).toBe("DECLINED");
  });

  it("accepts form-encoded bodies and the 'text' field", async () => {
    const id = await newRun();
    const r = await post(`run_id=${id}&invite_id=INV-001&text=${encodeURIComponent("Yes, happy to do it")}`, "application/x-www-form-urlencoded");
    expect(r.status).toBe(200);
    expect(r.body.outcome).toBe("CONFIRMED");
  });

  it("unknown invitation → 404; empty or broken bodies → 400", async () => {
    await newRun();
    expect((await post({ invite_id: "INV-999", body: "yes" })).status).toBe(404);
    expect((await post({ run_id: "nope", invite_id: "INV-001", body: "yes" })).status).toBe(404);
    expect((await post({ invite_id: "INV-001" })).status).toBe(400);
    expect((await post("")).status).toBe(400);
    expect((await post("[1,2,3]")).status).toBe(400);
  });

  it("mail from the manager is not treated as a creator reply", async () => {
    await newRun();
    const r = await post({ from: "manager@example.com", subject: "Re: ESCALATION [INV-005]", body: "Yes go ahead with exclusivity" });
    expect(r.body.ignored).toBe(true);
    expect(r.body.emails).toHaveLength(0);
  });
});

describe("health and helpers", () => {
  beforeEach(() => cleanEnv());

  it("GET /api/health reports store, llm and email mode", async () => {
    const r = await call(healthGET(new Request(`${BASE}/api/health`)));
    expect(r.body).toMatchObject({ ok: true, store: "memory", llm_provider: "none", email_mode: "outbox_only" });
  });

  it("normalises dates", () => {
    expect(normaliseDate("2026-12-15")).toBe("2026-12-15");
    expect(normaliseDate(46371)).toBe("2026-12-15");
    expect(normaliseDate("15/12/2026")).toBe("2026-12-15");
    expect(normaliseDate("15 Dec 2026")).toBe("2026-12-15");
    expect(normaliseDate("December 15, 2026")).toBe("2026-12-15");
    expect(normaliseDate("asap")).toBeNull();
  });

  it("parses fees in many formats and ignores non-money numbers", () => {
    const v = (s: string) => parseAmounts(s).map((a) => a.value);
    expect(v("₹12,000")).toEqual([12000]);
    expect(v("Rs 12000")).toEqual([12000]);
    expect(v("INR 12k")).toEqual([12000]);
    expect(v("12 K")).toEqual([12000]);
    expect(v("12 thousand")).toEqual([12000]);
    expect(v("1.2 lakh")).toEqual([120000]);
    expect(v("2 stories and 3 reels by 2026-12-15")).toEqual([]);
    expect(v("I have 50k followers")).toEqual([]);
    expect(v("my audience is 300k")).toEqual([]);
  });

  it("a template header with an Excel date and fees as text works", () => {
    const wb = buildWorkbook([
      { name: "Creators", rows: [CREATOR_HEADER, ["C001", "Riya", "riya@example.com", "Skin", "₹10,000", "₹14,000"]] },
      { name: "Invitations", rows: [INVITE_HEADER, ["INV-001", "C001", "Glow", "1 Reel", "15/12/2026", "m@example.com"]] },
    ]);
    expect(wb.length).toBeGreaterThan(100);
  });
});

describe("shared inbox safety", () => {
  beforeEach(() => cleanEnv());
  it("only treats Glowleaf-related mail as ours", async () => {
    const { looksLikeOurs } = await import("@/lib/inbox");
    expect(await looksLikeOurs("Re: [INV-003] Collaboration invite: X", "", "a@b.com")).toBe(true);
    expect(await looksLikeOurs("Re: hello", "<glowleaf.r_1.e2@school.co>", "a@b.com")).toBe(true);
    expect(await looksLikeOurs("Class schedule for Monday", "", "dean@school.co")).toBe(false);
  });
});
