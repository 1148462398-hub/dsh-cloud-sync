# 云同步会话（dsh-cloud-sync）

在 DeepSeek Harness 的插件面板「云同步会话」里输入云服务器地址，把**本机所有会话的对话记录**实时同步到云端；在**任何一台装了本插件、输入同一地址**的电脑上，都能按电脑名分组、按「未归档 / 已归档」浏览云端会话全文，并**以上传会话的电脑名创建本地工作区，在该工作区中新建会话继续这段对话**。

支持两种云端：**WorkBuddy 云服务站点**（如 `https://你的应用.app.workbuddy.host`，发布密钥从站点 cloud.js 自动读取）和 **自建 cloud-server.mjs**（包内附带，零依赖）。地址输入、连接状态、云端会话列表都在插件自己的面板里，不占用侧边栏左下角。

## 兼容性

- 适配 DSH `0.4.0-rc.1`（`engines.dsh: ^0.4.0-rc.1`）。
- 工作区目录改从默认环境读取（`defaultEnvironmentId` + `environments.mainDirectory`），不再读取已移除的 `Workspace.path`。
- 关联服务键名使用 `connection:authentication`；归档/删除监听改用 `workspace/session-archived`、`workspace/session-unarchiving`、`workspace/session-deleted`。
- 导入 Agent 使用 `agents.createFromData(data)`（不再传已废弃的 `mode`）；导入种子的事件时间与 `createdAt` 会规整为非负安全整数，以通过 DSH 0.4 的会话校验。

## 组成

| 部分 | 位置 | 说明 |
|---|---|---|
| DSH 插件（Host 半边） | `index.js` | 监听本机会话事件、提取对话正文、推送到云端、提供本地接口、从云端新建本地会话 |
| DSH 插件（浏览器半边） | `client.js` | 左侧边栏底部地址输入与云端会话列表；主面板全文浏览与「新建本地会话并继续」 |
| 纯函数核心 | `src/core.js` | 对话提取、指纹、快照校验、导入种子生成 |
| **云服务器端** | `server/cloud-server.mjs` | 独立 Node 服务，零第三方依赖，提供 `/health` 与 `/api/v1/sessions` 读写接口 |

## 一、用 WorkBuddy 云服务（推荐，零部署）

1. 在 DSH 左侧导航点「云同步会话」（图标入口，行尾带云端会话数）。
2. 主面板「云服务器地址」填你的 WorkBuddy 发布站点，例如 `https://你的应用.app.workbuddy.host`，访问令牌**留空**，点「保存并连接」。
3. 插件自动读取站点的 `cloud.js`（`endpoint` + `publishableKey`），识别为「WorkBuddy 云服务」并开始实时同步本机会话。
4. 云端数据默认存在质量追踪云数据库的 `qc_config` 表，键名前缀 `dsh_cloud_sync:`，不碰 `projects / users / admin_pwd / sessions …` 等原有 key。若要改成每条会话单独一行，可按 `docs/WORKBUDDY-DATABASE.md` 让 WorkBuddy 的 Agent 建一张 `cloud_sync_sessions` 表，插件会自动改用。
5. 任何一台装了本插件的电脑填同一个地址即可看到「未归档 / 已归档」云端会话并新建本地会话继续。

## 二、部署自建云服务器（可选）
服务器需要 Node.js ≥ 22.15（内置 zlib zstd 只在客户端用，服务端实际只需要 ≥ 18 的稳定版即可：`fetch` 在客户端用，服务端只用内置 `http/fs/crypto`）。

1. 把 `server/cloud-server.mjs` 和 `src/core.js` 按 `<任意目录>/server/` 与 `<任意目录>/src/` 的结构放到云服务器，例如 `/opt/dsh-cloud-sync/`。
2. 创建环境变量文件 `server/cloud-sync.env`（或直接设系统环境变量）：

```ini
# 监听端口与地址
PORT=8787
HOST=0.0.0.0
# 访问令牌（强烈建议在公网部署时设置；客户端在「访问令牌」栏填写同样的值）
CLOUD_SYNC_TOKEN=换成一个足够长的随机字符串
# 数据存放目录（默认 server/data）
DATA_DIR=/var/lib/dsh-cloud-sync
```

3. 启动：

```bash
node server/cloud-server.mjs
# 或使用 pm2 / systemd 守护：
# pm2 start server/cloud-server.mjs --name dsh-cloud-sync
```

4. **放行云服务器安全组 / 防火墙的 TCP 端口**（上面示例为 8787）。访问 `http://服务器公网IP:8787/health` 应返回 `{"ok":true,"service":"dsh-cloud-sync",...}`。
5. 建议用 Nginx / Caddy 加 HTTPS 反向代理到该端口，之后在插件里填 `https://你的域名`。

