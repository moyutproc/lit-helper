const $ = (id) => document.getElementById(id);
$("extensionVersion").textContent = `v${chrome.runtime.getManifest().version}`;
const send = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, (r) => res(r || {})));
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
let lastBatch = [];
let config = null;

const PROVIDER_LABELS = {
  unpaywall: "Unpaywall",
  openalex: "OpenAlex",
  crossref: "Crossref",
  semanticScholar: "Semantic Scholar",
  europePmc: "Europe PMC",
  doaj: "DOAJ（中文开放期刊）",
};

function msg(text, cls) {
  $("msg").textContent = text;
  $("msg").className = "hint" + (cls === "err" ? " err" : "");
  if (text) setTimeout(() => { if ($("msg").textContent === text) $("msg").textContent = ""; }, 2600);
}

function renderProviders(providers) {
  $("checks").innerHTML = Object.keys(PROVIDER_LABELS)
    .map((k) => `<label><input type="checkbox" data-prov="${k}" ${providers[k] !== false ? "checked" : ""}/> ${PROVIDER_LABELS[k]}</label>`)
    .join("");
  $("checks").querySelectorAll("input[data-prov]").forEach((cb) =>
    cb.addEventListener("change", async () => {
      const providers = {};
      $("checks").querySelectorAll("input[data-prov]").forEach((x) => (providers[x.getAttribute("data-prov")] = x.checked));
      config = { ...(config || {}), providers };
      await send({ type: "set-config", config: { providers } });
    })
  );
}

async function loadConfig() {
  const r = await send({ type: "get-config" });
  config = (r && r.config) || {};
  $("email").value = config.email || "";
  $("signature").value = config.requestSignature || "";
  $("filenameTemplate").value = config.filenameTemplate || "{author}_{year}_{title}";
  $("autoProbe").checked = config.autoProbe !== false;
  renderProviders(config.providers || {});
}

function bestSource(item) {
  if (!item) return null;
  return (item.downloadable && item.downloadable[0]) || (item.sources && item.sources.find((s) => s.pdfUrl)) || null;
}

function downloadFeedback(r) {
  if (r && r.ok) return msg("开始下载：" + (r.filename || ""));
  if (r && r.blocked) return msg(r.opened ? "站点拦截了直接下载，已在浏览器打开，请手动保存" : r.error || "下载失败", "err");
  msg("下载失败：" + ((r && r.error) || "未知错误"), "err");
}

function renderBatch(items) {
  lastBatch = items || [];
  if (!items || !items.length) return ($("batchResults").innerHTML = `<div class="hint">没有结果</div>`);
  $("batchResults").innerHTML = items
    .map((it, i) => {
      if (!it || it.ok === false) {
        return `<div class="item"><div class="ttl">${esc(it && it.doi || it && it.input || "未知")}</div><div class="err">${esc(it && it.error || "查询失败")}</div></div>`;
      }
      const meta = it.meta || {};
      const best = bestSource(it);
      const n = (it.downloadable || []).length;
      const found = Boolean(meta.title || it.sources?.length);
      const status = n ? n + " 个 PDF 链接" : found ? "索引未返回 PDF 直链" : "索引未返回题录，可打开 DOI 核对";
      const sourceUrl = best?.url || `https://doi.org/${it.doi.split("/").map(encodeURIComponent).join("/")}`;
      return `<div class="item" data-i="${i}">
        <div class="ttl">${esc(meta.title || "(无标题)")}</div>
        <div class="meta"><span class="tag">${esc(meta.year || "")}</span>${esc(meta.journal || "").slice(0, 40)} · <span style="font-family:monospace">${esc(it.doi)}</span></div>
        <div class="meta"><span class="tag ${n ? "ok" : "warn"}">${status}</span></div>
        <div class="acts">
          ${best ? `<button class="dl" data-dl="${i}">下载 PDF</button>` : ""}
          <button data-open="${esc(sourceUrl)}">打开来源页</button>
          ${found && !best ? `<button data-copy="${i}">复制索取邮件</button>` : ""}
        </div>
      </div>`;
    })
    .join("");

  $("batchResults").querySelectorAll("[data-dl]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const it = lastBatch[Number(btn.getAttribute("data-dl"))];
      const best = bestSource(it);
      if (!best) return;
      downloadFeedback(await send({ type: "download-best", doi: it.doi }));
    })
  );
  $("batchResults").querySelectorAll("[data-open]").forEach((btn) =>
    btn.addEventListener("click", () => chrome.tabs.create({ url: btn.getAttribute("data-open") }))
  );
  $("batchResults").querySelectorAll("[data-copy]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const it = lastBatch[Number(btn.getAttribute("data-copy"))];
      const text = requestEmail(it);
      try { await navigator.clipboard.writeText(text); msg("索取邮件已复制"); } catch { msg("复制失败", "err"); }
    })
  );
}

