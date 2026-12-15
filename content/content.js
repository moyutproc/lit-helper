// content/content.js —— 全能小王（页面侧）
// 只做：识别 DOI/文章信息、显示浮层、请求后台聚合、触发下载。
// 不抓取、不代理任何盗版/镜像站点。
(function () {
  "use strict";
  if (window.__LIT_HELPER_LOADED__) return;
  window.__LIT_HELPER_LOADED__ = true;

  const Z = 2147483646;
  const state = { config: null, article: null, result: null, panelOpen: false, busy: false };
  // 自动探测状态：idle(未查) / probing(查过中) / ready(有可下载) / none(没找到)
  const auto = { status: "idle", doi: "", res: null };

  // ---------- 识别当前页面文章 ----------
  function metaContent(names) {
    for (const n of names) {
      const el = document.querySelector(`meta[name="${n}"], meta[property="${n}"]`);
      const v = el && el.getAttribute("content");
      if (v && v.trim()) return v.trim();
    }
    return "";
  }

  function cleanDoi(s) {
    let d = String(s || "");
    d = d.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").replace(/^doi:\s*/i, "");
    const m = d.match(/10\.\d{4,9}\/[^\s"'<>]+/);
    if (!m) return "";
    let value = m[0].replace(/[.,;\]]+$/, "");
    const opening = value.match(/\(/g)?.length || 0;
    let closing = value.match(/\)/g)?.length || 0;
    while (closing > opening && value.endsWith(")")) {
      value = value.slice(0, -1);
      closing--;
    }
    return value;
  }

  function doiFromUrl() {
    const u = location.href;
    const m = u.match(/10\.\d{4,9}\/[^/?#&]+/);
    if (m) return cleanDoi(m[0]);
    const q = new URLSearchParams(location.search).get("doi");
    return q ? cleanDoi(q) : "";
  }

  function doiFromText() {
    // 只在"看起来像文章页"时做全文兜底扫描，避免在随便的网页上误报
    if (!/doi|article|journal|paper|文献|论文/i.test(document.title + location.href)) return "";
    const text = (document.body && document.body.innerText || "").slice(0, 20000);
    const m = text.match(/10\.\d{4,9}\/[^\s"'<>，。；、]+/);
    return m ? cleanDoi(m[0]) : "";
  }

  function detectArticle() {
    const metaDoi = cleanDoi(metaContent(["citation_doi", "dc.identifier", "DC.identifier", "prism.doi", "dc.Identifier"]));
    const urlDoi = doiFromUrl();
    // 正文扫描只作兜底：标记来源，自动探测时不会仅凭正文里的 DOI 就发请求
    const textDoi = metaDoi || urlDoi ? "" : doiFromText();
    const doi = metaDoi || urlDoi || textDoi;
    const pdf = metaContent(["citation_pdf_url", "eprints.document_url"]);
    const title = metaContent(["citation_title", "og:title", "twitter:title", "dc.title"]) || document.title || "";
    const authors = [...document.querySelectorAll('meta[name="citation_author"], meta[name="dc.creator"]')]
      .map((el) => el.getAttribute("content") || "")
      .filter(Boolean);
    const year = (metaContent(["citation_publication_date", "citation_date", "citation_year", "dc.date"]) || "").match(/\d{4}/)?.[0] || "";
    const journal = metaContent(["citation_journal_title", "prism.publicationName", "dc.source"]) || "";
    return { doi, doiSource: metaDoi ? "meta" : urlDoi ? "url" : textDoi ? "text" : "", pdf, title: title.trim(), authors, year, journal, url: location.href };
  }

  function looksLikeArticle(a) {
    return !!(a && (a.doi || (a.title && /doi|article|journal|paper|期刊|论文/i.test(document.title + location.href))));
  }

  // ---------- UI ----------
  const host = document.createElement("div");
  host.id = "lit-helper-host";
  host.style.cssText = `all:initial;position:fixed;inset:0;z-index:${Z};pointer-events:none;`;
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>
      :host{all:initial}
      *{box-sizing:border-box;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
      .bubble{position:fixed;right:18px;bottom:120px;width:46px;height:46px;border-radius:50%;
        background:#0f766e;color:#fff;font-size:13px;font-weight:600;display:none;align-items:center;justify-content:center;
        cursor:pointer;box-shadow:0 8px 22px rgba(15,118,110,.35);pointer-events:auto;z-index:2;user-select:none}
      .bubble.show{display:flex}
      .bubble.probing{animation:litpulse 1.2s ease-out infinite}
      .bubble.none{background:#94a3b8;box-shadow:0 8px 22px rgba(100,116,139,.35)}
      @keyframes litpulse{0%{box-shadow:0 0 0 0 rgba(15,118,110,.45)}70%{box-shadow:0 0 0 10px rgba(15,118,110,0)}100%{box-shadow:0 0 0 0 rgba(15,118,110,0)}}
      .badge{display:none;position:absolute;top:-5px;right:-5px;min-width:18px;height:18px;border-radius:9px;
        background:#22c55e;color:#fff;font-size:11px;line-height:18px;text-align:center;padding:0 4px;font-weight:700}
      .bubble.ready .badge{display:block}
      .panel{position:fixed;right:16px;top:64px;width:400px;max-height:calc(100vh - 110px);display:none;flex-direction:column;
        background:#fff;border-radius:12px;box-shadow:0 14px 44px rgba(0,0,0,.18);border:1px solid #e6e9ef;overflow:hidden;pointer-events:auto;z-index:3}
      .panel.show{display:flex}
      .ph{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border-bottom:1px solid #eef0f4;background:#f8fafc}
      .pt{font-size:14px;font-weight:600;color:#0f172a}
      .ph button{border:0;background:transparent;cursor:pointer;font-size:16px;color:#94a3b8;line-height:1}
      .pb{padding:12px 14px;overflow:auto;font-size:13px;color:#334155;line-height:1.6;word-break:break-word}
      .tag{display:inline-block;font-size:11px;color:#475569;background:#eef2f7;border-radius:4px;padding:1px 6px;margin-right:6px}
      .tag.ok{background:#e7f7ef;color:#15803d}
      .tag.warn{background:#fff4e5;color:#b45309}
      .title{font-weight:600;color:#0f172a;font-size:13px;margin-bottom:4px}
      .doi{font-family:ui-monospace,Consolas,monospace;color:#0f766e;font-size:12px}
      .btns{display:flex;gap:8px;margin:10px 0 4px}
      .btns button{flex:1;border:1px solid #d9dde5;background:#fff;color:#0f172a;font-size:13px;padding:8px 0;border-radius:8px;cursor:pointer}
      .btns button.primary{background:#0f766e;border-color:#0f766e;color:#fff}
      .btns button:disabled{opacity:.55;cursor:not-allowed}
      .src{border-top:1px dashed #e6e9ef;padding:9px 0}
      .src:first-of-type{border-top:0}
      .src .line1{display:flex;align-items:center;justify-content:space-between;gap:8px}
      .src .prov{font-weight:600;color:#0f172a}
      .src .mini{font-size:11px;color:#64748b}
      .src .actions{display:flex;gap:6px;margin-top:6px}
      .src .actions button{border:1px solid #d9dde5;background:#fff;border-radius:6px;font-size:12px;padding:4px 10px;cursor:pointer}
      .src .actions button.dl{background:#0f766e;border-color:#0f766e;color:#fff}
      .fallback{margin-top:10px;padding:10px 12px;background:#f8fafc;border:1px solid #e6e9ef;border-radius:8px;font-size:12px;color:#475569}
      .fallback b{color:#0f172a}
      .fallback .row{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}
      .fallback button{border:1px solid #cbd5e1;background:#fff;border-radius:6px;font-size:12px;padding:5px 10px;cursor:pointer}
      .status{font-size:12px;color:#64748b}
      .err{color:#dc2626;font-size:12px}
      .mono{font-family:ui-monospace,Consolas,monospace;font-size:11px;color:#475569;background:#f1f5f9;border-radius:6px;padding:8px;white-space:pre-wrap;margin-top:8px}
      .toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);background:rgba(15,23,42,.9);color:#fff;
        font-size:13px;padding:8px 16px;border-radius:8px;display:none;z-index:4;pointer-events:none}
      .toast.show{display:block}
      .tsearch{display:flex;gap:6px;margin:8px 0}
      .tsearch input{flex:1;min-width:0;padding:7px 9px;border:1px solid #d9dde5;border-radius:8px;font-size:12px}
      .tsearch button{border:0;background:#0f766e;color:#fff;border-radius:8px;padding:0 12px;font-size:12px;cursor:pointer}
      .cand{border-top:1px dashed #e6e9ef;padding:9px 0}
      .cand:first-of-type{border-top:0}
      .cand-t{font-weight:600;color:#0f172a;font-size:12px;line-height:1.45}
      .cand .mini{font-size:11px;color:#64748b;margin-top:2px}
      .cand-b{display:flex;align-items:center;justify-content:space-between;margin-top:5px}
      .cand-b button{border:1px solid #0f766e;background:#0f766e;color:#fff;border-radius:6px;font-size:12px;padding:4px 10px;cursor:pointer}
      .tag.score{background:#e0f2fe;color:#0369a1}
    </style>
    <div class="bubble" title="全能小王：查找当前文章 PDF">文<span class="badge"></span></div>
    <div class="panel">
      <div class="ph"><span class="pt">全能小王 <span class="mini extension-version"></span></span><button class="close">✕</button></div>
      <div class="pb"><div class="status">正在识别页面…</div></div>
    </div>
    <div class="toast"></div>`;
  (document.documentElement || document.body).appendChild(host);

  const $ = (s) => root.querySelector(s);
  $(".extension-version").textContent = `v${chrome.runtime.getManifest().version}`;
  const bubble = $(".bubble");
  const badge = $(".badge");
  const panel = $(".panel");
  const body = $(".pb");
  const toastEl = $(".toast");

  // ---------- 悬浮按钮状态（自动探测的可视化） ----------
  function updateBubble() {
    const a = detectArticle();
    const articleLike = looksLikeArticle(a);
    bubble.classList.toggle("show", articleLike || !!a.doi);
    bubble.classList.remove("ready", "none", "probing");
    const n = auto.res && auto.res.downloadable ? auto.res.downloadable.length : 0;
    if (auto.status === "probing") {
      bubble.classList.add("probing");
      bubble.firstChild.nodeValue = "…";
      bubble.title = "正在后台查询开放获取来源…";
      badge.textContent = "";
    } else if (auto.status === "ready") {
      bubble.classList.add("ready");
      bubble.firstChild.nodeValue = "PDF";
      bubble.title = `找到 ${n} 个免费来源，点击查看`;
      badge.textContent = String(n);
    } else if (auto.status === "none") {
      bubble.classList.add("none");
      bubble.firstChild.nodeValue = "文";
      bubble.title = "没找到免费全文，点击查看其他办法";
      badge.textContent = "";
    } else {
      bubble.firstChild.nodeValue = "文";
      bubble.title = a.doi ? "全能小王：查找当前文章 PDF" : "全能小王：按标题查找全文";
      badge.textContent = "";
    }
  }

  // 进页面后台查一次：不展开面板、不弹 toast，失败静默
  async function autoProbe(force = false) {
    const a = detectArticle();
    if (!a.doi) { auto.status = "idle"; auto.doi = ""; auto.res = null; updateBubble(); return null; }
    // 只在 DOI 来自 meta / URL 时自动查；正文里扫到的 DOI 误报率高，留给用户手动触发
    if (!force && a.doiSource === "text") { auto.status = "idle"; updateBubble(); return null; }
    if (!force && auto.doi === a.doi && auto.status !== "idle") return auto.res;
    if (state.config && state.config.autoProbe === false) { auto.status = "idle"; auto.doi = a.doi; updateBubble(); return null; }

    auto.doi = a.doi;
    auto.status = "probing";
    auto.res = null;
    updateBubble();

    let res = null;
    try { res = await send({ type: "lookup", doi: a.doi }); } catch { res = null; }
    if (auto.doi !== a.doi) return null; // 查询期间页面切走了
    auto.res = res && res.ok ? res : null;
    auto.status = auto.res && (auto.res.downloadable || []).length ? "ready" : "none";
    updateBubble();
    if (state.panelOpen) renderFromAuto();
    return auto.res;
  }

  function renderFromAuto() {
    if (auto.res && auto.res.doi === (state.article && state.article.doi)) renderResult(auto.res);
  }

  const send = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, (r) => res(r || {})));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }
  function toast(text) {
    toastEl.textContent = text;
    toastEl.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => toastEl.classList.remove("show"), 1800);
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch {
      const ta = document.createElement("textarea");
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    }
  }

  function emailTemplate(meta) {
    const sig = (state.config && state.config.requestSignature) || "";
    const title = meta.title || "";
    const doi = meta.doi || "";
    return `主题：Request for full-text copy: ${title.slice(0, 80)}

Dear author,
I am a researcher interested in your work "${title}"${doi ? ` (DOI: ${doi})` : ""}.
I cannot access the full text through my institution and would like to read it for my personal research.
Would you be willing to share a PDF copy? Thank you very much.

Best regards,
${sig || "[你的名字 / 单位]"}`;
  }

  // 没识别到 DOI 时的兜底：直接按标题查（中英文都支持）
  function renderTitleSearch(note) {
    const guess = (state.article && state.article.title) || document.title || "";
    body.innerHTML = `
      <div class="status">${escapeHtml(note || "没识别到 DOI，可以直接按标题查：")}</div>
      <div class="tsearch">
        <input class="tq" type="text" value="${escapeHtml(guess.slice(0, 180))}" placeholder="粘贴论文标题" />
        <button class="tgo">搜索</button>
      </div>
      <div class="tcands"></div>
      <div class="fallback">
        <b>也可以：</b>① 在出版社/PubMed/DOI 页面再试；② 用工具栏弹窗粘贴 DOI 或标题批量查询；
        ③ 复制 DOI 后到 <a href="https://www.ablesci.com" target="_blank" rel="noreferrer">科研通</a> 求助。
      </div>`;
    $(".tgo").addEventListener("click", doTitleSearch);
    $(".tq").addEventListener("keydown", (e) => { if (e.key === "Enter") doTitleSearch(); });
    $(".tq").focus();
  }

  async function doTitleSearch() {
    const input = $(".tq");
    const q = (input && input.value || "").trim();
    const box = $(".tcands");
    if (!q || !box) return;
    box.innerHTML = `<div class="status">正在按标题匹配…</div>`;
    const r = await send({ type: "title-candidates", query: q, limit: 5 });
    if (!r.ok) { box.innerHTML = `<div class="err">${escapeHtml(r.error || "查询失败")}</div>`; return; }
    const cands = r.candidates || [];
    if (!cands.length) { box.innerHTML = `<div class="status">没搜到相关论文，换个写法或粘贴 DOI。</div>`; return; }
    box.innerHTML =
      cands.map((c, i) => `
        <div class="cand">
          <div class="cand-t">${escapeHtml(c.title || "(无标题)")}</div>
          <div class="mini">${escapeHtml([c.year, c.journal, (c.authors || [])[0]].filter(Boolean).join(" · "))}</div>
          <div class="cand-b">
            <span class="tag score">匹配 ${Math.round((c.score || 0) * 100)}%</span>
            <button data-pick="${i}">用这篇</button>
          </div>
        </div>`).join("") +
      (r.ambiguous ? `<div class="status" style="margin-top:6px">有多个同分候选，建议核对标题/年份再选。</div>` : "");
    box.querySelectorAll("[data-pick]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const c = cands[Number(btn.getAttribute("data-pick"))];
        if (!c) return;
        await runLookup(c.doi);
      })
    );
  }

  function renderArticle() {
    const a = state.article;
    body.innerHTML = `
      <div class="title">${escapeHtml(a.title || "(未识别到标题)")}</div>
      <div>${a.doi ? `<span class="doi">${escapeHtml(a.doi)}</span>` : `<span class="err">未识别到 DOI（可手动到弹窗查询）</span>`}</div>
      <div style="margin-top:6px">
        ${a.year ? `<span class="tag">${escapeHtml(a.year)}</span>` : ""}
        ${a.journal ? `<span class="tag">${escapeHtml(a.journal.slice(0, 30))}</span>` : ""}
        ${a.authors && a.authors.length ? `<span class="tag">${escapeHtml(a.authors[0] + (a.authors.length > 1 ? " 等" : ""))}</span>` : ""}
      </div>
      <div class="btns">
        <button class="find primary" ${a.doi ? "" : "disabled"}>查找合法全文</button>
        <button class="copy-doi" ${a.doi ? "" : "disabled"}>复制 DOI</button>
      </div>
      <div class="status hint">聚合 Unpaywall / OpenAlex / Crossref / Semantic Scholar / Europe PMC，只显示合法的开放获取来源。</div>`;
    $(".find")?.addEventListener("click", () => runLookup(a.doi));
    $(".copy-doi")?.addEventListener("click", async () => {
      await copyText(a.doi);
      toast("DOI 已复制");
    });
  }

  function downloadFeedback(r) {
    if (r && r.ok) return toast("开始下载：" + (r.filename || ""));
    if (r && r.blocked) return toast(r.opened ? "站点拦截了直接下载，已在浏览器打开，请手动保存" : r.error || "下载失败");
    return toast("下载失败：" + ((r && r.error) || "未知错误"));
  }

  function renderResult(res) {
    const meta = res.meta || {};
    const sources = res.sources || [];
    const downloadable = res.downloadable || [];
    const parts = [];
    parts.push(`<div class="title">${escapeHtml(meta.title || state.article.title || "")}</div>`);
    parts.push(`<div><span class="doi">${escapeHtml(res.doi)}</span></div>`);
    parts.push(`<div style="margin-top:6px">
      ${meta.year ? `<span class="tag">${escapeHtml(meta.year)}</span>` : ""}
      ${meta.journal ? `<span class="tag">${escapeHtml(String(meta.journal).slice(0, 30))}</span>` : ""}
      ${meta.citations ? `<span class="tag">引用 ${meta.citations}</span>` : ""}
      ${downloadable.length ? `<span class="tag ok">${downloadable.length} 个 PDF 来源</span>` : ""}
    </div>`);

    parts.push(`<div class="btns"><button class="best primary">查找并下载 PDF</button></div>
      <div class="status download-status" role="status"></div>`);
    for (const s of sources) {
      const canDownload = !!s.pdfUrl;
      parts.push(`
        <div class="src">
          <div class="line1"><span class="prov">${escapeHtml(s.label || s.provider)}</span>
            <span class="mini">${escapeHtml([s.version, s.hostType, s.license].filter(Boolean).join(" · "))}</span></div>
          <div class="actions">
            ${canDownload ? `<button class="dl" data-pdf="${escapeHtml(s.pdfUrl)}">下载 PDF</button>` : ""}
            ${canDownload ? `<button data-open-pdf="${escapeHtml(s.pdfUrl)}">打开</button>` : ""}
            ${s.url ? `<button data-open="${escapeHtml(s.url)}">打开来源页</button>` : ""}
          </div>
        </div>`);
    }
    if (!res.sources || !res.sources.length) {
      parts.push(`
        <div class="fallback">
          <b>没有查到合法的开放获取版本</b>。可以试试：
          <div class="row">
            <button class="copy-mail">复制给作者的索取邮件</button>
            <button class="copy-doi2">复制 DOI</button>
            <button class="open-ablesci">去科研通求助</button>
          </div>
        </div>`);
    }
    parts.push(`<div class="status" style="margin-top:8px">查询源：Unpaywall / OpenAlex / Crossref / S2 / EuropePMC${res.errors && res.errors.length ? ` · 部分源失败：${escapeHtml(res.errors.join("；").slice(0, 120))}` : ""}${state.config && !state.config.email ? ` · <span class="err">未填邮箱：Unpaywall 未启用（设置里填一下）</span>` : ""}</div>`);

    body.innerHTML = parts.join("");
    $(".best").addEventListener("click", async ({ currentTarget }) => {
      currentTarget.disabled = true;
      const status = $(".download-status");
      status.textContent = "正在查找并校验 PDF…";
      const article = state.article?.doi?.toLowerCase() === res.doi?.toLowerCase() ? state.article : null;
      try {
        const r = await send({
          type: "download-best", doi: res.doi, tryPage: true,
          preferredUrl: article?.pdf, landingUrl: article?.url, meta,
        });
        status.textContent = r?.ok ? "已开始下载 PDF。" : r?.error || "下载失败，请重试。";
      } catch {
        status.textContent = "扩展未响应，请重新加载扩展并刷新网页。";
      } finally {
        currentTarget.disabled = false;
      }
    });
    body.querySelectorAll("[data-pdf]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const url = btn.getAttribute("data-pdf");
        downloadFeedback(await send({ type: "download", url, meta, doi: res.doi }));
      });
    });
    body.querySelectorAll("[data-open-pdf]").forEach((btn) => {
      btn.addEventListener("click", () => window.open(btn.getAttribute("data-open-pdf"), "_blank", "noopener"));
    });
    body.querySelectorAll("[data-open]").forEach((btn) => {
      btn.addEventListener("click", () => window.open(btn.getAttribute("data-open"), "_blank", "noopener"));
    });
    $(".copy-mail")?.addEventListener("click", async () => {
      await copyText(emailTemplate({ ...meta, doi: res.doi }));
      toast("索取邮件已复制，发给通讯作者即可");
    });
    $(".copy-doi2")?.addEventListener("click", async () => { await copyText(res.doi); toast("DOI 已复制"); });
    $(".open-ablesci")?.addEventListener("click", () => window.open("https://www.ablesci.com", "_blank", "noopener"));
  }

  async function runLookup(doi) {
    if (state.busy) return;
    state.busy = true;
    const findBtn = $(".find");
    if (findBtn) { findBtn.disabled = true; findBtn.textContent = "查询中…"; }
    body.innerHTML = `<div class="status">正在查询合法开放获取来源…</div>`;
    try {
      const res = await send({ type: "lookup", doi });
      state.result = res;
      if (!res.ok) {
        body.innerHTML = `<div class="err">查询失败：${escapeHtml(res.error || "未知错误")}</div>`;
      } else {
        // 手动查询的结果同步给悬浮按钮，避免重复请求
        auto.doi = res.doi;
        auto.res = res;
        auto.status = (res.downloadable || []).length ? "ready" : "none";
        updateBubble();
        renderResult(res);
      }
    } catch (e) {
      body.innerHTML = `<div class="err">查询出错：${escapeHtml(e.message)}</div>`;
    } finally {
      state.busy = false;
    }
  }

  // ---------- 开关面板 ----------
  async function openPanel() {
    panel.classList.add("show");
    state.panelOpen = true;
    state.article = detectArticle();
    if (!state.config) state.config = (await send({ type: "get-config" })).config || {};
    // 自动探测已经有结果：直接展示，不再重复请求
    if (auto.res && auto.res.doi && auto.res.doi === state.article.doi) {
      updateBubble();
      return renderResult(auto.res);
    }
    if (!looksLikeArticle(state.article)) return renderTitleSearch("这个页面不太像文献页，可以按标题查：");
    if (!state.article.doi) return renderTitleSearch();
    if (auto.status === "probing") {
      body.innerHTML = `<div class="status">正在后台查询开放获取来源…</div>`;
      return;
    }
    renderArticle();
  }
  function closePanel() {
    panel.classList.remove("show");
    state.panelOpen = false;
  }
  bubble.addEventListener("click", () => openPanel());
  $(".close").addEventListener("click", closePanel);

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "open-panel") openPanel();
    else if (msg.type === "config-changed") state.config = { ...(state.config || {}), ...(msg.config || {}) };
    else if (msg.type === "download-failed") {
      // 下载是异步的：失败（含"没有权限"）在这里回传给用户
      toast(msg.opened ? `${msg.message}；已在浏览器打开` : msg.message);
    }
    sendResponse?.({ ok: true });
    return false;
  });

  // ---------- 初始化 + SPA 路由监听 ----------
  async function init() {
    state.config = (await send({ type: "get-config" })).config || {};
    state.article = detectArticle();
    updateBubble();
    if (state.article.doi) autoProbe();
    console.log("[全能小王] 已就绪", state.article.doi ? "DOI: " + state.article.doi : "未识别到 DOI");
  }

  let routeTimer = null;
  let lastHref = location.href;
  // 出版社站点多是 SPA：URL 变了就重新识别（800ms 防抖，避免路由跳转中途抓空）
  setInterval(() => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    clearTimeout(routeTimer);
    routeTimer = setTimeout(() => {
      const a = detectArticle();
      if (a.doi && a.doi === auto.doi && auto.status !== "idle") { updateBubble(); return; }
      state.article = a;
      if (looksLikeArticle(a)) {
        updateBubble();
        if (a.doi) autoProbe();
      } else {
        bubble.classList.remove("show");
        closePanel();
      }
    }, 800);
  }, 1200);

  setTimeout(init, 600);
  // 有些页面 meta 注入很晚，再兜底一次（autoProbe 内部按 DOI 去重，不会重复请求）
  setTimeout(() => {
    const a = detectArticle();
    if (a.doi && auto.status === "idle") { state.article = a; autoProbe(); }
  }, 2500);

  self.__litContentTest = { detectArticle, looksLikeArticle, autoProbe, getAuto: () => ({ ...auto }) };
})();
