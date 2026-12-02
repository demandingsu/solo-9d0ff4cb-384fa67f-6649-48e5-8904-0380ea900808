# 定格补拍台（Stop-Motion Pickup Desk）

摄影师补拍定格动画时，要照着**前后画面**接动作。本项目是一个基于 **Flask + SQLite** 的
**单镜头补拍页**：剪辑师上传 PNG 排成可播放画格，可增删、调序；勾选若干格开「补拍单」，
系统留存开单当时每个目标格及其**紧邻前后格**的照片；查单时实时标出与当前镜头对不上的参考；
逐格上传补拍照片、收齐后才能确认；确认时按**换图前的镜头（开单快照）整单核对**，
目标与邻格仍是原格、照片也没换，才把所有目标格**一起替换**；位置挪动无妨；
只要有一处对不上就指出冲突，当前镜头保持原样。

网页用 Docker Compose 启动。

---

## 1. 快速开始（Docker Compose，推荐）

```bash
# 在仓库根目录（本 README 所在目录）
docker compose up --build
# 浏览器打开
open http://localhost:8000
```

- 首次启动会构建镜像 `stopmotion-pickup:latest`（Python 3.11-slim + Flask + Pillow）。
- 所有数据（SQLite、当前画格图片、补拍单快照与补拍照）写入宿主机 `./data/`，
  以 bind mount 挂到容器 `/app/data`；`docker compose down` 后数据仍在，
  再次 `up` 即恢复（模拟容器重启的持久化已由自测 E 场景覆盖）。
- 如需固定会话密钥，可在环境中设置 `SECRET_KEY`（不设则在 `data/secret_key` 自动生成并持久化）。
- 端口默认 `8000`，可用 `docker compose up --build` 前改 `docker-compose.yml` 的端口映射。
- 健康检查：`GET /healthz`（容器内 HEALTHCHECK 也使用它）。

停止：

```bash
docker compose down          # 停止并删除容器，保留 ./data
docker compose down -v       # 如需连同匿名卷清理（本项目用 bind mount，主要是删 ./data）
```

> 本仓库在交付环境中**没有 Docker 守护进程 / docker CLI**，因此未能在该沙箱内实际执行
> `docker compose build/up`；已做的等价验证见第 5 节「实测结果」与第 6 节「未完成与限制」。

## 2. 本地直接运行（无 Docker 时）

需要 Python 3.11+：

```bash
python3 -m pip install -r requirements.txt   # Flask 3.1.3 / Pillow 13.0.0
python3 run.py                              # 监听 0.0.0.0:8000
# 或：DATA_DIR=./data python3 run.py
```

环境变量：`DATA_DIR`（默认 `<仓库>/data`）、`HOST`、`PORT`、`MAX_UPLOAD_MB`（默认 64）、
`SECRET_KEY`。

## 3. 使用流程（对应需求）

1. **上传 PNG 画格**：首页拖拽/多选上传，仅接受合法 PNG（签名 + IHDR + Pillow 校验），
   按选择顺序追加到镜头末尾。
2. **排成可播放画格**：播放器支持播放/暂停、首末格、逐格、2–16 fps、循环；
   下方画格条与管理网格均显示序号、文件名、尺寸。
3. **增删 / 调序**：每格可 `← →` 相邻移动、「换图」（同 ID 更换照片）、「删」；
   也可直接拖拽卡片调序（JS 调 `POST /api/frames/reorder`，失败自动回退并提示用按钮）。
4. **勾几格开补拍单**：勾选目标格（可全选、可填单名）→「勾选格开补拍单」。
   开单瞬间为每个目标写入：
   - 目标原格照片副本 `orders/<oid>/items/<iid>/target.png`；
   - 紧邻前格 / 紧邻后格照片副本 `.../items/<iid>/refs/prev.png|next.png`
     （开单时位于镜头边界则记录为「边界、无邻格」）；
   - 数据库同时记录稳定画格 ID、当时位置、SHA-256。
