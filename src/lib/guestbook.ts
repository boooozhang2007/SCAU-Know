export type GuestMessageStatus = "pending" | "working" | "done";

export interface GuestMessage {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  status: GuestMessageStatus;
  reply?: string | null;
  repliedAt?: string | null;
  visible?: boolean;
}

export interface GuestbookListResponse {
  ok: boolean;
  mode?: "remote" | "local";
  remoteUrl?: string;
  items: GuestMessage[];
  total: number;
  hasMore: boolean;
  turnstileSiteKey?: string;
  error?: string;
}

/** 将留言时间格式化为北京时间 `YYYY-MM-DD HH:mm` */
export function formatGuestbookTime(raw: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return trimmed;
  const shifted = new Date(ms + 8 * 3600 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ` +
    `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`
  );
}
