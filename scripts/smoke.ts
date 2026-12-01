/**
 * End-to-end smoke test against any deployment:
 *   npm run smoke -- https://your-app.vercel.app
 * Uses dry_run so no real email is sent, and the sample's example.com addresses.
 */
import { INVALID_SAMPLES, SAMPLE_EXPECTED_SUMMARY, SAMPLE_REPLIES, sampleWorkbook } from "../lib/sample";

const BASE = (process.argv[2] || process.env.BASE_URL || "http://localhost:3000").replace(/\/$/, "");
let failures = 0;

function check(cond: unknown, label: string, extra?: unknown) {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}`, extra !== undefined ? JSON.stringify(extra).slice(0, 500) : "");
  }
}

async function j(path: string, init?: RequestInit) {
  const r = await fetch(BASE + path, init);
  let body: any = null;
  try {
    body = await r.json();
  } catch {
    body = null;
  }
  return { status: r.status, body };
}

function upload(buf: Uint8Array, extra: Record<string, string> = {}, name = "roster.xlsx") {
  const fd = new FormData();
  fd.append("file", new Blob([buf as BlobPart]), name);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return j("/api/outreach", { method: "POST", body: fd });
}

async function main() {
  console.log(`Smoke test against ${BASE}\n`);

  console.log("1. Root page and health");
  const root = await fetch(BASE + "/", { redirect: "manual" });
  const html = await root.text();
  check(root.status === 200 && /Glowleaf/.test(html), `GET / → 200 HTML (got ${root.status})`);
  const h = await j("/api/health");
  check(h.status === 200 && h.body?.ok, "GET /api/health ok", h.body);
  console.log(`    store=${h.body?.store} llm=${h.body?.llm_provider} email=${h.body?.email_mode} commit=${h.body?.commit}`);

  console.log("2. Upload the sample roster (dry run)");
  const up = await upload(sampleWorkbook(), { dry_run: "true" });
  check(up.status === 200 && up.body?.ok, "POST /api/outreach → 200", up.body);
  const runId = up.body?.run_id as string;
  check(up.body?.emails?.length === 8, "8 opening emails");
  check(up.body?.emails?.every((e: any) => /^\[INV-\d{3}\] Collaboration invite: /.test(e.subject)), "every subject starts with [INV-xxx]");

  console.log("3. Canned replies via /api/inbound");
  for (const r of SAMPLE_REPLIES) {
    const res = await j("/api/inbound", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ run_id: runId, invite_id: r.invite_id, body: r.body }),
    });
    check(res.status === 200 && res.body?.ok, `${r.invite_id} ${r.scenario} → ${res.body?.action}`, res.body);
  }

  console.log("4. Force time forward twice");
  const adv = () => j(`/api/runs/${runId}/advance`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ force: true }) });
  const a1 = await adv();
  check(a1.body?.emails?.some((e: any) => e.subject === "[INV-008] Reminder: SPF 50 Sunscreen"), "reminder sent to INV-008", a1.body?.emails);
  const a2 = await adv();
  check(JSON.stringify(a2.body?.summary?.lines) === JSON.stringify(SAMPLE_EXPECTED_SUMMARY), "summary lines exact", a2.body?.summary);
  console.log("    " + (a2.body?.summary?.lines || []).join("\n    "));

  console.log("5. Run state");
  const run = await j(`/api/runs/${runId}`);
  check(run.body?.status === "complete", "run complete");
  const outbox = run.body?.outbox || [];
  check(outbox.filter((e: any) => e.kind === "summary").length === 1, "exactly one summary email");
  check(outbox.filter((e: any) => e.subject === "ESCALATION [INV-005]").length === 1, "exactly one ESCALATION [INV-005]");
  check(outbox.filter((e: any) => e.invite_id === "INV-007").length === 1, "opted-out creator got only the opening email");
  const tooHigh = outbox.filter((e: any) => e.invite_id === "INV-004" && /₹\s?(1[3-9]|[2-9]\d),\d{3}/.test(e.body));
  check(tooHigh.length === 0, "never offered above max to INV-004");

  console.log("6. Invalid files");
  for (const s of INVALID_SAMPLES) {
    const r = await upload(s.build(), { dry_run: "true" });
    const creatorMails = (r.body?.emails || []).filter((e: any) => e.kind !== "file_problems").length;
    check(r.status === 422 && creatorMails === 0, `${s.describe} → 422, no creator emails`, r.body);
  }
  const txt = await upload(new TextEncoder().encode("not excel"), { dry_run: "true" }, "x.txt");
  check(txt.status === 422, "non-xlsx → 422");
  const empty = await upload(new Uint8Array(0));
  check(empty.status === 400, "empty file → 400");
  const nf = await j("/api/inbound", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ invite_id: "INV-NOPE", body: "yes" }) });
  check(nf.status === 404, "unknown invitation → 404");

  console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll smoke checks passed.");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
