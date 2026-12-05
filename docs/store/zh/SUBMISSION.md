# 商店提交通知单（Chrome Web Store + Microsoft Edge Add-ons）

[English](../SUBMISSION.md) | 中文

上传件与全部粘贴材料已备齐，照本单逐步执行即可。两商店共用同一上传件与同一套 listing 材料。

## 上传件（两商店同一包）

从 [Releases · extension-v0.8.4](https://github.com/clear2x/openbrowserharness/releases/tag/extension-v0.8.4) 下载：

- `OpenBrowserHarness-extension-v0.8.4.webstore.zip` — Chrome Web Store 上传件
- 同目录 `.zip`（解压版结构）— Edge Add-ons 上传件（Edge 接受同一 manifest 结构）

后续每个新版本：改三处版本号 → tag → CI 自动出包 → 回到两商店开发者后台「上传新版本」。若由 tag 触发的发版工作流失败，在 `main` 上修掉原因后手动触发「Extension release」工作流，它会按 `apps/extension/package.json` 中的版本发布当前代码树。

## 粘贴材料（全部现成，逐字段对应）

| 材料 | 位置 |
| --- | --- |
| 双语 listing 全字段（名称/类别/语言/描述） | [listing.zh.md](listing.md) |
| 权限理由逐项（12 项权限加主机权限） | [listing.zh.md](listing.md) 「逐权限论证」节（CWS 隐私权页签直接粘贴） |
| 商店图标（128×128，无 alpha） | [screenshots/store-icon-128.png](../screenshots/store-icon-128.png) |
| 商店 logo（300×300，Edge 必交） | [screenshots/store-logo-300.png](../screenshots/store-logo-300.png) |
| 大图（1400×560） | [screenshots/promo-marquee-1400x560.png](../screenshots/promo-marquee-1400x560.png) |
| 小图（440×280） | [screenshots/promo-tile-440x280.png](../screenshots/promo-tile-440x280.png) |
| 截图（每个 locale 4 张，1280×800，中英各一套） | [screenshots/shot-s1~s4(-en).png](../screenshots) |
| 隐私政策 URL（两商店都填） | `https://clear2x.github.io/openbrowserharness/en/reference/privacy` |
| 官网 / 支持页 | `https://clear2x.github.io/openbrowserharness/` · `https://github.com/clear2x/openbrowserharness/issues` |

## 一、Chrome Web Store（$5 一次性注册费）

1. **注册开发者**：打开 `https://chrome.google.com/webstore/devconsole/register`，用你的 Google 账号登录，缴 $5 一次性注册费（需一张信用卡；此步只能你本人操作）。
2. **上传**：开发者后台 → 「New item」→ 上传 `webstore.zip`。
3. **Store listing 标签**：按 [listing.zh.md](listing.md) 逐字段粘贴（描述填在英文 locale 下；另加简体中文 locale 粘贴中文文本）；上传商店图标、大图与截图。
4. **Privacy 标签**：
   - Privacy policy URL 粘贴上方链接；
   - 「Single purpose」填：*Run an AI agent that automates browsing on the pages the user directs it to*；
   - 权限理由逐项粘贴 [listing.zh.md](listing.md)「逐权限论证」各条；
   - 数据披露：勾选「does not sell / not used for unrelated purposes」，声明页面内容仅发送到用户自己配置的 LLM 端点。
5. **Distribution 标签**：公开（Public）；默认全球。
6. **Submit for review**。`debugger` 权限属深度审查项，首次审核通常 1–7 天；审核意见会发到注册邮箱，按意见补说明重提即可。

## 二、Microsoft Edge Add-ons（免费）

1. **注册开发者**：打开 `https://partner.microsoft.com/dashboard/registration`，用微软账号登录，开发者类型选 **Individual**（个人免费），完成手机/身份验证（此步只能你本人操作）。
2. **创建扩展**：Partner Center → 「Create a new extension」→ 上传 `.zip`（Edge 接受与 CWS 同构包）。
3. **Submissions 表单**：Name/Description 按 [listing.zh.md](listing.md)（Edge 中国区流量高，建议描述先中文）；Store logo（300×300）与宣传图同上；隐私政策 URL 同上。
4. **审核**：提交后 1–3 个工作日；状态在 Partner Center 的 Submission 页。
5. **版本更新**：概览 → Update → Replace（同一个 `.webstore.zip`）→ 向导各步沿用之前的答案 → 逐语言填 Store listings（见 [listing.zh.md](listing.md)）→ Publish → 下面的认证说明 → Publish。提交页会保留之前的答案但不保留认证说明；每次提交都必须填写，且要用真实键盘输入或粘贴（经无障碍层写入的值在页面重载后会丢）。

### Edge 认证说明（粘贴，2000 字符以内）

No account of ours is needed, but the agent needs an LLM endpoint: the tester enters their own API key (DeepSeek, Zhipu Coding Plan, or any OpenAI-compatible / Anthropic-protocol endpoint) in Settings > Models, or points the extension at a local Ollama server, which needs no credentials. Everything else works without a key. What it is: an LLM-driven browser agent. A task typed in the side panel runs through real page operations (navigate, click, type, scroll, read) driven by the Chrome DevTools Protocol on the tab the task targets; the debugger permission attaches only to that tab and detaches when the session ends. Update 0.8.9: game-mode preset (a big model reads the page, then hands play to the bundled local decision model, with a live per-round operation log in the chat); per-model memory release on the Local AI page; the plugin market is now data-only with no default source (prompt presets and links only - no catalog can install code); settings opens as a full-bleed page in the full-page workspace. Remote-code compliance: every evaluator (new Function / eval) was removed from the shipped bundles by a post-build pass; the only remaining one is in sandbox.js, the manifest-declared sandbox page for user-written plugins, per the MV3 user-supplied-code policy. All WASM and its JS glue ship in the package, and no script or module is fetched at runtime. Model files (ONNX weights, tokenizer/config JSON) are data, downloaded from huggingface.co or hf-mirror.com when the user installs a model, and run locally in a Web Worker. Permissions: the twelve already justified, plus tabGroups (group the tabs a task opens under one Agent group) and scripting (run one fixed bundled helper function in the target tab to read text or click a named element; no code is generated or passed as a string). declarativeNetRequest only redirects the sign-in callback for the local loopback address. Page content goes only to the user's own LLM endpoint; the developer collects no data.

## 三、版本更新节奏

之后每次发版（改版本号 → tag → CI 出包）：两商店后台分别「上传新版本」→ 复用既有 listing（仅更新"新版本说明"可选）→ 提交。更新审核通常快于首次。CWS 的特点：有待审提交期间「商品详情」页签为只读，图标与截图的更换要等那次审核结束；仅改商品详情（图标、截图、简介）会单独走一次审核，线上软件包不受影响；手工上传的商店图标会覆盖包内图标，品牌标识变更后若不手工替换，商店页面永远不会显示新图标。

## 审核风险与应对

- **`debugger` 权限**是两商店的共同深审点。应对已内建：权限理由明确「仅附加到任务目标标签页、会话结束即分离」；listing 与官网均强调「可见、可审批、日志可导出」。若被拒，回复审核邮件补充演示视频（可用探针录制的 GIF）即可。
- **远程代码拒审（0.8.4，2026-12-04）**：CWS 以「Manifest V3 产品包含远程托管代码」拒绝发布包。扫描看到的东西实际都跑不到——扩展页 CSP 同时挡住 `new Function` 与远程 `import()`——但三处字符串读起来就是远程代码机制：入口脚本里 loader 的 `eval(expr)`、transformers.js 的 onnxruntime CDN 默认地址（包内唯一指向 JS/WASM 的 URL）、以及十五个 bundle 里的 `new Function`。0.8.9 的做法是把这些字符串从产物里删掉，而不是解释它们：`apps/extension/scripts/harden-dist.mjs` 每次构建后运行，改写这些构造，若 `sandbox.js` 之外还有残留就让构建失败。市场同版本去掉了 plugin 类型与默认源（只搬数据、源由用户填写）。重新提审前先重建并确认校验行「no dynamic-code pattern left outside sandbox.js」，同时保持审核员说明里「只剩一个文件」的陈述属实。
- **首次提交建议**：先提 Edge（免费、快）验证 listing 措辞，再提 Chrome，降低 $5 后的来回修改成本。
