import { NextResponse } from "next/server";
import { verifyAdminRequest } from "@/lib/admin-auth";
import {
  GuestbookError,
  createGuestMessage,
  listGuestMessages,
} from "@/lib/guestbook-server";

export const dynamic = "force-dynamic";

function extractClientIp(req: Request): string | undefined {
  return (
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    undefined
  );
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const limit = Number(url.searchParams.get("limit") ?? "50") || 50;
    const offset = Number(url.searchParams.get("offset") ?? "0") || 0;
    const includeHidden = url.searchParams.get("all") === "1";

    if (includeHidden) {
      const denied = verifyAdminRequest(req);
      if (denied) return denied;
    }

    const res = await listGuestMessages({ limit, offset, includeHidden });
    return NextResponse.json(
      { ok: true, ...res },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    const status = e instanceof GuestbookError ? e.status : 500;
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : "加载留言失败" },
      { status },
    );
  }
}

export async function POST(req: Request) {
  try {
    const payload = (await req.json()) as {
      author?: unknown;
      body?: unknown;
      website?: unknown;
      turnstileToken?: unknown;
    };
    const res = await createGuestMessage({
      author: typeof payload.author === "string" ? payload.author : "",
      body: typeof payload.body === "string" ? payload.body : "",
      website: typeof payload.website === "string" ? payload.website : "",
      turnstileToken:
        typeof payload.turnstileToken === "string" ? payload.turnstileToken : undefined,
      clientIp: extractClientIp(req),
    });
    return NextResponse.json(
      { ok: true, ...res },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    const status = e instanceof GuestbookError ? e.status : 400;
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : "提交留言失败" },
      { status },
    );
  }
}
