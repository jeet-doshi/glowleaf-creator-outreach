import { NextResponse } from "next/server";

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Cache-Control": "no-store",
};

export function json(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: CORS_HEADERS });
}

export function error(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
  return json({ ok: false, error: code, message, ...extra }, status);
}

export function options() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

/** Wrap a handler so it can never produce an unstructured 500. */
export function safe<A extends unknown[]>(fn: (...args: A) => Promise<Response>) {
  return async (...args: A): Promise<Response> => {
    try {
      return await fn(...args);
    } catch (e) {
      console.error("[glowleaf] handler error", e);
      return error(500, "internal_error", "Something went wrong while handling this request. The app is still running; please try again.", {
        detail: String((e as Error)?.message || e).slice(0, 300),
      });
    }
  };
}

export function bool(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  return ["1", "true", "yes", "on"].includes(String(v ?? "").trim().toLowerCase());
}

export function num(v: unknown): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= 60 * 24 * 14 ? n : undefined;
}

/** Read a request body as a plain object from JSON, urlencoded or multipart. Never throws. */
export async function readBodyObject(req: Request): Promise<{ obj: Record<string, unknown> | null; error?: string }> {
  const ct = (req.headers.get("content-type") || "").toLowerCase();
  try {
    if (ct.includes("multipart/form-data") || ct.includes("application/x-www-form-urlencoded")) {
      const fd = await req.formData();
      const obj: Record<string, unknown> = {};
      for (const [k, v] of fd.entries()) obj[k] = typeof v === "string" ? v : v;
      return { obj };
    }
    const text = await req.text();
    if (!text.trim()) return { obj: null, error: "empty_body" };
    if (text.length > 1_000_000) return { obj: null, error: "body_too_large" };
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { obj: parsed as Record<string, unknown> };
      return { obj: null, error: "json_not_object" };
    } catch {
      // maybe urlencoded without header
      if (/^[\w%.-]+=/.test(text)) return { obj: Object.fromEntries(new URLSearchParams(text)) };
      return { obj: { body: text }, error: undefined };
    }
  } catch {
    return { obj: null, error: "unreadable_body" };
  }
}