5. **查单**：`/orders` 列表显示每张单的收齐进度与冲突数；`/orders/<id>` 逐格并排展示
   「开单留存照片 vs 当前镜头照片」，并实时核对：
   - `target_missing` / `ref_missing`：原格 ID 已从当前镜头删除；
   - `target_changed` / `ref_changed`：同一画格 ID 还在，但 SHA-256 变了（照片被换）；
   - 位置（position）**不参与比对**——调序、目标与邻格角色互换都算一致。
   对不上的卡片红框标出，顶部汇总全部冲突及中文说明。
6. **逐格上传补拍照片**：每个目标条目一个 PNG 上传位，可重复上传覆盖（保留新版本文件）；
   进度 `已收 x/y`。**未收齐时确认按钮禁用**，服务端再次强制返回 `not_ready`。
   接片前订单页顶部始终有当前剪辑播放器，可随时预览。
7. **确认接片**：点击「核对整单并确认接片」，服务端重新按开单快照核对整单：
   - 全部一致 → 先把每张补拍照写为目标画格的新版本文件，再在**一个 SQLite 事务**内
     更新所有目标格的路径/哈希/尺寸/文件名并把订单置为 `confirmed`；
     所有目标**一起替换**，邻格与顺序不动；
   - 任一冲突 → 不落任何画格改动，返回 409 与冲突清单；HTML 路径直接渲染
     「确认未执行……当前镜头保持原样」报告（HTTP 409），订单保持 `open`、已传补拍照保留。
8. 已确认单可查看接片结果与永久保留的开单原片快照；也可删除订单记录（不影响当前镜头）。

## 4. 代码结构与接口

```
/workspace
├── Dockerfile                 # python:3.11-slim，CMD python run.py，含 /healthz HEALTHCHECK
├── docker-compose.yml         # 服务 pickup-web，8000 端口，./data:/app/data
├── requirements.txt          # Flask==3.1.3, Pillow==13.0.0
├── run.py                    # 入口：create_app() + app.run
├── tests/
│   ├── selftest.py           # 96 项端到端断言（Flask test client + 标准库造 PNG）
│   └── player_lab/           # 播放器真实浏览器自测（Playwright + 慢图/故障代理，见第 8 节）
│       ├── run_player_lab.sh       # 一键：python run.py 启原网页 + 慢代理 + 34 项浏览器断言
│       ├── player_browser_check.mjs / edge_empty_player_check.mjs
│       ├── slow_proxy.mjs          # /media/frame 延迟 / 500 / 断连注入 + 时序日志
│       ├── make_demo_frames.py     # 8 张带大号序号的演示 PNG
│       ├── README.md               # 运行方法与覆盖矩阵
│       └── evidence/               # JSON 报告与关键截图
└── app/
    ├── __init__.py           # 应用工厂、密钥持久化、404/413/500 处理
    ├── config.py             # DATA_DIR / 上传上限等配置
    ├── db.py                 # SQLite 连接、Schema、外键、WAL
    ├── imaging.py            # PNG 签名/IHDR 解析 + Pillow 校验 + SHA-256 + 文件名清洗
    ├── util.py               # 时间戳、ID、原子写文件
    ├── services.py          # 全部领域逻辑：画格操作、开单快照、核对、上传、确认事务
    ├── routes.py             # HTML 路由（PRG）+ 图片媒体路由 + /healthz
    ├── api.py                # JSON API（/api/...，与 HTML 共用 services）
    ├── templates/             # base / index / orders / order_detail / error / _player
    └── static/               # app.css（影棚暗色胶片风）、app.js（播放器/上传/拖拽/勾选）
```

数据模型（SQLite）：

- `frames(id, position UNIQUE, orig_name, image_path, sha256, width, height, 时间戳)`
  —— 画格身份是稳定 `id`；调序只改 `position`（两阶段负值写入规避唯一约束冲突）；
  换图/确认替换产生新的版本文件并更新指针与哈希，不覆盖历史文件。
