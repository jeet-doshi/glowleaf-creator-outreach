import { classifyReply, EXCLUSIVITY_RE } from "./classifier";
import { deliverRun, makeMessageId } from "./mailer";
import { moneyFiguresInProse } from "./money";
import type { RosterResult } from "./roster";
import {
  indexRun,
  loadRun,
  markRunInactive,
  pointer,
  saveRun,
  activeRunIds,
  withLock,
} from "./store";
import * as T from "./templates";
import type { Classification, Email, EmailKind, Invitation, Outcome, Run, RunSettings } from "./types";

/* ------------------------------------------------------------------ settings */

function envNum(name: string, dflt: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}
export function defaultSettings(): RunSettings {
  return {
    reminder_after_min: envNum("REMINDER_AFTER_MINUTES", 15),
    final_after_min: envNum("FINAL_AFTER_MINUTES", 30),
    dry_run: false,
    send_holding_reply: (process.env.SEND_HOLDING_REPLY ?? "true").toLowerCase() !== "false",
  };
}
export function maxEmailsPerCreator(): number {
  return envNum("MAX_EMAILS_PER_CREATOR", 3);
}

/* ------------------------------------------------------------------ helpers */

const nowIso = () => new Date().toISOString();

export function newRunId(): string {
  return `r_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

const COUNTED_KINDS: EmailKind[] = ["opening", "reminder", "clarification", "max_counter", "answer"];
const CLOSING_KINDS: EmailKind[] = ["confirmation", "polite_no", "closing_decline"];

function pushEmail(run: Run, e: Omit<Email, "id" | "created_at" | "delivery">): Email {
  const id = `e${run.outbox.length + 1}`;
  const email: Email = { ...e, id, created_at: nowIso(), delivery: "pending", message_id: makeMessageId(run.id, id) };
  run.outbox.push(email);
  return email;
}

/** Send an email to the creator, enforcing every creator-side safety rule. Returns null if blocked. */
function emailCreator(run: Run, inv: Invitation, draft: T.Draft, kind: EmailKind): Email | null {
  const at = nowIso();
  if (inv.opted_out) {
    run.events.push({ at, type: "blocked_opted_out", invite_id: inv.invite_id, detail: `${kind} not sent: creator opted out` });
    return null;
  }
  if (inv.state === "terminal" && !CLOSING_KINDS.includes(kind)) {
    run.events.push({ at, type: "blocked_terminal", invite_id: inv.invite_id, detail: `${kind} not sent: invitation is closed` });
    return null;
  }
  // Last line of defence: no amount above max_fee may ever appear in a creator email.
  const over = moneyFiguresInProse(draft.body).filter((n) => n > inv.creator.max_fee);
  if (over.length) {
    run.events.push({ at, type: "blocked_fee_guard", invite_id: inv.invite_id, detail: `${kind} blocked: mentions ${over.join(", ")} above max` });
    return null;
  }
  if (!draft.subject.startsWith(`[${inv.invite_id}]`)) draft = { ...draft, subject: `[${inv.invite_id}] ${draft.subject}` };

  const e = pushEmail(run, {
    to: inv.creator.email,
    subject: draft.subject,
    body: draft.body,
    kind,
    invite_id: inv.invite_id,
    in_reply_to: inv.last_inbound_message_id || undefined,
    references: inv.thread_message_ids.length ? inv.thread_message_ids.slice(-10) : undefined,
  });
  if (COUNTED_KINDS.includes(kind)) {
    inv.creator_email_count++;
    if (inv.creator_email_count > maxEmailsPerCreator()) {
      e.delivery = "suppressed";
      e.delivery_note = `safety cap: more than ${maxEmailsPerCreator()} emails to this creator in one run`;
      run.events.push({ at, type: "suppressed_cap", invite_id: inv.invite_id, detail: e.delivery_note });
    }
  }
  if (kind === "holding_reply") inv.holding_sent = true;
  if (e.message_id) inv.thread_message_ids.push(e.message_id);
  inv.last_outbound_at = at;
  inv.transcript.push({ direction: "out", at, subject: e.subject, body: e.body });
  return e;
}

function emailManager(run: Run, to: string, draft: T.Draft, kind: EmailKind, invite_id?: string): Email {
  return pushEmail(run, { to, subject: draft.subject, body: draft.body, kind, invite_id });
}

function close(inv: Invitation, outcome: Outcome, fee: number | null = null) {
  inv.state = "terminal";
  inv.outcome = outcome;
  inv.agreed_fee = outcome === "CONFIRMED" ? fee : null;
}

/* ------------------------------------------------------------------ run creation */

export interface StartOptions {
  dry_run?: boolean;
  reminder_after_minutes?: number;
  final_after_minutes?: number;
  source?: string;
}

export interface StartResult {
  run: Run;
  newEmails: Email[];
  invalid: boolean;
  manager_notified: string[];
}

export async function startRun(roster: RosterResult, opts: StartOptions = {}): Promise<StartResult> {
  const settings = defaultSettings();
  if (opts.reminder_after_minutes && opts.reminder_after_minutes > 0) settings.reminder_after_min = opts.reminder_after_minutes;
  if (opts.final_after_minutes && opts.final_after_minutes > 0) settings.final_after_min = opts.final_after_minutes;
  settings.dry_run = Boolean(opts.dry_run);

  const run: Run = {
    id: newRunId(),
    created_at: nowIso(),
    status: "in_progress",
    settings,
    invitations: [],
    outbox: [],
    events: [],
    summary_sent: false,
    source: opts.source,
  };

  if (!roster.ok || !roster.roster) {
    run.status = "invalid";
    run.problems = roster.problems;
    run.events.push({ at: nowIso(), type: "invalid_file", detail: `${roster.problems.length} problem(s); nothing sent to creators` });
    const notified: string[] = [];
    for (const m of roster.managerEmails) {
      emailManager(run, m, T.fileProblems(roster.problems), "file_problems");
      notified.push(m);
    }
    await deliverRun(run);
    await saveRun(run);
    await indexRun(run);
    return { run, newEmails: run.outbox.slice(), invalid: true, manager_notified: notified };
  }

  const at = nowIso();
  for (const p of roster.roster.invitations) {
    const c = roster.roster.creators.get(p.creator_id)!;
    run.invitations.push({
      invite_id: p.invite_id,
      creator: { ...c },
      campaign: p.campaign,
      deliverables: p.deliverables,
      post_deadline: p.post_deadline,
      manager_email: p.manager_email,
      state: "awaiting_reply",
      outcome: null,
      agreed_fee: null,
      current_offer: c.standard_fee,
      max_counter_sent: false,
      clarifications_sent: 0,
      reminder_sent: false,
      opted_out: false,
      escalated: false,
      opened_at: at,
      last_outbound_at: at,
      reminder_sent_at: null,
      last_inbound_at: null,
      last_inbound_message_id: null,
      thread_message_ids: [],
      last_real_send_at: null,
      creator_email_count: 0,
      holding_sent: false,
      transcript: [],
    });
  }
  for (const inv of run.invitations) emailCreator(run, inv, T.opening(inv), "opening");
  run.events.push({ at, type: "run_started", detail: `${run.invitations.length} invitation(s); opening emails created` });

  await deliverRun(run);
  await saveRun(run);
  await indexRun(run);
  return { run, newEmails: run.outbox.slice(), invalid: false, manager_notified: [] };
}

/* ------------------------------------------------------------------ reply handling */

export interface ReplyMeta {
  subject?: string;
  from?: string;
  messageId?: string | null;
  source?: "api" | "imap" | "upload" | "ui";
}

export interface ReplyOutcome {
  ignored: boolean;
  reason?: string;
  classification?: Classification;
  action?: string;
}

const REUSE_COVERED_RE = /(usage|re-?use|repost|whitelist|\bads?\b|advert|rights|licen[cs]e|boost)/i;

/** Apply the decision policy to one reply. Mutates the run (does not deliver or save). */
export async function applyReply(run: Run, inv: Invitation, text: string, meta: ReplyMeta = {}): Promise<ReplyOutcome> {
  const at = nowIso();
  const body = String(text ?? "").slice(0, 20000);
  inv.transcript.push({ direction: "in", at, subject: meta.subject, body });
  inv.last_inbound_at = at;
  if (meta.messageId) {
    inv.last_inbound_message_id = meta.messageId;
    inv.thread_message_ids.push(meta.messageId);
  }

  if (inv.state === "terminal") {
    run.events.push({ at, type: "reply_after_terminal", invite_id: inv.invite_id, detail: "reply recorded; nothing sent" });
    return { ignored: true, reason: "invitation_already_closed" };
  }

  const c = await classifyReply(body, {
    currentOffer: inv.current_offer,
    campaign: inv.campaign,
    deliverables: inv.deliverables,
    post_deadline: inv.post_deadline,
  });
  run.events.push({ at, type: "reply_classified", invite_id: inv.invite_id, data: c });
  const done = (action: string): ReplyOutcome => {
    run.events.push({ at, type: "decision", invite_id: inv.invite_id, detail: action });
    return { ignored: false, classification: c, action };
  };

  // 1. Opt-out: close, never email again (no confirmation either).
  if (c.wants_no_more_email) {
    inv.opted_out = true;
    close(inv, "DECLINED");
    return done("opt_out: DECLINED, nothing sent");
  }

  // 2. Out-of-brief requests: escalate (unless the brief already covers the topic).
  const exclCovered = EXCLUSIVITY_RE.test(inv.deliverables);
  const reuseCovered = REUSE_COVERED_RE.test(inv.deliverables);
  const asked: string[] = [];
  if (c.asks_exclusivity && !exclCovered) asked.push("exclusivity");
  if (c.asks_content_reuse_in_ads && !reuseCovered) asked.push("reuse of their content in ads / usage rights");
  if (c.other_out_of_brief_request) asked.push(c.other_out_of_brief_request);
  if (asked.length) {
    inv.escalated = true;
    inv.escalation_reason = asked.join("; ");
    if (run.settings.send_holding_reply && !inv.holding_sent) emailCreator(run, inv, T.holdingReply(inv), "holding_reply");
    close(inv, "ESCALATED");
    emailManager(run, inv.manager_email, T.escalation(inv, body, asked), "escalation", inv.invite_id);
    return done(`escalated: ${asked.join("; ")}`);
  }
  const coveredMention = (c.asks_exclusivity && exclCovered) || (c.asks_content_reuse_in_ads && reuseCovered);

  // 3. Factual question answerable from the roster.
  if (c.intent === "question" || (coveredMention && c.intent === "unclear")) {
    const topic = coveredMention ? "covered" : c.question_topic;
    emailCreator(run, inv, T.answerFromBrief(inv, topic), "answer");
    return done(`answered question (${topic ?? "other"}) from the brief`);
  }

  // 4. Decline.
  if (c.intent === "decline") {
    close(inv, "DECLINED");
    emailCreator(run, inv, T.closingDecline(inv, "declined"), "closing_decline");
    return done("declined");
  }

  // 5. Accept with no fee (or the same fee as the offer).
  if (c.intent === "accept" && (c.stated_fee === null || c.stated_fee === inv.current_offer)) {
    const fee = inv.max_counter_sent ? inv.creator.max_fee : inv.creator.standard_fee;
    close(inv, "CONFIRMED", fee);
    emailCreator(run, inv, T.confirmation(inv, fee), "confirmation");
    return done(`accepted: CONFIRMED at ${fee}`);
  }

  // 6. Counter with a verified fee.
  if ((c.intent === "counter" || c.intent === "accept") && c.stated_fee !== null) {
    const F = c.stated_fee;
    if (F <= inv.creator.max_fee) {
      close(inv, "CONFIRMED", F);
      emailCreator(run, inv, T.confirmation(inv, F), "confirmation");
      return done(`counter ${F} within max: CONFIRMED at ${F}`);
    }
    if (!inv.max_counter_sent) {
      inv.max_counter_sent = true;
      inv.current_offer = inv.creator.max_fee;
      emailCreator(run, inv, T.maxCounter(inv), "max_counter");
      return done(`counter ${F} above max: offered max once`);
    }
    close(inv, "DECLINED");
    emailCreator(run, inv, T.politeNo(inv), "polite_no");
    return done(`counter ${F} above max after final offer: polite no`);
  }

  // 7. Unclear: one clarification, then treat as a no.
  if (inv.clarifications_sent === 0) {
    inv.clarifications_sent++;
    emailCreator(run, inv, T.clarification(inv), "clarification");
    return done("unclear: asked once for clarification");
  }
  close(inv, "DECLINED");
  emailCreator(run, inv, T.closingDecline(inv, "unclear"), "closing_decline");
  return done("unclear twice: treated as no");
}

/* ------------------------------------------------------------------ timers and summary */

/** Apply reminder / no-response timers. force=true simulates the time passing (one step per call). */
export function advanceTimers(run: Run, now = Date.now(), force = false): number {
  if (run.status !== "in_progress") return 0;
  let changes = 0;
  for (const inv of run.invitations) {
    if (inv.state !== "awaiting_reply") continue;
    const since = now - Date.parse(inv.last_outbound_at);
    if (!inv.reminder_sent) {
      if (force || since >= run.settings.reminder_after_min * 60_000) {
        inv.reminder_sent = true;
        inv.reminder_sent_at = new Date(now).toISOString();
        emailCreator(run, inv, T.reminder(inv), "reminder");
        run.events.push({ at: nowIso(), type: "reminder_sent", invite_id: inv.invite_id });
        changes++;
      }
    } else if (force || since >= run.settings.final_after_min * 60_000) {
      close(inv, "NO_RESPONSE");
      run.events.push({ at: nowIso(), type: "no_response", invite_id: inv.invite_id, detail: "no reply after reminder; closed, never contacted again" });
      changes++;
    }
  }
  return changes + (maybeSummary(run) ? 1 : 0);
}

/** When every invitation is terminal, send exactly one summary per manager. */
export function maybeSummary(run: Run): boolean {
  if (run.status !== "in_progress" || run.summary_sent) return false;
  if (!run.invitations.length || run.invitations.some((i) => i.state !== "terminal")) return false;
  const managers: string[] = [];
  for (const i of run.invitations) if (!managers.includes(i.manager_email)) managers.push(i.manager_email);
  for (const m of managers) {
    const s = T.summary(run.invitations.filter((i) => i.manager_email === m));
    emailManager(run, m, s, "summary");
  }
  run.summary_sent = true;
  run.status = "complete";
  run.events.push({ at: nowIso(), type: "summary_sent", detail: `to ${managers.join(", ")}` });
  return true;
}

export function summaryOf(run: Run) {
  if (!run.summary_sent) return null;
  const emails = run.outbox.filter((e) => e.kind === "summary");
  const lines = run.invitations.map(T.summaryLine);
  return {
    to: emails.map((e) => e.to).join(", "),
    subject: "Creator outreach summary",
    body: lines.join("\n"),
    lines,
    per_manager: emails.map((e) => ({ to: e.to, subject: e.subject, body: e.body, lines: e.body.split("\n") })),
  };
}

/* ------------------------------------------------------------------ locked mutations */

export async function mutateRun<T>(
  runId: string,
  fn: (run: Run) => Promise<T> | T,
): Promise<{ run: Run; newEmails: Email[]; result: T } | null> {
  return withLock(`run:${runId}`, async () => {
    const run = await loadRun(runId);
    if (!run) return null;
    const before = run.outbox.length;
    const beforeIds = new Set(run.outbox.filter((e) => e.delivery === "queued").map((e) => e.id));
    const result = await fn(run);
    advanceTimers(run, Date.now(), false);
    await deliverRun(run);
    if (run.status !== "in_progress") await markRunInactive(run.id);
    await saveRun(run);
    void beforeIds;
    return { run, newEmails: run.outbox.slice(before), result };
  });
}

/* ------------------------------------------------------------------ routing inbound replies */

export interface InboundQuery {
  run_id?: string;
  invite_id?: string;
  from?: string;
  subject?: string;
  in_reply_to?: string;
  references?: string[];
}

export function inviteIdFromSubject(subject?: string): string | null {
  const m = String(subject || "").match(/\[\s*(INV-[A-Za-z0-9_-]+)\s*\]/i);
  return m ? m[1].toUpperCase() : null;
}

function pickInvitation(run: Run, inviteId: string | null, from: string | null): Invitation | null {
  if (inviteId) {
    const matches = run.invitations.filter((i) => i.invite_id === inviteId);
    return matches[0] ?? null;
  }
  if (from) {
    const mine = run.invitations.filter((i) => i.creator.email === from);
    return mine.find((i) => i.state === "awaiting_reply") ?? mine[0] ?? null;
  }
  return null;
}

/** Resolve a reply to {run, invitation}. Returns null when nothing matches. */
export async function resolveInvitation(q: InboundQuery): Promise<{ runId: string; inviteId: string; matchedBy: string } | null> {
  const from = q.from ? q.from.trim().toLowerCase() : null;
  const inviteId = (q.invite_id ? String(q.invite_id).trim().toUpperCase() : null) || inviteIdFromSubject(q.subject);

  if (q.run_id) {
    const run = await loadRun(q.run_id);
    if (!run) return null;
    const inv = pickInvitation(run, inviteId, from);
    return inv ? { runId: run.id, inviteId: inv.invite_id, matchedBy: "run_id" } : null;
  }

  const tryRun = async (runId: string | null, by: string, needInvite: string | null) => {
    if (!runId) return null;
    const run = await loadRun(runId);
    if (!run) return null;
    const inv = pickInvitation(run, needInvite, from);
    return inv ? { runId: run.id, inviteId: inv.invite_id, matchedBy: by } : null;
  };

  if (inviteId && from) {
    const r = await tryRun(await pointer(`latest_run_for_invite_email:${inviteId}:${from}`), "subject+sender", inviteId);
    if (r) return r;
  }
  for (const ref of [q.in_reply_to, ...(q.references || [])].filter(Boolean) as string[]) {
    const p = await pointer(`msgid:${ref.trim()}`);
    if (p) {
      const [runId, inv] = p.split("|");
      const r = await tryRun(runId, "message-id", inv);
      if (r) return r;
    }
  }
  if (inviteId) {
    const r = await tryRun(await pointer(`latest_run_for_invite:${inviteId}`), "invite_id", inviteId);
    if (r) return r;
  }
  if (from) {
    const r = await tryRun(await pointer(`latest_run_for_creator_email:${from}`), "sender", null);
    if (r) return r;
  }
  return null;
}

/** Full inbound path: resolve, apply under lock, deliver, save. */
export async function handleInbound(
  q: InboundQuery & { body: string; message_id?: string | null; source?: ReplyMeta["source"] },
): Promise<
  | { ok: true; run: Run; invite: Invitation; newEmails: Email[]; outcome: ReplyOutcome; matchedBy: string }
  | { ok: false; error: "invitation_not_found" }
> {
  const target = await resolveInvitation(q);
  if (!target) return { ok: false, error: "invitation_not_found" };
  const res = await mutateRun(target.runId, async (run) => {
    const inv = run.invitations.find((i) => i.invite_id === target.inviteId)!;
    const from = q.from?.trim().toLowerCase();
    if (from && from !== inv.creator.email && run.invitations.some((i) => i.manager_email === from)) {
      run.events.push({ at: nowIso(), type: "ignored_manager_mail", invite_id: inv.invite_id, detail: `mail from manager ${from} is not a creator reply` });
      return { ignored: true, reason: "from_manager" } as ReplyOutcome;
    }
    return applyReply(run, inv, q.body, { subject: q.subject, from: q.from, messageId: q.message_id, source: q.source });
  });
  if (!res) return { ok: false, error: "invitation_not_found" };
  const invite = res.run.invitations.find((i) => i.invite_id === target.inviteId)!;
  return { ok: true, run: res.run, invite, newEmails: res.newEmails, outcome: res.result, matchedBy: target.matchedBy };
}

export async function advanceRunById(runId: string, force: boolean) {
  return mutateRun(runId, (run) => advanceTimers(run, Date.now(), force));
}

/** Advance every in-progress run (timers + queued deliveries). */
export async function tickAll(): Promise<{ runs: number; emails: number }> {
  let emails = 0;
  const ids = await activeRunIds();
  for (const id of ids.slice(0, 50)) {
    try {
      const r = await mutateRun(id, () => undefined);
      if (!r) await markRunInactive(id);
      else emails += r.newEmails.length;
    } catch {
      /* keep going */
    }
  }
  return { runs: ids.length, emails };
}

/* ------------------------------------------------------------------ API views */

export function invitationView(i: Invitation) {
  return {
    invite_id: i.invite_id,
    creator: { id: i.creator.id, name: i.creator.name, email: i.creator.email },
    campaign: i.campaign,
    state: i.state,
    outcome: i.outcome,
    agreed_fee: i.agreed_fee,
    current_offer: i.current_offer,
    max_counter_sent: i.max_counter_sent,
    clarifications_sent: i.clarifications_sent,
    reminder_sent: i.reminder_sent,
    opted_out: i.opted_out,
    escalated: i.escalated,
  };
}

export function emailView(e: Email) {
  return {
    id: e.id,
    to: e.to,
    subject: e.subject,
    body: e.body,
    kind: e.kind,
    invite_id: e.invite_id ?? null,
    delivery: e.delivery,
    delivery_note: e.delivery_note,
    created_at: e.created_at,
  };
}

export function runView(run: Run) {
  return {
    run_id: run.id,
    id: run.id,
    created_at: run.created_at,
    status: run.status,
    settings: run.settings,
    invitations: run.invitations.map(invitationView),
    summary: summaryOf(run),
    summary_sent: run.summary_sent,
    problems: run.problems ?? [],
  };
}
