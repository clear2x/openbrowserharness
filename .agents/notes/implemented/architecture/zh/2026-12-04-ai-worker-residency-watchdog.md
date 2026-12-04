# Agent Note：AI worker 驻留看门狗与共享 worker 超时护栏

状态：已实施

[English](../2026-12-04-ai-worker-residency-watchdog.md) | 中文

## 问题

每个在 AI worker 里加载过的本地模型都会驻留到 offscreen 文档消亡为止。各能力的卸载函数早就存在，但只有两个调用点会走到（int8/fp16 换装开关、用户手动删模型），没有任何调用触发过 `InferenceSession.release()`，而 transformers.js 系栈（embed、ASR、caption、chat）根本没有会话释放 API。哨兵 + 截图 OCR + `page_find_related` 一台机器全开时，每个热栈同时驻留——权重合计约 2.5–4 GB，还不含浏览器自身开销——用户实测 Edge 超过 10 GB。

三个加载行为又把稳态成本翻了几倍：

- `fetchOne` 先把下载分块全部累计、再合并一份，任何时刻都握着两份完整产物（913MB 的 int8 决策图瞬时约 1.8 GB）。
- 桥对任何一次调用超时都销毁 worker，哪怕 worker 上还挂着别的在飞调用——一次合理的慢推理就清空所有热栈，强制整轮多 GB 重载，而被销毁 worker 的堆还在等 GC。
- 加载期双驻留：整个 ONNX 文件先读进 JS `Uint8Array`，ORT 再把权重复制进自己的 WASM 堆。

## 决策

驻留从此是受管资源：worker 侧账本 + 纯策略 + manager 侧看门狗。

- **账本（worker）**：`ai-worker.ts` 把成功请求记到目录行上（`noteResident`，loadedAt/lastUsedAt/字节数取自目录声明体积）。decision 两行共享一个栈，所以只有解析命中的行（int8 优先）承担权重字节；`unload` 两行一起清。`memoryStatus` 回答账本；`unloadAll` 全清。只有成功请求才记账——失败的预热不得谎报驻留。
- **策略（纯函数）**：`memory-policy.ts` 规划一轮清扫，最久未用优先：空闲超过 `idleUnloadMs` 以 `idle` 理由卸载；总估算超出 `residentBudgetBytes` 时，仍然热着的栈以 `budget` 理由按 LRU 依次让位，直到总量合身。只有当最热栈单独都放不进预算时它才会被逐出。
- **看门狗（manager）**：`evictOnce` 读账本、跳过在飞安装、走既有 `unload` 动词执行计划，并把每次回收写进使用账本——卡片能解释模型为何变冷。限额是 `chrome-ai-runtime` 上经过校验的模块 Config（默认：空闲 300 秒、预算 1.5 GiB、轮询 30 秒）。1.5 GiB 默认值放得下 int8 决策栈（约 947 MB）加生成模型（约 581 MB）并留约 80 MB 余量；再热第三个就挤掉最久未用的。
- **真释放**：`unloadDecisionStack` 与新增的 `unloadOcrSessions` 调 `ort.InferenceSession.release()`，把「只丢 JS 引用、等一个在这个体积上从不及时的 GC」的 WASM 堆副本真正交还。transformers.js 系栈仍然只丢引用；对它们，worker 回收是唯一的即时回收路径，所以手动全部释放（`aiLocal.releaseMemory`）先清栈、再在 worker 空闲时将其终止。忙碌的 worker 不动——在飞推理先跑完。
- **超时护栏（桥）**：超时只在「超时的调用是最后一个 pending」时才销毁 worker。以前排在一次合理慢推理后面的调用会被陪葬；现在 worker 继续服务兄弟调用，超时的调用带着全新预算在同 worker 上重试。真卡死的 worker（超时调用是唯一 pending）仍走销毁重试恢复，崩溃路径不变。
- **流式安装**：`ModelBytesStore` 新增可选 `writer` 缝；`opfsModelStore` 用 OPFS `createWritable` 实现，`installModel` 优先走它，下载分块随到随落盘。没有 writer 的存储（测试替身）保持累计后一次 put。体积校验与 manifest 最后发布的契约不变；体积不符的流先 abort 自己再试下一个 URL。

## 后果

- `unloadDecisionStack` 因 `release()` 是异步的而改为 `Promise<void>`；原先同步卸载的调用点现在需要 await。
- 卸载与在飞推理竞态可能让那一单次推理失败——worker 在 await 间是单线程的，输掉的调用方拒绝返回、下次使用时重载。这与换装开关卸载一直以来的影响面相同。
- 驻留数字是估算（声明产物体积），不是实测堆大小。worker 没有可用的堆仪表；在这些体积上权重占绝对主导，估算对权重是精确的。
- `releaseAllMemory` 在无 worker 或 worker 忙碌时如实回报 `recycled: false`——这个标志陈述的是「终止了什么」，不是「调用方想要什么」。
- 面板「本地 AI」卡渲染驻留区（`aiLocal.memory`）与手动释放按钮；非驻留行隐藏，驻留行显示体积与新鲜度。

## Alternatives considered

- **按实测堆大小而非声明体积做预算**：worker 上下文没有可用的堆仪表（`performance.memory` 只在 window 暴露），要实测就得把模型搬回 window 上下文或加原生探针——两者都会重新打开 worker 边界本来要防的主上下文卡死。声明体积对权重是精确的，而在这些产物体积上权重占绝对主导。
- **按能力优先级而非 LRU 逐出**：固定优先级表（决策高于生成高于 OCR…）符合哨兵优先的产品视角，但优先级已经由用户跑了哪些功能表达出来；LRU 加预算不需要再维护一张可调阶梯就能到达同样的结果。
- **用 worker 回收代替逐栈软卸载**：回收立即清空一切，但每轮清扫都丢掉所有热栈，在哨兵 5 秒一跳的节奏下反复触发数百 MB 重载。软卸载加 `release()` 保住热的决策栈；回收留给手动释放与最后兜底。
- **预算做成设置项**：限额确实随部署变化，但没有用户提出要调，卡片也已解释策略；模块 Config 延续「可变值必须是经过校验的 Config」的规则，不再多开一个设置面。