- `orders(id, name, status[open|confirmed], created_at, confirmed_at, last_check_at,
  last_conflict_json)`
- `order_items(id, order_id, seq, target_frame_id, target_name, target_position,
  target_snapshot_path, target_sha256, replacement_path/sha256/name, uploaded_at)`
- `order_refs(id, item_id, role[prev|next], ref_frame_id, ref_position,
  snapshot_path, ref_sha256)`（边界邻格的 ID/快照为 NULL）

主要路由：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 单镜头补拍页（上传、播放器、画格网格、开单条） |
| POST | `/frames/add` | 多 PNG 追加（表单字段 `images`） |
| POST | `/frames/<id>/move` | 相邻移动（`dir=left/right`） |
| POST | `/frames/reorder` | 表单式全量重排（`frame_ids`） |
| POST | `/frames/<id>/replace` | 同格换图（字段 `image`） |
| POST | `/frames/<id>/delete` | 删除画格并重排 |
| POST | `/orders/create` | 勾选开单（`frame_ids` 多值、`name`） |
| GET | `/orders` / `/orders/<id>` | 单列表 / 查单详情（实时核对 + 上传 + 确认） |
| POST | `/orders/<oid>/items/<iid>/upload` | 逐格补拍照（字段 `photo`） |
| POST | `/orders/<oid>/confirm` | 整单核对确认；冲突渲染 409 报告 |
| POST | `/orders/<oid>/delete` | 删除订单及其快照 |
| GET | `/media/frame/<id>`、`/media/item/<iid>/target|reshoot`、`/media/ref/<rid>/snapshot` | 图片字节（带 `?v=sha` 缓存刷新） |
| GET/POST/DELETE | `/api/state`、`/api/frames...`、`/api/orders...` | 同能力的 JSON API（自测与集成用） |
| GET | `/healthz` | 健康检查（DB SELECT 1） |

核对判定的唯一事实来源是 `services.evaluate_order()`，HTML 页面、列表冲突数、
API 与确认前校验全部调用它，避免多处规则不一致。

## 5. 自测与实测结果

### 5.1 自动化端到端自测（96 项断言，全部通过）

环境：Python 3.11.2，Flask 3.1.3，Pillow 13.0.0（依赖安装在 `/tmp/pylibs`）；
脚本用标准库 `zlib/struct` 现场生成合法 PNG，用 Flask test client 走完整路由与服务层，
每个场景使用独立临时 `DATA_DIR`。

```bash
PYTHONPATH=/tmp/pylibs python3 tests/selftest.py   # 有正常装依赖的环境可直接 python3 tests/selftest.py
# 结果：exit=0
# 自测汇总：通过 96 项，失败 0 项
# 全部自测通过 ✅
```

六个场景及断言数（按 `check()` 调用计）：

- **A 顺利流程（47 项）**：5 张 PNG 上传与尺寸解析；非 PNG 拒绝；空勾选开单拒绝；
  B/C/D 开单后 6 条前后邻格指针与快照字节逐一等于开单原图；
  开单后大幅调序 + 相邻移动，核对仍全部一致；只传 1/3 时确认返回 `not_ready`（缺 2 格）；
  HTML 按钮未收齐带 `disabled`、收齐后无 `disabled`；确认前当前镜头仍是原图；
  收齐后确认 200 且 3 个目标一起替换，B/C/D 媒体字节 == 补拍照、A/E 原样、DB 哈希同步；
  开单目标/邻格快照仍是换图前字节；详情与列表显示已确认；重复确认 409。
- **B 邻格换图冲突（15 项）**：开单选 B（前 A 后 C）并上传补拍照；剪辑师把后邻 C
  同 ID 换图；API 实时核对给出 `ref_changed` 且文案指明「紧邻后格」；
  查单 HTML 出现冲突标题、`ref-card mismatch` 红框与「对不上：照片已换」；
  API 与 HTML 确认均返回 409（HTML 渲染「确认未执行……当前镜头保持原样」）；
  **确认前后全镜头哈希字典完全相等**，目标 B 仍为原图、补拍照未应用，订单仍 open 且补拍照保留。
