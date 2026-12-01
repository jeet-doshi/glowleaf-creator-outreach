import { Redis } from "@upstash/redis";
import type { Run } from "./types";

/**
 * Tiny key-value store: Upstash Redis when configured, otherwise in-memory (local dev / tests).
 */
interface KV {
  kind: "redis" | "memory";
  get(key: string): Promise<string | null>;
  set(key: string, value: string, opts?: { ex?: number; nx?: boolean }): Promise<boolean>;
  del(key: string): Promise<void>;
  sadd(key: string, member: string): Promise<number>;
  sismember(key: string, member: string): Promise<boolean>;
  srem(key: string, member: string): Promise<void>;
  smembers(key: string): Promise<string[]>;
  lpush(key: string, value: string, max: number): Promise<void>;
  lrange(key: string, n: number): Promise<string[]>;
}

class MemoryKV implements KV {
  kind = "memory" as const;
  private m = new Map<string, { v: string; exp?: number }>();
  private s = new Map<string, Set<string>>();
  private l = new Map<string, string[]>();
  private live(key: string) {
    const e = this.m.get(key);
    if (!e) return null;
    if (e.exp && e.exp < Date.now()) {
      this.m.delete(key);
      return null;
    }
    return e;
  }
  async get(key: string) {
    return this.live(key)?.v ?? null;
  }
  async set(key: string, value: string, opts?: { ex?: number; nx?: boolean }) {
    if (opts?.nx && this.live(key)) return false;
    this.m.set(key, { v: value, exp: opts?.ex ? Date.now() + opts.ex * 1000 : undefined });
    return true;
  }
  async del(key: string) {
    this.m.delete(key);
  }
  async sadd(key: string, member: string) {
    const set = this.s.get(key) ?? new Set();
    const had = set.has(member);
    set.add(member);
    this.s.set(key, set);
    return had ? 0 : 1;
  }
  async sismember(key: string, member: string) {
    return this.s.get(key)?.has(member) ?? false;
  }
  async srem(key: string, member: string) {
    this.s.get(key)?.delete(member);
  }
  async smembers(key: string) {
    return [...(this.s.get(key) ?? [])];
  }
  async lpush(key: string, value: string, max: number) {
    const arr = this.l.get(key) ?? [];
    arr.unshift(value);
    this.l.set(key, arr.slice(0, max));
  }
  async lrange(key: string, n: number) {
    return (this.l.get(key) ?? []).slice(0, n);
  }
  reset() {
    this.m.clear();
    this.s.clear();
    this.l.clear();
  }
}

class RedisKV implements KV {
  kind = "redis" as const;
  constructor(private r: Redis) {}
  async get(key: string) {
    const v = await this.r.get<unknown>(key);
    if (v === null || v === undefined) return null;
    return typeof v === "string" ? v : JSON.stringify(v);
  }
  async set(key: string, value: string, opts?: { ex?: number; nx?: boolean }) {
    let res: unknown;
    if (opts?.nx && opts?.ex) res = await this.r.set(key, value, { nx: true, ex: opts.ex });
    else if (opts?.nx) res = await this.r.set(key, value, { nx: true });
    else if (opts?.ex) res = await this.r.set(key, value, { ex: opts.ex });
    else res = await this.r.set(key, value);
    return res === "OK" || res === true;
  }
  async del(key: string) {
    await this.r.del(key);
  }
  async sadd(key: string, member: string) {
    return Number(await this.r.sadd(key, member));
  }
  async sismember(key: string, member: string) {
    return Number(await this.r.sismember(key, member)) === 1;
  }
  async srem(key: string, member: string) {
    await this.r.srem(key, member);
  }
  async smembers(key: string) {
    return ((await this.r.smembers(key)) as unknown[]).map(String);
  }
  async lpush(key: string, value: string, max: number) {
    await this.r.lpush(key, value);
    await this.r.ltrim(key, 0, max - 1);
  }
  async lrange(key: string, n: number) {
    return ((await this.r.lrange(key, 0, n - 1)) as unknown[]).map((x) => (typeof x === "string" ? x : JSON.stringify(x)));
  }
}

const g = globalThis as unknown as { __glowleafKV?: KV };

export function kv(): KV {
  if (g.__glowleafKV) return g.__glowleafKV;
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (url && token) {
    g.__glowleafKV = new RedisKV(new Redis({ url, token, automaticDeserialization: false }));
  } else {
    g.__glowleafKV = new MemoryKV();
  }
  return g.__glowleafKV;
}

export function storeKind(): "redis" | "memory" {
  return kv().kind;
}

/** Tests only: start from a clean memory store. */
export function resetMemoryStore() {
  g.__glowleafKV = new MemoryKV();
}

const RUN_TTL = 60 * 60 * 24 * 30; // 30 days

export async function saveRun(run: Run): Promise<void> {
  await kv().set(`run:${run.id}`, JSON.stringify(run), { ex: RUN_TTL });
}

export async function loadRun(id: string): Promise<Run | null> {
  if (!id || typeof id !== "string" || id.length > 100) return null;
  const raw = await kv().get(`run:${id}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Run;
  } catch {
    return null;
  }
}

export async function indexRun(run: Run): Promise<void> {
  const s = kv();
  await s.lpush("runs:recent", run.id, 50);
  if (run.status === "in_progress") await s.sadd("runs:active", run.id);
  for (const inv of run.invitations) {
    await s.set(`latest_run_for_invite:${inv.invite_id}`, run.id, { ex: RUN_TTL });
    if (inv.creator.email) {
      await s.set(`latest_run_for_creator_email:${inv.creator.email}`, run.id, { ex: RUN_TTL });
      await s.set(`latest_run_for_invite_email:${inv.invite_id}:${inv.creator.email}`, run.id, { ex: RUN_TTL });
    }
  }
}

export async function markRunInactive(id: string) {
  await kv().srem("runs:active", id);
}
export async function activeRunIds(): Promise<string[]> {
  return kv().smembers("runs:active");
}
export async function recentRunIds(n = 20): Promise<string[]> {
  return kv().lrange("runs:recent", n);
}

export async function pointer(key: string): Promise<string | null> {
  return kv().get(key);
}
export async function setPointer(key: string, value: string) {
  await kv().set(key, value, { ex: RUN_TTL });
}

/** Short per-key lock (SET NX EX). Waits up to ~8 s, then proceeds anyway (never blocks the app). */
export async function withLock<T>(key: string, fn: () => Promise<T>, ttlSec = 20): Promise<T> {
  const s = kv();
  const token = Math.random().toString(36).slice(2);
  let got = false;
  for (let i = 0; i < 40; i++) {
    try {
      got = await s.set(`lock:${key}`, token, { nx: true, ex: ttlSec });
    } catch {
      got = false;
    }
    if (got) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  try {
    return await fn();
  } finally {
    if (got) {
      try {
        if ((await s.get(`lock:${key}`)) === token) await s.del(`lock:${key}`);
      } catch {
        /* ignore */
      }
    }
  }
}

export async function tryLock(key: string, ttlSec: number): Promise<boolean> {
  try {
    return await kv().set(`lock:${key}`, "1", { nx: true, ex: ttlSec });
  } catch {
    return false;
  }
}
export async function releaseLock(key: string) {
  try {
    await kv().del(`lock:${key}`);
  } catch {
    /* ignore */
  }
}
