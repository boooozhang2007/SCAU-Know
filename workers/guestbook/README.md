# 「华农知道」留言区云函数（Cloudflare Workers + D1）

本目录提供与纯静态站（R2 / Cloudflare Pages / CDN）同源挂载的留言区后端云函数：

- `GET /api/guestbook`：分页拉取公开留言（携带管理员密钥与 `?all=1` 可查看含隐藏条目的全量记录）
- `POST /api/guestbook`：提交新留言（内置字段校验、蜜罐拦截、D1 分布式 IP 限流、可选 Turnstile 人机验证与 Webhook 提醒）
- `PATCH /api/guestbook/:id`：管理员更新处理状态（`pending` / `working` / `done`）、回复内容与可见性
- `DELETE /api/guestbook/:id`：管理员删除留言

---

## 一、创建 D1 数据库与初始化表结构

```bash
cd workers/guestbook

# 1. 创建 D1 数据库（按输出把 database_id 填入 wrangler.toml）
npx wrangler d1 create scau-know-guestbook

# 2. 执行建表 SQL（远端生产库）
npx wrangler d1 execute scau-know-guestbook --remote --file=./schema.sql
```

---

## 二、配置密钥与同域路由

1. 在 `workers/guestbook/wrangler.toml` 中填入上一步获得的 `database_id`。
2. 写入敏感环境变量（不会写入 Git）：

```bash
# 必填：与本地私有后台 .env.local 的 ADMIN_SECRET 或 GUESTBOOK_ADMIN_SECRET 保持一致
npx wrangler secret put ADMIN_SECRET

# 可选：新留言推送（支持飞书机器人、钉钉机器人、Bark 或任意 JSON Webhook）
npx wrangler secret put NOTIFY_WEBHOOK_URL

# 可选：Cloudflare Turnstile 密钥（同时把 Site Key 填到 wrangler.toml 的 TURNSTILE_SITE_KEY）
npx wrangler secret put TURNSTILE_SECRET_KEY

# 可选：IP 哈希盐值
npx wrangler secret put IP_HASH_SALT
```

3. 发布 Worker：

```bash
npx wrangler deploy
```

4. 在 Cloudflare 控制台进入你的站点域名 → **Workers Routes（路由）**，添加一条路由规则：
   - 路由：`你的域名/api/guestbook*`
   - 服务：`scau-know-guestbook`

> 绑定同域路由后，公网静态站默认请求 `/api/guestbook`，**零跨域问题**，R2 源站与 Pages 兜底站均可直接使用。如果使用独立 Worker 域名，可在构建静态站时设置 `NEXT_PUBLIC_GUESTBOOK_API=https://你的worker域名/api/guestbook` 并在 `wrangler.toml` 的 `ALLOWED_ORIGINS` 填入前端域名。

---

## 三、接入本地 `/admin` 管理后台

在本地私有端 `.env.local` 中增加：

```env
GUESTBOOK_API_URL=https://你的域名
# 若云函数 ADMIN_SECRET 与本地不同，可单独指定：
# GUESTBOOK_ADMIN_SECRET=你的云函数管理员密钥
```

重启本地动态后台（`http://127.0.0.1:3211/admin`），切换到 **「留言管理」** 标签即可查看线上全部留言、修改处理进度、填写开发者回复或隐藏/删除垃圾留言。