function requestEmail(item) {
  const meta = (item && item.meta) || {};
  const sig = (config && config.requestSignature) || "[你的名字 / 单位]";
  return `主题：Request for full-text copy: ${String(meta.title || "").slice(0, 80)}

Dear author,
I am a researcher interested in your work "${meta.title || ""}"${item.doi ? ` (DOI: ${item.doi})` : ""}.
I cannot access the full text through my institution and would like to read it for my personal research.
Would you be willing to share a PDF copy? Thank you very much.

Best regards,
${sig}`;
}

// ---------- 按标题查找 ----------
let titleCurrent = null;

let titleCandidates = [];

function candidateListHtml(cands) {
  titleCandidates = cands || [];
  if (!cands || !cands.length) return "";
  return cands
    .map(
      (c, index) => `<div class="item">
        <div class="ttl">${esc(c.title || "(无标题)")}</div>
        <div class="meta"><span class="tag">匹配 ${Math.round((c.score || 0) * 100)}%</span>${esc(c.year || "")}${c.journal ? " · " + esc(String(c.journal).slice(0, 40)) : ""}</div>
        <div class="meta">${esc((c.authors || []).slice(0, 3).join(", "))}</div>
        <div class="acts"><button class="dl" data-cdoi="${esc(c.doi)}" data-candidate="${index}">用这篇</button></div>
      </div>`
    )
    .join("");
}

function renderTitleResult(res, { hideCandidates = false } = {}) {
  const box = $("titleResults");
  if (!res || res.ok === false) {
    if (res && res.needPick) {
      box.innerHTML = `<div class="hint">请选择要下载的论文</div>` + candidateListHtml(res.candidates);
      return;
    }
    box.innerHTML = `<div class="err">${esc((res && res.error) || "查询失败")}</div>`;
    return;
  }
  titleCurrent = res;
  const meta = res.meta || {};
  const m = res.matched || {};
  const best = bestSource(res);
  const sourceUrl = best?.url || m.url || (res.doi && "https://doi.org/" + res.doi.split("/").map(encodeURIComponent).join("/"));
  const others = !hideCandidates && res.candidates ? res.candidates.filter((c) => (c.doi || c.url) !== (res.doi || m.url)) : [];
  box.innerHTML = `
    <div class="item">
      ${m.title && Number.isFinite(m.score) ? `<div class="hint">匹配：${esc(String(m.title).slice(0, 70))} ${esc(m.year || "")} · 置信度 ${Math.round(m.score * 100)}%</div>` : ""}
      <div class="ttl">${esc(meta.title || m.title || "(无标题)")}</div>
      <div class="meta"><span class="tag">${esc(meta.year || "")}</span>${esc(String(meta.journal || "").slice(0, 40))}${res.doi ? ` · <span style="font-family:monospace">${esc(res.doi)}</span>` : ""}</div>
      <div id="titleDownloadStatus" class="hint" role="status"></div>
      <div class="acts">
        <button class="dl" data-tdl="1" hidden>重试下载</button>
        ${sourceUrl ? `<button data-top="${esc(sourceUrl)}">${m.pdfUrl === sourceUrl ? "在浏览器打开 PDF" : "打开来源页"}</button>` : ""}
        ${!best && res.doi ? `<button data-tcopy="1">复制索取邮件</button>` : ""}
      </div>
    </div>` + (others.length ? `<div class="hint" style="margin-top:6px">其他候选</div>` + candidateListHtml(others) : "");
}

