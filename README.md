# 全能小王（Lit Helper）· v0.2.12

> **按标题**或页面 DOI 查找全文 → 一键下载 PDF / 批量查询 / RIS 导出。
> 搜索使用公开的开放获取与元数据接口（Unpaywall、OpenAlex、Crossref、Semantic Scholar、Europe PMC）。
> 只使用开放获取与公开元数据接口（Unpaywall、OpenAlex、Crossref、Semantic Scholar、Europe PMC、DOAJ），不绕过付费墙。

## 安装

1. `chrome://extensions`（Edge：`edge://extensions`）→ 开发者模式 → 「加载解压缩的扩展」→ 选本目录 `lit-helper/`。
2. 点扩展图标 → 设置里填 **邮箱**（Unpaywall 必填，真实邮箱；OpenAlex 也会用它进礼貌池）→ 保存。
3. 打开出版社文章页 / PubMed / `doi.org` 页面 → 右下角「文」按钮会自动变成绿色 **PDF**（带来源数）→ 点开即可下载。
4. 没有页面可开时，直接在弹窗里**粘贴标题**查（中英文都可以）。

## 功能

- **PMID 与全文补查**：可输入 PMID 或 PubMed 链接，自动核对 DOI 和 PubMed 的免费全文入口。下载时还会校验索引返回的出版社或机构库页面，。

- **中文来源补查**：支持粘贴万方文章页，读取已打开的万方、百度学术和开放平台里的同题名结果，并提供中国科技论文在线及 ChinaXiv 检索入口。有可验证的 PDF 时直接保存，万方需要浏览器权限时打开对应详情。

- **识别谷歌学术全文**：下载时可使用已打开的谷歌学术结果中与论文题名匹配的 PDF 链接。

- **直接下载 PDF 链接**：可在弹窗中粘贴 PDF 直链并点击「查找并下载」，绕开文献索引匹配，校验 PDF 后保存。

- **独立文献搜索页**：从扩展弹窗点「打开文献搜索页」，按标题或关键词浏览结果，支持分页和「仅开放获取」筛选。也可以直接输入 DOI、含 DOI 的链接、arXiv 编号或 arXiv 链接。结果里可以打开来源或下载 PDF。
- **中文开放期刊**：中文搜索会查询 DOAJ，并尝试从期刊站点下载 PDF。DOAJ 有全文地址但没有 DOI 的记录也可以尝试下载。

- **下载前先验真**：很多"PDF 链接"在反爬后面（PMC 的 reCAPTCHA、Cell/PeerJ 的 403），
  `chrome.downloads` 会把 HTML 挑战页存成 `.pdf`，用户拿到打不开的文件。
  现在会先读 5 个字节确认 `%PDF`：
  - 真 PDF → 正常下载；
  - 是网页/被拒 → **不落盘**，自动在浏览器打开该来源，提示「请手动保存」。
- **一键下载会挑能用的源**：并行校验前 6 个来源，自动跳过被拦的（比如出版社 403），
  选中机构库/PMC 里真正能下的那个。
- **下载失败会告诉你原因**：`chrome.downloads` 是异步的，失败（如 `FILE_ACCESS_DENIED` 没有写盘权限、
  `SERVER_FORBIDDEN` 403、`NETWORK_TIMEOUT`）现在会回传到页面 toast；403/401 还会自动在浏览器打开。
- **自带「测试下载权限」**：弹窗设置里一键试下载 1KB 测试文件，区分"本机没权限"和"站点没权限"。
- **进页面自动查**：识别到 DOI（来自 `citation_doi` 或 URL）后在后台静默查询一次，不弹窗、不打扰；
  - 有免费全文 → 按钮变绿并显示来源数，点开即是结果（无需再点「查找」）；
  - 没有 → 按钮转灰，点开给「给作者索取邮件 / 科研通」兜底；
  - 可在设置里关闭（「进入论文页后自动查询」）。
- **按标题查找**：弹窗或页面面板里输入标题 → OpenAlex + Crossref 双路召回 → 归一化打分选 DOI → 再聚合 OA 来源。
  - 中文标题用字符 bigram 匹配（不依赖分词）；
  - 同分候选（同名不同版本）会标出歧义，让你二选一，不静默乱选。
