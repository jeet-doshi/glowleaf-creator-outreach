import { handleInbound, advanceRunById, startRun } from "@/lib/engine";
import { validateWorkbook } from "@/lib/roster";
import { sampleWorkbook, SAMPLE_CREATORS, SAMPLE_INVITES } from "@/lib/sample";
import { loadRun, resetMemoryStore } from "@/lib/store";
import type { Run } from "@/lib/types";

export function cleanEnv() {
  for (const k of [
    "SMTP_HOST", "SMTP_USER", "SMTP_PASS", "RESEND_API_KEY", "IMAP_USER", "IMAP_PASS", "EMAIL_FROM",
    "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_URL", "KV_REST_API_TOKEN",
    "GEMINI_API_KEY", "ANTHROPIC_API_KEY", "LLM_PROVIDER",
  ]) delete process.env[k];
  resetMemoryStore();
}

/** Start a run with one invitation per given index of the sample (default: all 8). */
export async function startSample(indices?: number[]): Promise<Run> {
  const c = indices ? indices.map((i) => SAMPLE_CREATORS[i]) : SAMPLE_CREATORS;
  const inv = indices ? indices.map((i) => SAMPLE_INVITES[i]) : SAMPLE_INVITES;
  const res = await startRun(validateWorkbook(sampleWorkbook(c, inv)), { dry_run: true });
  if (res.invalid) throw new Error("sample invalid: " + JSON.stringify(res.run.problems));
  return res.run;
}

export async function reply(runId: string, inviteId: string, body: string) {
  const r = await handleInbound({ run_id: runId, invite_id: inviteId, body, source: "api" });
  if (!r.ok) throw new Error(r.error);
  return r;
}

export async function getRun(id: string): Promise<Run> {
  return (await loadRun(id))!;
}

export const force = (id: string) => advanceRunById(id, true);

export function creatorEmails(run: Run, inviteId: string) {
  return run.outbox.filter((e) => e.invite_id === inviteId && !["escalation", "summary", "file_problems"].includes(e.kind));
}
