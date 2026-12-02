#!/usr/bin/env node
/*
 * 边界自测：补拍单详情页包含共用播放器，但镜头画格已被全部删除时，
 * 播放器应进入空状态（0 / 0、不弹错误层、不抛 JS 错误）。
 *
 * 前置：一个 DATA_DIR 里建过补拍单、随后把画格全部删除的应用（见手动步骤或
 * run_player_lab.sh 的同类流程）。用法：PLAYER_DIRECT_URL=http://127.0.0.1:8000
 * node edge_empty_player_check.mjs
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVIDENCE = path.join(HERE, "evidence");
fs.mkdirSync(EVIDENCE, { recursive: true });
const BASE = process.env.PLAYER_DIRECT_URL || "http://127.0.0.1:8000";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? "  ✅" : "  ❌"} ${name}${detail ? "  | " + detail : ""}`);
}

const orders = await (await fetch(`${BASE}/api/orders`)).json();
const oid = (orders.orders || [])[0]?.id;
if (!oid) { console.error("没有补拍单可测"); process.exit(2); }

const browser = await chromium.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));

await page.goto(`${BASE}/orders/${oid}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("#shot-player", { timeout: 10000 });
await new Promise((r) => setTimeout(r, 1200)); // 等初始化异步收口
const st = await page.evaluate(() => window.__shotPlayer ? window.__shotPlayer.state() : null);
console.log("empty-player state:", JSON.stringify(st));

check("订单页播放器存在且暴露状态钩子", !!st, "");
check("无画格时格号为 0 / 0", st && st.counter === "0 / 0", st?.counter);
check("空状态提示可见", await page.isVisible("#stage-empty"), "");
check("不显示等待层", st && st.waitHidden === true, `waitHidden=${st?.waitHidden}`);
check("不显示失败层（不应把空镜头误判为加载失败）", st && st.errorHidden === true,
  `errorHidden=${st?.errorHidden} failedIndex=${st?.failedIndex}`);
check("状态文案提示镜头里还没有画格", st && st.statusText.includes("没有画格"), st?.statusText);
check("播放按钮为禁用态", await page.isDisabled("#play-btn"), "");
check("页面无 JS 错误", errors.length === 0, errors.join(" || "));
await page.screenshot({ path: path.join(EVIDENCE, "edge-empty-order.png"), timeout: 15000 }).catch(() => {});

// 镜头页在无画格时不包含播放器，而是空状态卡片
await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
await new Promise((r) => setTimeout(r, 500));
const homeHasPlayer = await page.$("#shot-player");
const homeEmpty = await page.textContent(".empty-state h2").catch(() => "");
check("镜头页无画格时渲染空状态而非播放器", !homeHasPlayer && homeEmpty.includes("镜头还是空的"),
  `player=${!!homeHasPlayer} title=${homeEmpty}`);

await browser.close();
const failed = results.filter((r) => !r.ok);
fs.writeFileSync(path.join(EVIDENCE, "edge-empty-report.json"),
  JSON.stringify({ total: results.length, passed: results.length - failed.length, failed: failed.length, results }, null, 2));
console.log(`\n边界自测：通过 ${results.length - failed.length}/${results.length}`);
process.exit(failed.length ? 1 : 0);
