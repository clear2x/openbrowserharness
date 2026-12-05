# Store submission runbook (Chrome Web Store + Microsoft Edge Add-ons)

English | [中文](zh/SUBMISSION.md)

The upload artifact and every paste-ready text are prepared; execute the steps in order. Both stores share the same artifact and listing materials.

## The artifact (same package for both stores)

Download from [Releases · extension-v0.8.4](https://github.com/clear2x/openbrowserharness/releases/tag/extension-v0.8.4):

- `OpenBrowserHarness-extension-v0.8.4.webstore.zip` — the Chrome Web Store artifact
- The sibling `.zip` (unpacked layout) — the Edge Add-ons artifact (Edge accepts the same manifest layout)

For every later release: bump the three version fields → tag → CI builds the packages → upload the new version in each store's developer console. If the tag-triggered release workflow fails, fix the cause on `main` and dispatch the "Extension release" workflow there; it publishes the current tree under the version in `apps/extension/package.json`.

## Paste materials (all ready, field by field)

| Material | Location |
| --- | --- |
| Bilingual listing fields (name/category/language/description) | [listing.md](listing.md) |
| Per-permission justifications (12 permissions plus host permissions) | [listing.md](listing.md) 「Permission justifications」section (paste straight into the CWS Privacy tab) |
| Store icon (128×128, no alpha) | [screenshots/store-icon-128.png](screenshots/store-icon-128.png) |
| Store logo (300×300, required by Edge) | [screenshots/store-logo-300.png](screenshots/store-logo-300.png) |
| Marquee (1400×560) | [screenshots/promo-marquee-1400x560.png](screenshots/promo-marquee-1400x560.png) |
| Small promo tile (440×280) | [screenshots/promo-tile-440x280.png](screenshots/promo-tile-440x280.png) |
| Screenshots ×4 per locale (1280×800, zh and en sets) | [screenshots/shot-s1~s4(-en).png](screenshots) |
| Privacy policy URL (both stores) | `https://clear2x.github.io/openbrowserharness/en/reference/privacy` |
| Website / support | `https://clear2x.github.io/openbrowserharness/` · `https://github.com/clear2x/openbrowserharness/issues` |

## 1. Chrome Web Store ($5 one-time registration fee)

1. **Register the developer**: open `https://chrome.google.com/webstore/devconsole/register`, sign in with your Google account, and pay the one-time $5 fee (a card is required; only you can do this step).
2. **Upload**: developer console → 「New item」→ upload `webstore.zip`.
3. **Store listing tab**: paste [listing.md](listing.md) field by field (description under the English locale; add the Simplified Chinese locale and paste the zh texts); upload the store icon, the marquee, and the screenshots.
4. **Privacy tab**:
   - Paste the privacy policy URL from above;
   - 「Single purpose」: *Run an AI agent that automates browsing on the pages the user directs it to*;
   - Paste each entry of [listing.md](listing.md)'s「Permission justifications」;
   - Data disclosures: check「does not sell / not used for unrelated purposes」and declare that page content goes only to the user's own configured LLM endpoint.
5. **Distribution tab**: Public; worldwide by default.
6. **Submit for review**. The `debugger` permission is a deep-review item; first review usually takes 1–7 days. Review feedback lands in the registered inbox; reply with extra material and resubmit.

## 2. Microsoft Edge Add-ons (free)

1. **Register the developer**: open `https://partner.microsoft.com/dashboard/registration`, sign in with your Microsoft account, pick **Individual** (free), and complete phone/identity verification (only you can do this step).
2. **Create the extension**: Partner Center → 「Create a new extension」→ upload the `.zip` (Edge accepts the CWS-shaped package).
3. **Submissions form**: Name/Description from [listing.md](listing.md) (Edge's China traffic is heavy, so lead with the Chinese description); the store logo (300×300) and promo images as above; the privacy policy URL as above.
4. **Review**: 1–3 business days after submission; status lives on Partner Center's Submission page.
5. **Updates**: Overview → Update → Replace (the same `.webstore.zip`) → the wizard steps keep their earlier answers → Store listings per language (see [listing.md](listing.md)) → Publish → the certification notes below → Publish. The submission page keeps the earlier answers but not the notes; they are required on every submission and must be typed or pasted with real key input (a value written through the accessibility layer is dropped on reload).

### Edge certification notes (paste, under 2,000 characters)

No account of ours is needed, but the agent needs an LLM endpoint: the tester enters their own API key (DeepSeek, Zhipu Coding Plan, or any OpenAI-compatible / Anthropic-protocol endpoint) in Settings > Models, or points the extension at a local Ollama server, which needs no credentials. Everything else works without a key. What it is: an LLM-driven browser agent. A task typed in the side panel runs through real page operations (navigate, click, type, scroll, read) driven by the Chrome DevTools Protocol on the tab the task targets; the debugger permission attaches only to that tab and detaches when the session ends. Update 0.8.9: game-mode preset (a big model reads the page, then hands play to the bundled local decision model, with a live per-round operation log in the chat); per-model memory release on the Local AI page; the plugin market is now data-only with no default source (prompt presets and links only - no catalog can install code); settings opens as a full-bleed page in the full-page workspace. Remote-code compliance: every evaluator (new Function / eval) was removed from the shipped bundles by a post-build pass; the only remaining one is in sandbox.js, the manifest-declared sandbox page for user-written plugins, per the MV3 user-supplied-code policy. All WASM and its JS glue ship in the package, and no script or module is fetched at runtime. Model files (ONNX weights, tokenizer/config JSON) are data, downloaded from huggingface.co or hf-mirror.com when the user installs a model, and run locally in a Web Worker. Permissions: the twelve already justified, plus tabGroups (group the tabs a task opens under one Agent group) and scripting (run one fixed bundled helper function in the target tab to read text or click a named element; no code is generated or passed as a string). declarativeNetRequest only redirects the sign-in callback for the local loopback address. Page content goes only to the user's own LLM endpoint; the developer collects no data.

## 3. The update cadence

Every later release (bump versions → tag → CI builds): upload the new version in each console → reuse the existing listing (a "what's new" note is optional) → submit. Update reviews usually run faster than first ones. CWS specifics: while a submission is pending review, the Store listing tab is read-only, so icon and screenshot changes wait for that review to finish; a listing-only change (icon, screenshots, description) goes through review on its own and leaves the live package in place; and an uploaded store icon overrides the package icon, so a new brand mark never reaches the store page until the icon is replaced by hand.

## Review risks and responses

- **The `debugger` permission** is the shared deep-review item in both stores. The response is built in: the permission justifications say "attach only to the tab a task targets, detach when the session ends", and the listing and site both stress "visible, approvable, exportable logs". If rejected, reply to the review email with a demo video (the probe family can record one).
- **Remote-code rejection (0.8.4, 2026-12-04)**: CWS rejected the package for "Manifest V3 product contains remotely hosted code". Nothing the scan saw was reachable — the extension-page CSP blocks `new Function` and remote `import()` alike — but three strings read as remote-code machinery: the loader's `eval(expr)` inside an entry script, the transformers.js onnxruntime CDN default (the package's only URL serving JS/WASM), and `new Function` in fifteen bundles. 0.8.9 answers by removing the strings, not by explaining them: `apps/extension/scripts/harden-dist.mjs` runs after every build, rewrites those constructs, and fails the build if any survives outside `sandbox.js`. The market lost its plugin kind and its default source in the same release (data-only, user-supplied source). Before resubmitting, rebuild and confirm the verifier's "no dynamic-code pattern left outside sandbox.js" line, and keep the reviewer notes' "exactly one file" claim true.
- **First-submission advice**: submit Edge first (free, fast) to validate the listing wording, then Chrome, to avoid iterating against the $5 fee.
