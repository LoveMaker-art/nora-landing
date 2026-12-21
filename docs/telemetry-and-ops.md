# 留存遥测与官网运维手册

本页是 `nora-landing` 负责的 **Nora Tavern 3.0 匿名留存遥测服务端（`tavern-telemetry/1`）**、**鲸栖（WhaleNest）物理隔离匿名遥测服务端（`agent-telemetry/1`）** 与 **官网灰度投放运维** 的唯一权威手册。

---

## 1. Worker API 路由总览（`server/worker.mjs`）

| 方法与路径 | 鉴权 | 职责与实现文件 |
| --- | --- | --- |
| `POST /api/tavern/events` | 公开写入（`LAUNCHER_RATE_LIMITER`，`tavern:<ip>` 60 req/min） | 接收原版 ST 匿名每日聚合遥测（`server/tavern.mjs`） |
| `POST /api/tavern/admin/internal-installs` | `Authorization: Bearer <STATS_READ_KEY>` | 幂等批量登记诺拉内部测试机（接收 `{ install_ids?, install_hashes? }`，写入 `tavern_internal_installs` 并刷新 `tavern` 聚合缓存版本） |
| `GET /api/tavern/stats` | `Authorization: Bearer <STATS_READ_KEY>` + 聚合缓存 | 查询诺拉激活漏斗、留存队列、粘性与 L2 护栏（默认排除内部测试机，`?include_internal=1\|only` 可联查或单查测试机，`server/tavern-stats.mjs`） |
| `POST /api/whalenest/events` | 公开写入（`LAUNCHER_RATE_LIMITER`，`whalenest:<ip>` 60 req/min） | 接收鲸栖匿名每日聚合遥测（`server/whalenest.mjs`，与 `tavern_*` 物理隔离） |
| `POST /api/whalenest/admin/internal-installs` | `Authorization: Bearer <STATS_READ_KEY>` | 幂等批量登记鲸栖内部测试机（单次各列表 ≤ 500，写入 `whalenest_internal_installs` 并仅刷新独立 `whalenest` 缓存版本） |
| `GET /api/whalenest/stats` | `Authorization: Bearer <STATS_READ_KEY>` + 独立聚合缓存 | 查询鲸栖 5 步漏斗、留存队列、粘性、载体/多模态汇总与稳定性护栏（`server/whalenest-stats.mjs`） |
| `POST /api/events` / `GET /api/stats` | 公开 CORS 写入 / Bearer 读 | 官网页面访问与点击统计（见 [analytics-api.md](analytics-api.md)） |
| `GET /api/download/:platform` | 公开读（15 分钟定时刷新源） | 历史安装包下载解析（见 [downloads.md](downloads.md)） |
| `/api/launcher/*` | 历史兼容路由 | 早期独立桌面启动器遥测与日志（相关文档见 `docs/archive/`） |

---

## 2. ST 留存遥测收端契约（`tavern-telemetry/1`）

### 2.1 隐私与强校验边界（`server/tavern-contract.json` & `server/tavern.mjs`）
- **零正文、零身份原值**：递归严格校验 JSON 键集合，**出现任何未声明字段直接 400 拒收**；请求体硬限 `8192` 字节（超限返 `413`），校验有效 UTF-8。
- **安装 ID 不可逆哈希**：`install_id`（UUID v4）先归一化小写，再经 `HMAC-SHA256("tavern:" + install_id, VISITOR_HASH_SECRET)` 生成 `install_hash` 落库，**绝不持久化原始 UUID 或 IP**。
- **时间窗口（`Asia/Shanghai`）**：`day` 限过去 14 天至未来 1 天，`sent_at` 限过去 14 天至未来 5 分钟。
- **幂等单调写入**：D1 按 `(install_hash, day)` 做单调 `MAX` UPSERT，乱序重传不会回退计数或覆盖元数据，并在重传时允许回填原本为 `null` 的分位数或资产分桶。
- **服务端紧急暂停开关**：设置环境变量 `TAVERN_TELEMETRY_PAUSED=true`（或 `1`）后，`POST /api/tavern/events` 直接静默拒绝落库，无需客户端发版。

### 2.2 D1 数据库表结构（`migrations/0009_tavern_telemetry.sql` & `0010_tavern_internal_installs.sql`）
- **`tavern_installations`**：主键 `install_hash`，记录每个实例的 `first_seen_day` / `last_seen_day`、`first_channel` / `last_channel`（`beta` / `stable`）、`first_version` / `last_version`、`last_st_version` 与 `platform`（`clawnest` / `local` / `unknown`）。
- **`tavern_internal_installs`**：主键 `install_hash`，记录创作者/内部测试机的哈希与 `marked_at` 时间戳（支持已销毁历史机回溯剔除与新克隆机前置预登记，不影响原表的 `channel` / `version` 字段）。
- **`tavern_daily_rollups`**：复合主键 `(install_hash, day)`，记录 6 组聚合指标：
  1. `boot_*`（打开次数、就绪、跳出、SW 缓存命中、P50/P95 就绪耗时、设备计数与推导 `primary_device`）；
  2. `api_setup_*`（尝试/成功/失败）；
  3. `card_import_*`（网页导入、Nora MCP 导入与错误分类：压缩图片/非法格式/其他）；
  4. `chat_*`（总数、成功、4xx/5xx、中止、流式/非流式、5 档耗时分布与 TTFB P50/P95）；
  5. `asset_*_bucket`（角色卡/世界书/预设/最大轮数粗粒度分桶）；
  6. `mcp_*`（找卡、导卡、装扩展、陪聊、配 API 的成败计数）。

