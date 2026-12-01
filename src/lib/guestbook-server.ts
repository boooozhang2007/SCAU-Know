import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { epochMsToCstIso } from "@/lib/format";
import type { GuestMessage, GuestMessageStatus } from "./guestbook";

const DATA_DIR = process.env.BAUHINIA_DATA_DIR
  ? path.resolve(process.env.BAUHINIA_DATA_DIR)
  : path.join(process.cwd(), "data");
const GUESTBOOK_FILE = path.join(DATA_DIR, "guestbook.json");

const rateBuckets = new Map<string, number[]>();

export class GuestbookError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export function getRemoteGuestbookConfig(): {
  apiUrl: string;
  adminSecret: string;
} | null {
  const apiUrl = (process.env.GUESTBOOK_API_URL ?? "").trim().replace(/\/+$/, "");
  if (!apiUrl) return null;
  const adminSecret = (
    process.env.GUESTBOOK_ADMIN_SECRET ||
    process.env.ADMIN_SECRET ||
    process.env.CRAWL_SECRET ||
    ""
  ).trim();
  return { apiUrl, adminSecret };
}

function cleanText(raw: string, maxLen: number): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, maxLen);
}

async function readLocalMessages(): Promise<GuestMessage[]> {
  try {
    const raw = await fs.readFile(GUESTBOOK_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as GuestMessage[]) : [];
  } catch {
    return [];
  }
}

