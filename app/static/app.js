/* 定格补拍台前端交互：播放器、上传预览、勾选计数、拖拽调序。
   所有核心操作都有 <form> 兜底，JS 只做增强。 */
(function () {
  "use strict";

  /* ---------------- 播放器（订单页与镜头页共用 #shot-player） ----------------
     修复要点（慢图场景）：
     1. 画面与格号只有在「目标格图片真正加载完成」后才在同一次提交里一起切换
        （commit() 是唯一更新 idx / stage / counter / 高亮的地方），
        不再用 setInterval 按固定节拍盲目前进导致「号先走、画停在上一格」；
     2. 播放循环按「每格从显示起停留 1000/fps」自我调度；下一格图没到就挂起等待，
        舞台保持最后已显示的画面与格号，图到了才提交并继续顺序播放；
     3. 首格就绪即可开播，后台并发预取其余画格，长镜头不必等所有图；
     4. 每次人工选格 / 暂停 / 重播都递增 token 作废旧异步链，迟到的旧图回调
        不可能覆盖新选择，也不可能让播放自行恢复；
     5. 图片加载失败 → 停止播放、停在最后显示的画面，失败缩略图红标、
        舞台错误层标出失败格并提供「重试该格」。 */
  function createShotPlayer() {
    var player = document.getElementById("shot-player");
    if (!player) return null;

    var dataEl = document.getElementById("player-data");
    var frames = [];
    try { frames = JSON.parse(dataEl.textContent || "[]"); } catch (e) { frames = []; }

    var stageImg = document.getElementById("stage-img");
    var stageEmpty = document.getElementById("stage-empty");
    var counter = document.getElementById("stage-counter");
    var nameEl = document.getElementById("stage-name");
    var playBtn = document.getElementById("play-btn");
    var fpsSelect = document.getElementById("fps-select");
    var strip = document.getElementById("player-strip");
    var waitBox = document.getElementById("stage-wait");
    var waitText = document.getElementById("stage-wait-text");
    var errorBox = document.getElementById("stage-error");
    var errorNum = document.getElementById("stage-error-num");
    var errorHold = document.getElementById("stage-error-hold");
    var retryNum = document.getElementById("stage-retry-num");
    var statusEl = document.getElementById("player-status");

    var n = frames.length;

    // 每格运行时状态：idle → loading → ready / error
    var runtime = frames.map(function () {
      return { status: "idle", promise: null, loadedUrl: null, attempts: 0 };
    });

    var idx = 0;            // 已提交格：舞台画面、格号、缩略图高亮始终一致
    var playing = false;    // 用户的播放意图（决定播放按钮形态与循环是否继续）
    var token = 0;          // 异步代次：任何新的人工意图都 +1，旧回调据此作废
    var failedIdx = -1;     // 当前错误层对应的失败格
    var waitIdx = -1;       // 正在等待图片的格（仅用于提示）
    var preloadActive = 0;
    var preloadCursor = 0;
    var PRELOAD_CONCURRENCY = 4;

    function fpsValue() {
      return parseInt(fpsSelect ? fpsSelect.value : "6", 10) || 6;
    }
    function dwellMs() {
      return Math.max(40, Math.round(1000 / fpsValue()));
    }
    function wrapIndex(i) {
      if (!n) return 0;
      return ((i % n) + n) % n;
    }
    function waitMs(ms) {
      return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    function setStatus(text, tone) {
      if (!statusEl) return;
      statusEl.textContent = text;
      statusEl.className = "player-status" + (tone ? " is-" + tone : "");
    }

    function thumbButtons() {
      return strip ? Array.prototype.slice.call(strip.querySelectorAll(".player-thumb")) : [];
    }

    function syncStripActive() {
      var buttons = thumbButtons();
      buttons.forEach(function (b, i) {
        var failed = runtime[i] && runtime[i].status === "error";
        var pending = i === waitIdx && i !== idx; // 已点选但图未到、尚未提交
        b.classList.toggle("active", i === idx);
        b.classList.toggle("thumb-failed", !!failed);
        b.classList.toggle("thumb-pending", !!pending);
        b.setAttribute("aria-current", i === idx ? "true" : "false");
        b.title = "第 " + (i + 1) + " 格 " + (frames[i].name || "") +
          (failed ? "（图片加载失败，点击后可重试）" :
            pending ? "（已选择，图片加载中…）" : "");
      });
      var active = strip ? strip.querySelector(".player-thumb.active") : null;
      if (active && active.scrollIntoView) {
        active.scrollIntoView({ inline: "center", block: "nearest" });
      }
    }

    function hideOverlays() {
      if (waitBox) waitBox.hidden = true;
      if (errorBox) errorBox.hidden = true;
      player.classList.remove("is-waiting", "has-error");
      waitIdx = -1;
    }

    function showWait(i) {
      waitIdx = i;
      if (errorBox) errorBox.hidden = true;
      player.classList.add("is-waiting");
      if (waitBox) {
        waitBox.hidden = false;
        if (waitText) waitText.textContent = "第 " + (i + 1) + " 格图片加载中…";
      }
      syncStripActive();
      setStatus("等待第 " + (i + 1) + " 格图片到达；画面停在第 " + (idx + 1) + " 格", "wait");
    }

    function showError(i) {
      failedIdx = i;
      if (waitBox) waitBox.hidden = true;
      player.classList.remove("is-waiting");
      player.classList.add("has-error");
      if (errorBox) {
        errorBox.hidden = false;
        if (errorNum) errorNum.textContent = String(i + 1);
        if (errorHold) errorHold.textContent = String(idx + 1);
        if (retryNum) retryNum.textContent = String(i + 1);
      }
      syncStripActive();
      setStatus("第 " + (i + 1) + " 格图片加载失败，已停在第 " + (idx + 1) +
        " 格；可重试该格或点击红色标记的缩略图", "error");
      try {
        player.dispatchEvent(new CustomEvent("shotplayer:error", {
          detail: { index: i, heldIndex: idx }
        }));
      } catch (e) { /* 老浏览器无 CustomEvent 时忽略 */ }
    }

    /* 加载一格图片（带缓存与重试）。返回 "ok" / "error"，绝不 reject。 */
    function loadFrame(i, force) {
      var r = runtime[i];
      if (!r) return Promise.resolve("error");
      if (!force && r.status === "ready") return Promise.resolve("ok");
      if (!force && r.promise) return r.promise;

      r.status = "loading";
      r.attempts += 1;
      var url = frames[i].url;
      if (r.attempts > 1) {
        // 重试时加唯一非ce，绕开可能缓存的失败响应 / 中间缓存
        url += (url.indexOf("?") === -1 ? "?" : "&") +
          "_retry=" + r.attempts + "-" + Date.now();
      }

      var promise = new Promise(function (resolve) {
        var im = new Image();
        var settled = false;
        function finish(ok) {
          if (settled) return;
          settled = true;
          im.onload = null;
          im.onerror = null;
          if (ok && im.complete && im.naturalWidth > 0) {
            r.status = "ready";
            r.loadedUrl = url;
            resolve("ok");
          } else {
            r.status = "error";
            resolve("error");
          }
        }
        im.onload = function () { finish(true); };
        im.onerror = function () { finish(false); };
        im.src = url;
      });
      r.promise = promise;
      return promise;
    }

    /* 唯一的「提交」：目标格已就绪后，画面与格号/名称/高亮在同一同步步骤切换。 */
    function commit(i) {
      if (!n) return;
      idx = i;
      failedIdx = -1;
      var f = frames[i];
      var r = runtime[i];
      if (stageImg) {
        stageImg.hidden = false;
        // 用预加载实际成功的 URL（命中浏览器缓存，赋 src 后立即上屏）
        stageImg.src = (r && r.loadedUrl) || f.url;
        stageImg.alt = "第 " + (i + 1) + " 格预览" + (f.name ? "：" + f.name : "");
      }
      if (stageEmpty) stageEmpty.hidden = true;
      if (counter) counter.textContent = (i + 1) + " / " + n;
      if (nameEl) nameEl.textContent = f.name || "";
      hideOverlays();
      syncStripActive();
      setStatus((playing ? "播放中 · 第 " : "已暂停 · 第 ") + (i + 1) + " / " + n + " 格" +
        (playing ? "（" + fpsValue() + " fps）" : ""), "");
      try {
        player.dispatchEvent(new CustomEvent("shotplayer:commit", {
          detail: { index: i, playing: playing }
        }));
      } catch (e) { /* ignore */ }
    }

    function syncPlayButton() {
      if (playBtn) {
        playBtn.textContent = playing ? "❚❚" : "▶";
        playBtn.setAttribute("aria-pressed", playing ? "true" : "false");
        playBtn.title = playing ? "暂停（空格）" : "播放 / 暂停（空格）";
      }
      player.classList.toggle("is-playing", playing);
    }

    /* 顺序播放循环：显示当前格 → 停留一个帧率间隔 → 等下一格就绪 → 一起提交。
       整个等待期间循环挂起，舞台与格号保持在 idx。 */
    async function playbackLoop(seq) {
      try {
        if (runtime[idx].status !== "ready") showWait(idx);
        var first = await loadFrame(idx);
        if (seq !== token || !playing) return;
        if (first === "error") { haltAt(idx); return; }
        commit(idx);

        while (playing && seq === token) {
          await waitMs(dwellMs()); // 每格从显示起按所选帧率停留
          if (seq !== token || !playing) return;

          var next = wrapIndex(idx + 1);
          // 已确认失败的格直接走失败停机层，不先闪等待态
          if (runtime[next].status === "error") { haltAt(next); return; }
          // 图未就绪就亮出等待提示并挂起循环；舞台与格号仍停在 idx
          if (runtime[next].status !== "ready") showWait(next);
          var result = await loadFrame(next); // 图慢就停在这里等，不推进 idx
          if (seq !== token || !playing) return; // 等待期间被切格/暂停/重播作废
          if (result === "error") { haltAt(next); return; }
          commit(next);
        }
      } catch (err) {
        if (window && window.console && console.error) {
          console.error("shot player loop error:", err);
        }
      }
    }

    function haltAt(i) {
      playing = false;
      syncPlayButton();
      token += 1; // 终止循环代次
      showError(i);
    }

    function play() {
      if (!n || playing) return;
      playing = true;
      syncPlayButton();
      if (errorBox) errorBox.hidden = true;
      player.classList.remove("has-error");
      token += 1;
      playbackLoop(token);
    }

    function pause() {
      playing = false;
      syncPlayButton();
      token += 1; // 作废在途等待回调 / 播放循环
      hideOverlays(); // 收起等待层并清掉缩略图的 pending 标记
      if (statusEl) setStatus("已暂停 · 停在第 " + (idx + 1) + " / " + n + " 格", "");
    }

    function toggle() {
      if (playing) pause();
      else play();
    }

    /* 打开某格：已就绪立即原子提交；未就绪显示等待层，图到后再提交。
       resume=true 表示调用时仍处于播放意图（◀ ▶ 步进），提交后重启循环。 */
    function openFrame(i, resume) {
      var myToken = token;
      var r = runtime[i];
      if (r.status === "ready") {
        commit(i);
        if (resume && playing) playbackLoop(myToken);
        return;
      }
      if (r.status === "error") {
        showError(i);
        return;
      }
      showWait(i);
      loadFrame(i).then(function (result) {
        if (myToken !== token) return; // 迟到的图属于旧选择，丢弃
        if (result === "error") {
          if (resume && playing) haltAt(i);
          else showError(i);
          return;
        }
        commit(i);
        if (resume && playing) playbackLoop(myToken);
      });
    }

    /* 点胶片条缩略图 / 镜头页管理网格缩略图 / 首末格：跳到该格并暂停。 */
    function selectFrame(i) {
      if (!n) return;
      i = wrapIndex(i);
      playing = false;
      syncPlayButton();
      token += 1; // 关键：作废正在等的旧格回调与播放循环
      openFrame(i, false);
    }

    /* ◀ ▶ 按钮与方向键逐格：保留播放意图；播放中则从新格重新计停留时间。 */
    function stepFrame(delta) {
      if (!n) return;
      var i = wrapIndex(idx + delta);
      token += 1;
      openFrame(i, playing);
    }

    function retryFailed() {
      var i = failedIdx;
      if (i < 0 && errorNum) {
        var parsed = parseInt(errorNum.textContent, 10);
        if (!isNaN(parsed)) i = parsed - 1;
      }
      if (i < 0 || i >= n) return;
      playing = false;
      syncPlayButton();
      token += 1;
      var myToken = token;
      if (errorBox) errorBox.hidden = true;
      player.classList.remove("has-error");
      showWait(i);
      loadFrame(i, true).then(function (result) {
        if (myToken !== token) return;
        if (result === "error") { showError(i); return; }
        commit(i); // 重试成功：失败格现在与格号一起显示；保持暂停，由用户决定继续
        setStatus("第 " + (i + 1) + " 格已恢复显示；按 ▶ 从该格继续顺序播放", "");
      });
    }

    /* 后台有界预取：首格由播放/初始化路径优先加载，其余格慢慢预热，
       但开播从不等待全部图片。 */
    function pumpPreload() {
      while (preloadActive < PRELOAD_CONCURRENCY && preloadCursor < n) {
        var i = preloadCursor++;
        preloadActive += 1;
        loadFrame(i).then(
          function () { preloadActive -= 1; pumpPreload(); },
          function () { preloadActive -= 1; pumpPreload(); }
        );
      }
    }

    /* 构建播放器内胶片条（服务端也渲染了静态缩略图，这里以 JSON 为准重建一次，
       保证链接带版本号且事件统一；点击用事件委托）。 */
    if (strip && n) {
      strip.innerHTML = "";
      frames.forEach(function (f, i) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "player-thumb" + (i === 0 ? " active" : "");
        b.dataset.index = String(i);
        b.title = "第 " + (i + 1) + " 格 " + (f.name || "");
        var img = document.createElement("img");
        img.src = f.url;
        img.alt = "";
        img.loading = "lazy";
        var num = document.createElement("span");
        num.className = "player-thumb-num";
        num.textContent = String(i + 1);
        b.appendChild(img);
        b.appendChild(num);
        strip.appendChild(b);
      });
      strip.addEventListener("click", function (e) {
        var b = e.target.closest ? e.target.closest(".player-thumb") : null;
        if (!b || !strip.contains(b)) return;
        selectFrame(parseInt(b.dataset.index, 10));
      });
    }

    /* 控制按钮（事件委托；重试按钮也走这里）。 */
    player.addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-act]") : null;
      if (!btn || btn.disabled) return;
      var act = btn.dataset.act;
      if (act === "first") selectFrame(0);
      else if (act === "prev") stepFrame(-1);
      else if (act === "next") stepFrame(1);
      else if (act === "last") selectFrame(n - 1);
      else if (act === "play") toggle();
      else if (act === "retry-frame") retryFailed();
    });

    if (fpsSelect) {
      fpsSelect.addEventListener("change", function () {
        if (playing) {
          token += 1;
          playbackLoop(token); // 以新帧率从当前格重新停留
        } else {
          setStatus("播放速度已设为 " + fpsValue() + " fps", "");
        }
      });
    }

    document.addEventListener("keydown", function (e) {
      var t = e.target;
      var tag = t && t.tagName ? t.tagName : "";
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" ||
          (t && t.isContentEditable)) return;
      if (e.code === "Space") {
        // 焦点在按钮上时浏览器会原生触发 click，避免双重切换
        if (tag === "BUTTON") return;
        e.preventDefault();
        toggle();
      } else if (e.code === "ArrowLeft") {
        e.preventDefault();
        stepFrame(-1);
      } else if (e.code === "ArrowRight") {
        e.preventDefault();
        stepFrame(1);
      }
    });

    /* 镜头页管理网格里的缩略图点击 → 联动播放器并暂停在该格。 */
    document.querySelectorAll(".thumb-seek").forEach(function (b) {
      b.addEventListener("click", function () {
        var i = parseInt(b.dataset.seekIndex, 10);
        if (!isNaN(i)) selectFrame(i);
        if (player.scrollIntoView) {
          player.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      });
    });

    /* 初始化：服务端已渲染第一格的 img 与格号，这里让加载状态机收口首格。 */
    if (!n) {
      // 补拍单详情页可能在镜头已无画格时仍包含本片段：只呈现空状态
      if (stageImg) {
        stageImg.removeAttribute("src");
        stageImg.hidden = true; // 配合 CSS #stage-img[hidden] 隐藏，避免 alt 碎图
      }
      if (stageEmpty) stageEmpty.hidden = false;
      if (counter) counter.textContent = "0 / 0";
      if (nameEl) nameEl.textContent = "";
      if (waitBox) waitBox.hidden = true;
      if (errorBox) errorBox.hidden = true;
      setStatus("镜头里还没有画格", "");
    } else {
      if (stageEmpty) stageEmpty.hidden = true;
      syncStripActive();
      setStatus("就绪 · " + fpsValue() + " fps · 共 " + n + " 格", "");
      if (stageImg && !(stageImg.complete && stageImg.naturalWidth > 0)) {
        showWait(0);
      }
      loadFrame(0).then(function (result) {
        // 若用户已抢先操作（token 变化），由对应流程负责提交
        if (token !== 0) return;
        if (result === "ok") commit(0);
        else showError(0);
      });
      pumpPreload();
    }

    // 供浏览器自测 / 调试读取的只读状态与操作句柄（不影响页面功能）
    var api = {
      select: selectFrame,
      play: play,
      pause: pause,
      toggle: toggle,
      retry: retryFailed,
      state: function () {
        return {
          index: idx,
          playing: playing,
          token: token,
          failedIndex: failedIdx,
          waitIndex: waitIdx,
          statuses: runtime.map(function (r) { return r.status; }),
          counter: counter ? counter.textContent : "",
          name: nameEl ? nameEl.textContent : "",
          stageSrc: stageImg ? stageImg.getAttribute("src") : "",
          stageComplete: stageImg ? stageImg.complete : false,
          stageNaturalWidth: stageImg ? stageImg.naturalWidth : 0,
          waitHidden: waitBox ? waitBox.hidden : true,
          errorHidden: errorBox ? errorBox.hidden : true,
          statusText: statusEl ? statusEl.textContent : ""
        };
      }
    };
    player.__shotPlayer = api;
    // 同时挂到 window，方便浏览器自测与控制台调试（页面功能不依赖该钩子）
    try { window.__shotPlayer = api; } catch (e) { /* 某些受限环境下 window 只读 */ }
    return api;
  }

  createShotPlayer();

  /* ---------------- 上传区：选择预览 + 拖拽 ---------------- */
  var pngInput = document.getElementById("png-input");
  if (pngInput) {
    var pickInfo = document.getElementById("upload-pickinfo");
    var uploadSubmit = document.getElementById("upload-submit");
    var uploadHint = document.getElementById("upload-hint");
    var dropzone = document.getElementById("dropzone");
    var uploadForm = document.getElementById("upload-form");

    function isPngFile(f) {
      return f.type === "image/png" || /\.png$/i.test(f.name || "");
    }

    function describe(files) {
      var all = Array.prototype.slice.call(files || []);
      var pngs = all.filter(isPngFile);
      if (!all.length) {
        if (pickInfo) pickInfo.textContent = "";
        if (uploadHint) uploadHint.textContent = "尚未选择文件";
        if (uploadSubmit) uploadSubmit.disabled = true;
        return;
      }
      if (pickInfo) {
        var names = pngs.length ? pngs.map(function (f) { return f.name; }).join("、") : "";
        pickInfo.textContent = "已选 " + pngs.length + " 个 PNG" +
          (all.length !== pngs.length ? "（另有 " + (all.length - pngs.length) + " 个非 PNG 将被服务端拒绝）" : "") +
          (names ? "：" + names : "");
      }
      if (uploadHint) uploadHint.textContent = pngs.length ? "准备上传 " + pngs.length + " 张" : "没有可上传的 PNG";
      if (uploadSubmit) uploadSubmit.disabled = pngs.length === 0;
    }

    pngInput.addEventListener("change", function () { describe(pngInput.files); });

    if (dropzone) {
      ["dragenter", "dragover"].forEach(function (ev) {
        dropzone.addEventListener(ev, function (e) {
          e.preventDefault(); e.stopPropagation();
          dropzone.classList.add("drag");
        });
      });
      ["dragleave", "dragend"].forEach(function (ev) {
        dropzone.addEventListener(ev, function (e) {
          e.preventDefault(); e.stopPropagation();
          dropzone.classList.remove("drag");
        });
      });
      dropzone.addEventListener("drop", function (e) {
        e.preventDefault(); e.stopPropagation();
        dropzone.classList.remove("drag");
        var dt = e.dataTransfer;
        if (dt && dt.files && dt.files.length) {
          try {
            var transfer = new DataTransfer();
            Array.prototype.forEach.call(dt.files, function (f) { transfer.items.add(f); });
            pngInput.files = transfer.files;
          } catch (err) {
            pngInput.files = dt.files;
          }
          describe(pngInput.files);
        }
      });
    }

    if (uploadForm) {
      uploadForm.addEventListener("submit", function (e) {
        if (uploadSubmit && uploadSubmit.disabled) e.preventDefault();
      });
    }
  }

  /* ---------------- 勾选开单：计数 / 全选 / 卡片高亮 ---------------- */
  var checkboxes = Array.prototype.slice.call(document.querySelectorAll(".frame-checkbox"));
  var selectAll = document.getElementById("select-all");
  var countEl = document.getElementById("selected-count");
  var createBtn = document.getElementById("create-order-btn");

  function refreshSelection() {
    var n = checkboxes.filter(function (c) { return c.checked; }).length;
    if (countEl) countEl.textContent = String(n);
    if (createBtn) createBtn.disabled = n === 0;
    checkboxes.forEach(function (c) {
      var card = c.closest(".frame-card");
      if (card) card.classList.toggle("selected", c.checked);
    });
    if (selectAll && checkboxes.length) {
      selectAll.checked = n === checkboxes.length;
      selectAll.indeterminate = n > 0 && n < checkboxes.length;
    }
  }
  checkboxes.forEach(function (c) { c.addEventListener("change", refreshSelection); });
  if (selectAll) {
    selectAll.addEventListener("change", function () {
      checkboxes.forEach(function (c) { c.checked = selectAll.checked; });
      refreshSelection();
    });
  }
  refreshSelection();

  /* ---------------- 画格卡片拖拽调序（失败回退到按钮） ---------------- */
  var strip = document.getElementById("filmstrip");
  if (strip) {
    var dragId = null;

    strip.addEventListener("dragstart", function (e) {
      var card = e.target.closest ? e.target.closest(".frame-card") : null;
      if (!card) return;
      dragId = card.dataset.fid;
      card.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      try { e.dataTransfer.setData("text/plain", dragId || ""); } catch (err) {}
    });

    strip.addEventListener("dragend", function () {
      strip.querySelectorAll(".frame-card.dragging").forEach(function (c) { c.classList.remove("dragging"); });
      dragId = null;
    });

    function cardAfterPointer(x, y) {
      var cards = Array.prototype.slice.call(strip.querySelectorAll(".frame-card:not(.dragging)"));
      var closest = null;
      var best = Infinity;
      cards.forEach(function (card) {
        var box = card.getBoundingClientRect();
        var cx = box.left + box.width / 2;
        var cy = box.top + box.height / 2;
        var dist = Math.hypot(x - cx, y - cy);
        if (dist < best) { best = dist; closest = card; }
      });
      return closest;
    }

    strip.addEventListener("dragover", function (e) {
      if (!strip.querySelector(".frame-card.dragging")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      var after = cardAfterPointer(e.clientX, e.clientY);
      var dragging = strip.querySelector(".frame-card.dragging");
      if (!dragging) return;
      if (after === null) { strip.appendChild(dragging); }
      else if (after !== dragging.nextElementSibling) { strip.insertBefore(dragging, after); }
    });

    strip.addEventListener("drop", function (e) {
      e.preventDefault();
      var ids = Array.prototype.map.call(strip.querySelectorAll(".frame-card"), function (c) {
        return c.dataset.fid;
      });
      fetch("/api/frames/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ids })
      }).then(function (resp) {
        if (resp.ok) { window.location.reload(); }
        else { return resp.json().then(function (j) { throw new Error(j.error || "调序失败"); }); }
      }).catch(function (err) {
        alert("调序未能保存：" + err.message + "\n将刷新页面恢复服务端顺序，也可以用 ← → 按钮调序。");
        window.location.reload();
      });
    });
  }
})();
