import { formatINR } from "./money";
import type { Invitation, Problem } from "./types";

/** Deterministic, short, polite email templates. Creator subjects always start with [INV-xxx]. */

export interface Draft {
  subject: string;
  body: string;
}

const SIGN = "Warm regards,\nGlowleaf Partnerships";

function firstName(inv: Invitation): string {
  const n = (inv.creator.name || "").trim();
  return n ? n.split(/\s+/)[0] : "there";
}

function prettyDate(ymd: string): string {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return ymd;
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return `${Number(m[3])} ${months[Number(m[2]) - 1]} ${m[1]}`;
}

export function tag(inv: Pick<Invitation, "invite_id">): string {
  return `[${inv.invite_id}]`;
}

export function opening(inv: Invitation): Draft {
  return {
    subject: `${tag(inv)} Collaboration invite: ${inv.campaign}`,
    body: [
      `Hi ${firstName(inv)},`,
      ``,
      `We'd love to have you on Glowleaf's "${inv.campaign}" campaign.`,
      ``,
      `What we'd need: ${inv.deliverables}`,
      `Posting deadline: ${prettyDate(inv.post_deadline)}`,
      `Fee: ${formatINR(inv.creator.standard_fee)}`,
      ``,
      `If this works for you, please reply with a clear "yes". If you have any questions, just reply to this email.`,
      ``,
      SIGN,
    ].join("\n"),
  };
}

export function reminder(inv: Invitation): Draft {
  return {
    subject: `${tag(inv)} Reminder: ${inv.campaign}`,
    body: [
      `Hi ${firstName(inv)},`,
      ``,
      `A quick reminder about our invite for "${inv.campaign}": ${inv.deliverables}, posted by ${prettyDate(inv.post_deadline)}, for a fee of ${formatINR(inv.current_offer)}.`,
      ``,
      `Could you reply with a yes or no so we can plan the campaign?`,
      ``,
      SIGN,
    ].join("\n"),
  };
}

export function clarification(inv: Invitation): Draft {
  return {
    subject: `${tag(inv)} Quick check: ${inv.campaign}`,
    body: [
      `Hi ${firstName(inv)},`,
      ``,
      `Thanks for getting back to us. We weren't quite sure of your answer, so just to confirm:`,
      ``,
      `Our offer is ${formatINR(inv.current_offer)} for ${inv.deliverables}, posted by ${prettyDate(inv.post_deadline)}.`,
      ``,
      `Could you reply with a clear "yes" or "no"? If you'd like a different fee, please tell us the exact amount.`,
      ``,
      SIGN,
    ].join("\n"),
  };
}

export function maxCounter(inv: Invitation): Draft {
  return {
    subject: `${tag(inv)} Our best offer: ${inv.campaign}`,
    body: [
      `Hi ${firstName(inv)},`,
      ``,
      `Thank you for coming back with your rate. We've looked at it carefully, and the most we are able to offer is ${formatINR(inv.creator.max_fee)} for ${inv.deliverables}, posted by ${prettyDate(inv.post_deadline)}.`,
      ``,
      `If that works for you, please reply "yes" and we'll confirm.`,
      ``,
      SIGN,
    ].join("\n"),
  };
}

export function confirmation(inv: Invitation, fee: number): Draft {
  return {
    subject: `${tag(inv)} Confirmed: ${inv.campaign}`,
    body: [
      `Hi ${firstName(inv)},`,
      ``,
      `Wonderful, you're confirmed for "${inv.campaign}".`,
      ``,
      `Agreed fee: ${formatINR(fee)}`,
      `Deliverables: ${inv.deliverables}`,
      `Posting deadline: ${prettyDate(inv.post_deadline)}`,
      ``,
      `Our brand manager will be in touch with the product and brief details. Thank you!`,
      ``,
      SIGN,
    ].join("\n"),
  };
}

export function politeNo(inv: Invitation): Draft {
  return {
    subject: `${tag(inv)} Thank you: ${inv.campaign}`,
    body: [
      `Hi ${firstName(inv)},`,
      ``,
      `Thank you for considering it. Unfortunately we aren't able to go above our final offer for this campaign, so we'll have to leave it here this time.`,
      ``,
      `We really appreciate your time and hope to work together on a future campaign.`,
      ``,
      SIGN,
    ].join("\n"),
  };
}

