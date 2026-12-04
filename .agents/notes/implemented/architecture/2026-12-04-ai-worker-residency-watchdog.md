# Agent Note: AI worker residency watchdog and the shared-worker timeout guard

Status: implemented

English | [中文](zh/2026-12-04-ai-worker-residency-watchdog.md)

## Problem

Every local model loaded inside the AI worker stayed resident for the whole offscreen document's life. The per-capability unload functions existed, but only two call sites reached them (the int8/fp16 install switch and explicit user removal), no call ever invoked `InferenceSession.release()`, and the transformers.js stacks (embed, ASR, caption, chat) have no session-release API at all. A machine running the sentinel plus snapshot OCR plus `page_find_related` accumulated every warm stack simultaneously — roughly 2.5–4 GB of weights before browser overhead — and users observed Edge exceeding 10 GB.

Three loader behaviors multiplied the steady-state cost:

- `fetchOne` accumulated every download chunk and then a merged copy, holding two full artifact copies (about 1.8 GB transient for the 913 MB int8 decision graph).
- The bridge terminated the worker on ANY call timeout, even when other calls were still pending on it, so one legitimately slow inference wiped every warm stack and forced a full multi-GB reload while the discarded worker's heap waited on GC.
- Load-time residency doubled: the whole ONNX file was read into a JS `Uint8Array` before ORT copied the weights into its WASM heap.

## Decision

Residency is now a managed resource with a worker-side ledger, a pure policy, and a manager-side watchdog.

- **Ledger (worker)**: `ai-worker.ts` credits a successful request to its catalog row (`noteResident`, loadedAt/lastUsedAt/estimated bytes from the catalog's declared sizes). The decision rows share one stack, so only the resolved row (int8 first) carries the weight bytes; `unload` clears both rows. `memoryStatus` answers the ledger; `unloadAll` sweeps everything. Only successful requests update the ledger — a failed warm must not report residency it never received.
- **Policy (pure)**: `memory-policy.ts` plans one sweep, least-recently-used first: idle past `idleUnloadMs` leaves with the `idle` reason; while the total estimate exceeds `residentBudgetBytes`, still-warm stacks leave with the `budget` reason until the estimate fits. The most recently used stack is evicted only when it alone cannot fit the budget.
- **Watchdog (manager)**: `evictOnce` reads the ledger, skips in-flight installs, executes the plan through the existing `unload` verb, and records every eviction in the usage ledger so the card can explain why a model went cold. The limits are validated module config on `chrome-ai-runtime` (defaults: 300 s idle, 1.5 GiB budget, 30 s sweep). The 1.5 GiB default admits the int8 decision stack (~947 MB) plus the chat model (~581 MB) with ~80 MB of slack; anything warmer on top forces the oldest-use stack out.
- **Real release**: `unloadDecisionStack` and the new `unloadOcrSessions` call `ort.InferenceSession.release()`, freeing the WASM heap copies that a JS reference drop alone left to a GC that never promptly ran at this artifact size. The transformers.js stacks still unload by reference drop; for them the worker recycle is the only immediate reclamation, so manual full release (`aiLocal.releaseMemory`) sweeps the stacks and then terminates an idle worker. A busy worker is left alive — its in-flight inference finishes first.
- **Timeout guard (bridge)**: a timeout now terminates the worker only when the timed-out call was the last pending one. Calls queued behind a legitimately slow inference previously died with it; now the worker keeps serving its siblings and the timed-out call retries on the same worker with a fresh budget. A wedged worker (the timed-out call is the only one) still gets the discard-and-retry recovery, and the crash path is unchanged.
- **Streaming install**: `ModelBytesStore` gained an optional `writer` seam; `opfsModelStore` implements it over OPFS `createWritable`, and `installModel` prefers it so download chunks land in the store as they arrive. Stores without a writer keep the accumulate-then-put path. Size verification and the manifest-last publication contract are unchanged; a mismatched stream aborts its writer before the next URL is tried.

## Consequences

- `unloadDecisionStack` is asynchronous (`Promise<void>`) because `release()` is; callers that unloaded synchronously now await.
- An unload racing an in-flight run can fail that one run — the worker is single-threaded across awaits, and the losing caller rejects and reloads on its next use. This is the same blast radius the install-switch unload always had.
- The residency numbers are estimates (declared artifact sizes), not measured heap sizes. Workers expose no usable heap gauge; the estimates are exact for the weights, which dominate at these artifact sizes.
- `releaseAllMemory` reports `recycled: false` when no worker is live or one is busy — the flag states what was terminated, not what the caller wanted.
- The panel's 本地 AI card renders the residency section (`aiLocal.memory`) with a manual release button; idle rows are hidden, resident rows show size and freshness.

## Alternatives considered

- **Measured heap budgets instead of declared-size estimates**: worker contexts expose no usable heap gauge (`performance.memory` is window-only), so enforcing on measurements would require porting models back to a window context or adding native probes — both re-open the main-context stall the worker boundary exists to prevent. Declared sizes are exact for the weights, which dominate at these artifact sizes.
- **Evicting by capability priority instead of LRU**: a fixed priority list (decision above chat above OCR…) matches the sentinel-first product view, but priority is already expressed by which features the user runs; LRU plus the budget reaches the same outcome without a second tunable ladder to maintain.
- **Recycling the worker instead of per-stack soft unload**: recycling frees everything immediately but drops every warm stack on every sweep, forcing multi-hundred-MB reloads under the sentinel's 5-second tick. Soft unload with `release()` keeps the hot decision stack warm; recycle stays the manual-release and last-resort path.
- **A UI settings knob for the budget**: the limits are deployment-varying, but no user asked to tune them and the card already explains the policy; module Config keeps the rule that tunables are validated config without adding a settings surface.
