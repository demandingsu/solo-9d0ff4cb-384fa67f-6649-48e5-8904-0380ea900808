#!/usr/bin/env node
/*
 * 播放器真实浏览器自测（Playwright + Chromium）。
 *
 * 覆盖需求：
 *  A. 慢图经真实慢代理（每帧延迟）播放：画面与格号锁步、无跳格、等图时停留；
 *     镜头页 `/` 与补拍单详情页 `/orders/<oid>` 共用同一播放器，各跑一遍。
 *  B. 等待中点击别的画格：旧慢图迟到不能覆盖新选择，播放不自行恢复
 *     （用 Playwright 路由闸门精确控制两格图片的到达顺序）。
 *  C. 图片加载失败：停在最后显示画面、失败格红标 + 错误层 + 重试；
 *     恢复后点重试 → 失败格与格号一起显示；再播放可继续顺序推进。
 *
 * 运行前请先启动应用与慢代理（见 run_player_lab.sh），或自行准备：
 *   - Flask  ：http://127.0.0.1:8000 （已上传 8 张演示帧，并建过一张补拍单）
 *   - 慢代理 ：http://127.0.0.1:8010 （node slow_proxy.mjs --delay 1000）
 *
 * 产物：evidence/browser-check-report.json 与 evidence/*.png 截图。
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVIDENCE = path.join(HERE, "evidence");
fs.mkdirSync(EVIDENCE, { recursive: true });

const DIRECT = process.env.PLAYER_DIRECT_URL || "http://127.0.0.1:8000";
const PROXY = process.env.PLAYER_PROXY_URL || "http://127.0.0.1:8010";
const SHOT = process.env.PLAYER_SHOT === "0" ? false : true;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? "  ✅" : "  ❌"} ${name}${detail ? "  | " + detail : ""}`);
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function fetchJson(url, opts) {
  const r = await fetch(url, opts);
  return r.json();
}

async function playerState(page) {
  return page.evaluate(() => window.__shotPlayer ? window.__shotPlayer.state() : null);
}

async function waitForState(page, pred, timeout = 15000, label = "state") {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await playerState(page);
    if (last && pred(last)) return last;
    await sleep(80);
  }
  throw new Error(`等待 ${label} 超时，最后状态=${JSON.stringify(last)}`);
}

async function attachCommitLog(page) {
  await page.evaluate(() => {
    const p = document.getElementById("shot-player");
    window.__commits = [];
    window.__errors = [];
    p.addEventListener("shotplayer:commit", (e) => {
      window.__commits.push({ i: e.detail.index, t: Math.round(performance.now()) });
    });
    p.addEventListener("shotplayer:error", (e) => {
      window.__errors.push({ i: e.detail.index, at: e.detail.heldIndex, t: Math.round(performance.now()) });
    });
  });
}
async function commits(page) {
  return page.evaluate(() => window.__commits || []);
}

function frameIdFromSrc(src) {
  const m = /\/media\/frame\/([^?/]+)/.exec(src || "");
  return m ? m[1] : null;
}

async function shot(page, name) {
  if (!SHOT) return;
  const file = path.join(EVIDENCE, name + ".png");
  try {
    await page.screenshot({ path: file, timeout: 12000, animations: "disabled" });
  } catch (e) {
    // 个别时机 Playwright 的「等待字体就绪」会拖到超时；改用 CDP 直接抓屏兜底
    try {
      const client = await page.context().newCDPSession(page);
      const { data } = await client.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(file, Buffer.from(data, "base64"));
      console.log("  (截图经 CDP 兜底保存 " + name + ")");
    } catch (e2) {
      console.log("  (截图失败 " + name + ": " + e.message.slice(0, 120) + " / " + e2.message.slice(0, 120) + ")");
    }
  }
}

/* 读取服务端帧顺序，建立 frameId -> 播放下标 映射 */
async function idToIndex() {
  const state = await fetchJson(`${DIRECT}/api/state`);
  const map = new Map();
  (state.frames || []).forEach((f, i) => map.set(f.id, i));
  return map;
}

