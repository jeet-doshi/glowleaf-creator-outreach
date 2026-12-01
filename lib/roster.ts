import * as XLSX from "xlsx";
import { z } from "zod";
import { parseFeeCell } from "./money";
import type { Creator, Problem } from "./types";

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_INVITATIONS = 200;

export interface RawRow {
  row: number;
  [key: string]: unknown;
}

export interface ParsedInvitation {
  invite_id: string;
  creator_id: string;
  campaign: string;
  deliverables: string;
  post_deadline: string;
  manager_email: string;
  row: number;
}

export interface ValidRoster {
  creators: Map<string, Creator>;
  invitations: ParsedInvitation[];
}

export interface RosterResult {
  ok: boolean;
  problems: Problem[];
  roster?: ValidRoster;
  /** distinct, valid manager emails found in the Invitations sheet (used to report problems) */
  managerEmails: string[];
}

const emailSchema = z.string().email();
export function isValidEmail(s: string): boolean {
  return emailSchema.safeParse(s).success;
}

export function norm(s: unknown): string {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[\s_\-.()/]+/g, "");
}

const CREATOR_COLS: Record<string, string[]> = {
  creator_id: ["creatorid", "id", "creator", "creatorcode"],
  name: ["name", "creatorname", "fullname"],
  email: ["email", "emailaddress", "creatoremail", "mail", "emailid"],
  niche: ["niche", "category", "vertical"],
  standard_fee: ["standardfee", "fee", "standardrate", "stdfee", "basefee", "standardfeeinr", "standardfeers"],
  max_fee: ["maxfee", "maximumfee", "approvedmax", "maxapprovedfee", "maxfeeinr", "maxfeers", "approvedmaxfee", "maximumapprovedfee"],
};
const INVITE_COLS: Record<string, string[]> = {
  invite_id: ["inviteid", "invitationid", "invite", "id"],
  creator_id: ["creatorid", "creator", "creatorcode"],
  campaign: ["campaign", "campaignname", "campaignproduct", "campaignandproduct"],
  deliverables: ["deliverables", "deliverable", "expecteddeliverables"],
  post_deadline: ["postdeadline", "deadline", "postingdeadline", "postdate"],
  manager_email: ["manageremail", "brandmanageremail", "manager", "reportto", "reporttoemail", "brandmanager"],
};
const REQUIRED_CREATOR = ["creator_id", "name", "email", "standard_fee", "max_fee"];
const REQUIRED_INVITE = ["invite_id", "creator_id", "campaign", "deliverables", "post_deadline", "manager_email"];

function mapHeaders(headerRow: unknown[], spec: Record<string, string[]>): Record<string, number> {
  const idx: Record<string, number> = {};
  const normed = headerRow.map(norm);
  for (const [canon, aliases] of Object.entries(spec)) {
    // exact canonical first, then aliases in order
    let i = normed.indexOf(norm(canon));
    if (i < 0) {
      for (const a of aliases) {
        i = normed.indexOf(a);
        if (i >= 0) break;
      }
    }
    if (i >= 0 && !Object.values(idx).includes(i)) idx[canon] = i;
  }
  return idx;
}

function cellStr(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).trim();
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};
function pad(n: number) {
  return String(n).padStart(2, "0");
}
function validYMD(y: number, m: number, d: number): string | null {
  if (!(y >= 1900 && y <= 2200 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** Normalise an Excel serial, Date or text date to YYYY-MM-DD. Returns null if not a date. */
export function normaliseDate(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (v instanceof Date && !isNaN(v.getTime())) {
    return validYMD(v.getFullYear(), v.getMonth() + 1, v.getDate()) ?? v.toISOString().slice(0, 10);
  }
  if (typeof v === "number" && Number.isFinite(v)) {
    if (v > 20000 && v < 80000) {
      const p = XLSX.SSF.parse_date_code(v);
      if (p) return validYMD(p.y, p.m, p.d);
    }
    return null;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/);
  if (m) return validYMD(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) {
    // India uses day-first. If the first part > 12 it must be the day anyway.
    const a = +m[1], b = +m[2];
    if (b > 12 && a <= 12) return validYMD(+m[3], a, b);
    return validYMD(+m[3], b, a);
  }
  m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\.?,?\s+(\d{4})$/i);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) return validYMD(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1]);
  m = s.match(/^([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i);
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) return validYMD(+m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], +m[2]);
  if (/^\d{5}(\.\d+)?$/.test(s)) return normaliseDate(Number(s));
  return null;
}

