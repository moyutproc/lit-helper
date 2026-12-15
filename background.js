// background.js —— 全能小王（Service Worker）
// 职责：聚合合法 OA/元数据 API、下载 PDF、生成 RIS、配置与历史记录
// 数据源：Unpaywall / OpenAlex / Crossref / Semantic Scholar / Europe PMC
// 搜索使用公开元数据接口。下载会校验实际 PDF，用户可另行配置 DOI 镜像。

const DEFAULTS = {
  email: "", // Unpaywall 必填（真实邮箱），OpenAlex 用于 polite pool
  autoProbe: true, // 进入论文页后自动查询一次（不弹窗，只更新悬浮按钮状态）
  providers: {
    unpaywall: true,
    openalex: true,
    crossref: true,
    semanticScholar: true,
    europePmc: true,
    doaj: true,
  },
  apiBase: "", // 仅测试用：指向本地 mock（生产留空）
  filenameTemplate: "{author}_{year}_{title}",
  requestSignature: "", // 给作者索取邮件模板用的署名（可选）
};

const REAL_BASES = {
  unpaywall: "https://api.unpaywall.org/v2",
  openalex: "https://api.openalex.org",
  crossref: "https://api.crossref.org",
  semanticScholar: "https://api.semanticscholar.org/graph/v1",
  europePmc: "https://www.ebi.ac.uk/europepmc/webservices/rest",
  doaj: "https://doaj.org/api",
};

const cache = new Map(); // doi -> {t, data}
const CACHE_TTL = 6 * 3600 * 1000;
let lastDownload = null;

async function getConfig() {
  const cfg = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...cfg, providers: { ...DEFAULTS.providers, ...(cfg.providers || {}) } };
}

function baseFor(cfg, name) {
  const b = String(cfg.apiBase || "").replace(/\/+$/, "");
  return b ? `${b}/${name}` : REAL_BASES[name];
}

