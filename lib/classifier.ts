import { z } from "zod";
import { parseAmounts } from "./money";
import type { Classification } from "./types";
import { llmClassify } from "./llm";

/**
 * Reply classifier. The LLM (if configured) only reads and extracts. Deterministic guards always run
 * afterwards, and a pure-regex heuristic classifier is the fallback.
 */

export const classificationSchema = z.object({
  intent: z.enum(["accept", "counter", "decline", "question", "unclear"]),
  stated_fee: z.number().nullable(),
  wants_no_more_email: z.boolean(),
  asks_exclusivity: z.boolean(),
  asks_content_reuse_in_ads: z.boolean(),
  other_out_of_brief_request: z.string().nullable(),
  question_topic: z.enum(["deliverables", "deadline", "fee", "campaign", "other"]).nullable(),
  confidence: z.number().min(0).max(1),
});

export const OPT_OUT_RE =
  /\b(unsubscribe|stop (emailing|contacting|messaging|mailing|sending)|don'?t (email|contact|message|mail)|do not (email|contact|message|mail)|remove me|take me off|no more emails?|never (email|contact) me)\b/i;
export const EXCLUSIVITY_RE = /exclusiv/i;
export const REUSE_RE =
  /(usage rights|\bre-?use\b|\bre-?using\b|\brepost|whitelist|paid ads?|run (it |this |them )?as (an )?ads?|spark ads?|partnership ads?|\bboost(ed|ing)?\b|licen[cs](e|ing)|ad rights|in (your|glowleaf'?s?) ads)/i;
export const OTHER_OOB_RE: { re: RegExp; label: string }[] = [
  { re: /\b(advance|upfront|up-front|up front)\b[^.?!]*\b(pay|payment|paid|fee)|\b(pay|payment|paid)\b[^.?!]*\b(advance|upfront|up-front|up front)\b|payment terms|\bnet ?\d{1,3}\b|\b\d{1,3}\s?%\s*(upfront|advance|before)/i, label: "payment terms (advance / upfront payment)" },
  { re: /\b(extra|additional|more|free|complimentary)\s+(products?|samples?|kits?|units?|hampers?|vouchers?)\b/i, label: "extra / free products" },
  { re: /\b(instead of|swap|replace|change|reduce|fewer|only do|skip)\b[^.?!]*\b(reels?|stor(y|ies)|posts?|deliverables?|videos?)\b/i, label: "a change to the deliverables" },
  { re: /\b(travel|accommodation|flight|hotel)\b[^.?!]*\b(cover|paid|pay|reimburs)/i, label: "travel / expenses" },
  { re: /\b(commission|affiliate|revenue share|rev share|discount code|promo code)\b/i, label: "commission / affiliate terms" },
];

const DECLINE_RE =
  /(not interested|\bcan'?t\b|\bcannot\b|\bpass\b|\bdecline\b|\bno thanks\b|\bno,? thank you\b|\bnot able\b|\bunable\b|\bwon'?t be able\b|\bnot for me\b|\bno deal\b|\bnot available\b|\bi'?ll skip\b|\bhave to say no\b|^\s*no\b)/i;
const ACCEPT_RE =
  /(\byes\b|\byep\b|\byeah\b|\bsure\b|happy to|\bagreed?\b|\bdeal\b|count me in|sounds good|\bokay\b|\bok\b|\bi'?m in\b|\babsolutely\b|\bconfirm(ed)?\b|\bgo ahead\b|\blet'?s do (it|this)\b|works for me|\bdone\b|\bperfect\b|\bgreat,? (let'?s|i'?ll)|\bi accept\b|\bwould love to\b|\bi'?d love to\b|\bon board\b)/i;
const CONDITIONAL_RE = /(\bbut\b|\bif\b|\bmaybe\b|\bdepends\b|\bhowever\b|\bunless\b|\bprovided\b|\bnot sure\b|\bperhaps\b|\bmight\b|\bconditional\b|\bonly when\b|\bthink about\b)/i;
const QUESTION_WORDS = /(\?|^\s*(what|when|which|how|where|who|is|are|can|could|do|does|will|would)\b)/im;

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function questionTopic(text: string): Classification["question_topic"] {
  const t = text.toLowerCase();
  if (/(deadline|when|date|due|by when|post by|timeline|go live|live date)/.test(t)) return "deadline";
  if (/(fee|pay|how much|rate|budget|amount|compensation|paid)/.test(t)) return "fee";
  if (/(deliverable|what do (i|you) need|reels?|stor(y|ies)|posts?|content|what exactly)/.test(t)) return "deliverables";
  if (/(campaign|product|brand|serum|launch)/.test(t)) return "campaign";
  return "other";
}

/** Pick the fee the creator is asking for from the parsed amounts. */
export function pickFee(amounts: number[], currentOffer?: number): number | null {
  if (!amounts.length) return null;
  const uniq = [...new Set(amounts)];
  if (uniq.length === 1) return uniq[0];
  const others = currentOffer ? uniq.filter((a) => a !== currentOffer) : uniq;
  return Math.max(...(others.length ? others : uniq));
}

export function oobFlags(text: string) {
  const other = OTHER_OOB_RE.filter((o) => o.re.test(text)).map((o) => o.label);
  return {
    wants_no_more_email: OPT_OUT_RE.test(text),
    asks_exclusivity: EXCLUSIVITY_RE.test(text),
    asks_content_reuse_in_ads: REUSE_RE.test(text),
    other_out_of_brief_request: other.length ? other.join("; ") : null,
  };
}

export function heuristicClassify(text: string, currentOffer?: number): Classification {
  const body = (text || "").trim();
  const flags = oobFlags(body);
  const amounts = parseAmounts(body).map((a) => a.value);
  const sents = sentences(body);
  const questionSents = sents.filter((s) => s.includes("?"));
  const feeInStatement = sents.some((s) => !s.includes("?") && parseAmounts(s).length > 0);
  const notes: string[] = [];

  const base = { ...flags, confidence: 0.6, source: "heuristic" as const, notes };

  if (!body) return { ...base, intent: "unclear", stated_fee: null, question_topic: null, confidence: 0 };

  const hasDecline = DECLINE_RE.test(body);
  const hasAccept = ACCEPT_RE.test(body);
  const conditional = CONDITIONAL_RE.test(body);

  // A fee stated as a statement → counter (also covers "yes, for 12000")
  if (amounts.length && feeInStatement) {
    const fee = pickFee(amounts, currentOffer);
    return { ...base, intent: "counter", stated_fee: fee, question_topic: null };
  }
  if (hasDecline && !hasAccept) return { ...base, intent: "decline", stated_fee: null, question_topic: null };
  if (hasDecline && hasAccept) {
    // "no thanks, but ok" style contradictions
    return { ...base, intent: /^\s*no\b|not interested|no thanks/i.test(body) ? "decline" : "unclear", stated_fee: null, question_topic: null };
  }
  const isQuestion = questionSents.length > 0 || (QUESTION_WORDS.test(body) && !hasAccept);
  if (hasAccept && !conditional && !isQuestion) return { ...base, intent: "accept", stated_fee: null, question_topic: null, confidence: 0.8 };
  if (isQuestion) {
    const q = questionSents.length ? questionSents.join(" ") : body;
    return { ...base, intent: "question", stated_fee: null, question_topic: questionTopic(q) };
  }
  return { ...base, intent: "unclear", stated_fee: null, question_topic: null, confidence: 0.3 };
}

/** Deterministic guards applied to any classification (LLM or heuristic). */
export function applyGuards(c: Classification, text: string, currentOffer?: number): Classification {
  const out: Classification = { ...c, notes: [...(c.notes ?? [])] };
  const flags = oobFlags(text);
  out.wants_no_more_email = out.wants_no_more_email || flags.wants_no_more_email;
  out.asks_exclusivity = out.asks_exclusivity || flags.asks_exclusivity;
  out.asks_content_reuse_in_ads = out.asks_content_reuse_in_ads || flags.asks_content_reuse_in_ads;
  out.other_out_of_brief_request = out.other_out_of_brief_request || flags.other_out_of_brief_request;

  const amounts = parseAmounts(text).map((a) => a.value);
  if (out.stated_fee !== null && out.stated_fee !== undefined) {
    const f = Math.round(Number(out.stated_fee));
    if (!amounts.includes(f)) {
      out.notes!.push(`stated_fee ${out.stated_fee} not found in the reply text; treated as unclear`);
      out.stated_fee = null;
      if (out.intent === "counter" || out.intent === "accept") out.intent = "unclear";
    } else {
      out.stated_fee = f;
      if (out.intent === "accept" && currentOffer !== undefined && f !== currentOffer) out.intent = "counter";
    }
  }
  if (out.intent === "counter" && (out.stated_fee === null || out.stated_fee === undefined)) {
    const f = pickFee(amounts, currentOffer);
    if (f !== null) out.stated_fee = f;
    else {
      out.intent = "unclear";
      out.notes!.push("counter without a verifiable fee; treated as unclear");
    }
  }
  return out;
}

export interface ClassifyContext {
  currentOffer: number;
  campaign: string;
  deliverables: string;
  post_deadline: string;
}

export type LlmFn = (text: string, ctx: ClassifyContext) => Promise<unknown | null>;
let llmOverride: LlmFn | null | undefined;
/** Tests: inject a mocked LLM (or null to force the heuristic). */
export function setLlmForTests(fn: LlmFn | null | undefined) {
  llmOverride = fn;
}

export async function classifyReply(text: string, ctx: ClassifyContext): Promise<Classification> {
  let result: Classification | null = null;
  const llm: LlmFn | null = llmOverride === undefined ? llmClassify : llmOverride;
  if (llm) {
    for (let attempt = 0; attempt < 2 && !result; attempt++) {
      try {
        const raw = await llm(text, ctx);
        if (raw === null || raw === undefined) break; // not configured
        const parsed = classificationSchema.safeParse(raw);
        if (parsed.success) result = { ...parsed.data, source: "llm", notes: [] };
      } catch {
        /* retry once, then fall back */
      }
    }
  }
  if (!result) result = heuristicClassify(text, ctx.currentOffer);
  return applyGuards(result, text, ctx.currentOffer);
}