/* ------------------------------------------------------------------ */
/* 场景 A：真实慢代理 + 锁步播放（首页与订单详情页）                      */
/* ------------------------------------------------------------------ */
async function scenarioSlowLockstep(browser, idMap, pageUrl, label, shotPrefix) {
  console.log(`\n== 场景 A${label}：慢代理锁步播放 ${pageUrl} ==`);
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("pageerror", (e) => consoleErrors.push(String(e)));

  await fetchJson(`${PROXY}/__demo/control`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ delayMs: 1000, failUrlIncludes: null })
  });

  await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#shot-player", { timeout: 10000 });
  await waitForState(page, (s) => s && s.statuses[0] === "ready", 20000, "首格就绪");
  await attachCommitLog(page);
  await page.selectOption("#fps-select", "16");

  const samples = [];
  const sampler = setInterval(async () => {
    try { samples.push({ t: Date.now(), s: await playerState(page) }); } catch { /* 页面关闭等 */ }
  }, 100);

  await page.click("#play-btn");
  // 精确等到「播放中卡在某格等图」的瞬间再截图
  let caughtWait = null;
  try {
    caughtWait = await waitForState(page, (s) => s.waitIndex >= 1 && s.waitIndex !== s.index, 8000, "慢图等待状态");
  } catch (e) { console.log("  (等待态捕获提示: " + e.message + ")"); }
  await shot(page, `${shotPrefix}-waiting`);
  if (caughtWait) {
    try {
      await waitForState(page, (s) => s.index >= caughtWait.waitIndex, 8000, "等的格到达并提交");
    } catch (e) { console.log("  (继续播放提示: " + e.message + ")"); }
  }
  await shot(page, `${shotPrefix}-mid`);

  // 再采集约 12 秒，覆盖至少一轮 0..7
  await sleep(12000);
  clearInterval(sampler);
  await shot(page, `${shotPrefix}-end`);

  const st = await playerState(page);
  const log = await commits(page);

  // 1) 每个采样点：格号文本、state.index、stage 当前图 id 三者一致，且图已解码
  let mismatch = 0;
  let undecoded = 0;
  for (const rec of samples) {
    const s = rec.s;
    if (!s) continue;
    const id = frameIdFromSrc(s.stageSrc);
    const srcIndex = id ? idMap.get(id) : undefined;
    const counterIdx = /^(\d+)\s*\//.exec(s.counter);
    const cIdx = counterIdx ? Number(counterIdx[1]) - 1 : -1;
    if (srcIndex !== s.index || cIdx !== s.index) mismatch += 1;
    if (s.stageNaturalWidth === 0 && !s.stageSrc.includes("_retry")) undecoded += 1;
  }
  check("采样全程 画面URL下标 == 播放器下标 == 格号", mismatch === 0,
    `不一致采样 ${mismatch}/${samples.length}`);
  check("上屏图片均已解码（naturalWidth>0）", undecoded === 0, `未解码采样 ${undecoded}`);

  // 2) 提交序列严格按 +1 推进（允许重复提交与循环回绕），无跳格
  const seq = log.map((e) => e.i);
  let skipped = 0;
  let badJump = null;
  for (let k = 1; k < seq.length; k += 1) {
    const a = seq[k - 1];
    const b = seq[k];
    if (b === a) continue;
    if (b !== (a + 1) % idMap.size) { skipped += 1; badJump = `${a}->${b}`; }
  }
  check("提交序列逐格推进、无跳过", skipped === 0,
    `序列=${JSON.stringify(seq.slice(0, 24))}${badJump ? " 异常跳变 " + badJump : ""}`);
  const reachedAll = [0, 1, 2, 3, 4, 5, 6, 7].every((i) => seq.includes(i));
  check("14 秒内 0..7 全部按序显示过", reachedAll, `到达序列=${JSON.stringify([...new Set(seq)])}`);

  // 3) 慢图等待期间确实停在旧格：采样中存在 waitIndex 与 index 不同的状态，
  //    且该时刻格号仍是旧 index
  const waited = samples.filter((r) => r.s && r.s.waitIndex >= 0 && r.s.waitIndex !== r.s.index);
  check("慢图期间出现「等待下一格、画面留当前格」状态", waited.length > 0,
    `等待采样 ${waited.length} 条；例：${JSON.stringify(waited[0]?.s && { index: waited[0].s.index, waitIndex: waited[0].s.waitIndex, counter: waited[0].s.counter, waitHidden: waited[0].s.waitHidden })}`);
  const waitConsistent = waited.every((r) => {
    const m = /^(\d+)\s*\//.exec(r.s.counter);
    return m && Number(m[1]) - 1 === r.s.index;
  });
  check("等待时格号始终等于最后已显示格（不提前跳号）", waitConsistent,
    `不一致 ${waited.filter((r) => { const m = /^(\d+)\s*\//.exec(r.s.counter); return !m || Number(m[1]) - 1 !== r.s.index; }).length}`);

  // 4) 无 JS 运行时错误
  check("页面无未捕获 JS 错误", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" || "));

  await context.close();
  return { samples: samples.length, seq, waited: waited.length };
}