export function closingDecline(inv: Invitation, reason: "declined" | "unclear"): Draft {
  const line =
    reason === "declined"
      ? `Thanks for letting us know. No problem at all, and we hope to work with you on a future campaign.`
      : `Thanks for your reply. As we couldn't confirm a clear yes, we'll take it as a no for this campaign. No problem at all, and we hope to work with you in future.`;
  return {
    subject: `${tag(inv)} Thank you: ${inv.campaign}`,
    body: [`Hi ${firstName(inv)},`, ``, line, ``, SIGN].join("\n"),
  };
}

export function holdingReply(inv: Invitation): Draft {
  return {
    subject: `${tag(inv)} Re: ${inv.campaign}`,
    body: [
      `Hi ${firstName(inv)},`,
      ``,
      `Thanks, I've passed this to our brand manager, who will come back to you personally.`,
      ``,
      SIGN,
    ].join("\n"),
  };
}

export function answerFromBrief(inv: Invitation, topic: string | null): Draft {
  const lines: string[] = [];
  const t = topic || "other";
  if (t === "deadline") lines.push(`The posting deadline is ${prettyDate(inv.post_deadline)}.`);
  if (t === "deliverables") lines.push(`The deliverables are: ${inv.deliverables}.`);
  if (t === "fee") lines.push(`Our offer is ${formatINR(inv.current_offer)}.`);
  if (t === "campaign") lines.push(`The campaign is "${inv.campaign}".`);
  if (t === "covered") lines.push(`This is covered in the campaign brief: ${inv.deliverables}.`);
  if (!lines.length || t === "other" || t === "covered") {
    lines.push(
      `Here are the full details: campaign "${inv.campaign}"; deliverables: ${inv.deliverables}; posting deadline: ${prettyDate(inv.post_deadline)}; fee: ${formatINR(inv.current_offer)}.`,
    );
  }
  return {
    subject: `${tag(inv)} Re: ${inv.campaign}`,
    body: [
      `Hi ${firstName(inv)},`,
      ``,
      `Thanks for your question.`,
      ...lines,
      ``,
      `If you're happy to go ahead, please reply with a clear "yes".`,
      ``,
      SIGN,
    ].join("\n"),
  };
}

export function escalation(inv: Invitation, reply: string, asked: string[]): Draft {
  const fee = inv.max_counter_sent
    ? `We have offered ${formatINR(inv.current_offer)} (our final offer).`
    : `We have offered the standard fee of ${formatINR(inv.current_offer)}.`;
  const quoted = reply
    .trim()
    .split(/\r?\n/)
    .map((l) => `> ${l}`)
    .join("\n");
  return {
    subject: `ESCALATION [${inv.invite_id}]`,
    body: [
      `Hi,`,
      ``,
      `An invitation needs your decision.`,
      ``,
      `Invitation: ${inv.invite_id}`,
      `Creator: ${inv.creator.name || inv.creator.id} <${inv.creator.email}>`,
      `Campaign: ${inv.campaign}`,
      `Deliverables in the brief: ${inv.deliverables}`,
      `Posting deadline: ${inv.post_deadline}`,
      ``,
      `The creator's reply (verbatim):`,
      quoted,
      ``,
      `What was asked: ${asked.join("; ")}.`,
      `Why it needs you: the campaign brief does not cover this, so only you can decide it.`,
      ``,
      `Current fee position: ${fee} Approved range on file: ${formatINR(inv.creator.standard_fee)} standard, ${formatINR(inv.creator.max_fee)} maximum.`,
      ``,
      `The system has neither agreed to nor declined this request.`,
      `The creator has been told you will come back to them personally. Please reply to them directly.`,
      ``,
      `Glowleaf Creator Outreach`,
    ].join("\n"),
  };
}

export function summaryLine(inv: Pick<Invitation, "invite_id" | "outcome" | "agreed_fee">): string {
  const outcome = inv.outcome ?? "NO_RESPONSE";
  const fee = outcome === "CONFIRMED" && inv.agreed_fee !== null ? String(Math.round(inv.agreed_fee)) : "-";
  return `${inv.invite_id} | ${outcome} | ${fee}`;
}

export function summary(invs: Invitation[]): Draft & { lines: string[] } {
  const lines = invs.map(summaryLine);
  return { subject: "Creator outreach summary", body: lines.join("\n"), lines };
}

export function fileProblems(problems: Problem[]): Draft {
  return {
    subject: "Creator outreach: input file problems",
    body: [
      `Hi,`,
      ``,
      `The creator roster you uploaded could not be processed, so no emails have been sent to any creator.`,
      ``,
      `Problems found:`,
      ...problems.map((p, i) => `${i + 1}. ${p.message}`),
      ``,
      `Please fix the file and upload it again.`,
      ``,
      `Glowleaf Creator Outreach`,
    ].join("\n"),
  };
}
