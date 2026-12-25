# 在 WorkBuddy 云服务里存放同步会话

WorkBuddy 云服务站点（例如 `https://你的应用.app.workbuddy.host`）的云数据库是 PostgreSQL + PostgREST，数据面在 `https://<站点>/.cloud/database/rest/<表名>`，请求头 `x-wb-webapp-access-key: <publishableKey>`（发布密钥从站点的 `cloud.js` 读出）。

## 默认：复用 `qc_config` 表（零配置，立即可用）

插件连上 WorkBuddy 站点后自动检测：如果云库里没有专用表 `cloud_sync_sessions`，就把会话存进已有的 `qc_config` 表，使用独立命名空间 **`dsh_cloud_sync:`**，不会碰应用自己的 key（`projects / order_seq / skills / org / admin_pwd / users / staff / flows / lines / line / dingtalk_sync / sessions / users_deleted`）：

| key | value（JSONB） | 说明 |
|---|---|---|
| `dsh_cloud_sync:s:<会话id>` | `{v:1,id,title,archived,archivedAt,createdAt,updatedAt,messageCount,lastEventSeq,origin,sourceHost,fp,chunkCount}` | 会话头（很小，列表只读这一族） |
| `dsh_cloud_sync:c:<会话id>:<n>` | `{part:n, gz: base64(gzip(JSON([{role,text,time}]))) }` | 正文分块（压缩后每块约几百 KB，超过 1.8M 原始字符自动再拆） |

会话头里记录的 `fp` 是「标题 + 全部消息」的 sha256 前 32 位，用来判断是否需要重传；`archivedAt` 在进入归档态时写入一次、保持到取消归档。

## 可选：新建专用表 `cloud_sync_sessions`（更规范）

如果想每条会话单独一行、方便在 WorkBuddy 云服务面板里浏览，可以请 WorkBuddy 的 Agent（或任何具备云服务 MCP `workbuddy_cloudservice_db_exec_sql` 的地方）对应用 `你的 applicationId（在 WorkBuddy 云服务控制台查看）` 执行下面每条语句（每条单独一次 `mode:"migrate"`）：

```sql
CREATE TABLE cloud_sync_sessions (
  id              TEXT PRIMARY KEY,
  title           TEXT NOT NULL DEFAULT '',
  archived        BOOLEAN NOT NULL DEFAULT false,
  archived_at_ms  BIGINT NOT NULL DEFAULT 0,
  created_at_ms   BIGINT NOT NULL DEFAULT 0,
  updated_at_ms   BIGINT NOT NULL DEFAULT 0,
  message_count   INTEGER NOT NULL DEFAULT 0,
  last_event_seq  BIGINT NOT NULL DEFAULT 0,
  origin          TEXT,
  source_host     TEXT,
  fingerprint     TEXT NOT NULL DEFAULT '',
  messages        JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
)
```
```sql
COMMENT ON TABLE cloud_sync_sessions IS 'DSH 云同步会话：每行一个会话，messages 为 [{role,text,time}]'
```
```sql
ALTER TABLE cloud_sync_sessions ENABLE ROW LEVEL SECURITY
```
```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cloud_sync_sessions TO authenticated, anon
```
```sql
DROP POLICY IF EXISTS cloud_sync_sessions_all ON cloud_sync_sessions
```
```sql
CREATE POLICY cloud_sync_sessions_all ON cloud_sync_sessions FOR ALL TO authenticated, anon USING (true) WITH CHECK (true)
```
```sql
NOTIFY pgrst, 'reload schema'
```

建好后**无需改任何设置**：插件下次检查（重新保存地址或重启 DSH）时会发现 `cloud_sync_sessions` 存在并自动切换为逐行存储。之前存在 `qc_config` 里的 `dsh_cloud_sync:*` 行可以保留或手工清理，不影响使用。

## 安全模型说明

WorkBuddy 的发布密钥（`publishableKey`）只标识应用；`qc_config` 与该应用自己的业务表一样是「团队共享」RLS（`USING(true) WITH CHECK(true)`，`anon` 可读写），所以任何拿到发布密钥的人都能读写这些表。同步进 `qc_config` 的对话记录与应用自己的数据同库，请按公司数据管理要求使用；如需更强隔离，可在 WorkBuddy 云服务开启 Auth 并把 `cloud_sync_sessions` 的 RLS 换成按 `auth.uid()` 的策略（插件侧需要相应带上用户令牌，当前版本未内置）。
