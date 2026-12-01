/** Currency helpers and the deterministic fee parser (the guard against hallucinated fees). */

export function formatINR(n: number): string {
  const rounded = Math.round(n);
  // Indian digit grouping: 1,20,000
  return "₹" + rounded.toLocaleString("en-IN");
}

const NON_MONEY_AFTER =
  /^\s*(k\s+)?(followers?|subs(cribers)?|views?|likes?|impressions?|reach|people|fans|reels?|stories|story|posts?|videos?|days?|weeks?|months?|years?|hours?|mins?|minutes?|%|percent|x\b|times)/i;
const NON_MONEY_BEFORE = /(followers?|audience|subscribers?|reach|views?|impressions?|following|community|engagement|fans?)\s*(of|is|are|at|:|=|over|around|about|nearly|almost)?\s*(about|around|over|nearly|almost|roughly)?\s*$/i;
const MONTHS = /(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s*$/i;
const MONTH_AFTER = /^\s*(st|nd|rd|th)?\s*(of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)/i;

function toNumber(raw: string): number {
  return Number(raw.replace(/,/g, ""));
}

function applyUnit(value: number, unit?: string): number {
  if (!unit) return value;
  const u = unit.toLowerCase();
  if (u === "k" || u.startsWith("thousand")) return value * 1000;
  if (u.startsWith("lakh") || u.startsWith("lac") || u === "l") return value * 100000;
  if (u === "cr" || u.startsWith("crore")) return value * 10000000;
  return value;
}

export interface ParsedAmount {
  value: number;
  text: string;
  index: number;
  currency: boolean;
}

/**
 * Extract every money amount from free text.
 * Handles ₹12,000 / Rs 12000 / INR 12k / 12 K / 12 thousand / 1.2 lakh / plain 12000.
 * Ignores dates, counts ("2 stories") and audience numbers ("50k followers").
 */
export function parseAmounts(text: string): ParsedAmount[] {
  if (!text) return [];
  const out: ParsedAmount[] = [];
  const src = String(text).replace(/ /g, " ");
  const re =
    /(₹|\brs\.?|\binr|\brupees?)?\s*(\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(k\b|thousand\b|lakhs?\b|lacs?\b|l\b|crores?\b|cr\b)?\s*(\/-|rupees?\b|rs\b|inr\b)?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const [full, cur, num, unit, curAfter] = m;
    if (!num) continue;
    const start = m.index + full.indexOf(num);
    const before = src.slice(Math.max(0, start - 40), start);
    const rightAfterNum = src.slice(start + num.length);
    const afterMatch = src.slice(m.index + full.length);
    const hasCurrency = Boolean(cur || curAfter);

    // dates such as 2026-12-15, 15/12/2026, 15.12.2026
    if (/\d\s*[-/.]\s*$/.test(before) && !cur) continue;
    if (/^[-/.]\d/.test(rightAfterNum)) continue;

    let value = applyUnit(toNumber(num), unit);
    if (!Number.isFinite(value) || value <= 0) continue;

    if (!hasCurrency) {
      if (NON_MONEY_AFTER.test(afterMatch)) continue; // "50k followers", "2 stories"
      if (NON_MONEY_BEFORE.test(before)) continue; // "audience of 250k"
      if (MONTHS.test(before) || MONTH_AFTER.test(rightAfterNum)) continue; // "Dec 15", "15th Dec"
      if (!unit) {
        if (value < 500) continue; // small counts
        if (/^\d{4}$/.test(num) && value >= 1990 && value <= 2100) continue; // years
        if (num.replace(/[,.]/g, "").length > 8) continue; // phone numbers
      }
    }
    value = Math.round(value);
    out.push({ value, text: full.trim(), index: m.index, currency: hasCurrency });
  }
  return out;
}

/** Parse a fee cell from the spreadsheet: number, "₹12,000", "12k", "Rs. 12000". */
export function parseFeeCell(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v).trim();
  if (!s) return null;
  const cleaned = s.replace(/[₹,\s]/g, "").replace(/^(rs\.?|inr)/i, "").replace(/\/-$/, "");
  if (/^\d+(\.\d+)?$/.test(cleaned)) return Number(cleaned);
  const amounts = parseAmounts(s);
  if (amounts.length === 1) return amounts[0].value;
  return null;
}

/** Collect money-looking numbers in an outbound body (used as a last-line guard on emails). */
export function moneyFiguresInProse(body: string): number[] {
  const re = /₹\s*(\d{1,3}(?:,\d{2,3})+|\d+)/g;
  const out: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) out.push(toNumber(m[1]));
  return out;
}