- **C 目标格删除（5 项）**：删除目标 B → `target_missing`；确认 409；其余画格字节不变。
- **D 边界 + 调序（7 项）**：首格目标的前邻记录为边界（无快照）、后邻有快照；
  两格互换位置后核对无冲突并确认成功，目标替换、邻格原样。
- **E 持久化/重启（8 项）**：同一 `DATA_DIR` 下新建第二个应用实例（模拟容器重启），
  `secret_key`、`app.db`、订单快照目录落盘；画格/订单/已传补拍照仍在，重启后确认替换成功且字节落盘。
- **F 纯 HTML 表单流程（14 项）**：`/healthz`、CSS/JS 静态资源 200；
  HTML 多文件上传（follow redirects + flash）；HTML 移动表单真实交换顺序；
  HTML 开单 → 详情；两格 HTML 逐格上传 flash；HTML 确认 → 成功 flash 且 API 状态 confirmed；
  未知订单 404 友好页；缺失补拍照媒体 404。

### 5.2 真实 WSGI 服务器 + curl HTTP 冒烟

用与容器相同的入口启动（`DATA_DIR=/tmp/shot-smoke-data python3 run.py`，监听 8000），
用 curl 走真实 HTTP：

- `GET /healthz` → `{"ok":true,"service":"stopmotion-pickup"}`；
- `POST /frames/add`（curl `-F` 4 张 PNG）→ 302 回 `/`，`/api/state` 见 4 格按序入库；
- 开单选第 2、3 格 → 两次 `-F` 上传补拍照均 200 → `POST /api/orders/<oid>/confirm`
  → 200 `code=confirmed`，`applied` 含 2 个目标及新 SHA-256；
- `GET /media/frame/<F2>` 字节与补拍照 `cmp` 一致；`GET /media/item/<I1>/target`
  字节与开单时 `frame-2.png` 一致（快照留存有效）；`/`、`/orders`、订单详情均 200；
- 冲突链路：第二单选第 4 格并传补拍照，随后把其前邻 F3 换图 → 确认返回
  `code=conflict, conflicts=['ref_changed'], http=409`；HTML 表单确认同样 409；
  `GET /media/frame/<F4>` 与原 `frame-4.png` `cmp` 一致（冲突后镜头保持原样）；
  冲突详情页 HTML 含「处与当前镜头对不上的参考」与 `ref-card mismatch`；
  服务器日志无 Traceback/500（409 为预期响应）。

另外：`python -m compileall` 对 `app/`、`run.py`、`tests/selftest.py` 编译通过；
`docker-compose.yml` 经 PyYAML 解析，服务 `pickup-web` 的 build/ports/volumes 结构正确。

## 6. 未完成的部分 / 已知限制（如实说明）

1. **未能在本沙箱实际运行 Docker Compose（本轮再次确认）**：环境中没有 `docker`/`podman`
   CLI 与 Docker 守护进程，当前用户为非 root（uid 1001），且用户命名空间不可用
   （`unshare -Urn` → Operation not permitted），rootless 容器也无法启动。已验证：
   Compose YAML 语法与结构（build/ports/volumes/environment）、Dockerfile 指令、
   `requirements.txt` 锁定版本与本地实测版本一致（Flask 3.1.3 / Pillow 13.0.0 /
   Python 3.11），且应用以 Dockerfile 中相同的 `python run.py` 入口、相同环境变量
   在真实端口完成了 HTTP 冒烟与本轮全部浏览器演示（`tests/player_lab/run_player_lab.sh`
   自动编排）。**在有 Docker 的机器上执行 `docker compose up --build` 应可直接运行，
   但 `docker compose` 这一步本环境始终未执行。**
