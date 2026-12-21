# Nora Landing (`noratavern.com`)

诺拉酒馆（Nora Tavern）官网、技能库静态站及 Cloudflare Worker + D1 后端服务（承接官网访问统计、历史安装包解析及 Nora Tavern 3.0 匿名留存遥测）。

## 目录与权威文档

| 路径 | 职责 |
| --- | --- |
| `index.html`、`cloud.js`、`analytics.js`、`landing.css` | 官网首页（云端 ClawChat 唯一安装与添加诺拉入口、FAQ、交流反馈群与匿名页面埋点） |
| `skills/`、`scripts/build-skills.mjs` | 公开技能库二级页与技能包校验构建（安装边界见 [skills/INSTALL.md](skills/INSTALL.md)） |
| `server/worker.mjs` | Cloudflare Worker 路由总入口（`/api/*` 优先走 Worker，其余走 `dist/` 静态资源） |
| `server/tavern.mjs`、`server/tavern-stats.mjs`、`server/tavern-contract.json` | Nora Tavern 3.0 匿名留存遥测收端与统计引擎（详见 [遥测与运维手册](docs/telemetry-and-ops.md)） |
| `server/whalenest.mjs`、`server/whalenest-stats.mjs`、`server/whalenest-contract.json` | 鲸栖（WhaleNest）物理隔离匿名遥测收端与统计引擎（`/api/whalenest/*`，详见 [遥测与运维手册](docs/telemetry-and-ops.md)） |
| `migrations/` | Cloudflare D1 数据库迁移（含 `0009_tavern_telemetry.sql`、`0010_tavern_internal_installs.sql` 及物理独立的 `0011_whalenest_telemetry.sql`） |
| `docs/telemetry-and-ops.md` | **唯一运维与遥测手册**：ST 留存遥测接口、D1 表结构、统计口径、官网云端分享码切换与发布步骤 |
| `docs/analytics-api.md`、[docs/downloads.md](docs/downloads.md) | 官网自有访问统计接口（`/api/events`、`/api/stats`）与历史安装包下载解析（`/api/download/:platform`） |
| `docs/archive/` | 已退役旧桌面启动器与早期专项发布记录（历史只读归档） |

## 本地开发、测试与构建

```sh
npm ci
npm run build
npm test
npx wrangler d1 migrations apply DB --local
npm run dev
```

- 构建脚本 `node scripts/build.mjs` 只把 `index.html`、`landing.css`、`analytics.js`、`cloud.js`、`assets/` 与清理后的 `skills/` 复制到 `dist/`，`server/` 与本地 `.dev.vars` 不会作为静态资源暴露。
- 本地运行时密钥统一放被 `.gitignore` 忽略的 `.dev.vars`，严禁将任何生产密钥写入仓库。
- 生产发布（`npm run deploy`）与 D1 远端迁移须复用既有 D1 数据库与 `STATS_READ_KEY`、`VISITOR_HASH_SECRET` 运行时密钥，勿随意轮换 `VISITOR_HASH_SECRET`（会切断历史去重哈希）。

## 与主仓协作边界

- 客户端遥测发端位于主仓 [noras-tavern](https://github.com/LoveMaker-art/noras-tavern)（`deployment/runtime/st-telemetry.mjs`），与本仓共用 `tavern-telemetry/1` 零正文纯数字白名单契约（`server/tavern-contract.json`）。
- 详细接口、限流、暂停开关与灰度分享码切换流程见 [docs/telemetry-and-ops.md](docs/telemetry-and-ops.md)。