- **页面识别**：`citation_doi` / `citation_title` / `citation_pdf_url` 等 meta、DOI URL、正文 DOI 兜底；
  正文扫到的 DOI 只用于手动触发，不参与自动查询（避免在普通网页上误发请求）。
- **聚合查询**：Unpaywall → OpenAlex → Crossref → Semantic Scholar → Europe PMC，去重排序（优先出版社版本）。
- **一键下载**：自动命名 `第一作者_年份_标题.pdf`（可在设置里改模板）。
- **批量查询**：粘贴 DOI 列表（每行一个，最多 100）→ 逐条查询 → 单条下载 / 全部下载 / 导出 RIS。
- **SPA 适配**：出版社站点路由切换后自动重新识别（URL 变化 800ms 防抖、按 DOI 去重）。
- **隐私**：配置与历史只存 `chrome.storage.local`，不上传任何数据。

## 使用边界（重要）

- ✅ 默认查询开放获取、作者存档和机构库，下载时也会检查出版社原文页。
- ✅ 机构订阅：如果你有学校/单位账号，用学校 WebVPN/EZproxy 登录后，出版社页面本身就能下（本插件不代理）；

## 文件结构

```
lit-helper/
├── manifest.json          MV3
├── background.js          OA 聚合 / 标题→DOI 消歧 / 下载 / RIS / 配置
├── content/content.js     页面 DOI 识别 + 自动探测 + 面板（含标题搜索）
├── popup.html/js          标题查询 + 批量查询 + 设置 + 历史
└── test/
    ├── mock-api-server.mjs  本地模拟 5 个 API + 标题检索
    ├── publisher-mock.html  带 citation_doi 的出版社页
    ├── paywalled-mock.html  无 OA 的页面
    ├── title-mock.html      没有 DOI、只有标题的页面
    └── e2e.mjs              Playwright 端到端
```

## 离线测试（不需要真实 API Key）

```powershell
node lit-helper/test/mock-api-server.mjs 8899
cd E:\逆向工程\ai搜题\_test; node ..\lit-helper\test\e2e.mjs
```

覆盖：自动探测（变绿/变灰、不弹窗）→ 点开即结果 → 一键下载（文件名/URL）→ **PDF 真伪校验（HTML 不落盘）**
→ **一键下载自动跳过被拦来源** → **下载失败原因映射 + 自检下载** → 标题查询（英文/中文/歧义/无匹配）
→ 无 DOI 页面内标题搜索 → 无 OA 兜底 → 关闭自动探测后的手动流程 → 批量 → RIS → DOI 规范化 → 弹窗标题查询。
当前结果：**30/30 通过**。

## 已知限制

- **反爬是最大变量**：PMC（reCAPTCHA）、Cell/Elsevier（403）、部分出版社（Cloudflare）会挡住直接下载。
  插件会自动尝试其他来源（机构库、bioRxiv、arXiv）；全被挡时会在浏览器打开，由你完成人机验证后手动保存。
- **"没有权限"分两种**：Chrome 下载栏的「失败 - 没有权限」= 本机写盘权限（受控文件夹访问/杀软/下载目录 ACL），
  用设置里的「测试下载权限」自检；网页上显示「没有权限/403」= 站点权限（付费墙/机构订阅），不是插件能解决的。
- 标题匹配阈值 0.72：低于阈值只给候选，不自动采用；同名论文会标歧义。
- OpenAlex 匿名请求共享 **$0.10/天/IP** 预算，校园网/NAT 下可能 429；填邮箱可进礼貌池，但仍建议按需查询（本扩展已做 6 小时 DOI 缓存）。
- 中文文献多数没有 OA 全文：能匹配到 DOI，但 Unpaywall/S2 未必有 PDF，这是数据源现状，不是插件问题。
- 查询是**渐进式**的：2 个源就绪或 12 秒即返回，慢源（Europe PMC 偶发 40s）不阻塞；结果是部分集合时不做缓存。
- 查询结果缓存在 Service Worker 内存（6 小时）；SW 被回收后首个页面会重新查一次。

## 路线图

- P1：机构代理模板（EZproxy/WebVPN URL 重写 + 登录态提示）、CORE 数据源；
- P1：PubMed/arXiv 页面无 DOI 时用 PMID/arXiv ID 反查；
- P2：影响因子/分区/引用数展示、作者主页/ResearchGate 作者版检索、中英文混合检索入口。
