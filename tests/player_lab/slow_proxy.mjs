#!/usr/bin/env node
/*
 * 慢图 / 故障图片代理（仅用于播放器自测与演示，不参与生产部署）。
 *
 * 用法：
 *   node tests/player_lab/slow_proxy.mjs \
 *       --upstream http://127.0.0.1:8000 --port 8010 --delay 1200
 *
 * - 所有请求转发给真实 Flask 应用；
 * - 仅对 /media/frame/ 图片响应注入延迟（默认 1200ms），其它资源直通；
 * - 控制接口（与页面同源，浏览器里可直接 fetch）：
 *     POST /__demo/control  {"delayMs": 900}
 *     POST /__demo/control  {"failUrlIncludes": "/media/frame/f_xxx", "failMode": "status", "failStatus": 500}
 *     POST /__demo/control  {"failUrlIncludes": null}   // 清除故障
 *   failMode: "status"（返回 500）或 "abort"（直接销毁连接，模拟网络中断）；
 * - GET /__demo/events 返回带时间戳的媒体请求日志（供自测核对顺序）。
 */
import http from "node:http";

function parseArgs(argv) {
  const opts = { upstream: "http://127.0.0.1:8000", port: 8010, delayMs: 1200 };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--upstream") opts.upstream = argv[++i];
    else if (a === "--port") opts.port = Number(argv[++i]);
    else if (a === "--delay") opts.delayMs = Number(argv[++i]);
  }
  const u = new URL(opts.upstream);
  opts.upstreamHost = u.hostname;
  opts.upstreamPort = Number(u.port || (u.protocol === "https:" ? 443 : 80));
  return opts;
}

const opts = parseArgs(process.argv);
const control = { delayMs: opts.delayMs, failUrlIncludes: null, failMode: "status", failStatus: 500 };
const events = [];
const t0 = Date.now();
function log(ev) {
  const rec = { t: Date.now() - t0, ...ev };
  events.push(rec);
  if (events.length > 500) events.shift();
  console.log(`[proxy +${String(rec.t).padStart(6)}ms] ${ev.method || "GET"} ${ev.path} -> ${ev.note || ""}`);
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

const HOP_BY_HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length"];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/__demo/control" && req.method === "POST") {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      try {
        const patch = JSON.parse(raw || "{}");
        Object.assign(control, patch);
        log({ path: "/__demo/control", note: "control " + JSON.stringify(control) });
        sendJson(res, 200, { ok: true, control });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err) });
      }
    });
    return;
  }
  if (url.pathname === "/__demo/events" && req.method === "GET") {
    sendJson(res, 200, { control, events });
    return;
  }
  if (url.pathname === "/__demo/health") {
    sendJson(res, 200, { ok: true, control });
    return;
  }

  const isFrameMedia = url.pathname.startsWith("/media/frame/");
  const failMatch = control.failUrlIncludes && url.pathname.includes(control.failUrlIncludes);
  const delay = isFrameMedia ? control.delayMs : 0;

  const forward = () => {
    const headers = { ...req.headers };
    delete headers.host;
    HOP_BY_HOP.forEach((h) => delete headers[h]);
    const proxyReq = http.request({
      hostname: opts.upstreamHost,
      port: opts.upstreamPort,
      path: req.url,
      method: req.method,
      headers
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });
    proxyReq.on("error", (err) => {
      log({ method: req.method, path: req.url, note: "upstream error: " + err.message });
      if (!res.headersSent) sendJson(res, 502, { error: "upstream: " + err.message });
      else res.end();
    });
    req.pipe(proxyReq);
  };

  if (failMatch) {
    log({ method: req.method, path: req.url, note: `FAULT ${control.failMode}${delay ? ` after ${delay}ms` : ""}` });
    setTimeout(() => {
      if (control.failMode === "abort") {
        req.destroy();
        res.destroy();
        return;
      }
      if (!res.headersSent) {
        res.writeHead(control.failStatus || 500, { "content-type": "text/plain; charset=utf-8" });
      }
      res.end(`demo injected failure for ${url.pathname}\n`);
    }, delay);
    return;
  }

  if (delay > 0) {
    log({ method: req.method, path: req.url, note: `delay ${delay}ms` });
    setTimeout(forward, delay);
  } else {
    forward();
  }
});

server.listen(opts.port, "127.0.0.1", () => {
  console.log(`slow proxy on http://127.0.0.1:${opts.port} -> ${opts.upstream} (frame delay ${opts.delayMs}ms)`);
});