async function writeLocalMessages(list: GuestMessage[]): Promise<void> {
  await fs.mkdir(path.dirname(GUESTBOOK_FILE), { recursive: true });
  const tmp = `${GUESTBOOK_FILE}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(list, null, 2), "utf8");
  await fs.rename(tmp, GUESTBOOK_FILE);
}

async function remoteFetch<T>(
  url: string,
  init: RequestInit = {},
  adminSecret?: string,
): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("Content-Type") && init.body) {
    headers.set("Content-Type", "application/json");
  }
  if (adminSecret) {
    headers.set("Authorization", `Bearer ${adminSecret}`);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(url, {
      ...init,
      headers,
      cache: "no-store",
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data: T & { error?: string };
    try {
      data = JSON.parse(text) as T & { error?: string };
    } catch {
      throw new GuestbookError(
        `远端留言云函数返回非 JSON (${res.status})`,
        res.status >= 400 ? res.status : 502,
      );
    }
    if (!res.ok) {
      throw new GuestbookError(data.error || `云函数错误 (${res.status})`, res.status);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export async function listGuestMessages({
  limit = 50,
  offset = 0,
  includeHidden = false,
}: {
  limit?: number;
  offset?: number;
  includeHidden?: boolean;
} = {}): Promise<{
  mode: "remote" | "local";
  remoteUrl?: string;
  items: GuestMessage[];
  total: number;
  hasMore: boolean;
  turnstileSiteKey?: string;
}> {
  const safeLimit = Math.min(100, Math.max(1, Math.round(limit)));
  const safeOffset = Math.max(0, Math.round(offset));
  const remote = getRemoteGuestbookConfig();

  if (remote) {
    const qs = new URLSearchParams({
      limit: String(safeLimit),
      offset: String(safeOffset),
    });
    if (includeHidden) qs.set("all", "1");
    const data = await remoteFetch<{
      items?: GuestMessage[];
      total?: number;
      hasMore?: boolean;
      turnstileSiteKey?: string;
    }>(
      `${remote.apiUrl}/api/guestbook?${qs.toString()}`,
      { method: "GET" },
      includeHidden ? remote.adminSecret : undefined,
    );
    const items = Array.isArray(data.items) ? data.items : [];
    const total = typeof data.total === "number" ? data.total : items.length;
    return {
      mode: "remote",
      remoteUrl: remote.apiUrl,
      items,
      total,
      hasMore: Boolean(data.hasMore ?? safeOffset + items.length < total),
      turnstileSiteKey: data.turnstileSiteKey,
    };
  }

  const all = await readLocalMessages();
  const filtered = includeHidden ? all : all.filter((m) => m.visible !== false);
  const sorted = [...filtered].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const items = sorted.slice(safeOffset, safeOffset + safeLimit);
  return {
    mode: "local",
    items,
    total: sorted.length,
    hasMore: safeOffset + items.length < sorted.length,
    turnstileSiteKey: process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || undefined,
  };
}

export async function createGuestMessage({
  author,
  body,
  website,
  turnstileToken,
  clientIp,
}: {
  author?: string;
  body: string;
  website?: string;
  turnstileToken?: string;
  clientIp?: string;
}): Promise<{
  mode: "remote" | "local";
  item: GuestMessage;
  moderated: boolean;
}> {
  if (typeof website === "string" && website.trim()) {
    throw new GuestbookError("请求参数异常", 400);
  }
  const cleanBody = cleanText(body || "", 800);
  if (cleanBody.length < 2) {
    throw new GuestbookError("留言内容至少需要 2 个字", 400);
  }
  const cleanAuthor = cleanText(author || "", 32) || "匿名华农同学";

  const remote = getRemoteGuestbookConfig();
  if (remote) {
    const data = await remoteFetch<{ item: GuestMessage; moderated?: boolean }>(
      `${remote.apiUrl}/api/guestbook`,
      {
        method: "POST",
        headers: clientIp ? { "X-Forwarded-For": clientIp } : undefined,
        body: JSON.stringify({
          author: cleanAuthor,
          body: cleanBody,
          website: "",
          ...(turnstileToken ? { turnstileToken } : {}),
        }),
      },
    );
    return {
      mode: "remote",
      item: data.item,
      moderated: Boolean(data.moderated),
    };
  }

  const ipKey = clientIp || "local";
  const now = Date.now();
  const recent = (rateBuckets.get(ipKey) ?? []).filter((ts) => now - ts < 3600_000);
  if (recent.length >= 10) {
    throw new GuestbookError("提交过于频繁，请稍后再试", 429);
  }
  recent.push(now);
  rateBuckets.set(ipKey, recent);

  const entry: GuestMessage = {
    id: `gb_${now}_${crypto.randomBytes(3).toString("hex")}`,
    author: cleanAuthor,
    body: cleanBody,
    createdAt: epochMsToCstIso(now),
    status: "pending",
    reply: null,
    repliedAt: null,
    visible: true,
  };

  const all = await readLocalMessages();
  all.unshift(entry);
  await writeLocalMessages(all);
  return { mode: "local", item: entry, moderated: false };
}

export async function updateGuestMessage(
  id: string,
  patch: {
    status?: GuestMessageStatus;
    reply?: string | null;
    visible?: boolean;
  },
): Promise<{ mode: "remote" | "local"; item: GuestMessage }> {
  const remote = getRemoteGuestbookConfig();
  if (remote) {
    const data = await remoteFetch<{ item: GuestMessage }>(
      `${remote.apiUrl}/api/guestbook/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
      remote.adminSecret,
    );
    return { mode: "remote", item: data.item };
  }

  const all = await readLocalMessages();
  const idx = all.findIndex((m) => m.id === id);
  if (idx < 0) {
    throw new GuestbookError("留言不存在", 404);
  }
  const current = all[idx];
  const nextStatus: GuestMessageStatus =
    patch.status && ["pending", "working", "done"].includes(patch.status)
      ? patch.status
      : current.status;

  let nextReply = current.reply ?? null;
  let nextRepliedAt = current.repliedAt ?? null;
  if (patch.reply !== undefined) {
    const cleanedReply = patch.reply ? cleanText(patch.reply, 1000) : "";
    nextReply = cleanedReply || null;
    nextRepliedAt = nextReply ? epochMsToCstIso(Date.now()) : null;
  }

  const updated: GuestMessage = {
    ...current,
    status: nextStatus,
    reply: nextReply,
    repliedAt: nextRepliedAt,
    visible: typeof patch.visible === "boolean" ? patch.visible : current.visible ?? true,
  };
  all[idx] = updated;
  await writeLocalMessages(all);
  return { mode: "local", item: updated };
}

export async function deleteGuestMessage(
  id: string,
): Promise<{ mode: "remote" | "local"; id: string }> {
  const remote = getRemoteGuestbookConfig();
  if (remote) {
    await remoteFetch<{ ok: boolean }>(
      `${remote.apiUrl}/api/guestbook/${encodeURIComponent(id)}`,
      { method: "DELETE" },
      remote.adminSecret,
    );
    return { mode: "remote", id };
  }

  const all = await readLocalMessages();
  const next = all.filter((m) => m.id !== id);
  if (next.length === all.length) {
    throw new GuestbookError("留言不存在", 404);
  }
  await writeLocalMessages(next);
  return { mode: "local", id };
}