### 云端接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查（无需令牌） |
| GET | `/api/v1/sessions` | 云端会话索引（标题、归档状态、消息数、指纹等，不含正文） |
| GET | `/api/v1/sessions/:id` | 读取一个会话的完整对话记录 |
| PUT | `/api/v1/sessions/:id` | 整份写入/覆盖一个会话快照（对话记录以 id 为单位，本机为权威版本） |
| DELETE | `/api/v1/sessions/:id` | 从云端删除（本机不受影响） |

除 `/health` 外，设置了 `CLOUD_SYNC_TOKEN` 时必须带 `Authorization: Bearer <令牌>`，否则返回 401。

## 三、使用插件（每台电脑）

1. 在 DSH 的「插件」里安装本目录（`@local/dsh-cloud-sync`），或由插件管理器本地目录安装。安装后无需重启，刷新页面即可。
2. **左侧边栏底部**会出现「云同步会话」区域：输入云服务器地址（如 `http://1.2.3.4:8787`），点击「连接」。
3. 地址保存后：本机所有带真实对话、且由你本人创建的主会话立即补传；之后任何主会话有新消息，都会在约 1 秒内自动推送到云端。子 Agent、计划任务等自动化会话不会上传。
4. 左侧边栏区域会实时显示 **未归档 / 已归档** 两个分类及条数，点任一分类即可展开云端会话列表；点一条会话即在主面板打开全文。
5. 主面板「云同步会话」（或点侧边栏区域标题/「查看全部」）：
   - 顶部填写/修改地址、访问令牌（云服务器设了 `CLOUD_SYNC_TOKEN` 才需要）、本机名称；
   - 「测试连接」在不保存的情况下先验证地址与令牌；「保存并同步」「立即同步」手动触发全量核对；
   - 按 未归档 / 已归档 / 全部 浏览、搜索；云端会话按上传电脑名分组（本机排在最前，每台电脑显示自己的总条数与未归档/已归档数量，可折叠）；右侧查看完整对话（用户提问 + 助手回答）；
   - 左侧会话列表采用 DSH 工作区侧栏式扁平行样式：无卡片边框、选中浅灰底、时间右对齐；在「全部」或「已归档」视图中，归档会话的标题与附加信息整体显示为灰色，未归档会话保持正常文字色；
   - 点 **「新建本地会话并继续」**：读取所选电脑名下的云端快照，复制成一个**全新的本地会话**（标题带「（云同步）」），并在 `%USERPROFILE%\Documents\DSH-Workspaces\<电脑名>\` 创建/复用本地目录与工作区（工作区标题就是上传会话的电脑名），把新会话挂入该工作区；随后可以继续提问，新对话会实时同步回云端并归到本机名下。

### 在另一台电脑上继续云端对话

装同一个插件 → 输入同一个云服务器地址（与令牌）→ 主面板里按电脑名找到对方电脑的会话分组 → 点开云端会话 → 「新建本地会话并继续」。新会话是本机全新的会话（新 id），不会覆盖或改写原云端会话；它会进入以对方电脑名命名的本地工作区，继续对话后作为本机名下的一条新云端会话同步。

## 四、同步与数据口径

- **同步内容**：每个会话的标题、归档状态、创建/更新时间、用户提问正文、助手回答正文（纯文本）。
- **不包含**：系统提示与运行时上下文注入、思考过程（reasoning）、工具调用及工具输出、附件二进制、模型密钥等任何凭据。
- **只同步用户亲手创建的主会话**：`origin=subagent/side/rewind`、带 `parentSession`、`delegationDepth>0` 的子会话一律排除；没有真实 `source.kind === 'user'` 输入、只有计划任务 `[SCHEDULE REMINDER]` 的自动化会话也不上传。用户提问只保留真实用户输入；`agent-message / schedule / runtime-context / skill-catalog / time-context / dsh-mnemon / plugin:* / ptc-mode / model-selection / subagent-settled / tool-jobs / cua-activity / compact-checkpoint …` 等注入一律不进对话记录。
- **空会话**：没有任何真实用户提问的会话（新建未说话、纯后台任务、子 Agent 或定时任务单独运行）不同步。
- **按电脑名分区**：WorkBuddy 的 `qc_config` 命名空间新写入 `dsh_cloud_sync:v2:head:<电脑名base64url>:<会话id base64url>`，正文分块在 `dsh_cloud_sync:v2:chunk:<电脑名base64url>:<会话id base64url>:<序号>`；自建服务器的数据在 `DATA_DIR/sessions/<电脑名>/<sha256(id)>.json`。同一会话 id 在 A、B 两台电脑上互不覆盖，列表与详情用「电脑名 + 会话 id」联合定位。
- **旧数据兼容**：旧版扁平的 `dsh_cloud_sync:s:<id>` / `c:<id>:<n>` 与自建服务器 `sessions/<sha256(id)>.json` 仍会被完整读取并按 `sourceHost` 归入对应电脑分组；本机写入时会自动迁移到 v2。列表接口分页读取，超过 1000 条也不会截断。
- **冲突规则**：同一台电脑上同一个会话 id 以本机对话记录为权威版本覆盖云端；不同电脑上即使 id 相同也分开存储。导入生成的本地会话使用全新 id。
- **归档状态**：只保留用户主会话自己手动归档/取消归档的状态；`archived=true` 的用户主会话归入该电脑名下「已归档」，不再把自动化任务或子 Agent 的自动归档混进用户归档。旧版误传的子 Agent 与定时任务记录会被列表/详情/导入过滤，云端可按审计记录清理。
- **本地删除 → 云端删除**：本机成功上传过的会话记录在 `%DSH_HOME%/dsh-cloud-sync/ownership.json`（按云地址 + 本机名 + 会话 id 归属）。本地会话被删除后，插件在 `session/disposed`/`api-session/removed` 或定时全量核对时发现它从本地持久层消失，等待 `deleteGraceMs` 后二次重读确认，再调用云端 `DELETE` 只删除「当前电脑名」下的那一份；另一台电脑即使有同 id 会话也不受影响。云端删除失败会保留归属并稍后重试；本地只是临时不可读时不会误删。
- **实时性**：本机会话事件 → 防抖约 0.8 秒推送 → 其他电脑的插件界面每约 3.5 秒刷新索引与当前打开会话的全文。
- **离线/失败**：推送失败会保留待同步标记，每 60 秒（以及下一次事件时）自动重试；界面显示「连接失败」与具体原因（超时、连接被拒、401 令牌错误、404 地址不对等）。
- **数据存放**：云服务器 `DATA_DIR/sessions/<电脑名>/<sha256(id)>.json`，原子写入。本机配置在 `%DSH_HOME%/dsh-cloud-sync/config.json`（令牌以 0600 权限保存，不在界面回显）；导入记录 `imported.json` 保存来源电脑名与本地工作区信息。

## 五、配置项（`cordis.patch.yml`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `debounceMs` | 800 | 会话有新事件后多久推送一次（毫秒） |
| `uiRefreshMs` | 4000 | 预留项（界面固定约 3.5 秒轮询一次） |
| `reconcileMs` | 60000 | 定时全量核对的间隔（毫秒） |
| `requestTimeoutMs` | 15000 | 单次请求超时（毫秒） |
| `workspaceRoot` | `%USERPROFILE%/Documents/DSH-Workspaces` | 云端导入时按上传电脑名创建本地工作区的根目录 |
| `deleteGraceMs` | 1500 | 本地会话消失后等待多久重读确认，再传播删除到云端（毫秒） |

## 六、测试

```bash
node tests/test.mjs              # 自建云端 + Host 26 项
node tests/workbuddy.test.mjs    # WorkBuddy 适配器 10 项
node tests/workbuddy.host.test.mjs  # Host×WorkBuddy 端到端 7 项
```

覆盖：对话提取过滤规则、指纹、URL 规范化、v4 导入种子结构、只同步用户主会话（排除子代理与计划任务）、云端服务全部接口与鉴权、Host 插件（假 ctx）的路由注册、实时事件推送、归档态传播、云端导入新建本地会话并放入上传电脑名的工作区（含复用同一工作区主目录）、按电脑名分区存储、旧数据兼容迁移、超过 1000 条分页、本地删除自动删除本机云副本且不影响其它电脑、非 owner 拒绝。当前 WorkBuddy 适配器 10/10、WorkBuddy×Host 7/7、综合套件 26/26 全部通过。

## 七、已知边界

- 只同步**对话正文**，不含工具调用/工具结果与图片等附件；导入后的本地会话保留用户提问与助手回答原文，但不包含原来的工具执行记录。
- 归档状态由各电脑上报：同一会话 id 只在产生它的那台电脑上存在，因此不存在多台电脑对同一 id 的归档冲突；云端不会自动把旧归档状态反向写回另一台电脑的本机列表。
- 云服务器端不提供账号体系，仅支持单一共享令牌；公网部署务必设置长随机令牌并建议走 HTTPS。
- 本插件依赖真实 DSH 运行时才能运行（需要 `sessionPersistence / sessionData / agents / workspaceRegistry` 等服务）；单元测试用假 ctx 验证接口与会话构造逻辑，不替代真实桌面端里的端到端手工验收。
- 访问令牌在界面留空表示「保持不变」，目前不能在界面清空已保存的令牌；需要清空时删除配置文件 %DSH_HOME%/dsh-cloud-sync/config.json 后刷新。
