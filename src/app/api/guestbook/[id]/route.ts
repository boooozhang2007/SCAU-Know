import { NextResponse } from "next/server";
import { verifyAdminRequest } from "@/lib/admin-auth";
import type { GuestMessageStatus } from "@/lib/guestbook";
import {
  GuestbookError,
  deleteGuestMessage,
  updateGuestMessage,
} from "@/lib/guestbook-server";

export const dynamic = "force-dynamic";

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const denied = verifyAdminRequest(req);
  if (denied) return denied;

  try {
    const { id } = await context.params;
    const payload = (await req.json()) as {
      status?: unknown;
      reply?: unknown;
      visible?: unknown;
    };

    const patch: {
      status?: GuestMessageStatus;
      reply?: string | null;
      visible?: boolean;
    } = {};

    if (
      typeof payload.status === "string" &&
      ["pending", "working", "done"].includes(payload.status)
    ) {
      patch.status = payload.status as GuestMessageStatus;
    }
    if (payload.reply === null || typeof payload.reply === "string") {
      patch.reply = payload.reply;
    }
    if (typeof payload.visible === "boolean") {
      patch.visible = payload.visible;
    }

    const res = await updateGuestMessage(decodeURIComponent(id), patch);
    return NextResponse.json(
      { ok: true, ...res },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    const status = e instanceof GuestbookError ? e.status : 400;
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : "更新留言失败" },
      { status },
    );
  }
}

export async function DELETE(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const denied = verifyAdminRequest(req);
  if (denied) return denied;

  try {
    const { id } = await context.params;
    const res = await deleteGuestMessage(decodeURIComponent(id));
    return NextResponse.json(
      { ok: true, ...res },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    const status = e instanceof GuestbookError ? e.status : 400;
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : "删除留言失败" },
      { status },
    );
  }
}