2. **前端播放器已做真实浏览器自动化，但其余 JS 交互仍未全量自动化**：
   本轮针对共用播放器新增了 Playwright + 真实 Chromium 套件
   （`tests/player_lab/`，主套件 34 项断言 + 空镜头边界 9 项全部通过，
   含慢代理锁步播放、等待中切格竞态、失败/重试，证据在
   `tests/player_lab/evidence/`）；拖拽调序、文件拖放、上传预览、勾选计数、
   快捷键等仍只做了代码实现与静态资源可达性验证。所有 JS 增强功能都有原生
   表单按钮兜底（增删、移动、换图、上传、确认）。
3. **单镜头、单用户、无鉴权**：应用管理一个镜头序列，面向剪辑师本机/小团队内网使用；
   没有登录、多镜头/多项目、权限与审计用户概念。
4. **仅支持 PNG**：不接受 JPEG/视频；单次请求总体上限约 72MB、单图默认 64MB
   （`MAX_UPLOAD_MB` 可调）。
5. **不做磁盘 GC**：画格换图/确认替换的旧版本图片文件保留在 `frames/<id>/` 下
   （订单快照本身是独立副本），便于追溯；删除画格也不删图片文件，删除订单才清理该单目录。
   长期使用需要自行清理或加 GC。
6. 查单核对为**打开页面/点击确认时实时计算**，没有 WebSocket 自动推送或定时轮询
   （列表页冲突数在每次加载时计算）。
7. 未实现视频/帧序列导出、洋葱皮、绘图标注、协作锁等超出本次需求的功能。

## 7. 交付文件核对

实现完成后在 `/workspace` 实际新增（`git status` 均为未跟踪新文件，未代为提交）：

- 工程：`Dockerfile`、`docker-compose.yml`、`.dockerignore`、`.gitignore`、`requirements.txt`、`run.py`
- 应用：`app/__init__.py`、`config.py`、`db.py`、`imaging.py`、`util.py`、`services.py`、
  `routes.py`、`api.py`
- 模板：`app/templates/base.html`、`index.html`、`orders.html`、`order_detail.html`、
  `error.html`、`_player.html`
- 静态：`app/static/app.css`、`app/static/app.js`
- 测试与文档：`tests/selftest.py`、`tests/player_lab/`（浏览器播放器实验室）、`README.md`

运行期数据目录默认 `/workspace/data`（已被 `.gitignore` 忽略）；自测使用系统临时目录，
HTTP 冒烟使用 `/tmp/shot-smoke-data`，均未在仓库内留下运行数据。

---

## 8. 慢图播放器修复与实测（镜头页 + 补拍单共用播放器）

### 8.1 故障根因（修复前）

旧 `app/static/app.js` 的播放器用 `setInterval(1000/fps)` 每拍执行 `go(idx+1)`，
而 `render()` 只是同步把 `#stage-img.src` 改成新格 URL、**立刻**更新格号/名称/高亮：

1. **号先走、画停在上一格**：图片字节未到达时浏览器仍显示旧图，格号却已 +1；
   画面与格号没有任何「同帧提交」约束。
2. **慢格被直接跳过**：定时器不看图片是否加载完成；慢格的 `src` 刚赋值就被下一拍
   覆盖，请求/解码被取消，该格从未上屏。
3. **异步回调无代次保护**：图片 `onload` 与用户点击互不感知；点别的格后，迟到的
   旧图加载链仍可能改 `src`/状态，且旧定时器链会让播放按原节奏自行推进。
4. 加载失败没有任何处理：坏图只表现为碎图，播放继续空转，失败格无标记、无重试。

该播放器由 `app/templates/_player.html` 一个片段同时渲染在镜头页 `/`
（`index.html` include）和补拍单详情页 `/orders/<id>`（`order_detail.html` include），
所以一处修复两页同时生效。

### 8.2 修复内容（改动文件）

