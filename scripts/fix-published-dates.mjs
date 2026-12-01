#!/usr/bin/env node
/**
 * 存量通知发布时间回刷脚本：
 *   1. 微信公众号：直接请求原文页面提取微信官方 `var ct` / `ori_create_time`（精确到秒）
 *   2. 校内官网：优先尝试访问详情页，提取明确发布元数据（`page_explicit`）
 *   3. 离线兜底（--offline-web-fallback）：当本地环境无法直连校园网时，仅纠正可证伪的正文/截止日期误抓
 *      与未授权的非零伪造时钟，其余待上校内/生产机后再用 `--web-only` 精确回刷
 *
 * 用法：
 *   pnpm fix:dates
 *   pnpm fix:dates -- --dry-run
 *   pnpm fix:dates -- --wechat-only
 *   pnpm fix:dates -- --web-only
 *   pnpm fix:dates -- --offline-web-fallback
 */
import fs from "node:fs";
import path from "node:path";

function loadEnvLocal() {
  const envPath = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
    }
  }
}

function parseArgs(argv) {
  const has = (f) => argv.includes(f);
  const idx = argv.indexOf("--limit");
  const limit = idx >= 0 && argv[idx + 1] ? Number(argv[idx + 1]) || 0 : 0;
  return {
    dryRun: has("--dry-run"),
    wechatOnly: has("--wechat-only"),
    webOnly: has("--web-only"),
    offlineWebFallback: has("--offline-web-fallback"),
    noExport: has("--no-export"),
    limit,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cstYmdFromIso(iso) {
  const ms = Date.parse(iso || "");
  if (Number.isNaN(ms)) return "";
  const shifted = new Date(ms + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

function cstClockFromIso(iso) {
  const ms = Date.parse(iso || "");
  if (Number.isNaN(ms)) return "";
  const shifted = new Date(ms + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
}

function dayDiffYmd(a, b) {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  return Math.round((Date.UTC(ay, am - 1, ad) - Date.UTC(by, bm - 1, bd)) / 86400000);
}

function ymdAliases(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return [
    ymd,
    `${y}/${String(m).padStart(2, "0")}/${String(d).padStart(2, "0")}`,
    `${y}.${String(m).padStart(2, "0")}.${String(d).padStart(2, "0")}`,
    `${y}年${m}月${d}日`,
    `${y}年${String(m).padStart(2, "0")}月${String(d).padStart(2, "0")}日`,
  ];
}

function isProvablyContaminatedWebDate(n, pubYmd, urlDate) {
  if (!urlDate || pubYmd === urlDate) return false;
  const diffDays = dayDiffYmd(pubYmd, urlDate);
  const titleClean = (n.title || "").replace(/\s+/g, "");
  const bodyClean = [
    n.title || "",
    n.summary || "",
    ...(n.paragraphs || []).slice(0, 6),
  ]
    .join("\n")
    .replace(/\s+/g, "");
  const aliases = ymdAliases(pubYmd).map((a) => a.replace(/\s+/g, ""));
  const appearsInBody = aliases.some((a) => bodyClean.includes(a));
  const appearsInTitle = aliases.some((a) => titleClean.includes(a));
  const startsYmd = n.startsAt ? cstYmdFromIso(n.startsAt) : "";

  // 1) 发布日早于 WebPlus URL 归档日：绝大多数是正文里引用的往期文件/事件发生日
  if (diffDays < 0 && (appearsInBody || Math.abs(diffDays) >= 3)) {
    return true;
  }
  // 2) 发布日晚于 URL 归档日，且该日期明显来自标题截止期或活动开始时间
  if (diffDays > 0 && (appearsInTitle || (startsYmd && startsYmd === pubYmd))) {
    return true;
  }
  return false;
}

async function main() {
  loadEnvLocal();
  const opts = parseArgs(process.argv.slice(2));
  const { readNotices, writeNotices } = await import("../src/lib/crawl/store.ts");
  const { fetchPage } = await import("../src/lib/crawl/engine.ts");
  const { fetchWechatRealPublishTime } = await import("../src/lib/crawl/wechat.ts");
  const { dateFromWebplusUrl, extractArticle, todayCstYmd } = await import(
    "../src/lib/crawl/parse.ts"
  );
  const { exportStaticDataSnapshot } = await import("../src/lib/export-static.ts");

  const notices = await readNotices();
  const todayYmd = todayCstYmd();

  const stats = {
    total: notices.length,
    wechatChecked: 0,
    wechatFixed: 0,
    wechatFailed: 0,
    webChecked: 0,
    webLiveFixed: 0,
    webOfflineFixed: 0,
    webClockCleaned: 0,
    webNetworkAborted: false,
  };
  const wechatSamples = [];
  const webSamples = [];

  if (!opts.webOnly) {
    const wxTargets = notices.filter(
      (n) =>
        (n.id.startsWith("wx_") || (n.url || "").includes("mp.weixin.qq.com")) &&
        n.publishedAtSource !== "wechat_ct",
    );
    const slice = opts.limit > 0 ? wxTargets.slice(0, opts.limit) : wxTargets;
    console.log(`待核验公众号文章：${slice.length} 条...`);

    let cursor = 0;
    const workers = Array.from({ length: 2 }, async () => {
      while (cursor < slice.length) {
        const n = slice[cursor++];
        await sleep(220);
        stats.wechatChecked++;
        const realIso = await fetchWechatRealPublishTime(n.url, 12000);
        if (realIso) {
          const prev = n.publishedAt;
          if (prev !== realIso || n.publishedAtSource !== "wechat_ct") {
            if (wechatSamples.length < 12 && prev !== realIso) {
              wechatSamples.push({
                id: n.id,
                title: n.title.slice(0, 36),
                before: prev,
                after: realIso,
              });
            }
            n.publishedAt = realIso;
            n.publishedAtSource = "wechat_ct";
            stats.wechatFixed++;
          }
        } else {
          stats.wechatFailed++;
        }
        if (stats.wechatChecked % 25 === 0 || stats.wechatChecked === slice.length) {
          console.log(
            `  [微信] ${stats.wechatChecked}/${slice.length} · 已修正 ${stats.wechatFixed} · 失败 ${stats.wechatFailed}`,
          );
        }
      }
    });
    await Promise.all(workers);
  }

  if (!opts.wechatOnly) {
    const webTargets = notices.filter(
      (n) => !(n.id.startsWith("wx_") || (n.url || "").includes("mp.weixin.qq.com")),
    );
    const slice = opts.limit > 0 ? webTargets.slice(0, opts.limit) : webTargets;
    console.log(`待核验官网文章：${slice.length} 条...`);

    let consecutiveNetFailures = 0;
    let liveAborted = false;

    for (const n of slice) {
      stats.webChecked++;
      let liveHandled = false;

      if (!liveAborted && n.publishedAtSource !== "page_explicit") {
        try {
          const page = await fetchPage(n.url, { timeoutMs: 8000, retries: 0 });
          consecutiveNetFailures = 0;
          if (!page.requiresAuth) {
            const detail = extractArticle(page.html, n.url);
            if (detail.publishedAt) {
              const rawPub = detail.publishedAt;
              const ymd = rawPub.slice(0, 10);
              if (/^\d{4}-\d{2}-\d{2}$/.test(ymd) && ymd <= todayYmd) {
                const nextIso = /^\d{4}-\d{2}-\d{2}$/.test(rawPub)
                  ? `${rawPub}T00:00:00+08:00`
                  : `${rawPub.length === 16 ? `${rawPub}:00` : rawPub}+08:00`;
                if (n.publishedAt !== nextIso || n.publishedAtSource !== "page_explicit") {
                  if (webSamples.length < 15 && n.publishedAt !== nextIso) {
                    webSamples.push({
                      mode: "live",
                      id: n.id,
                      title: n.title.slice(0, 36),
                      before: n.publishedAt,
                      after: nextIso,
                    });
                  }
                  n.publishedAt = nextIso;
                  n.publishedAtSource = "page_explicit";
                  stats.webLiveFixed++;
                }
                liveHandled = true;
              }
            }
          }
        } catch {
          consecutiveNetFailures++;
          if (consecutiveNetFailures >= 3) {
            liveAborted = true;
            stats.webNetworkAborted = true;
            console.log(
              "  ! 连续 3 次无法直连校内站点，中止在线详情探测（可在校内/生产环境使用 --web-only 精确回刷）。",
            );
          }
        }
      }

      if (!liveHandled && opts.offlineWebFallback) {
        const pubYmd = cstYmdFromIso(n.publishedAt);
        const pubClock = cstClockFromIso(n.publishedAt);
        const urlDate = dateFromWebplusUrl(n.url || "");

        if (urlDate && isProvablyContaminatedWebDate(n, pubYmd, urlDate)) {
          const nextIso = `${urlDate}T00:00:00+08:00`;
          if (webSamples.length < 15) {
            webSamples.push({
              mode: "offline",
              id: n.id,
              title: n.title.slice(0, 36),
              before: n.publishedAt,
              after: nextIso,
            });
          }
          n.publishedAt = nextIso;
          n.publishedAtSource = "url_date";
          stats.webOfflineFixed++;
        } else if (
          pubYmd &&
          pubClock &&
          pubClock !== "00:00:00" &&
          n.publishedAtSource !== "page_explicit"
        ) {
          n.publishedAt = `${pubYmd}T00:00:00+08:00`;
          stats.webClockCleaned++;
        }
      }
    }
  }

  console.log("\n=== 回刷结果汇总 ===");
  console.log(stats);
  if (wechatSamples.length > 0) {
    console.log("\n微信样本对比（前 12 条）：");
    console.table(wechatSamples);
  }
  if (webSamples.length > 0) {
    console.log("\n官网样本对比（前 15 条）：");
    console.table(webSamples);
  }

  if (opts.dryRun) {
    console.log("\n--dry-run 模式：未写入磁盘。");
    return;
  }

  await writeNotices(notices);
  console.log("已写入 data/notices.json。");

  if (!opts.noExport) {
    const snap = await exportStaticDataSnapshot();
    console.log(`已同步导出静态数据快照（${snap.total} 条）。`);
  }
}

main().catch((e) => {
  console.error("日期回刷失败：", e);
  process.exit(1);
});