/* ------------------------------------------------------------------ */
/* 场景 B：等待中切格，旧图迟到不得覆盖、播放不得自行恢复                 */
/* ------------------------------------------------------------------ */
async function scenarioSwitchDuringWait(browser, idMap) {
  console.log("\n== 场景 B：等待中点击别的画格（竞态闸门） ==");
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("pageerror", (e) => consoleErrors.push(String(e)));

  const N = idMap.size;
  const OLD = 2;   // 正在慢的旧下一格（第 3 格）
  const NEW = 5;   // 用户改选的格（第 6 格）
  const gates = new Map();
  function gate(i) {
    if (!gates.has(i)) {
      let release;
      const promise = new Promise((res) => { release = res; });
      gates.set(i, { promise, release });
    }
    return gates.get(i);
  }
  await page.route("**/media/frame/**", async (route) => {
    const id = frameIdFromSrc(route.request().url());
    const i = idMap.get(id);
    if (i === OLD || i === NEW) {
      await gate(i).promise; // 持有，直到测试放行
    }
    await route.continue();
  });

  await page.goto(`${DIRECT}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#shot-player", { timeout: 10000 });
  await waitForState(page, (s) => s && s.statuses[0] === "ready", 15000, "首格就绪");
  await attachCommitLog(page);
  await page.selectOption("#fps-select", "16");
  await page.click("#play-btn");

  // 播放应在 OLD=2 前停下等待（0、1 已就绪）
  await waitForState(page, (s) => s.waitIndex === OLD, 8000, "等待旧慢格 2");
  let s = await playerState(page);
  check("播放停在第 2 格（0-based index=1）等第 3 格", s.index === 1 && s.counter.startsWith("2 /"),
    `index=${s.index} counter=${s.counter} wait=${s.waitIndex}`);
  await shot(page, "race-1-waiting-old");

  // 用户点击第 6 格缩略图
  const commitsAtClick = (await commits(page)).length;
  await page.click(`.player-thumb[data-index="${NEW}"]`);
  await sleep(200);
  s = await playerState(page);
  check("点新格后立即暂停（按钮 ▶、playing=false）", s.playing === false &&
    (await page.textContent("#play-btn")).trim() === "▶",
    `playing=${s.playing} btn=${await page.textContent("#play-btn")}`);
  check("新选择成为等待目标（waitIndex=5），但格号仍停在旧已显示格",
    s.waitIndex === NEW && s.index === 1 && s.counter.startsWith("2 /"),
    `wait=${s.waitIndex} index=${s.index} counter=${s.counter}`);
  const pendingMark = await page.$(`.player-thumb[data-index="${NEW}"].thumb-pending`);
  check("被点选但图未到的缩略图带 thumb-pending 虚线脉冲标记", !!pendingMark, "");
  await shot(page, "race-2-new-selected-waiting");

  // 放行旧慢格 OLD 的迟到响应
  gates.get(OLD).release();
  await sleep(800);
  s = await playerState(page);
  check("旧慢格迟到后没有盖掉新选择：仍未提交 OLD（index≠2）", s.index !== OLD && s.index === 1,
    `index=${s.index} wait=${s.waitIndex}`);
  const commitsAfterClick = (await commits(page)).slice(commitsAtClick);
  check("切格后新增的提交日志中没有旧格 OLD", !commitsAfterClick.some((e) => e.i === OLD),
    JSON.stringify(commitsAfterClick.map((e) => e.i)));
  await shot(page, "race-3-old-late-arrived");

  // 放行新格 NEW → 应只提交 NEW，格号与画面一起换成第 6 格
  gates.get(NEW).release();
  await waitForState(page, (st) => st.index === NEW, 8000, "新格 5 提交");
  s = await playerState(page);
  const idNew = [...idMap.entries()].find(([, i]) => i === NEW)[0];
  check("新格图到后画面+格号一起切到第 6 格",
    s.counter === `${NEW + 1} / ${N}` && frameIdFromSrc(s.stageSrc) === idNew &&
    s.stageNaturalWidth > 0 && s.errorHidden,
    `counter=${s.counter} src=${s.stageSrc} natural=${s.stageNaturalWidth}`);
  await shot(page, "race-4-new-shown");

  // 再观察 1.5 秒：播放不得自行恢复，index 不得漂移
  const idxAt = s.index;
  let resumed = false;
  for (let k = 0; k < 8; k += 1) {
    await sleep(200);
    const st = await playerState(page);
    if (st.playing) resumed = true;
    if (st.index !== idxAt) break;
  }
  s = await playerState(page);
  check("等待 1.6s 后仍停在新格且未自行恢复播放", !resumed && s.playing === false && s.index === NEW,
    `playing=${s.playing} index=${s.index}`);
  const finalLog = await commits(page);
  check("全程提交序列只到新格、从未提交旧慢格",
    !finalLog.some((e) => e.i === OLD) && finalLog.some((e) => e.i === NEW),
    JSON.stringify(finalLog.map((e) => e.i)));

  check("场景 B 无 JS 错误", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" || "));
  await page.unroute("**/media/frame/**").catch(() => {});
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 场景 C：失败停止 + 红标 + 重试恢复                                    */
/* ------------------------------------------------------------------ */
async function scenarioFailureRetry(browser, idMap) {
  console.log("\n== 场景 C：加载失败停止 / 标出失败格 / 重试 ==");
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("pageerror", (e) => consoleErrors.push(String(e)));

  const BAD = 3; // 第 4 格制造失败
  let badFailing = true;
  await page.route("**/media/frame/**", async (route) => {
    const id = frameIdFromSrc(route.request().url());
    const i = idMap.get(id);
    if (i === BAD && badFailing) {
      await route.fulfill({ status: 500, contentType: "text/plain", body: "injected failure" });
      return;
    }
    await route.continue();
  });

  await page.goto(`${DIRECT}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#shot-player", { timeout: 10000 });
  await waitForState(page, (s) => s && s.statuses[0] === "ready", 15000, "首格就绪");
  await attachCommitLog(page);
  await page.selectOption("#fps-select", "16");
  await page.click("#play-btn");

  await waitForState(page, (s) => s.failedIndex === BAD && !s.errorHidden, 10000, "失败层出现");
  let s = await playerState(page);
  check("失败后播放停止（playing=false，按钮 ▶）", s.playing === false &&
    (await page.textContent("#play-btn")).trim() === "▶", `playing=${s.playing}`);
  check("停在最后显示的第 3 格（index=2，格号 3 / N）", s.index === BAD - 1 &&
    s.counter === `${BAD} / ${idMap.size}`, `index=${s.index} counter=${s.counter}`);
  const badId = [...idMap.entries()].find(([, i]) => i === BAD)[0];
  const heldId = [...idMap.entries()].find(([, i]) => i === BAD - 1)[0];
  check("舞台仍是最后成功格的图片且已解码",
    frameIdFromSrc(s.stageSrc) === heldId && s.stageNaturalWidth > 0,
    `src=${s.stageSrc} natural=${s.stageNaturalWidth}`);
  const errNum = await page.textContent("#stage-error-num");
  const errHold = await page.textContent("#stage-error-hold");
  check("错误层文案标出失败格与停留格", errNum.trim() === String(BAD + 1) && errHold.trim() === String(BAD),
    `失败格=${errNum.trim()} 停留=${errHold.trim()}`);
  const failedThumb = await page.$(`.player-thumb[data-index="${BAD}"].thumb-failed`);
  check("胶片条失败格带 thumb-failed 红标", !!failedThumb, "");
  await shot(page, "failure-1-halted");

  // 恢复服务端（路由不再注入失败），点击错误层重试
  badFailing = false;
  await page.click("#stage-retry-btn");
  await waitForState(page, (st) => st.statuses[BAD] === "ready" && st.index === BAD, 10000, "重试成功提交");
  s = await playerState(page);
  check("重试成功后失败格与格号一起显示（第 4 格）",
    s.counter === `${BAD + 1} / ${idMap.size}` && frameIdFromSrc(s.stageSrc) === badId &&
    s.stageNaturalWidth > 0 && s.errorHidden,
    `counter=${s.counter} src=${s.stageSrc}`);
  const stillBadMark = await page.$(`.player-thumb[data-index="${BAD}"].thumb-failed`);
  check("重试成功后失败红标移除", !stillBadMark, "");
  check("重试后保持暂停（不自行恢复播放）", s.playing === false &&
    (await page.textContent("#play-btn")).trim() === "▶", "");
  await shot(page, "failure-2-retried");

  // 再按播放，后续格应继续顺序推进
  await page.click("#play-btn");
  await waitForState(page, (st) => st.index >= BAD + 2, 8000, "重试后继续播放");
  s = await playerState(page);
  check("重试→播放后能继续顺序推进到第 6 格以后", s.index >= BAD + 2 && s.playing === true,
    `index=${s.index} playing=${s.playing}`);
  await shot(page, "failure-3-resumed");

  check("场景 C 无 JS 错误", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" || "));
  await page.unroute("**/media/frame/**").catch(() => {});
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */
async function main() {
  const idMap = await idToIndex();
  console.log(`帧顺序映射 ${idMap.size} 格：`, [...idMap.entries()].map(([id, i]) => `${i}:${id.slice(0, 10)}`).join(" "));
  if (idMap.size < 8) {
    console.error("演示数据不足 8 格，请先运行 run_player_lab.sh 播种数据");
    process.exit(2);
  }

  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
  });

  try {
    // 场景 A1：首页 + 慢代理
    await scenarioSlowLockstep(browser, idMap, `${PROXY}/`, "（镜头页 /）", "home-slow");

    // 找一张补拍单，验证订单详情页里同一个播放器
    let orderUrl = null;
    try {
      const orders = await fetchJson(`${DIRECT}/api/orders`);
      const first = (orders.orders || [])[0];
      if (first) orderUrl = `${PROXY}/orders/${first.id}`;
    } catch (e) { console.log("(读取订单失败: " + e.message + ")"); }
    if (orderUrl) {
      await scenarioSlowLockstep(browser, idMap, orderUrl, "（补拍单详情页）", "order-slow");
    } else {
      check("补拍单详情页播放器", false, "没有可用订单，跳过");
    }

    // 场景 B / C：确定性闸门
    await scenarioSwitchDuringWait(browser, idMap);
    await scenarioFailureRetry(browser, idMap);
  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  const report = {
    generatedAt: new Date().toISOString(),
    direct: DIRECT, proxy: PROXY,
    total: results.length, passed: results.length - failed.length, failed: failed.length,
    results
  };
  fs.writeFileSync(path.join(EVIDENCE, "browser-check-report.json"), JSON.stringify(report, null, 2));
  console.log(`\n${"#".repeat(72)}`);
  console.log(`浏览器自测汇总：通过 ${report.passed} 项，失败 ${report.failed} 项（报告 evidence/browser-check-report.json）`);
  if (failed.length) {
    console.log("失败项：");
    failed.forEach((r) => console.log(`  - ${r.name} :: ${r.detail}`));
    process.exit(1);
  }
  console.log("全部浏览器自测通过 ✅");
}

main().catch((err) => {
  console.error("浏览器自测脚本异常：", err);
  process.exit(2);
});