function normalizeDoi(doi) {
  let d = String(doi || "").trim();
  d = d.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").replace(/^doi:\s*/i, "");
  const m = d.match(/10\.\d{4,9}\/[^\s"'<>]+/);
  if (!m) return "";
  let value = m[0].replace(/[.,;\]\\]+$/, "");
  const opening = value.match(/\(/g)?.length || 0;
  let closing = value.match(/\)/g)?.length || 0;
  while (closing > opening && value.endsWith(")")) {
    value = value.slice(0, -1);
    closing--;
  }
  return value;
}

function normalizeIsbnOrId(s) {
  return String(s || "").trim();
}

// 统一成一个"来源"条目
function mkSource(provider, label, raw = {}, extra = {}) {
  const pdfUrl = raw.pdfUrl || raw.url_for_pdf || raw.pdf_url || (raw.openAccessPdf && raw.openAccessPdf.url) || "";
  const url = raw.url || raw.landing_page_url || raw.url_for_landing_page || (raw.openAccessPdf && raw.openAccessPdf.url) || "";
  return {
    provider,
    label,
    pdfUrl: pdfUrl || "",
    url: url || "",
    hostType: raw.host_type || raw.hostType || extra.hostType || "",
    version: raw.version || extra.version || "",
    license: raw.license || raw.licenseId || "",
  };
}

function dedupeSources(list) {
  const seen = new Set();
  const out = [];
  for (const s of list) {
    const key = (s.pdfUrl || s.url || "").replace(/[?#].*$/, "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  // 优先级：有直链 PDF > 出版社版本（版本记录）> 机构库/预印本 > 其它；同分按数据源顺序
  const providerRank = { unpaywall: 5, openalex: 4, crossref: 3, semanticScholar: 2, europePmc: 1 };
  const score = (s) => {
    let n = 0;
    if (s.pdfUrl) n += 100;
    if (/publisher|journal/i.test(s.hostType)) n += 60;
    else if (/repository/i.test(s.hostType)) n += 35;
    if (/arxiv|pmc|europepmc|preprint/i.test(s.label + s.hostType)) n += 25;
    n += providerRank[s.provider] || 0;
    return n;
  };
  return out.sort((a, b) => score(b) - score(a));
}

// ---------- 标题 → DOI（消歧） ----------
// 思路与实测见 paperpanda/逆向报告.md：OpenAlex 搜标题 + Crossref query.bibliographic 双路召回，
// 归一化后打分；中文没有空格，用字符 bigram 而不是分词。
const TITLE_CACHE_TTL = 10 * 60 * 1000;
const titleCache = new Map(); // normalized query -> {t, data}
const TITLE_MIN_SCORE = 0.72;
const TITLE_AMBIGUOUS_MARGIN = 0.02;

const STOP_WORDS = new Set(["a", "an", "the", "of", "for", "and", "in", "on", "to", "with", "using", "via", "from", "by", "at", "as", "is", "are"]);

function normTitle(s) {
  return String(s || "")
    .normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC")
    .toLowerCase()
    .replace(/<[^>]+>/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function titleTokens(s) {
  return new Set(normTitle(s).split(" ").filter((w) => w && !STOP_WORDS.has(w)));
}

function hasCJK(s) {
  return /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(String(s || ""));
}

function cjkBigrams(s) {
  const chars = normTitle(s).replace(/\s+/g, "");
  const out = new Set();
  for (let i = 0; i < chars.length - 1; i++) out.add(chars.slice(i, i + 2));
  return out;
}

function setJaccard(A, B) {
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

function titleSimilarity(a, b) {
  return hasCJK(a) || hasCJK(b) ? setJaccard(cjkBigrams(a), cjkBigrams(b)) : setJaccard(titleTokens(a), titleTokens(b));
}

// 分数 = 相似度 + 查询词覆盖率 + 长度/年份微调；阈值以下视为不匹配
function scoreTitle(query, cand) {
  const title = String(cand.title || "");
  const sim = titleSimilarity(query, title);
  if (sim < 0.5) return 0;
  if (hasCJK(query) || hasCJK(title)) {
    const qa = [...normTitle(query).replace(/\s+/g, "")].length || 1;
    const ca = [...normTitle(title).replace(/\s+/g, "")].length || 1;
    return Math.min(1, sim * 0.8 + (Math.min(qa, ca) / Math.max(qa, ca)) * 0.2);
  }
  const q = titleTokens(query);
  const c = titleTokens(title);
  const covered = q.size ? [...q].filter((w) => c.has(w)).length / q.size : 0;
  const lenBonus = Math.min(1, c.size / 6) * 0.1;
  const yearBonus = cand.year && Number(cand.year) >= 1900 ? 0.02 : 0;
  return Math.min(1, sim * 0.55 + covered * 0.35 + lenBonus + yearBonus);
}

async function titleFromOpenAlex(cfg, query) {
  const mail = cfg.email ? `&mailto=${encodeURIComponent(cfg.email)}` : "";
  const url = `${baseFor(cfg, "openalex")}/works?search=${encodeURIComponent(query)}&per_page=10&select=id,doi,display_name,publication_year,authorships,primary_location,open_access,cited_by_count${mail}`;
  const r = await fetchJson(url);
  if (!r) return [];
  return (r.results || [])
    .map((w) => ({
      title: w.display_name || w.title || "",
      doi: w.doi ? String(w.doi).replace(/^https?:\/\/doi\.org\//i, "") : "",
      year: w.publication_year || "",
      journal: (w.primary_location && w.primary_location.source && w.primary_location.source.display_name) || "",
      authors: (w.authorships || []).map((a) => (a.author && a.author.display_name) || "").filter(Boolean),
      citations: w.cited_by_count || 0,
      isOA: !!(w.open_access && w.open_access.is_oa),
      via: "openalex",
    }))
    .filter((x) => x.doi);
}

async function titleFromCrossref(cfg, query) {
  const mail = cfg.email ? `&mailto=${encodeURIComponent(cfg.email)}` : "";
  const url = `${baseFor(cfg, "crossref")}/works?query.bibliographic=${encodeURIComponent(query)}&rows=10&select=DOI,title,issued,author,container-title${mail}`;
  const r = await fetchJson(url);
  if (!r) return [];
  const items = (r.message && r.message.items) || [];
  return items
    .map((it) => ({
      title: (it.title && it.title[0]) || "",
      doi: it.DOI || "",
      year: (it.issued && it.issued["date-parts"] && it.issued["date-parts"][0] && it.issued["date-parts"][0][0]) || "",
      journal: (it["container-title"] && it["container-title"][0]) || "",
      authors: (it.author || []).map((a) => `${a.given || ""} ${a.family || ""}`.trim()).filter(Boolean),
      via: "crossref",
    }))
    .filter((x) => x.title && x.doi);
}

// 返回候选列表（不一定有 best）；调用方决定"自动采用"还是"让用户选"
async function titleToCandidates(query, opts = {}) {
  const q = String(query || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (q.length < 2) return { ok: false, error: "标题太短，至少 2 个字符", candidates: [] };

  const cfg = await getConfig();
  const key = `${normTitle(q)}|${JSON.stringify(cfg.providers)}|${Boolean(opts.includeFullTextLinks)}|${opts.limit || 5}`;
  const hit = titleCache.get(key);
  if (hit && Date.now() - hit.t < TITLE_CACHE_TTL) return { ...hit.data, cached: true };

  const tasks = [];
  if (cfg.providers.openalex) tasks.push(titleFromOpenAlex(cfg, q));
  if (cfg.providers.crossref) tasks.push(titleFromCrossref(cfg, q));
  if (opts.includeFullTextLinks && hasCJK(q) && cfg.providers.doaj) {
    tasks.push(searchDoaj(cfg, q, 1).then((result) => result?.items || []));
  }
  if (!tasks.length) return { ok: false, error: "请在设置里启用文献搜索来源", candidates: [] };

  const { results: settled, complete } = await collectWithDeadline(tasks, 6500);
  const errors = [];
  let all = [];
  settled.forEach((s) => {
    if (s.status === "fulfilled") all = all.concat(s.value);
    else errors.push(String((s.reason && s.reason.message) || s.reason));
  });

  const seen = new Map();
  const candidates = [];
  for (const c of all) {
    const k = c.doi?.toLowerCase() || c.url;
    if (!k) continue;
    if (seen.has(k)) {
      const previous = seen.get(k);
      previous.url ||= c.url;
      previous.pdfUrl ||= c.pdfUrl;
      continue;
    }
    const sc = scoreTitle(q, c);
    if (sc <= 0) continue;
    const candidate = { ...c, score: Math.round(sc * 1000) / 1000 };
    seen.set(k, candidate);
    candidates.push(candidate);
  }
  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      (b.citations || 0) - (a.citations || 0) || // 同名时优先高被引（通常是原始论文）
      (Number(a.year) || 9999) - (Number(b.year) || 9999) // 再优先更早的
  );

  const limit = Math.max(1, Math.min(10, opts.limit || 5));
  const top = candidates.slice(0, limit);
  const best = top[0] && top[0].score >= TITLE_MIN_SCORE ? top[0] : null;
  const ambiguous = !!(top[0] && top[1] && best && top[0].score - top[1].score < TITLE_AMBIGUOUS_MARGIN);

  const data = { ok: true, query: q, best, ambiguous, candidates: top, errors, partial: !complete };
  if (complete && candidates.length) titleCache.set(key, { t: Date.now(), data });
  return data;
}

// 标题 → 候选 → 自动采用最佳 → 跑一次 DOI 聚合查询
async function titleLookup(query, { candidatesOnly = false } = {}) {
  const direct = directPdfResult(query) || chineseArticleLink(query);
  if (direct) return { ok: true, meta: direct, matched: direct };
  const pmid = parsePmid(query);
  if (pmid) return lookupPmid(pmid);
  const { doi } = searchIdentifier(String(query || "").trim());
  if (doi) return lookup(doi);
  const candidates = titleToCandidates(query, { limit: 5, includeFullTextLinks: true })
    .catch((error) => ({ ok: false, error: error.message || String(error) }));
  if (hasCJK(query)) {
    const record = await findOpenChineseArticle(query);
    if (record) return { ok: true, meta: record, matched: record };
  }
  const t = await candidates;
  if (!t.ok) return t;
  if (!t.best) {
    return {
      ok: false,
      needPick: t.candidates.length > 0,
      noMatch: t.candidates.length === 0,
      partial: t.partial,
      searchLinks: hasCJK(query) ? chineseSearchLinks(query) : [],
      error: t.candidates.length ? "没有足够确信的匹配，请从候选里选一篇"
        : t.partial ? "部分索引响应超时，已返回当前结果。可以重试或换一个来源。"
        : "没有搜到相关论文，换个标题或粘贴 DOI",
      candidates: t.candidates,
    };
  }
  if (candidatesOnly || t.ambiguous || !t.best.doi || t.best.url) {
    return { ok: true, doi: t.best.doi, meta: t.best, matched: t.best, candidates: t.candidates, ambiguous: t.ambiguous };
  }
  const res = await lookup(t.best.doi);
  if (!res.ok) return { ...res, matched: t.best, candidates: t.candidates };
  return { ...res, matched: t.best, candidates: t.candidates, titleQuery: t.query, ambiguous: t.ambiguous };
}

// ---------- 各数据源 ----------
async function fromOpenAlex(cfg, doi) {
  const url = `${baseFor(cfg, "openalex")}/works/https://doi.org/${doi}${cfg.email ? `?mailto=${encodeURIComponent(cfg.email)}` : ""}`;
  const r = await fetchJson(url);
  if (!r) return null;
  const w = r;
  const sources = [];
  const locs = [w.best_oa_location, ...(w.locations || [])].filter(Boolean);
  for (const loc of locs) {
    if (!loc.pdf_url && !loc.landing_page_url) continue;
    const src = loc.source || {};
    sources.push(
      mkSource("openalex", src.display_name || "OpenAlex", {
        pdfUrl: loc.pdf_url || "",
        url: loc.landing_page_url || "",
        host_type: src.type || "",
        version: loc.version || "",
        license: loc.license || "",
      })
    );
  }
  return {
    sources,
    meta: {
      title: w.title || w.display_name || "",
      year: w.publication_year || "",
      journal: (w.primary_location && w.primary_location.source && w.primary_location.source.display_name) || "",
      authors: (w.authorships || []).map((a) => (a.author && a.author.display_name) || "").filter(Boolean),
      citations: w.cited_by_count || 0,
      pmid: parsePmid(w.ids?.pmid),
      doi: w.doi ? String(w.doi).replace(/^https?:\/\/doi\.org\//i, "") : doi,
    },
  };
}

async function fromUnpaywall(cfg, doi) {
  if (!cfg.email) return { error: "Unpaywall 需要邮箱（设置里填写）" };
  const url = `${baseFor(cfg, "unpaywall")}/${doi}?email=${encodeURIComponent(cfg.email)}`;
  const r = await fetchJson(url);
  if (!r) return null;
  const sources = (r.oa_locations || []).map((loc) =>
    mkSource("unpaywall", loc.source || `Unpaywall(${loc.host_type || "copy"})`, {
      pdfUrl: loc.url_for_pdf || "",
      url: loc.url || loc.url_for_landing_page || "",
      host_type: loc.host_type || "",
      version: loc.version || "",
      license: loc.license || "",
    })
  );
  const z = r.z_authors || [];
  return {
    sources,
    isOa: !!r.is_oa,
    meta: {
      title: r.title || "",
      year: r.year || "",
      journal: r.journal_name || "",
      authors: z.map((a) => `${(a.given || "").trim()} ${(a.family || "").trim()}`.trim()).filter(Boolean),
      doi: r.doi || doi,
    },
  };
}

async function fromCrossref(cfg, doi) {
  const url = `${baseFor(cfg, "crossref")}/works/${doi}`;
  const r = await fetchJson(url);
  if (!r) return null;
  const m = r.message || {};
  const sources = [];
  for (const link of m.link || []) {
    // Crossref 的专用入口可能需要文本挖掘协议或查重服务的授权。
    if (["text-mining", "similarity-checking"].includes(link["intended-application"])) continue;
    const ct = String(link["content-type"] || "");
    if (/pdf/i.test(ct) || /pdf/i.test(String(link.URL || ""))) {
      sources.push(mkSource("crossref", "Crossref link", { pdfUrl: link.URL || "", url: link.URL || "", version: "publishedVersion", hostType: "publisher" }));
    }
  }
  const issued = (m.issued && m.issued["date-parts"] && m.issued["date-parts"][0] && m.issued["date-parts"][0][0]) || "";
  return {
    sources,
    meta: {
      title: (m.title && m.title[0]) || "",
      year: issued || "",
      journal: (m["container-title"] && m["container-title"][0]) || "",
      authors: (m.author || []).map((a) => `${a.given || ""} ${a.family || ""}`.trim()).filter(Boolean),
      doi: m.DOI || doi,
    },
  };
}

async function fromSemanticScholar(cfg, doi) {
  const url = `${baseFor(cfg, "semanticScholar")}/paper/DOI:${doi}?fields=title,year,openAccessPdf,externalIds,citationCount,venues`;
  const r = await fetchJson(url);
  if (!r) return null;
  const sources = [];
  if (r.openAccessPdf && r.openAccessPdf.url) {
    sources.push(mkSource("semanticScholar", "Semantic Scholar", { openAccessPdf: r.openAccessPdf, version: "acceptedVersion", hostType: "repository" }));
  }
  return {
    sources,
    meta: {
      title: r.title || "",
      year: r.year || "",
      journal: (r.venues && r.venues[0]) || "",
      citations: r.citationCount || 0,
      doi,
    },
  };
}

async function fromEuropePmc(cfg, doi) {
  const q = encodeURIComponent(`DOI:"${doi}"`);
  const url = `${baseFor(cfg, "europePmc")}/search?query=${q}&format=json&resultType=core&pageSize=1`;
  const r = await fetchJson(url);
  if (!r) return null;
  const list = (r.resultList && r.resultList.result) || [];
  const item = list[0];
  if (!item) return null;
  const sources = [];
  if (item.pmcid) {
    const pmcid = String(item.pmcid);
    sources.push(mkSource("europePmc", "Europe PMC", { pdfUrl: `https://europepmc.org/articles/${pmcid}?pdf=render`, url: `https://europepmc.org/article/PMC/${pmcid.replace(/^PMC/, "")}`, hostType: "repository", version: "publishedVersion" }));
  }
  const full = item.fullTextUrlList && item.fullTextUrlList.fullTextUrl;
  for (const u of Array.isArray(full) ? full : full ? [full] : []) {
    const avail = String(u.availability || u.availabilityCode || "").toLowerCase();
    if (/open|free/.test(avail) && /pdf/i.test(String(u.documentStyle || u.site || ""))) {
      sources.push(mkSource("europePmc", "Europe PMC fulltext", { pdfUrl: u.url || "", url: u.url || "", hostType: "repository" }));
    }
  }
  return {
    sources,
    meta: {
      title: item.title || "",
      year: (item.pubYear || "").toString(),
      journal: item.journalTitle || "",
      doi,
    },
  };
}

async function fetchJson(url, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function collectWithDeadline(tasks, timeoutMs) {
  const results = new Array(tasks.length);
  let complete = false;
  let timer;
  try {
    await Promise.race([
      Promise.all(tasks.map((task, index) => Promise.resolve(task).then(
        (value) => { results[index] = { status: "fulfilled", value }; },
        (reason) => { results[index] = { status: "rejected", reason }; },
      ))).then(() => { complete = true; }),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    return { results: results.filter(Boolean), complete };
  } finally { clearTimeout(timer); }
}

// ---------- 文献搜索 ----------
const SEARCH_PAGE_SIZE = 20;
const SEARCH_MAX_RESULTS = 10000;

async function searchDoaj(cfg, query, page) {
  const phrase = query.replace(/[\\"\u0000-\u001f]/g, " ");
  const expression = encodeURIComponent(`bibjson.title:("${phrase}")`);
  const request = `${baseFor(cfg, "doaj")}/search/articles/${expression}?page=${page}&pageSize=${SEARCH_PAGE_SIZE}`;
  const response = await fetchJson(request, 8000);
  if (!Array.isArray(response?.results)) return null;
  const items = response.results.flatMap(({ bibjson: work }) => {
    const links = (work?.link || []).filter(({ type }) => type === "fulltext");
    const url = links.map((link) => httpLink(link.url)).find(Boolean);
    if (!work?.title || !url) return [];
    const pdfUrl = links.map((link) => httpLink(link.url)).find((link) => /\.pdf(?:[?#]|$)/i.test(link)) || "";
    const doi = normalizeDoi(work.identifier?.find(({ type }) => type === "doi")?.id)
      || normalizeDoi(new URL(url).hash);
    return [{
      doi, title: work.title, year: work.year, journal: work.journal?.title,
      authors: (work.author || []).map(({ name }) => name).filter(Boolean),
      isOa: true, pdfUrl, url, via: "doaj",
    }];
  });
  return { items, total: response.total ?? items.length };
}

function searchIdentifier(query) {
  let url;
  if (/^https?:\/\//i.test(query)) {
    try { url = new URL(query); } catch { return {}; }
  }

  let input = url ? url.pathname : query;
  try { input = decodeURIComponent(input); } catch {}
  const inUrl = url && input.match(/\/10\.\d{4,9}\/.+/);
  const doi = (inUrl || /^(?:doi:\s*)?10\.\d{4,9}\//i.test(input)) ? normalizeDoi(input) : "";
  if (doi) return { doi };

  if (url && !/^(?:www\.)?arxiv\.org$/i.test(url.hostname)) return {};
  const arxiv = input
    .replace(/^(?:arxiv:\s*|\/(?:abs|pdf|html)\/)/i, "")
    .replace(/\.pdf$/i, "");
  return /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v\d+)?$/i.test(arxiv)
    ? { arxiv }
    : {};
}

function httpLink(value) {
  if (!value) return "";
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.href : "";
  } catch { return ""; }
}

function parsePmid(query) {
  const value = String(query || "").trim();
  return value.match(/^(?:PMID\s*[:：]?\s*|https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/)?([1-9]\d{5,8})(?:\/?(?:[?#].*)?)$/i)?.[1] || "";
}

async function lookupPmid(pmid) {
  const cfg = await getConfig();
  const work = cfg.providers.openalex
    ? await fetchJson(`${baseFor(cfg, "openalex")}/works/pmid:${pmid}`, 6500) : null;
  let doi = normalizeDoi(work?.doi);
  let title = work?.display_name;
  if (!doi && cfg.providers.europePmc) {
    const query = encodeURIComponent(`EXT_ID:${pmid} AND SRC:MED`);
    const data = await fetchJson(`${baseFor(cfg, "europePmc")}/search?query=${query}&format=json&pageSize=1`, 6500);
    const item = data?.resultList?.result?.[0];
    if (String(item?.pmid || item?.id) === pmid) {
      doi = normalizeDoi(item.doi);
      title ||= item.title;
    }
  }
  const pubmed = `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
  if (!doi) {
    const meta = { title: title || `PMID ${pmid}`, pmid };
    return { ok: true, meta, matched: { ...meta, url: pubmed } };
  }
  const result = await lookup(doi);
  return { ...result, meta: { ...result.meta, title: result.meta?.title || title, pmid } };
}

async function pubmedFullTextOf(pmid) {
  if (!pmid) return [];
  const response = await fetchJson(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/elink.fcgi?dbfrom=pubmed&id=${pmid}&cmd=llinks&retmode=json`, 6500);
  const items = (response?.linksets || []).flatMap((set) => set.idurllist || []);
  return items.filter((item) => String(item.id) === pmid).flatMap((item) => item.objurls || [])
    .filter((item) => item.categories?.includes("Full Text Sources") && item.attributes?.includes("free resource"))
    .map((item) => httpLink(item.url?.value)).filter(Boolean);
}

function directPdfResult(value) {
  const href = httpLink(String(value || "").trim());
  if (!href) return null;
  const url = new URL(href);
  const chinaXivPdf = ["chinaxiv.org", "www.chinaxiv.org"].includes(url.hostname)
    && url.pathname === "/user/view.htm" && url.searchParams.get("filetype") === "pdf";
  if (!looksLikePdfPath(url.pathname) && !chinaXivPdf) return null;
  let title = url.pathname.split("/").pop().replace(/\.pdf$/i, "");
  try { title = decodeURIComponent(title); } catch {}
  return { title, pdfUrl: href, url: href };
}

function looksLikePdfPath(pathname) {
  return /\.pdf$/i.test(pathname) || /\/article\/download\/\d+(?:\/\d+){1,2}\/?$/i.test(pathname);
}

function chineseArticleLink(value) {
  const href = httpLink(value);
  if (!href) return null;
  const url = new URL(href);
  if (url.hostname === "d.wanfangdata.com.cn" && /^\/(periodical|thesis|conference)\/[\w-]+\/?$/i.test(url.pathname)) {
    return { title: "万方文献", url: href, via: "wanfang" };
  }
  if (url.hostname === "xueshu.baidu.com" && /\/paper\/show\b/i.test(url.pathname)) {
    return { title: "百度学术文献", url: href, via: "baidu" };
  }
  if (["paper.edu.cn", "www.paper.edu.cn"].includes(url.hostname) && /^\/releasepaper\/content\//i.test(url.pathname)) {
    return { title: "中国科技论文在线文献", url: href, via: "paper" };
  }
  if (["chinaxiv.org", "www.chinaxiv.org"].includes(url.hostname) && /^\/abs\//i.test(url.pathname)) {
    return { title: "ChinaXiv 预印本", url: href, via: "chinaxiv" };
  }
  return null;
}

function chineseSearchLinks(title) {
  const text = encodeURIComponent(String(title).trim());
  return [
    { label: "在万方检索", url: `https://s.wanfangdata.com.cn/paper?q=${text}` },
    { label: "在百度学术检索", url: `https://xueshu.baidu.com/s?wd=${text}` },
    { label: "在中国知网检索此题名", url: `https://kns.cnki.net/kns8s/defaultresult/index?kw=${text}` },
    { label: "中国科技论文在线", url: "https://www.paper.edu.cn/search/index" },
    { label: "ChinaXiv 预印本", url: "https://www.chinaxiv.org/user/advancesearch.htm" },
  ];
}

async function findOpenChineseArticle(title, preferredUrl = "") {
  const { results } = await collectWithDeadline([readOpenChineseArticle(title, preferredUrl)], 1800);
  return results[0]?.value || null;
}

async function readOpenChineseArticle(title, preferredUrl) {
  const normalized = normTitle(title);
  if ((!normalized && !preferredUrl) || !chrome.scripting) return null;
  const tabs = await chrome.tabs.query({ url: [
    "https://*.wanfangdata.com.cn/*", "https://xueshu.baidu.com/*",
    "https://*.paper.edu.cn/*", "https://*.chinaxiv.org/*",
  ] }).catch(() => []);
  const { results } = await collectWithDeadline(tabs.filter((tab) => tab.id && (!preferredUrl || tab.url === preferredUrl)).slice(0, 12).map(async (tab) => {
    try {
      const [page] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        injectImmediately: true,
        func: (title, samePage) => {
          const compact = (text) => String(text || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
          const match = (value) => compact(value) === compact(title);
          const metadata = document.querySelector('meta[name="citation_title"], meta[property="og:title"]')?.content;
          const headings = [metadata, document.title.split(/\s*[-|｜–]\s*/)[0],
            ...Array.from(document.querySelectorAll("h1, h2, .detail-title, .detailTitle"), (node) => node.textContent)];
          const records = [];
          if (samePage || headings.some(match)) {
            const rawPdf = document.querySelector('meta[name="citation_pdf_url"]')?.content
              || document.querySelector('a[download][href*=".pdf"], a[href*="filetype=pdf"]')?.href;
            records.push({ url: location.href, pdf: rawPdf ? new URL(rawPdf, location.href).href : "" });
          }
          if (!samePage) {
            for (const link of document.querySelectorAll("a[href]")) {
              if (match(link.textContent) || match(link.title)) records.push({ url: link.href });
              if (records.length >= 12) break;
            }
          }
          return records;
        },
        args: [title, Boolean(preferredUrl)],
      });
      return page?.result || [];
    } catch { return []; }
  }), 1250);
  const records = results.flatMap((entry) => entry.value || []).flatMap((entry) => {
    const record = directPdfResult(entry.url) || chineseArticleLink(entry.url);
    return record ? [{ ...record, title, pdfUrl: httpLink(entry.pdf) || record.pdfUrl }] : [];
  });
  return records.find((record) => record.pdfUrl)
    || records.find((record) => record.via !== "baidu") || records[0] || null;
}

function searchWork(work) {
  const doi = normalizeDoi(work.doi);
  const location = work.best_oa_location || {};
  return {
    doi,
    title: work.display_name || work.title || doi,
    year: work.publication_year,
    journal: work.primary_location?.source?.display_name,
    authors: (work.authorships || []).map(({ author }) => author?.display_name).filter(Boolean),
    isOa: Boolean(work.open_access?.is_oa || location.is_oa),
    pdfUrl: httpLink(location.pdf_url),
    url: httpLink(location.landing_page_url || work.open_access?.oa_url || work.primary_location?.landing_page_url || work.id),
  };
}

async function searchPapers(rawQuery, { page = 1, onlyOa = false } = {}) {
  const query = String(rawQuery || "").trim();
  if (query.length < 2) return { ok: false, error: "请输入至少两个字符" };
  if (query.length > 1000) return { ok: false, error: "查询过长，请缩短关键词或检查链接" };

  const { doi, arxiv } = searchIdentifier(query);
  const pmid = parsePmid(query);
  const pdf = !arxiv && (directPdfResult(query) || chineseArticleLink(query));
  if (pdf) return { ok: true, items: [pdf], total: 1, page: 1, pages: 1 };

  if (doi || pmid) {
    const result = pmid ? await lookupPmid(pmid) : await lookup(doi, { minSources: 5 });
    if (!result.ok) return result;
    const resolvedDoi = result.doi || doi;
    const source = result.downloadable?.find((entry) => httpLink(entry.pdfUrl));
    const item = {
      ...result.meta,
      doi: resolvedDoi,
      title: result.meta.title || resolvedDoi,
      isOa: Boolean(result.isOa || source),
      pdfUrl: httpLink(source?.pdfUrl),
      fullTextChecked: !result.partial,
      url: httpLink(source?.url) || result.matched?.url || `https://doi.org/${resolvedDoi.split("/").map(encodeURIComponent).join("/")}`,
    };
    const items = onlyOa && !item.isOa ? [] : [item];
    return {
      ok: true, items, total: items.length, page: 1, pages: 1,
      notice: result.partial || !result.meta.title ? "部分来源未返回，可打开原文或重试。" : "",
    };
  }

  const cfg = await getConfig();
  if (arxiv) {
    const url = `https://arxiv.org/abs/${arxiv}`;
    let item = { title: `arXiv:${arxiv}`, isOa: true, pdfUrl: `https://arxiv.org/pdf/${arxiv}`, url };
    if (cfg.providers.openalex) {
      const request = new URL(`${baseFor(cfg, "openalex")}/works`);
      request.searchParams.set("filter", `ids.arxiv:${arxiv.replace(/v\d+$/i, "")}`);
      request.searchParams.set("per_page", "1");
      const response = await fetchJson(request.href, 7000);
      const work = response?.results?.[0];
      if (work) item = { ...searchWork(work), isOa: true, pdfUrl: item.pdfUrl, url };
    }
    return {
      ok: true, items: [item], total: 1, page: 1, pages: 1,
      notice: item.title === `arXiv:${arxiv}` ? "未查到索引记录，可在 arXiv 上核对编号。" : "",
    };
  }

  if (/^https?:\/\//i.test(query)) {
    return { ok: false, error: "此链接里没有识别到 DOI 或 arXiv 编号。请粘贴论文标题或 DOI 后搜索。" };
  }

  const maxPage = SEARCH_MAX_RESULTS / SEARCH_PAGE_SIZE;
  page = Math.min(maxPage, Math.max(1, Math.trunc(Number(page)) || 1));
  const makeResults = (items, total, notice = "") => ({
    ok: true, items, total, page, notice,
    searchLinks: hasCJK(query) ? chineseSearchLinks(query) : [],
    pages: Math.max(1, Math.ceil(Math.min(total, SEARCH_MAX_RESULTS) / SEARCH_PAGE_SIZE)),
  });

  if (hasCJK(query)) {
    const record = page === 1 && !onlyOa ? await findOpenChineseArticle(query) : null;
    if (record && !onlyOa) return makeResults([record], 1);
    if (cfg.providers.doaj) {
      const result = await searchDoaj(cfg, query, page);
      if (result?.total) return makeResults(result.items, result.total, "结果来自 DOAJ 开放期刊索引。");
    }
  }

  if (cfg.providers.openalex) {
    const request = new URL(`${baseFor(cfg, "openalex")}/works`);
    request.searchParams.set("search", query);
    request.searchParams.set("per_page", SEARCH_PAGE_SIZE);
    request.searchParams.set("page", page);
    request.searchParams.set("select", "id,doi,display_name,publication_year,authorships,primary_location,open_access,best_oa_location");
    if (onlyOa) request.searchParams.set("filter", "is_oa:true");
    const response = await fetchJson(request.href, 8000);
    if (Array.isArray(response?.results)) {
      return makeResults(response.results.map(searchWork), response.meta?.count ?? response.results.length);
    }
  }

  if (onlyOa) return { ok: false, error: "开放获取筛选需要 OpenAlex。请确认已启用该来源，或关闭筛选后重试。" };
  if (cfg.providers.crossref) {
    const request = new URL(`${baseFor(cfg, "crossref")}/works`);
    request.searchParams.set("query.bibliographic", query);
    request.searchParams.set("rows", SEARCH_PAGE_SIZE);
    request.searchParams.set("offset", (page - 1) * SEARCH_PAGE_SIZE);
    request.searchParams.set("select", "DOI,title,issued,author,container-title");
    if (cfg.email) request.searchParams.set("mailto", cfg.email);
    const response = await fetchJson(request.href, 8000);
    const result = response?.message;
    if (Array.isArray(result?.items)) {
      const items = result.items.map((work) => ({
        doi: normalizeDoi(work.DOI),
        title: work.title?.[0] || work.DOI,
        year: work.issued?.["date-parts"]?.[0]?.[0],
        journal: work["container-title"]?.[0],
        authors: (work.author || []).map(({ given, family, name }) => name || [given, family].filter(Boolean).join(" ")).filter(Boolean),
      }));
      return makeResults(items, result["total-results"] ?? items.length, "当前结果来自 Crossref，可逐篇查询全文。");
    }
  }

  return { ok: false, error: "搜索来源不可用。请检查网络和扩展设置后重试。", searchLinks: hasCJK(query) ? chineseSearchLinks(query) : [] };
}

// ---------- 聚合查询 ----------
async function lookup(rawDoi, opts = {}) {
  const cfg = await getConfig();
  const doi = normalizeDoi(rawDoi);
  if (!doi) return { ok: false, error: "DOI 不合法，请检查（形如 10.1000/xyz123）" };

  const cacheKey = `${doi}|${JSON.stringify(cfg.providers)}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.t < CACHE_TTL) return { ...hit.data, cached: true };

  const tasks = [];
  if (cfg.providers.unpaywall) tasks.push(["unpaywall", fromUnpaywall(cfg, doi)]);
  if (cfg.providers.openalex) tasks.push(["openalex", fromOpenAlex(cfg, doi)]);
  if (cfg.providers.crossref) tasks.push(["crossref", fromCrossref(cfg, doi)]);
  if (cfg.providers.semanticScholar) tasks.push(["semanticScholar", fromSemanticScholar(cfg, doi)]);
  if (cfg.providers.europePmc) tasks.push(["europePmc", fromEuropePmc(cfg, doi)]);

  // 渐进式返回：网络快时 2~4 秒出结果；某个源（Europe PMC 实测可达 40s）慢就不等它，
  // 避免"转圈 15 秒最后全超时"。至少拿到 2 个源、或到 12 秒就收工。
  const settled = [];
  const collector = tasks.map(([name, p]) =>
    p.then((val) => settled.push({ name, val })).catch((e) => settled.push({ name, error: e }))
  );
  const allDone = Promise.all(collector);
  const t0 = Date.now();
  const softDeadline = opts.deadlineMs || 12000;
  const minSources = opts.minSources || 2;
  await Promise.race([
    allDone,
    (async () => {
      const okCount = () => settled.filter((s) => s && s.val && !s.val.error).length;
      while (Date.now() - t0 < softDeadline && okCount() < minSources) {
        await new Promise((r) => setTimeout(r, 200));
      }
    })(),
  ]);

  const sources = [];
  const errors = [];
  let meta = { doi, title: "", year: "", journal: "", authors: [], citations: 0 };
  let isOa = false;
  const partial = settled.length < tasks.length;

  for (const { name, val, error } of settled) {
    if (error) { errors.push(`${name}: ${String((error && error.message) || error)}`); continue; }
    if (!val) { errors.push(`${name}: 无响应或超时`); continue; }
    if (val.error) { errors.push(`${name}: ${val.error}`); continue; }
    if (val.isOa) isOa = true;
    if (val.meta) {
      if (!meta.title && val.meta.title) meta.title = val.meta.title;
      if (!meta.year && val.meta.year) meta.year = val.meta.year;
      if (!meta.journal && val.meta.journal) meta.journal = val.meta.journal;
      if (!meta.pmid && val.meta.pmid) meta.pmid = val.meta.pmid;
      if ((!meta.authors || !meta.authors.length) && val.meta.authors && val.meta.authors.length) meta.authors = val.meta.authors;
      if (val.meta.citations) meta.citations = Math.max(meta.citations || 0, val.meta.citations);
    }
    for (const src of val.sources || []) sources.push(src);
  }

  const deduped = dedupeSources(sources);
  const result = {
    ok: true,
    doi,
    meta,
    isOa,
    sources: deduped,
    downloadable: deduped.filter((s) => s.pdfUrl),
    errors,
    partial,
    fetchedAt: Date.now(),
  };
  // 只缓存完整结果；部分结果不缓存，下次还能补全
  if (!partial && (meta.title || deduped.length)) cache.set(cacheKey, { t: Date.now(), data: result });
  if (meta.title || deduped.length) await rememberHistory(result);
  return result;
}

async function batchLookup(list, opts = {}) {
  const entries = Array.isArray(list) ? list : String(list || "").split(/\\\s*(?=(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)?10\.\d{4,9}\/)|[\n,;]+/i);
  const items = entries.map((x) => String(x).trim()).filter(Boolean).slice(0, 100);
  const out = [];
  for (const raw of items) {
    try {
      const result = await lookup(raw, opts);
      out.push(result.ok ? result : { ...result, input: raw });
    } catch (e) {
      out.push({ ok: false, error: String(e && e.message || e), input: raw });
    }
    await new Promise((r) => setTimeout(r, 250)); // 温和限流
  }
  return out;
}

// 一键下载：按优先级依次校验，挑第一个"真的是 PDF"的来源
async function downloadBest(doi, { preferredUrl, landingUrl, meta = {}, tryPage = false } = {}) {
  const cfg = await getConfig();
  const preferred = httpLink(preferredUrl);
  if (preferred) {
    const check = await checkPdfUrl(preferred, { timeoutMs: 8000 });
    if (check.ok) {
      return downloadPdf({ url: preferred, filename: buildFilename(cfg, meta, normalizeDoi(doi)), skipVerify: true });
    }
    if (!normalizeDoi(doi)) {
      const landing = httpLink(landingUrl);
      if (!tryPage) return openDownloadSource(landing || preferred, describeCheck(check));
      if (!landing || landing === preferred) return { ok: false, error: describeCheck(check) };
    }
  }
  if (!normalizeDoi(doi) && tryPage && httpLink(landingUrl)) {
    return downloadFromArticlePages(cfg, "", meta, landingUrl);
  }
  let res = await lookup(doi, preferred ? { minSources: 5 } : {});
  // 第一次是"部分结果"且没有可下载项时，再等一会儿把慢源（Unpaywall/Europe PMC）收进来
  if (res.ok && res.partial && !(res.downloadable || []).length) {
    res = await lookup(doi, { deadlineMs: 20000, minSources: 5 });
  }
  if (!res.ok) return res;
  const articleMeta = { ...res.meta, title: res.meta.title || meta.title, pmid: res.meta.pmid || meta.pmid };
  const sourcePages = (res.sources || []).map((source) => source.url).filter(Boolean).slice(0, 6);
  const list = (res.downloadable || []).filter((source) => httpLink(source.pdfUrl) && httpLink(source.pdfUrl) !== preferred).slice(0, 6);
  if (!list.length) {
    if (tryPage) return downloadFromArticlePages(cfg, res.doi, articleMeta, landingUrl, undefined, sourcePages);
    return openDownloadSource(httpLink(landingUrl), "没有找到可直接下载的 PDF");
  }

  // 并行校验，避免"逐个 12 秒"把用户拖死；挑第一个真的返回 %PDF 的
  const checks = await Promise.all(list.map((s) => checkPdfUrl(s.pdfUrl, { timeoutMs: 20000 })));
  const tried = [];
  let pick = -1;
  checks.forEach((c, i) => {
    if (c.ok && pick < 0) pick = i;
    else if (!c.ok) tried.push({ source: list[i].label, reason: describeCheck(c) });
  });
  if (pick >= 0) {
    const s = list[pick];
    const r = await downloadPdf({ url: s.pdfUrl, filename: buildFilename(cfg, res.meta, res.doi), skipVerify: true });
    return { ...r, source: s.label, tried };
  }
  if (tryPage) return downloadFromArticlePages(cfg, res.doi, articleMeta, landingUrl, describeCheck(checks[0]), sourcePages);

  // 全被拦：优先打开"不是明显反爬页"的那个，让用户在浏览器里过验证/登录
  const notHtml = checks.findIndex((c) => c.kind !== "html");
  const target = list[notHtml >= 0 ? notHtml : 0];
  const result = await openDownloadSource(httpLink(landingUrl) || target.pdfUrl, describeCheck(checks[notHtml >= 0 ? notHtml : 0]));
  return { ...result, tried };
}

function pdfPageLink(html, base, embedded) {
  const tags = embedded ? html.match(/<(?:iframe|embed|object)\b[^>]*>/gi)
    : [...(html.match(/<meta\b[^>]*>/gi) || []), ...(html.match(/<a\b[^>]*>/gi) || [])];
  for (const tag of tags || []) {
    const attributes = Object.fromEntries(
      [...tag.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
        .map(([, key, double, single, bare]) => [key.toLowerCase(), double ?? single ?? bare]),
    );
    const articleDownload = /^<a\b/i.test(tag)
      && (/\sdownload(?:[\s=>])/i.test(tag) || /\bdownload\b/i.test(attributes.class || ""));
    const href = embedded ? attributes.src || attributes.data
      : articleDownload ? attributes.href
      : attributes.name?.toLowerCase() === "citation_pdf_url" && attributes.content;
    if (!href) continue;
    try {
      const url = new URL(href.replace(/&amp;/gi, "&"), base);
      if (articleDownload && !looksLikePdfPath(url.pathname)) continue;
      if (embedded && attributes.type !== "application/pdf" && attributes.id !== "pdf" && !/\.pdf$/i.test(url.pathname)) continue;
      if (httpLink(url.href)) return url.href;
    } catch {}
  }
  return "";
}

async function resolvePagePdf(url, embedded = false) {
  const signal = AbortSignal.timeout(15000);
  try {
    const response = await fetch(url, { signal, credentials: embedded ? "omit" : "include" });
    const contentType = response.headers.get("content-type") || "";
    if (!response.ok) return "";
    if (/application\/pdf/i.test(contentType)) {
      await response.body?.cancel();
      return httpLink(response.url);
    }
    if (!/text\/html/i.test(contentType)) {
      await response.body?.cancel();
      return "";
    }
    const reader = response.body?.getReader();
    if (!reader) return "";
    const decoder = new TextDecoder();
    let html = "";
    try {
      while (html.length < 512 * 1024) {
        const { done, value } = await reader.read();
        if (done) break;
        html += decoder.decode(value, { stream: true });
        if (!embedded && /<\/head\s*>/i.test(html) && /citation_pdf_url/i.test(html)) {
          const hint = pdfPageLink(html, response.url, false);
          if (hint) return hint;
        }
      }
      return pdfPageLink(html + decoder.decode(), response.url, embedded);
    } finally {
      reader.cancel().catch(() => {});
    }
  } catch { return ""; }
}

async function findOpenScholarPdf(title) {
  const { results } = await collectWithDeadline([readOpenScholarPdf(title)], 1800);
  return results[0]?.value || "";
}

async function readOpenScholarPdf(title) {
  const normalizedTitle = normTitle(title);
  if (!normalizedTitle || !chrome.scripting) return "";
  const tabs = await chrome.tabs.query({
    url: ["https://scholar.google.com/scholar*", "https://scholar.google.com.hk/scholar*", "https://scholar.google.co.uk/scholar*"],
  }).catch(() => []);
  const { results } = await collectWithDeadline(tabs.filter((tab) => tab.id).map(async (tab) => {
    try {
      const [page] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        injectImmediately: true,
        func: () => Array.from(document.querySelectorAll(".gs_r.gs_or")).slice(0, 20).flatMap((entry) => {
          const heading = entry.querySelector(".gs_rt");
          const title = (heading?.querySelector("a")?.textContent || heading?.textContent || "").trim()
            .replace(/^(?:\[(?:PDF|HTML|CITATION)\]\s*)+/i, "");
          const links = Array.from(entry.querySelectorAll(".gs_ggs a, .gs_rt a"));
          return links.filter((link) => /^\s*\[PDF\]/i.test(link.textContent) || /\.pdf(?:[?#]|$)/i.test(link.href))
            .map((link) => ({ title, url: link.href }));
        }),
      });
      return page?.result || [];
    } catch { return []; }
  }), 1250);
  for (const entry of results.flatMap((result) => result.value || [])) {
    if (normTitle(entry.title) === normalizedTitle) {
      const pdf = httpLink(entry.url);
      if (pdf) return pdf;
    }
  }
  return "";
}

function scholarSearchUrl(title) {
  if (!title) return "";
  const query = new URLSearchParams({ q: `"${String(title).replace(/"/g, "")}"` });
  return `https://scholar.google.com/scholar?${query}`;
}

async function downloadFromArticlePages(cfg, doi, meta, landingUrl, error = "没有找到可直接下载的 PDF", sourcePages = []) {
  const doiPath = doi.split("/").map(encodeURIComponent).join("/");
  const supplied = chineseArticleLink(landingUrl);
  const chinese = supplied
    ? (await findOpenChineseArticle(meta.title, supplied.url)) || supplied
    : hasCJK(meta.title || "") ? await findOpenChineseArticle(meta.title) : null;
  const articleUrl = chinese?.url || httpLink(landingUrl) || `https://doi.org/${doiPath}`;
  const scholarPdf = await findOpenScholarPdf(meta.title);
  if (scholarPdf) {
    const check = await checkPdfUrl(scholarPdf, { timeoutMs: 8000 });
    if (check.ok) return downloadPdf({ url: scholarPdf, filename: buildFilename(cfg, meta, doi), skipVerify: true });
    const opened = await openDownloadSource(scholarPdf, describeCheck(check));
    if (opened.opened) return opened;
  }
  const pubmedLinks = await pubmedFullTextOf(parsePmid(meta.pmid));
  const paths = [...new Set([articleUrl, ...pubmedLinks, ...sourcePages]
    .flatMap((url) => url.startsWith("http://") ? [url.replace(/^http:/, "https:"), url] : [url])
    .map(httpLink).filter(Boolean))];
  const firstValid = await Promise.any([
    ...(chinese?.pdfUrl ? [chinese.pdfUrl] : []),
    ...paths.map(async (url) => (await resolvePagePdf(url)) || Promise.reject(new Error("未返回 PDF 链接"))),
  ].map(async (item) => {
    const publisherPdf = await item;
    const url = new URL(publisherPdf);
    // Cambridge Core accepts the PDF identifier without the trailing article title.
    const cambridgePath = url.origin === "https://www.cambridge.org"
      && url.pathname.match(/^(\/core\/services\/aop-cambridge-core\/content\/view\/[^/]+\/[^/]+\.pdf)\//i);
    if (cambridgePath) url.pathname = cambridgePath[1];
    const variants = [...new Set([url.href, publisherPdf])];
    return Promise.any(variants.map(async (candidate) => {
      const check = await checkPdfUrl(candidate, { timeoutMs: 8000 });
      if (!check.ok) throw new Error(describeCheck(check));
      return candidate;
    }));
  })).catch(() => "");
  if (firstValid) return downloadPdf({ url: firstValid, filename: buildFilename(cfg, meta, doi), skipVerify: true });
  if (chinese?.via === "wanfang" || chinese?.via === "baidu") {
    const opened = await openDownloadSource(articleUrl, error);
    return { ...opened, sourceLabel: chinese.via === "wanfang" ? "万方详情页" : "百度学术详情页" };
  }
  if (!doi) return { ok: false, error, scholarUrl: scholarSearchUrl(meta.title) };
  return { ok: false, error, scholarUrl: scholarSearchUrl(meta.title) };
}

async function openDownloadSource(url, error) {
  if (!url) return { ok: false, error };
  try {
    await chrome.tabs.create({ url, active: true });
    return { ok: false, blocked: true, opened: true, error };
  } catch {
    return { ok: false, blocked: true, opened: false, error };
  }
}

async function rememberHistory(result) {
  try {
    const { history = [] } = await chrome.storage.local.get({ history: [] });
    const entry = { doi: result.doi, title: result.meta.title, year: result.meta.year, journal: result.meta.journal, at: Date.now(), hasPdf: result.downloadable.length > 0 };
    const rest = history.filter((h) => h.doi !== entry.doi);
    await chrome.storage.local.set({ history: [entry, ...rest].slice(0, 50) });
  } catch {}
}

// ---------- PDF 真实性校验 ----------
// 很多"PDF 链接"在反爬/登录墙后面：chrome.downloads 会把 HTML 挑战页当文件存下来，
// 用户拿到一个打不开的 .pdf。下载前先读 5 个字节确认是不是 %PDF。
const pdfCheckCache = new Map(); // url -> {t, data}
const PDF_CHECK_TTL = 10 * 60 * 1000;

function describeCheck(c) {
  if ([401, 403, 429].includes(c.status)) return `该来源拒绝访问（HTTP ${c.status}）`;
  if (c.status === 404 || c.status === 410) return `该来源的 PDF 链接已失效（HTTP ${c.status}）`;
  if (c.kind === "html") return "该来源返回的是网页（反爬/登录/人机验证），不是 PDF";
  if (c.kind === "other") return "该链接返回的内容不是 PDF";
  return "无法确认是 PDF（网络错误或超时）";
}

async function checkPdfUrl(url, { timeoutMs = 12000 } = {}) {
  const hit = pdfCheckCache.get(url);
  if (hit && Date.now() - hit.t < PDF_CHECK_TTL) return { ...hit.data, cached: true };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let out;
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      // 带上站点 cookie：很多 PDF 直链要登录态，SW 默认不带跨站 cookie
      credentials: "include",
      headers: { Range: "bytes=0-4", Accept: "application/pdf,*/*" },
    });
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    let head = "";
    if (res.body) {
      const reader = res.body.getReader();
      const { value } = await reader.read();
      if (value) head = new TextDecoder("latin1").decode(value.slice(0, 5));
      reader.cancel().catch(() => {});
    }
    const kind = head.startsWith("%PDF") ? "pdf" : /html|text\/plain|json/.test(ct) ? "html" : "other";
    out = { ok: kind === "pdf", kind, status: res.status, contentType: ct, finalUrl: res.url };
  } catch (e) {
    out = { ok: false, kind: "unknown", status: 0, error: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
  if (out.ok) pdfCheckCache.set(url, { t: Date.now(), data: out });
  return out;
}

// ---------- 下载 ----------
function sanitizeFilename(name, maxLen = 120) {
  let s = String(name || "").replace(/[\\/:*?"<>|\r\n\t]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) s = "paper";
  return s.slice(0, maxLen).trim();
}

function firstAuthorLast(meta) {
  const a = (meta.authors || [])[0] || "";
  if (!a) return "";
  const parts = a.split(/\s+/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : a;
}

function buildFilename(cfg, meta, doi) {
  const author = firstAuthorLast(meta) || "Unknown";
  const year = meta.year || "";
  const title = sanitizeFilename(meta.title || doi, 90);
  let name = String(cfg.filenameTemplate || "{author}_{year}_{title}")
    .replace(/\{author\}/g, sanitizeFilename(author, 40))
    .replace(/\{year\}/g, sanitizeFilename(String(year), 8))
    .replace(/\{title\}/g, title)
    .replace(/\{doi\}/g, doi.replace(/[\\/:*?"<>|]/g, "_"));
  name = sanitizeFilename(name, 150) || "paper";
  return `${name}.pdf`;
}

async function downloadPdf({ url, filename, skipVerify = false }) {
  if (!url) return { ok: false, error: "没有 PDF 链接" };

  // 先确认是真 PDF；否则别把反爬 HTML 存成 .pdf（用户会拿到一个打不开的文件）
  if (!skipVerify) {
    const check = await checkPdfUrl(url);
    if (!check.ok) {
      // 站点挡住了 Service Worker 的直接请求：交给浏览器打开，用户可手动保存
      let opened = false;
      try {
        await chrome.tabs.create({ url, active: true });
        opened = true;
      } catch {}
      return {
        ok: false,
        blocked: true,
        opened,
        kind: check.kind,
        status: check.status,
        url,
        error: describeCheck(check),
      };
    }
  }

  try {
    const id = await chrome.downloads.download({ url, filename: filename || "paper.pdf", saveAs: false, conflictAction: "uniquify" });
    lastDownload = { id, url, filename, at: Date.now() };
    watchDownload(id, url);
    return { ok: true, id, filename, url };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// ---------- 下载结果监听（chrome.downloads 是异步的，失败必须回传给页面） ----------
const DOWNLOAD_ERRORS = {
  FILE_ACCESS_DENIED: "没有写入下载目录的权限：检查 Chrome 下载目录、Windows「受控文件夹访问」或杀毒软件",
  FILE_NO_SPACE: "磁盘空间不足",
  FILE_NAME_TOO_LONG: "文件名太长",
  FILE_NAME_INVALID: "文件名不合法",
  FILE_TOO_LARGE: "文件超出大小限制",
  SERVER_FORBIDDEN: "站点拒绝下载（HTTP 403）",
  SERVER_UNAUTHORIZED: "需要登录或订阅权限（HTTP 401）",
  SERVER_BAD_CONTENT: "服务器返回的内容不合法",
  NETWORK_FAILED: "网络中断",
  NETWORK_TIMEOUT: "网络超时",
  NETWORK_DISCONNECTED: "网络已断开",
  USER_CANCELED: "下载被取消",
  CRASH: "下载进程崩溃",
};

function describeDownloadError(code) {
  return DOWNLOAD_ERRORS[code] || `下载失败（${code || "未知原因"}）`;
}

async function broadcastToTabs(msg) {
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) if (t.id) chrome.tabs.sendMessage(t.id, msg).catch(() => {});
  } catch {}
}

function watchDownload(id, url) {
  const onChanged = (delta) => {
    if (delta.id !== id) return;
    const state = delta.state && delta.state.current;
    if (state !== "interrupted" && state !== "complete") return;
    chrome.downloads.onChanged.removeListener(onChanged);
    if (state === "complete") return;
    const code = (delta.error && delta.error.current) || "UNKNOWN";
    (async () => {
      const needBrowser = code === "SERVER_FORBIDDEN" || code === "SERVER_UNAUTHORIZED";
      let opened = false;
      if (needBrowser && url) {
        try { await chrome.tabs.create({ url, active: true }); opened = true; } catch {}
      }
      await broadcastToTabs({ type: "download-failed", code, message: describeDownloadError(code), opened, url });
    })();
  };
  chrome.downloads.onChanged.addListener(onChanged);
  setTimeout(() => chrome.downloads.onChanged.removeListener(onChanged), 120000);
}

// 自检：真下载一个极小 PDF，确认 Chrome 有写入下载目录的权限
async function selfTestDownload() {
  const pdf = "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";
  const url = "data:application/pdf;base64," + btoa(pdf);
  let id;
  try {
    id = await chrome.downloads.download({ url, filename: "lit-helper-下载测试.pdf", saveAs: false, conflictAction: "overwrite" });
  } catch (e) {
    return { ok: false, code: "START_FAILED", message: String((e && e.message) || e) };
  }
  const outcome = await new Promise((resolve) => {
    const to = setTimeout(() => resolve({ state: "timeout" }), 15000);
    const onCh = (d) => {
      if (d.id !== id) return;
      const st = d.state && d.state.current;
      if (st !== "complete" && st !== "interrupted") return;
      clearTimeout(to);
      chrome.downloads.onChanged.removeListener(onCh);
      resolve({ state: st, error: d.error && d.error.current });
    };
    chrome.downloads.onChanged.addListener(onCh);
  });
  if (outcome.state === "complete") return { ok: true, message: "下载权限正常，文件已保存" };
  if (outcome.state === "interrupted") return { ok: false, code: outcome.error || "UNKNOWN", message: describeDownloadError(outcome.error) };
  return { ok: false, code: "TIMEOUT", message: "测试下载超时（可能被安全软件拦截）" };
}

// ---------- RIS ----------
function risEscape(s) {
  return String(s || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

function buildRisText(items) {
  const list = Array.isArray(items) ? items : [items];
  const lines = [];
  for (const it of list) {
    const m = it.meta || it;
    if (!m) continue;
    lines.push("TY  - JOUR");
    for (const a of (m.authors || []).filter(Boolean)) lines.push(`AU  - ${risEscape(a)}`);
    if (m.title) lines.push(`TI  - ${risEscape(m.title)}`);
    if (m.journal) lines.push(`JO  - ${risEscape(m.journal)}`);
    if (m.year) lines.push(`PY  - ${risEscape(String(m.year))}`);
    if (m.doi || it.doi) lines.push(`DO  - ${risEscape(m.doi || it.doi)}`);
    const src = (it.downloadable && it.downloadable[0]) || (it.sources && it.sources[0]);
    if (src && (src.pdfUrl || src.url)) lines.push(`UR  - ${risEscape(src.pdfUrl || src.url)}`);
    lines.push("ER  - ", "");
  }
  return lines.join("\n");
}

async function downloadRis(items, filename = "references.ris") {
  const text = buildRisText(items);
  if (!text.trim()) return { ok: false, error: "没有可导出的条目" };
  const url = `data:text/plain;charset=utf-8,${encodeURIComponent(text)}`;
  try {
    const id = await chrome.downloads.download({ url, filename, saveAs: false });
    lastDownload = { id, url: "ris", filename, at: Date.now() };
    return { ok: true, id, filename };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// ---------- 消息 ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        case "get-config": return sendResponse({ ok: true, config: await getConfig() });
        case "set-config": {
          const patch = msg.config || {};
          if (patch.providers) patch.providers = { ...(await getConfig()).providers, ...patch.providers };
          await chrome.storage.local.set(patch);
          const merged = await getConfig();
          // 通知已打开的页面：自动探测开关等配置即时生效
          try {
            const tabs = await chrome.tabs.query({});
            for (const t of tabs) if (t.id) chrome.tabs.sendMessage(t.id, { type: "config-changed", config: merged }).catch(() => {});
          } catch {}
          return sendResponse({ ok: true, config: merged });
        }
        case "lookup": return sendResponse(await lookup(msg.doi, msg.opts));
        case "title-candidates": return sendResponse(await titleToCandidates(msg.query, { limit: msg.limit }));
        case "title-lookup": return sendResponse(await titleLookup(msg.query, { candidatesOnly: msg.candidatesOnly === true }));
        case "search-papers": return sendResponse(await searchPapers(msg.query, { page: msg.page, onlyOa: msg.onlyOa === true }));
        case "batch-lookup": return sendResponse({ ok: true, items: await batchLookup(msg.list) });
        case "download": {
          const cfg = await getConfig();
          const meta = msg.meta || {};
          return sendResponse(await downloadPdf({ url: msg.url, filename: msg.filename || buildFilename(cfg, meta, msg.doi || "") }));
        }
        case "check-pdf": return sendResponse({ ok: true, check: await checkPdfUrl(msg.url) });
        case "self-test": {
          const r = await selfTestDownload();
          return sendResponse({ ok: true, result: r });
        }
        case "download-best": {
          return sendResponse(await downloadBest(msg.doi, {
            preferredUrl: msg.preferredUrl, landingUrl: msg.landingUrl, meta: msg.meta, tryPage: msg.tryPage === true,
          }));
        }
        case "download-ris": return sendResponse(await downloadRis(msg.items, msg.filename));
        case "get-history": {
          const { history = [] } = await chrome.storage.local.get({ history: [] });
          return sendResponse({ ok: true, history });
        }
        case "open-panel": {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab?.id) return sendResponse({ ok: false, error: "没有活动标签页" });
          try {
            await chrome.tabs.sendMessage(tab.id, { type: "open-panel" });
            return sendResponse({ ok: true });
          } catch (e) {
            return sendResponse({ ok: false, error: "当前页无法注入（chrome:// 或受限页）" });
          }
        }
        default:
          return sendResponse({ ok: false, error: "unknown message: " + msg.type });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e && e.message || e) });
    }
  })();
  return true;
});

// 测试钩子（SW 全局，不影响页面）
self.__litTest = {
  lookup,
  batchLookup,
  downloadBest,
  titleToCandidates,
  titleLookup,
  scoreTitle,
  titleSimilarity,
  checkPdfUrl,
  downloadPdf,
  selfTestDownload,
  describeDownloadError,
  buildRisText,
  buildFilename: async (meta, doi) => buildFilename(await getConfig(), meta, doi),
  getLastDownload: () => lastDownload,
  normalizeDoi,
};