async function downloadTitleResult(result) {
  const status = $("titleDownloadStatus");
  const retry = $("titleResults").querySelector("[data-tdl]");
  status.className = "hint";
  status.textContent = "已匹配，正在查找并校验 PDF…";
  retry.hidden = true;

  const feedback = (text, failed = false) => {
    status.textContent = text;
    status.className = failed ? "err" : "hint";
    retry.hidden = !failed;
  };
  try {
    const r = await send({
      type: "download-best", doi: result.doi, preferredUrl: result.matched?.pdfUrl,
      landingUrl: result.matched?.url, meta: result.meta, tryPage: true,
    });
    if (!r.ok) {
      feedback(r.opened ? `已打开${r.sourceLabel || "谷歌学术找到的 PDF"}。` : r.error || "下载失败，请重试。", !r.opened);
      if (r.scholarUrl && !status.parentElement.querySelector("[data-scholar]")) {
        const link = document.createElement("a");
        link.href = r.scholarUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "在谷歌学术找全文";
        link.dataset.scholar = "true";
        status.after(link);
      }
      return;
    }
    feedback("PDF 下载已开始。");
    const update = (state, error) => {
      if (state !== "complete" && state !== "interrupted") return;
      chrome.downloads.onChanged.removeListener(onChanged);
      if (state === "complete") feedback("PDF 已下载。");
      else feedback(`下载中断${error ? `（${error}）` : ""}。`, true);
    };
    const onChanged = (change) => {
      if (change.id === r.id) update(change.state?.current, change.error?.current);
    };
    chrome.downloads.onChanged.addListener(onChanged);
    const [download] = await chrome.downloads.search({ id: r.id }).catch(() => []);
    if (download) update(download.state, download.error);
  } catch {
    feedback("扩展未响应，请重试。", true);
  }
}

async function runTitleSearch() {
  if ($("runTitle").disabled) return;
  const q = $("titleQuery").value.trim();
  if (!q) return msg("请先输入标题、DOI 或 PDF 链接", "err");
  $("runTitle").disabled = true;
  $("titleResults").innerHTML = `<div class="hint">正在查找文献题录…</div>`;
  let timer;
  try {
    const r = await Promise.race([
      send({ type: "title-lookup", query: q, candidatesOnly: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("检索响应超时，请重试或打开文献搜索页。")), 22000);
      }),
    ]);
    clearTimeout(timer);
    if (r.ok && r.ambiguous) {
      renderTitleResult({ ok: false, needPick: true, candidates: r.candidates });
      return;
    }
    renderTitleResult(r);
    if (r.searchLinks?.length) {
      const links = document.createElement("div");
      links.className = "row";
      for (const { label, url } of r.searchLinks) {
        const link = document.createElement("a");
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = label;
        links.append(link);
      }
      if (r.noMatch && !r.partial) $("titleResults").firstElementChild.textContent = "当前索引未找到匹配，可到其他中文来源继续检索。";
      $("titleResults").append(links);
    }
    if (r.ok && (r.doi || r.matched?.url)) await downloadTitleResult(r);
  } catch (e) {
    $("titleResults").innerHTML = `<div class="err">${esc(e.message)}</div>`;
  } finally {
    clearTimeout(timer);
    $("runTitle").disabled = false;
  }
}

function renderHistory(history) {  if (!history || !history.length) return ($("history").textContent = "暂无记录");
  $("history").innerHTML = history
    .slice(0, 12)
    .map(
      (h) => `<div style="margin-bottom:4px">${h.hasPdf ? "✅" : "⚠️"} <span style="font-family:monospace;font-size:11px">${esc(h.doi)}</span>
        · ${esc((h.title || "").slice(0, 40))} <span class="muted">${esc(h.year || "")}</span></div>`
    )
    .join("");
}

// 下载失败（含"没有权限"）从后台回传
chrome.runtime.onMessage.addListener((m) => {
  if (m && m.type === "download-failed") msg(m.opened ? `${m.message}；已在浏览器打开` : m.message, "err");
});

$("runTitle").addEventListener("click", runTitleSearch);
$("titleQuery").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) runTitleSearch(); });