- `app/static/app.js`：用 `createShotPlayer()` 状态机重写播放器核心（上传/拖拽/
  勾选等其余功能原样保留）：
  - **唯一提交点 `commit(i)`**：仅当目标格图片经独立 `Image` 预加载且
    `complete && naturalWidth>0` 后，在同一个同步步骤里切换舞台 `src`、alt、
    `#stage-counter`、`#stage-name`、胶片条 `active` 高亮与滚动；格号与画面永不同步错位。
  - **自调度顺序循环 `playbackLoop`**：`commit` 后按 `dwell=clamp(round(1000/fps),40,…)`
    停留（帧率切换即时以新间隔从当前格重新计时）；下一格未就绪则 `showWait(next)`
    并挂起等待，`idx`/舞台/格号保持在最后已显示格；图到才 `commit(next)` 并继续，
    循环回绕。等待期间播放意图保持（按钮仍是 ❚❚），只是推进暂停在当前画面。
  - **首格就绪即开播 + 有界后台预取（并发 4）**：开播不等全部图片；长镜头可立即播放，
    其余格后台预热，播放路径对所需格的加载 Promise 去重复用。
  - **异步代次 `token`**：每次点缩略图/管理网格缩略图/首末格/◀▶/方向键/暂停/重播/
    改帧率都递增代次；所有图片回调与循环续体先校验代次，迟到的旧格响应一律丢弃。
    点胶片条或管理网格画格走 `selectFrame(i)`：**立即暂停**（按钮 ▶）并作废旧循环；
    因此等待中切格后，旧慢图不能盖掉新选择，播放也不会自行恢复。◀▶/方向键保留
    播放意图，播放中步进则从新格重新计停留。
  - **失败停机与重试**：任一格加载失败 → `haltAt(i)`：`playing=false`、按钮回 ▶、
    清掉循环代次；舞台保留最后成功格图片；`#stage-error` 错误层写明
    「第 N 格加载失败 / 播放已停在第 M 格」并提供「重试第 N 格」；胶片条失败格加
    `thumb-failed` 红框 + ⚠ 角标（点击该缩略图也会重新弹出错误层）。重试以
    `_retry=<attempt>-<ts>` 唯一 URL 强制重新请求，成功后该格与格号一起显示、红标
    移除，播放器保持暂停，用户按 ▶ 即从该格继续顺序播放。
  - 新增等待提示条（旋转 spinner + 「第 N 格图片加载中…」）、`#player-status`
    实时状态行（`aria-live`）、`shotplayer:commit` / `shotplayer:error` 自定义事件、
    以及 `window.__shotPlayer.state()/select/play/pause/retry` 自测钩子。
  - 空镜头边界（订单详情页在画格被全删后仍包含本片段）：隐藏舞台 img、显示
    「镜头里还没有画格」、`0 / 0`、控件禁用，不误报加载失败。
- `app/templates/_player.html`：新增 `#stage-wait` 等待条、`#stage-error` 失败层与
  `#stage-retry-btn`、`#player-status` 状态行（原有 ID/控件/JSON 数据契约全部保留，
  旧选择器与表单兜底不受影响）。
- `app/static/app.css`：新增等待 spinner/提示条、失败遮罩卡片、状态行配色、
  `.player-thumb.thumb-failed`（红框+⚠）与 `.thumb-pending`（琥珀虚线脉冲）样式，
  以及 `#stage-img[hidden]{display:none}` 与窄屏适配。
- `tests/player_lab/`：新增真实浏览器实验室（见该目录 README），不影响应用与镜像。

### 8.3 实测结果（本轮收尾核对）

1. **后端回归**：`PYTHONPATH=/tmp/pylibs python3 tests/selftest.py` →
   **通过 96 项，失败 0 项**（6 个场景全部照旧；本轮未改任何后端逻辑）；
   `node --check app/static/app.js` 与 `python -m compileall app run.py tests` 通过。