export type FileKind = "xlsx" | "xls" | "unknown";
export function sniff(buf: Uint8Array): FileKind {
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return "xlsx";
  if (buf.length >= 8 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) return "xls";
  return "unknown";
}

interface SheetRows {
  headers: unknown[];
  rows: { row: number; cells: unknown[] }[];
}

function sheetToRows(ws: XLSX.WorkSheet): SheetRows {
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: null, blankrows: true });
  // header = first non-empty row
  let h = 0;
  while (h < aoa.length && (aoa[h] || []).every((c) => c === null || String(c).trim() === "")) h++;
  const headers = aoa[h] || [];
  const rows: SheetRows["rows"] = [];
  for (let i = h + 1; i < aoa.length; i++) {
    const cells = aoa[i] || [];
    if (cells.every((c) => c === null || String(c).trim() === "")) continue;
    rows.push({ row: i + 1, cells });
  }
  return { headers, rows };
}

function findSheet(wb: XLSX.WorkBook, names: string[]): string | null {
  for (const sn of wb.SheetNames) if (names.includes(norm(sn))) return sn;
  return null;
}

export interface TableInput {
  creators: Record<string, unknown>[] | null;
  invitations: Record<string, unknown>[] | null;
}

/** Read an xlsx buffer into plain tables (header-mapped). Problems are file-level only. */
export function readWorkbook(buf: Uint8Array): { tables?: TableInputMapped; problems: Problem[] } {
  const problems: Problem[] = [];
  if (!buf || buf.length === 0) {
    return { problems: [{ code: "empty_file", message: "The uploaded file is empty." }] };
  }
  if (buf.length > MAX_FILE_BYTES) {
    return { problems: [{ code: "file_too_large", message: `The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.` }] };
  }
  if (sniff(buf) === "unknown") {
    return {
      problems: [{ code: "not_xlsx", message: "The uploaded file is not an Excel workbook (.xlsx). Please upload the Glowleaf input template." }],
    };
  }
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(buf, { type: "array", cellDates: true, dense: false });
  } catch {
    return { problems: [{ code: "file_unreadable", message: "The Excel file could not be read. It may be corrupted or password-protected." }] };
  }
  const cName = findSheet(wb, ["creators", "creator", "creatorlist", "creatorsheet"]);
  const iName = findSheet(wb, ["invitations", "invitation", "invites", "invite", "invitationlist"]);
  if (!cName) problems.push({ code: "missing_sheet", sheet: "Creators", message: 'The workbook has no "Creators" sheet.' });
  if (!iName) problems.push({ code: "missing_sheet", sheet: "Invitations", message: 'The workbook has no "Invitations" sheet.' });

  const out: TableInputMapped = { creators: null, invitations: null };
  if (cName) {
    const t = sheetToRows(wb.Sheets[cName]);
    out.creators = mapTable(t, CREATOR_COLS, "Creators", REQUIRED_CREATOR, problems);
  }
  if (iName) {
    const t = sheetToRows(wb.Sheets[iName]);
    out.invitations = mapTable(t, INVITE_COLS, "Invitations", REQUIRED_INVITE, problems);
  }
  return { tables: out, problems };
}

export interface TableInputMapped {
  creators: RawRow[] | null;
  invitations: RawRow[] | null;
}

function mapTable(
  t: SheetRows,
  spec: Record<string, string[]>,
  sheet: string,
  required: string[],
  problems: Problem[],
): RawRow[] | null {
  const idx = mapHeaders(t.headers, spec);
  const missing = required.filter((c) => idx[c] === undefined);
  if (missing.length) {
    problems.push({
      code: "missing_columns",
      sheet,
      message: `The "${sheet}" sheet is missing required column(s): ${missing.join(", ")}.`,
    });
  }
  return t.rows.map(({ row, cells }) => {
    const r: RawRow = { row };
    for (const [canon, i] of Object.entries(idx)) r[canon] = cells[i];
    return r;
  });
}