// 标题结果区：候选选择 / 下载 / 打开来源 / 复制邮件（事件委托，内容重绘后仍有效）
$("titleResults").addEventListener("click", async (e) => {
  const pick = e.target.closest("[data-candidate]");
  if (pick) {
    const candidate = titleCandidates[Number(pick.dataset.candidate)];
    if (!candidate) return;
    $("titleResults").innerHTML = `<div class="hint">查询中…</div>`;
    const r = candidate.url ? { ok: true, doi: candidate.doi, meta: candidate }
      : await send({ type: "lookup", doi: candidate.doi });
    if (r.ok) r.matched = candidate;
    renderTitleResult(r, { hideCandidates: true });
    if (r.ok) await downloadTitleResult(r);
    return;
  }
  const dl = e.target.closest("[data-tdl]");
  if (dl) {
    if (!titleCurrent?.doi && !titleCurrent?.matched?.url) return;
    await downloadTitleResult(titleCurrent);
    return;
  }
  const open = e.target.closest("[data-top]");
  if (open) { chrome.tabs.create({ url: open.getAttribute("data-top") }); return; }
  const copy = e.target.closest("[data-tcopy]");
  if (copy && titleCurrent) {
    try { await navigator.clipboard.writeText(requestEmail(titleCurrent)); msg("索取邮件已复制"); } catch { msg("复制失败", "err"); }
  }
});

$("runBatch").addEventListener("click", async () => {
  const raw = $("batch").value.trim();
  if (!raw) return msg("请先粘贴 DOI", "err");
  $("runBatch").disabled = true;
  $("batchResults").innerHTML = `<div class="hint">查询中…（多条会依次查询，请稍候）</div>`;
  try {
    const r = await send({ type: "batch-lookup", list: raw });
    if (!r.ok) {
      $("batchResults").innerHTML = `<div class="err">${esc(r.error || "查询失败")}</div>`;
    } else {
      renderBatch(r.items || []);
    }
  } finally {
    $("runBatch").disabled = false;
  }
});

$("downloadAll").addEventListener("click", async () => {
  const items = lastBatch.filter((it) => it.ok !== false && bestSource(it));
  if (!items.length) return msg("没有可下载的条目", "err");
  for (const it of items) {
    const best = bestSource(it);
    await send({ type: "download-best", doi: it.doi });
    await new Promise((r) => setTimeout(r, 400));
  }
  msg(`已开始下载 ${items.length} 篇`);
});

$("exportRis").addEventListener("click", async () => {
  const items = lastBatch.filter((it) => it.ok !== false);
  if (!items.length) return msg("没有可导出的条目", "err");
  const r = await send({ type: "download-ris", items });
  msg(r.ok ? "RIS 已导出" : "导出失败：" + (r.error || ""), r.ok ? "" : "err");
});

$("openPanel").addEventListener("click", async () => {
  const r = await send({ type: "open-panel" });
  if (!r.ok) msg(r.error || "打开失败", "err"); else window.close();
});

$("selfTest").addEventListener("click", async () => {
  const btn = $("selfTest");
  btn.disabled = true;
  msg("正在试下载一个 1KB 测试文件…");
  try {
    const r = await send({ type: "self-test" });
    const res = (r && r.result) || { ok: false, message: "没有返回结果" };
    msg((res.ok ? "✅ " : "❌ ") + res.message, res.ok ? "" : "err");
  } finally {
    btn.disabled = false;
  }
});

$("save").addEventListener("click", async () => {
  const providers = {};
  $("checks").querySelectorAll("input[data-prov]").forEach((x) => (providers[x.getAttribute("data-prov")] = x.checked));
  const configPatch = {
    email: $("email").value.trim(),
    requestSignature: $("signature").value.trim(),
    filenameTemplate: $("filenameTemplate").value.trim() || "{author}_{year}_{title}",
    autoProbe: $("autoProbe").checked,
    providers,
  };
  const r = await send({ type: "set-config", config: configPatch });
  config = r.config || config;
  msg("已保存 ✓");
});

$("clearHistory").addEventListener("click", async () => {
  await chrome.storage.local.set({ history: [] });
  renderHistory([]);
  msg("已清空历史");
});

$("openSearch").addEventListener("click", (event) => {
  const query = $("titleQuery").value.trim();
  event.currentTarget.href = query ? `search.html?q=${encodeURIComponent(query)}` : "search.html";
});

(async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (!$("titleQuery").value && /^https?:\/\/[^/?#]+\/[^?#]*\.pdf(?:[?#]|$)/i.test(tab?.url || "")) {
    $("titleQuery").value = tab.url;
  }
  await loadConfig();
  const r = await send({ type: "get-history" });
  renderHistory(r.history || []);
  // 预填最近一次 DOI，方便复用
  const h = (r.history || [])[0];
  if (h && !$("batch").value) $("batch").value = h.doi;
})();
