interface D1Result<T = unknown> {
  results?: T[];
  success: boolean;
  meta?: { changes?: number };
}

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface Env {
  DB: D1Database;
  ADMIN_SECRET?: string;
  ALLOWED_ORIGINS?: string;
  RATE_LIMIT_PER_HOUR?: string;
  REQUIRE_MODERATION?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  NOTIFY_WEBHOOK_URL?: string;
  IP_HASH_SALT?: string;
}

type GuestMessageStatus = "pending" | "working" | "done";

interface DbRow {
  id: string;
  author: string;
  body: string;
  status: GuestMessageStatus;
  reply: string | null;
  replied_at: string | null;
  visible: number;
  created_at: string;
}

function toPublicItem(row: DbRow, includeHidden: boolean) {
  return {
    id: row.id,
    author: row.author,
    body: row.body,
    createdAt: row.created_at,
    status: row.status,
    reply: row.reply ?? null,
    repliedAt: row.replied_at ?? null,
    ...(includeHidden ? { visible: row.visible === 1 } : {}),
  };
}

function epochMsToCstIso(ms: number): string {
  const shifted = new Date(ms + 8 * 3600 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}+08:00`
  );
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, maxLen);
}

function resolveCorsHeaders(req: Request, env: Env): Record<string, string> {
  const raw = (env.ALLOWED_ORIGINS ?? "").trim();
  const origin = req.headers.get("Origin") ?? "";
  let allowOrigin = "*";
  if (raw && raw !== "*") {
    const list = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    allowOrigin = origin && list.includes(origin) ? origin : list[0] ?? "*";
  } else if (origin) {
    allowOrigin = origin;
  }
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Secret",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function jsonResp(
  body: unknown,
  status: number,
  cors: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...cors,
    },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isAdminAuthorized(req: Request, env: Env): boolean {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  if (!secret) return false;
  const auth = req.headers.get("Authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const headerSecret = (req.headers.get("X-Admin-Secret") ?? "").trim();
  return (
    (bearer.length > 0 && timingSafeEqual(bearer, secret)) ||
    (headerSecret.length > 0 && timingSafeEqual(headerSecret, secret))
  );
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function verifyTurnstile(
  token: string,
  secretKey: string,
  remoteIp: string,
): Promise<boolean> {
  const form = new URLSearchParams({
    secret: secretKey,
    response: token,
  });
  if (remoteIp) form.set("remoteip", remoteIp);
  const res = await fetch(
    "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    },
  );
  if (!res.ok) return false;
  const payload = (await res.json()) as { success?: boolean };
  return Boolean(payload.success);
}

async function sendWebhookNotification(
  webhookUrl: string,
  item: ReturnType<typeof toPublicItem>,
): Promise<void> {
  const title = `【华农知道 · 新留言】${item.author}`;
  const text = `${item.body}\n时间：${item.createdAt}`;
  let payload: Record<string, unknown>;

  if (webhookUrl.includes("open.feishu.cn")) {
    payload = {
      msg_type: "text",
      content: { text: `${title}\n${text}` },
    };
  } else if (webhookUrl.includes("oapi.dingtalk.com")) {
    payload = {
      msgtype: "text",
      text: { content: `${title}\n${text}` },
    };
  } else if (webhookUrl.includes("api.day.app")) {
    payload = {
      title,
      body: item.body,
      group: "SCAU-Know",
    };
  } else {
    payload = {
      event: "guestbook.created",
      title,
      text,
      item,
    };
  }

  await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

function normalizePath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "") || "/";
  if (trimmed === "/api/guestbook") return "/";
  if (trimmed.startsWith("/api/guestbook/")) {
    return trimmed.slice("/api/guestbook".length);
  }
  return trimmed;
}

const worker = {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const cors = resolveCorsHeaders(req, env);
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(req.url);
    const routePath = normalizePath(url.pathname);

    try {
      if (req.method === "GET" && routePath === "/health") {
        const countRow = await env.DB.prepare(
          "SELECT COUNT(*) AS cnt FROM guestbook_messages",
        ).first<{ cnt: number }>();
        return jsonResp(
          { ok: true, total: Number(countRow?.cnt ?? 0) },
          200,
          cors,
        );
      }

      if (req.method === "GET" && routePath === "/") {
        const limit = Math.min(
          100,
          Math.max(1, Number(url.searchParams.get("limit") ?? "50") || 50),
        );
        const offset = Math.max(
          0,
          Number(url.searchParams.get("offset") ?? "0") || 0,
        );
        const wantAll = url.searchParams.get("all") === "1";
        if (wantAll && !isAdminAuthorized(req, env)) {
          return jsonResp({ ok: false, error: "unauthorized" }, 401, cors);
        }

        const whereClause = wantAll ? "" : "WHERE visible = 1";
        const countRow = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM guestbook_messages ${whereClause}`,
        ).first<{ cnt: number }>();
        const total = Number(countRow?.cnt ?? 0);

        const listRes = await env.DB.prepare(
          `SELECT id, author, body, status, reply, replied_at, visible, created_at
           FROM guestbook_messages
           ${whereClause}
           ORDER BY created_at DESC
           LIMIT ? OFFSET ?`,
        )
          .bind(limit, offset)
          .all<DbRow>();

        const items = (listRes.results ?? []).map((r) =>
          toPublicItem(r, wantAll),
        );

        return jsonResp(
          {
            ok: true,
            mode: "remote",
            items,
            total,
            hasMore: offset + items.length < total,
            ...(env.TURNSTILE_SITE_KEY
              ? { turnstileSiteKey: env.TURNSTILE_SITE_KEY }
              : {}),
          },
          200,
          cors,
        );
      }

      if (req.method === "POST" && routePath === "/") {
        let payload: Record<string, unknown>;
        try {
          payload = (await req.json()) as Record<string, unknown>;
        } catch {
          return jsonResp({ ok: false, error: "无效的 JSON 请求体" }, 400, cors);
        }

        // 蜜罐字段
        if (typeof payload.website === "string" && payload.website.trim()) {
          return jsonResp({ ok: false, error: "请求参数异常" }, 400, cors);
        }

        const body = cleanText(payload.body, 800);
        if (body.length < 2) {
          return jsonResp(
            { ok: false, error: "留言内容至少需要 2 个字" },
            400,
            cors,
          );
        }
        const author = cleanText(payload.author, 32) || "匿名华农同学";

        const clientIp =
          req.headers.get("CF-Connecting-IP") ||
          req.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
          "unknown";

        const turnstileSecret = (env.TURNSTILE_SECRET_KEY ?? "").trim();
        if (turnstileSecret) {
          const token =
            typeof payload.turnstileToken === "string"
              ? payload.turnstileToken.trim()
              : "";
          if (!token) {
            return jsonResp(
              { ok: false, error: "请先完成人机验证" },
              400,
              cors,
            );
          }
          const verified = await verifyTurnstile(token, turnstileSecret, clientIp);
          if (!verified) {
            return jsonResp(
              { ok: false, error: "人机验证未通过，请重试" },
              403,
              cors,
            );
          }
        }

        const salt = (
          env.IP_HASH_SALT ||
          env.ADMIN_SECRET ||
          "scau-know-guestbook"
        ).trim();
        const ipHash = await sha256Hex(`${clientIp}:${salt}`);

        const maxPerHour = Math.max(
          1,
          Number(env.RATE_LIMIT_PER_HOUR ?? "5") || 5,
        );
        const oneHourAgoIso = epochMsToCstIso(Date.now() - 3600_000);
        const rateRow = await env.DB.prepare(
          "SELECT COUNT(*) AS cnt FROM guestbook_messages WHERE ip_hash = ? AND created_at >= ?",
        )
          .bind(ipHash, oneHourAgoIso)
          .first<{ cnt: number }>();

        if (Number(rateRow?.cnt ?? 0) >= maxPerHour) {
          return jsonResp(
            { ok: false, error: "提交过于频繁，请 1 小时后再试" },
            429,
            cors,
          );
        }

        const nowMs = Date.now();
        const createdAt = epochMsToCstIso(nowMs);
        const id = `gb_${nowMs}_${crypto.randomUUID().slice(0, 8)}`;
        const requireModeration =
          (env.REQUIRE_MODERATION ?? "").toLowerCase() === "true";
        const visible = requireModeration ? 0 : 1;

        await env.DB.prepare(
          `INSERT INTO guestbook_messages
            (id, author, body, status, reply, replied_at, visible, ip_hash, created_at)
           VALUES (?, ?, ?, 'pending', NULL, NULL, ?, ?, ?)`,
        )
          .bind(id, author, body, visible, ipHash, createdAt)
          .run();

        const item = toPublicItem(
          {
            id,
            author,
            body,
            status: "pending",
            reply: null,
            replied_at: null,
            visible,
            created_at: createdAt,
          },
          false,
        );

        const webhook = (env.NOTIFY_WEBHOOK_URL ?? "").trim();
        if (webhook) {
          ctx.waitUntil(sendWebhookNotification(webhook, item));
        }

        return jsonResp(
          {
            ok: true,
            mode: "remote",
            moderated: requireModeration,
            item,
          },
          201,
          cors,
        );
      }

      const idMatch = routePath.match(/^\/([a-zA-Z0-9_-]{4,80})$/);
      if (idMatch && (req.method === "PATCH" || req.method === "DELETE")) {
        if (!isAdminAuthorized(req, env)) {
          return jsonResp({ ok: false, error: "unauthorized" }, 401, cors);
        }
        const id = decodeURIComponent(idMatch[1]);

        if (req.method === "DELETE") {
          const del = await env.DB.prepare(
            "DELETE FROM guestbook_messages WHERE id = ?",
          )
            .bind(id)
            .run();
          if ((del.meta?.changes ?? 0) === 0) {
            return jsonResp({ ok: false, error: "留言不存在" }, 404, cors);
          }
          return jsonResp({ ok: true, id }, 200, cors);
        }

        let payload: Record<string, unknown>;
        try {
          payload = (await req.json()) as Record<string, unknown>;
        } catch {
          return jsonResp({ ok: false, error: "无效的 JSON 请求体" }, 400, cors);
        }

        const existing = await env.DB.prepare(
          "SELECT id, author, body, status, reply, replied_at, visible, created_at FROM guestbook_messages WHERE id = ?",
        )
          .bind(id)
          .first<DbRow>();
        if (!existing) {
          return jsonResp({ ok: false, error: "留言不存在" }, 404, cors);
        }

        const nextStatus: GuestMessageStatus =
          typeof payload.status === "string" &&
          ["pending", "working", "done"].includes(payload.status)
            ? (payload.status as GuestMessageStatus)
            : existing.status;

        let nextReply = existing.reply;
        let nextRepliedAt = existing.replied_at;
        if (payload.reply !== undefined) {
          const cleanedReply =
            payload.reply === null ? "" : cleanText(payload.reply, 1000);
          nextReply = cleanedReply || null;
          nextRepliedAt = nextReply ? epochMsToCstIso(Date.now()) : null;
        }

        const nextVisible =
          typeof payload.visible === "boolean"
            ? payload.visible
              ? 1
              : 0
            : existing.visible;

        await env.DB.prepare(
          `UPDATE guestbook_messages
           SET status = ?, reply = ?, replied_at = ?, visible = ?
           WHERE id = ?`,
        )
          .bind(nextStatus, nextReply, nextRepliedAt, nextVisible, id)
          .run();

        return jsonResp(
          {
            ok: true,
            item: toPublicItem(
              {
                ...existing,
                status: nextStatus,
                reply: nextReply,
                replied_at: nextRepliedAt,
                visible: nextVisible,
              },
              true,
            ),
          },
          200,
          cors,
        );
      }

      return jsonResp({ ok: false, error: "not_found" }, 404, cors);
    } catch (e) {
      return jsonResp(
        {
          ok: false,
          error: e instanceof Error ? e.message : "internal_error",
        },
        500,
        cors,
      );
    }
  },
};

export default worker;