/** Convert JSON input ({creators:[...], invitations:[...]}) to mapped tables. */
export function readJsonTables(body: { creators?: unknown; invitations?: unknown }): { tables: TableInputMapped; problems: Problem[] } {
  const problems: Problem[] = [];
  const conv = (arr: unknown, spec: Record<string, string[]>, sheet: string, required: string[]): RawRow[] | null => {
    if (!Array.isArray(arr)) {
      problems.push({ code: "missing_sheet", sheet, message: `The input has no "${sheet}" list.` });
      return null;
    }
    const allKeys = new Set<string>();
    for (const o of arr) if (o && typeof o === "object") Object.keys(o).forEach((k) => allKeys.add(k));
    const headers = [...allKeys];
    const idx = mapHeaders(headers, spec);
    const missing = required.filter((c) => idx[c] === undefined);
    if (missing.length && arr.length)
      problems.push({ code: "missing_columns", sheet, message: `The "${sheet}" list is missing required field(s): ${missing.join(", ")}.` });
    return arr.map((o, i) => {
      const r: RawRow = { row: i + 2 };
      for (const [canon, j] of Object.entries(idx)) r[canon] = o && typeof o === "object" ? (o as Record<string, unknown>)[headers[j]] : undefined;
      return r;
    });
  };
  return {
    tables: {
      creators: conv(body.creators, CREATOR_COLS, "Creators", REQUIRED_CREATOR),
      invitations: conv(body.invitations, INVITE_COLS, "Invitations", REQUIRED_INVITE),
    },
    problems,
  };
}