2. **真实浏览器套件（Chromium 140 + Playwright，经 `run_player_lab.sh` 一键编排，
   应用以 Dockerfile 同款 `python run.py` 入口在 127.0.0.1:8000 运行，
   慢代理对 `/media/frame/` 注入 1000ms 延迟）**：主套件 **34/34 通过**
   （报告 `tests/player_lab/evidence/browser-check-report.json`）：
   - 镜头页与补拍单详情页各跑一遍慢图锁步播放：100ms 采样下
     「舞台图 URL 下标 == 播放器下标 == 格号」**零不一致**（134/131 个采样点），
     上屏图全部 `naturalWidth>0`；提交事件序列均为
     `[0,1,2,3,4,5,6,7,0,1,…]` 逐格循环、**无跳格**；捕获到等待采样
     （如 `index=5, waitIndex=6, counter="6 / 8"`，截图
     `home-slow-waiting.png` / `order-slow-waiting.png`：画面停在第 6 格、
     格号 `6 / 8`、顶部「第 7 格图片加载中…」）；两页均无 JS 错误。
   - 等待中切格竞态（路由闸门精确控制第 3、6 格到达）：停在第 2 格等第 3 格时
     点第 6 格 → 立即暂停、`thumb-pending` 标记出现、格号仍 `2 / 8`
     （`race-2-new-selected-waiting.png`）；旧第 3 格迟到后提交日志无旧格；
     新第 6 格到达才一起切到 `6 / 8`（`race-4-new-shown.png`）；再观察 1.6s
     不漂移、不自行恢复；全程提交序列仅 `[0,1,5]`。
   - 失败/重试（第 4 格注入 500）：停在第 3 格、舞台仍是第 3 格已解码图、
     错误层与红标正确（`failure-1-halted.png`）；点重试后第 4 格带新 `_retry`
     请求成功并与格号一起显示、红标消失、保持暂停（`failure-2-retried.png`）；
     再播放可推进到第 6 格以后（`failure-3-resumed.png`）。
   - 空镜头边界 `edge_empty_player_check.mjs`：**9/9 通过**
     （`edge-empty-report.json`、`edge-empty-order.png`）。
3. **Docker Compose 核对**：本沙箱无 docker CLI/守护进程、非 root 且禁止用户命名空间，
   无法实际 `docker compose up`；已用 PyYAML 校验 `docker-compose.yml` 的
   build/ports(`8000:8000`)/volumes(`./data:/app/data`)/环境变量结构与 Dockerfile
   的 `CMD ["python","run.py"]`、HEALTHCHECK、锁定依赖一致。演示使用与容器完全相同的
   启动命令与端口，慢代理/浏览器测试均打在该真实服务上。

复现：`cd tests/player_lab && npm install && npx playwright install chromium`，
然后在仓库根执行 `bash tests/player_lab/run_player_lab.sh`（沙箱内的库/字体适配见
`tests/player_lab/README.md`）。

### 8.4 未完成项 / 限制（如实说明）

1. **未在本环境真正执行 `docker compose up --build`**（环境无 Docker 且无 root/
   userns）；容器路径仅做了静态结构核对与同款入口的等价运行。在有 Docker 的机器上
   Compose 启动原网页不受本轮前端改动影响（镜像只拷贝 `app/` 与 `run.py`，
   静态文件由 Flask 直接读取）。
2. 浏览器自动化覆盖了播放器的全部需求路径，但**未做**多浏览器（Firefox/WebKit）、
   真实弱网（丢包/带宽限制，仅用固定延迟代理与路由 500/abort）、以及视频级长时间
   稳定性（套件覆盖约 15 秒/轮、3 个场景）测试；截图为 1440×1000 视口。
3. 重试采用「强制重新请求该格」策略；若失败是服务端持续 500，重试仍会进入同一失败层，
   不会自动无限重试（符合「标出失败格并可重试」的要求）。
4. 本轮只改前端播放器及其模板/样式与测试目录，**未改任何后端接口/数据模型**；
   既有 96 项后端自测保持全绿。

