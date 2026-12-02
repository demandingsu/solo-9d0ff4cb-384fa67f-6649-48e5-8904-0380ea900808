# 播放器慢图自测实验室（tests/player_lab）

本目录是「定格补拍台」共用播放器（镜头页 `/` 与补拍单详情页 `/orders/<id>`
都 include `app/templates/_player.html` + `app/static/app.js` 中的
`createShotPlayer()`）的**真实浏览器验证与慢图演示**工具，不参与生产运行，
也不被 Docker 镜像复制（`.dockerignore` 排除了 `tests/`）。

## 组成

| 文件 | 作用 |
| --- | --- |
| `slow_proxy.mjs` | 零依赖 Node 慢图/故障代理：转发到真实 Flask，仅对 `/media/frame/` 注入延迟；可通过 `POST /__demo/control` 注入某格 500/断连；`GET /__demo/events` 看媒体请求时序 |
| `make_demo_frames.py` | 用 Pillow 生成 8 张 480×360、带大号序号与 `FRAME nn` 字样的 PNG（便于截图/像素辨认当前格） |
| `player_browser_check.mjs` | Playwright + Chromium 主场景，34 项断言，产物写入 `evidence/`（JSON 报告 + 12 张关键截图） |
| `edge_empty_player_check.mjs` | 边界场景：补拍单存在但画格已全部删除时，播放器为干净的 `0 / 0` 空状态（9 项断言） |
| `run_player_lab.sh` | 一键编排：生成帧 → 以 Dockerfile 相同入口 `python run.py` 启动原网页（:8000，独立 `DATA_DIR`）→ 播种 8 帧 + 1 张补拍单（幂等）→ 启动慢代理（:8010，1000ms）→ 跑主套件 → 清理进程 |

## 正常环境运行

```bash
cd tests/player_lab
npm install            # 安装 playwright（见 package.json 锁定 1.55.0）
npx playwright install chromium
cd /workspace
bash tests/player_lab/run_player_lab.sh
# 边界场景（需要一个“有单无帧”的数据目录；脚本头部注释有手工步骤）：
PLAYER_DIRECT_URL=http://127.0.0.1:8000 node tests/player_lab/edge_empty_player_check.mjs
```

可用环境变量：`APP_PORT`（默认 8000）、`PROXY_PORT`（8010）、`DELAY_MS`（1000）、
`PLAYER_DEMO_DATA`（`/tmp/player-demo-data`）、`PLAYER_DEMO_FRAMES`（`/tmp/player-demo-frames`）、
`PYLIBS`（Flask/Pillow 的 `PYTHONPATH`）、`PLAYER_SHOT=0`（不截图）。

## 覆盖的行为（与本次修复需求逐条对应）

- **A 慢代理锁步播放（首页 + 订单详情页各一遍）**：每 100ms 采样
  `window.__shotPlayer.state()`，断言「舞台当前图 URL 的帧下标 == 播放器提交下标
  == `#stage-counter` 格号」全程零不一致；所有上屏图 `naturalWidth>0`；
  `shotplayer:commit` 事件序列严格 `0→1→…→7→0…` 逐格推进、无跳格；
  捕获到「`waitIndex` 指向下一格、`index`/格号停在当前格」的等待采样；
  两页均无未捕获 JS 错误。
- **B 等待中切格竞态（Playwright 路由闸门）**：把第 3 格（OLD=2）与用户改选的
  第 6 格（NEW=5）的图片响应分别挂起；播放确认停在第 2 格等第 3 格后点击第 6 格
  缩略图 → 立即暂停（按钮 ▶、`playing=false`）、新格出现 `thumb-pending`
  虚线脉冲标记、格号仍为 `2 / 8`；先放行旧慢格 → 旧图迟到不产生任何提交；
  再放行新格 → 画面与格号一起切到 `6 / 8`；随后观察 1.6s，index 不漂移、
  播放不自行恢复；提交日志只有 `[0,1,5]`，从未提交旧格。
- **C 失败停止 + 标记 + 重试**：路由对第 4 格（BAD=3）注入 500；播放到该格即
  停止（▶）、停在第 3 格且舞台仍是第 3 格已解码图片；错误层文案
  「第 4 格图片加载失败 / 播放已停在第 3 格」、`#stage-error` 可见、
  第 4 个缩略图带 `thumb-failed` 红标与 ⚠；恢复路由后点「重试第 4 格」→
  带 `_retry` 唯一参数重新请求，成功后第 4 格与格号一起显示、红标移除、
  仍保持暂停；再按播放可继续顺序推进到第 6 格以后。
- **边界 D 空镜头**：订单详情页在全部画格被删后，播放器显示 `0 / 0` 与
  「镜头里还没有画格」，不弹等待/失败层、播放按钮禁用；镜头页本身渲染空状态卡片。

## 本沙箱（无 Docker、无 root）的实际运行记录

交付环境没有 `docker`/`podman` CLI 与守护进程，且非 root、用户命名空间不可用
（`unshare -Urn` → Operation not permitted），因此无法执行
`docker compose up --build`。等价验证方式：

- Python 依赖装在 `/tmp/pylibs`（Flask 3.1.3 / Pillow 13.0.0，与
  `requirements.txt` 锁定一致），用 Dockerfile 中相同的入口
  `python run.py`、相同的环境变量（`DATA_DIR`/`HOST`/`PORT`）启动真实 WSGI 服务；
- Chromium 140 由 Playwright 下载到 `/tmp/fakehome/.cache/ms-playwright`，
  缺失的系统库用 `apt-get download` 取 bookworm `.deb` 解包到 `/tmp/chromelibs`，
  以 `LD_LIBRARY_PATH` 注入后以 `--no-sandbox` 运行；中文字体取
  `fonts-wqy-zenhei` 放入 `/tmp/fakehome/.local/share/fonts`；
- 最近一次完整结果：主套件 **34/34 通过**（`evidence/browser-check-report.json`），
  空镜头边界 **9/9 通过**（`evidence/edge-empty-report.json`）；
  截图见 `evidence/*.png`（`home-slow-waiting.png`、`order-slow-waiting.png`、
  `race-2-new-selected-waiting.png`、`race-4-new-shown.png`、
  `failure-1-halted.png`、`failure-2-retried.png`、`edge-empty-order.png` 等）。

在有 Docker 的机器上，原网页仍按 README 第 1 节 `docker compose up --build`
启动；本实验室脚本直连 `http://127.0.0.1:8000`（即 Compose 映射的同一端口）即可。