### 2.3 统计查询接口（`GET /api/tavern/stats`，`server/tavern-stats.mjs`）
- **必填参数**：`from=YYYY-MM-DD&to=YYYY-MM-DD`（闭区间，`Asia/Shanghai`，最大跨度 93 天）。
- **可选过滤**：`channel=all|beta|stable`、`version=<release-version>`、`include_internal=0|1|only`（默认 `0` 排除 `tavern_internal_installs` 中的内部测试机；`1` 返回全量；`only` 仅查内部测试机并绕过 30 分钟缓存）。
- **核心输出区块与口径**：
  - `activation_funnel`：主路径单调漏斗 `opened → boot_ready → card_ready → first_chat → aha_3turns_48h`（按每个安装首次出现后 0..28 天固定窗口计算，不随查询终点 `to` 漂移；适配 3.0 云端预接默认 API，`card_ready` 不以手配 Key 为前置，`counts.api_setup` 与 `milestones` 独立如实反映自配 Key、任意入口就绪角色卡及纯 ClawChat MCP 未开网页用户）；
  - `retention_cohort`：严格要求 **`chat_ok_count >= 1`** 才算有效活跃留存，按 `D1 / D7 / D14 / D28` 计算，合格样本数 `< 5` 时 `rate` 返回 `null` 防小样本误导，并附 `aha_causality` 归因比；
  - `stickiness_lness` & `engagement_depth`：近 7 天 `L1..L7` 粘性、周中位/均值对话轮次与资产分桶；
  - `nora_attribution`：对比「使用 Nora MCP 协助」与「纯 ST 使用」两组的 D7 留存与周中位轮次；
  - `guardrails_l2`：按整体与 `primary_device` 拆分的启动就绪率（`ready_rate`）、未完成加载数（`unfinished_count`，兼容不触发 `pagehide` 的移动端 WebView）、跳出率与启动耗时、聊天错误率、导卡失败与压缩图占比、MCP 失败率。

---

## 2.5 鲸栖（WhaleNest）物理隔离遥测契约（`agent-telemetry/1`）

为与诺拉酒馆 `tavern_*` 保持 100% 物理隔离零污染，鲸栖使用独立路由 `/api/whalenest/*`、独立 D1 迁移 `migrations/0011_whalenest_telemetry.sql` 与独立聚合缓存修订键 `whalenest-internal-rev-v1`：

- **强白名单与域隔离哈希（`server/whalenest-contract.json` & `server/whalenest.mjs`）**：严格校验 `schema = "agent-telemetry/1"`、`project_id = "whale-nest"`、11 项非负整数 `core`、16 项非负整数 `features` 及最多 4 项低基数枚举 `snapshots`（`carrier_mode`、`persona_mode`、`proactive_enabled`、`qq_linked`），单包硬限 `8192` 字节；`install_id`（UUID v4）经 `HMAC-SHA256("whalenest:" + install_id, VISITOR_HASH_SECRET)` 落库，不存明文 ID 或 IP；支持紧急暂停开关 `WHALENEST_TELEMETRY_PAUSED=true|1`。
- **3 张独立 D1 表（`migrations/0011_whalenest_telemetry.sql`）**：`whalenest_installations`、`whalenest_daily_rollups`、`whalenest_internal_installs`（绝不读写 `tavern_*`）。
- **统计查询（`GET /api/whalenest/stats`，`server/whalenest-stats.mjs`）**：支持 `from`、`to`、`channel=all|stable|beta|canary|dev`、`version`、`platform=all|clawnest|local` 与 `include_internal=0|1|only`，输出严格递减 5 步 `activation_funnel`（`booted → setup_ready → first_value → aha_48h → retained_d1`）、`retention_cohort`（`user_turns_ok >= 1`）、`stickiness_lness`、`guardrails` 与 `feature_summary`。

---

## 3. 官网灰度克隆分享码与入口运维

官网当前以 **ClawChat 云端添加** 为唯一主安装路径（见 `index.html` 与 `cloud.js`）：

1. **切换最新云端分享码（当前：`7d05-eb624d4b-dab145ab`）**：
   - 更新 `index.html` 中 `#start[data-agent-code]` 属性值；
   - 同步更新 `index.html` 折叠备用区的静态链接 `[data-cloud-share]` `href`（`https://clawling.com/zh/nest/share/<code>`）与 `[data-agent-code]` 文本（供禁用 JS 兜底）；
   - 同步更新 `server/deployment-clicks.mjs` 的 `deploymentAgentCode` 与 `tests/deployment-entries.test.mjs`；
   - `cloud.js` 会自动读取 `data-agent-code` 生成 `clawchat://shared-agent?code=...` 唤起链接与一键复制内容。
2. **校验与构建**：
   ```sh
   npm run build
   npm test
   ```
   确认 `tests/cloud-ui.test.mjs`、`tests/tavern-telemetry.test.mjs` 与 `tests/docs.test.mjs` 全绿。
3. **上线（需明确授权）**：
   - 如新增了 `migrations/*.sql`，先执行远端 D1 迁移：`npx wrangler d1 migrations apply DB --remote`；
   - 发布 Worker 与静态资源：`npm run deploy`；
   - 切完分享码或新版本后，确认运营看板 `collect.py` 已同步创作者名下 `CLAWNEST_INSTANCE_ID` 进 `tavern_internal_installs`（自动剔除内部测试机，无需在测试机内手动关闭客户端遥测）。
