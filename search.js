const byId = (id) => document.getElementById(id);
const form = byId("search-form");
const input = byId("query");
const oaFilter = byId("only-oa");
const results = byId("results");
const chineseSources = byId("chinese-sources");
const status = byId("status");
const pagination = byId("pagination");
const previous = byId("previous");
const next = byId("next");
let requestId = 0;
let currentPage = 1;
let currentQuery = "";
const downloadReports = new Map();
const downloadErrors = {
  FILE_ACCESS_DENIED: "浏览器无法写入下载目录。",
  SERVER_FORBIDDEN: "来源站点拒绝了下载请求。",
  NETWORK_TIMEOUT: "下载超时，请重试。",
};

function updateDownload(id, state, error) {
  const report = downloadReports.get(id);
  if (!report || (state !== "complete" && state !== "interrupted")) return;
  downloadReports.delete(id);
  if (state === "complete") report("PDF 已下载。");
  else report(downloadErrors[error] || `下载中断${error ? `（${error}）` : ""}。`, true);
}

chrome.downloads.onChanged.addListener((change) => {
  updateDownload(change.id, change.state?.current, change.error?.current);
});

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function doiLink(doi) {
  return `https://doi.org/${doi.split("/").map(encodeURIComponent).join("/")}`;
}

function sourceLink(label, value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const link = element("a", label);
    link.href = url.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  } catch { return null; }
}

function renderPaper(item) {
  const row = element("li", "");
  const heading = element("h2", item.title || item.doi || "无标题", "paper-title");
  const authors = (item.authors || []).slice(0, 3).join("、");
  const citation = [authors, item.year, item.journal].filter(Boolean).join(" · ");
  const accessText = item.pdfUrl ? "有 PDF 链接，下载前会校验"
    : item.fullTextChecked ? "索引未提供 PDF 链接"
    : item.isOa ? "开放获取" : "";
  const availability = element("p", accessText, "availability");
  availability.dataset.open = String(Boolean(item.isOa));
  const actions = element("div", "", "actions");
  const feedback = element("p", "", "feedback");
  feedback.setAttribute("role", "status");
  feedback.hidden = true;
  function report(message, error = false) {
    feedback.textContent = message;
    feedback.dataset.error = String(error);
    feedback.hidden = !message;
  }

  const pdf = sourceLink("打开 PDF", item.pdfUrl);
  const source = sourceLink("打开来源", item.url || (item.doi && doiLink(item.doi)));
  if (pdf || item.doi || ((item.via || item.pmid) && source)) {
    const download = element("button", pdf ? "下载 PDF" : "查找并下载 PDF", "primary");
    download.type = "button";
    download.addEventListener("click", async () => {
      download.disabled = true;
      report("正在查找并校验 PDF…");
      try {
        const response = await chrome.runtime.sendMessage({
          type: "download-best", doi: item.doi, preferredUrl: pdf?.href, landingUrl: source?.href, meta: item, tryPage: true,
        });
        if (response?.ok) {
          report("已开始下载。");
          downloadReports.set(response.id, (message, error) => {
            report(message, error);
            download.disabled = false;
          });
          const [downloadItem] = await chrome.downloads.search({ id: response.id }).catch(() => []);
          if (downloadItem) updateDownload(downloadItem.id, downloadItem.state, downloadItem.error);
          return;
        }
        if (response?.opened) report(response.sourceLabel ? `已打开${response.sourceLabel}。`
          : `${response.error || "无法直接下载 PDF"}。已打开来源页。`, !response.sourceLabel);
        else report(response?.error || "下载失败，请重试。", true);
        const scholar = sourceLink("在谷歌学术找全文", response?.scholarUrl);
        if (scholar && !actions.querySelector("[data-scholar]")) {
          scholar.dataset.scholar = "true";
          actions.append(scholar);
        }
      } catch { report("扩展未响应，请重新加载扩展后重试。", true); }
      download.disabled = false;
    });
    actions.append(download);
  }
  if (source && source.href !== pdf?.href) actions.append(source);
  if (pdf) actions.append(pdf);
  row.append(heading);
  if (citation) row.append(element("p", citation, "citation"));
  if (accessText) row.append(availability);
  row.append(actions, feedback);
  return row;
}

async function search(query, page = 1, updateHistory = true) {
  const id = ++requestId;
  const onlyOa = oaFilter.checked;
  currentQuery = query.trim();
  const params = new URLSearchParams();
  if (currentQuery) params.set("q", currentQuery);
  if (onlyOa) params.set("oa", "1");
  if (page > 1) params.set("page", page);
  if (updateHistory) {
    const url = params.size ? `?${params}` : location.pathname;
    history.pushState(null, "", url);
  }

  results.replaceChildren();
  chineseSources.replaceChildren();
  pagination.hidden = true;
  status.dataset.error = "false";
  status.textContent = currentQuery ? "正在搜索…" : "";
  if (!currentQuery) return;

  try {
    const response = await chrome.runtime.sendMessage({ type: "search-papers", query: currentQuery, page, onlyOa });
    if (id !== requestId) return;
    for (const { label, url } of response?.searchLinks || []) {
      const link = sourceLink(label, url);
      if (link) chineseSources.append(link);
    }
    if (!response?.ok) {
      status.dataset.error = "true";
      status.textContent = response?.error || "搜索失败，请重试。";
      return;
    }
    currentPage = response.page;
    status.textContent = [
      response.items.length ? `约 ${response.total.toLocaleString("zh-CN")} 条结果` : "本页没有结果。可以换个关键词或检查编号。",
      response.notice,
    ].filter(Boolean).join(" ");
    results.replaceChildren(...response.items.map(renderPaper));
    pagination.hidden = response.pages <= 1;
    previous.disabled = currentPage <= 1;
    next.disabled = currentPage >= response.pages;
    byId("page-label").textContent = `第 ${currentPage} / ${response.pages} 页`;
  } catch {
    if (id !== requestId) return;
    status.dataset.error = "true";
    status.textContent = "扩展未响应，请重新加载扩展后重试。";
  }
}

function restoreSearch() {
  const params = new URLSearchParams(location.search);
  input.value = params.get("q") || "";
  oaFilter.checked = params.get("oa") === "1";
  search(input.value, Math.max(1, Number(params.get("page")) || 1), false);
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  search(input.value);
});
oaFilter.addEventListener("change", () => search(currentQuery || input.value));
previous.addEventListener("click", () => search(currentQuery, currentPage - 1));
next.addEventListener("click", () => search(currentQuery, currentPage + 1));
window.addEventListener("popstate", restoreSearch);
restoreSearch();