/** Full validation of mapped tables. Never throws. */
export function validateTables(tables: TableInputMapped | undefined, fileProblems: Problem[]): RosterResult {
  const problems: Problem[] = [...fileProblems];
  const managerEmails: string[] = [];
  const creators = new Map<string, Creator>();
  const invitations: ParsedInvitation[] = [];
  if (!tables) return { ok: false, problems, managerEmails };

  const missingCols = (sheet: string) => problems.some((p) => p.code === "missing_columns" && p.sheet === sheet);

  // ---- Creators
  const creatorRows = tables.creators;
  const creatorRowById = new Map<string, RawRow>();
  if (creatorRows) {
    if (creatorRows.length === 0) problems.push({ code: "no_creators", sheet: "Creators", message: 'The "Creators" sheet has no creator rows.' });
    for (const r of creatorRows) {
      const id = cellStr(r.creator_id);
      if (!id) {
        if (!missingCols("Creators"))
          problems.push({ code: "missing_creator_id", sheet: "Creators", row: r.row, message: `Creators sheet row ${r.row}: creator_id is empty.` });
        continue;
      }
      if (creatorRowById.has(id)) {
        problems.push({ code: "duplicate_creator_id", sheet: "Creators", row: r.row, creator_id: id, message: `Creators sheet row ${r.row}: creator_id ${id} appears more than once.` });
        continue;
      }
      creatorRowById.set(id, r);
      const std = parseFeeCell(r.standard_fee);
      const max = parseFeeCell(r.max_fee);
      if (!missingCols("Creators")) {
        if (std === null || !(std > 0))
          problems.push({ code: "invalid_fee", sheet: "Creators", row: r.row, creator_id: id, message: `Creators sheet row ${r.row} (${id}): standard_fee "${cellStr(r.standard_fee)}" is not a positive number.` });
        if (max === null || !(max > 0))
          problems.push({ code: "invalid_fee", sheet: "Creators", row: r.row, creator_id: id, message: `Creators sheet row ${r.row} (${id}): max_fee "${cellStr(r.max_fee)}" is not a positive number.` });
        if (std !== null && max !== null && std > 0 && max > 0 && max < std)
          problems.push({ code: "max_below_standard", sheet: "Creators", row: r.row, creator_id: id, message: `Creators sheet row ${r.row} (${id}): max_fee (${max}) is lower than standard_fee (${std}).` });
      }
      creators.set(id, {
        id,
        name: cellStr(r.name),
        email: cellStr(r.email).toLowerCase(),
        niche: cellStr(r.niche),
        standard_fee: std ?? 0,
        max_fee: max ?? 0,
      });
    }
  }

  // ---- Invitations
  const invRows = tables.invitations;
  if (invRows) {
    if (invRows.length === 0) problems.push({ code: "no_invitations", sheet: "Invitations", message: 'The "Invitations" sheet has no invitations.' });
    if (invRows.length > MAX_INVITATIONS)
      problems.push({ code: "too_many_invitations", sheet: "Invitations", message: `The file has ${invRows.length} invitations; the limit per upload is ${MAX_INVITATIONS}.` });
    const seenInv = new Set<string>();
    const checkedCreators = new Set<string>();
    for (const r of invRows) {
      const inv = cellStr(r.invite_id).toUpperCase();
      const cid = cellStr(r.creator_id);
      const mgr = cellStr(r.manager_email).toLowerCase();
      const label = inv ? `Invitations sheet row ${r.row} (${inv})` : `Invitations sheet row ${r.row}`;
      if (mgr && isValidEmail(mgr) && !managerEmails.includes(mgr)) managerEmails.push(mgr);
      if (missingCols("Invitations")) continue;

      if (!inv) problems.push({ code: "missing_invite_id", sheet: "Invitations", row: r.row, message: `${label}: invite_id is empty.` });
      else if (seenInv.has(inv))
        problems.push({ code: "duplicate_invite_id", sheet: "Invitations", row: r.row, invite_id: inv, message: `${label}: invite_id ${inv} appears more than once.` });
      if (inv) seenInv.add(inv);

      if (!mgr) problems.push({ code: "missing_manager_email", sheet: "Invitations", row: r.row, invite_id: inv || undefined, message: `${label}: manager_email is empty.` });
      else if (!isValidEmail(mgr))
        problems.push({ code: "invalid_manager_email", sheet: "Invitations", row: r.row, invite_id: inv || undefined, message: `${label}: manager_email "${mgr}" is not a valid email address.` });

      const campaign = cellStr(r.campaign);
      const deliverables = cellStr(r.deliverables);
      if (!campaign) problems.push({ code: "missing_field", sheet: "Invitations", row: r.row, invite_id: inv || undefined, message: `${label}: campaign is empty.` });
      if (!deliverables) problems.push({ code: "missing_field", sheet: "Invitations", row: r.row, invite_id: inv || undefined, message: `${label}: deliverables is empty.` });
      const rawDeadline = r.post_deadline;
      let deadline = normaliseDate(rawDeadline);
      if (!cellStr(rawDeadline)) {
        problems.push({ code: "missing_field", sheet: "Invitations", row: r.row, invite_id: inv || undefined, message: `${label}: post_deadline is empty.` });
      } else if (!deadline) {
        problems.push({ code: "invalid_date", sheet: "Invitations", row: r.row, invite_id: inv || undefined, message: `${label}: post_deadline "${cellStr(rawDeadline)}" is not a valid date (use YYYY-MM-DD).` });
        deadline = cellStr(rawDeadline);
      }

      if (!cid) {
        problems.push({ code: "missing_creator_id", sheet: "Invitations", row: r.row, invite_id: inv || undefined, message: `${label}: creator_id is empty.` });
      } else if (tables.creators && !creatorRowById.has(cid)) {
        problems.push({ code: "unknown_creator", sheet: "Invitations", row: r.row, invite_id: inv || undefined, creator_id: cid, message: `${label}: creator ${cid} is not on the Creators sheet.` });
      } else if (creatorRowById.has(cid) && !checkedCreators.has(cid)) {
        checkedCreators.add(cid);
        const c = creators.get(cid)!;
        const crow = creatorRowById.get(cid)!;
        if (!c.email)
          problems.push({ code: "creator_missing_email", sheet: "Creators", row: crow.row, creator_id: cid, invite_id: inv || undefined, message: `Creators sheet row ${crow.row}: creator ${cid}${c.name ? ` (${c.name})` : ""} has no email address.` });
        else if (!isValidEmail(c.email))
          problems.push({ code: "creator_invalid_email", sheet: "Creators", row: crow.row, creator_id: cid, invite_id: inv || undefined, message: `Creators sheet row ${crow.row}: creator ${cid} has an invalid email address "${c.email}".` });
      }
      invitations.push({ invite_id: inv, creator_id: cid, campaign, deliverables, post_deadline: deadline ?? "", manager_email: mgr, row: r.row });
    }
  }

  return { ok: problems.length === 0, problems, managerEmails, roster: problems.length === 0 ? { creators, invitations } : undefined };
}

export function validateWorkbook(buf: Uint8Array): RosterResult {
  try {
    const { tables, problems } = readWorkbook(buf);
    return validateTables(tables, problems);
  } catch (e) {
    return { ok: false, managerEmails: [], problems: [{ code: "file_unreadable", message: `The file could not be processed: ${(e as Error)?.message || "unknown error"}` }] };
  }
}

export function validateJson(body: { creators?: unknown; invitations?: unknown }): RosterResult {
  try {
    const { tables, problems } = readJsonTables(body);
    return validateTables(tables, problems);
  } catch (e) {
    return { ok: false, managerEmails: [], problems: [{ code: "invalid_input", message: `The input could not be processed: ${(e as Error)?.message || "unknown error"}` }] };
  }
}
