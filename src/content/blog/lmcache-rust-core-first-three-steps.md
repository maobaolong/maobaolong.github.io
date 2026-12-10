---
title: "LMCache 迁入 Rust 的前三步：从能 import 到读路径真的更快"
description: "从 KV Cache 和一次请求讲起，追踪 Rust wheel、ObjectKeyBatch、DRAM L1 和 Python 之间的边界，并复盘一次先变慢再变快的性能优化。"
publishedAt: 2026-12-10
category: "AI Infra"
tags: [lmcache, rust, python, kv-cache, performance]
author: "毛宝龙"
readingTime: "14 min"
featured: true
draft: false
---

<p><a href="/en/blog/lmcache-rust-core-first-three-steps/" data-language-toggle>Read in English</a></p>

把缓存索引搬到 Rust 后，直接调用新索引确实更快。可服务切到 Rust L1 的第一版，完整读锁路径反而比 Python 慢了约 3–6 倍。原因藏在这样一串动作里：Python 先把一批 key 拆开再组装，Rust 查完表，Python 又为命中结果重新造了一批对象。真正的加速从减少这些工作开始。

本文按 2026 年 12 月 10 日的代码快照展开。[#6973](https://github.com/LMCache/LMCache/pull/6973) 已合并，提供 Rust bootstrap。前三步的实现分别在 [#7350](https://github.com/LMCache/LMCache/pull/7350)、[#36](https://github.com/maobaolong/LMCache/pull/36) 和 [#37](https://github.com/maobaolong/LMCache/pull/37) 的叠加 Draft 中。下文的 Step 3 代码与实测固定在 [`6d2ac2fe`](https://github.com/maobaolong/LMCache/commit/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288)。Python DRAM L1 仍是默认。

<figure style="margin:1.65rem 0">
  <video style="display:block;width:100%;height:auto;border-radius:12px" controls playsinline preload="metadata" width="1280" height="720" poster="/videos/blog/lmcache-rust-core/00-intro-zh.webp" aria-label="LMCache Rust core 前三步的中文动画讲解">
    <source src="/videos/blog/lmcache-rust-core/lmcache-rust-core-zh.mp4" type="video/mp4">
    <track kind="captions" src="/videos/blog/lmcache-rust-core/captions-zh.vtt" srclang="zh" label="中文字幕">
    <track kind="chapters" src="/videos/blog/lmcache-rust-core/chapters-zh.vtt" srclang="zh" label="章节">
  </video>
  <figcaption>中文 AI 旁白 · 7 分 40 秒。沿同一个请求看清 wheel、key batch、Rust L1 和性能反转。<a href="/en/blog/lmcache-rust-core-first-three-steps/" data-language-toggle>切换英文旁白版</a></figcaption>
</figure>

## 1. 模型已经算过的前缀，为什么还要再算一次

想象两个请求先后带着同一份报告。一个问结论，一个问风险。报告的开头相同，后面的提问不同。

模型第一次读这段前缀时，Transformer 的 attention 层会为输入 token 计算 Key 和 Value 数组。后续 token 的 attention 会用到这些数组。推理引擎把它们存起来，这便是 **KV Cache**。LMCache 可以保存其中可复用的块。当新请求命中同一个兼容前缀，推理引擎就能加载已有的数组，减少前缀的重复计算。

这里有两个容易混淆的“key”。**Attention 的 Key** 是模型在 GPU 上算出的数组。**Cache key** 则是存储层用来找块的身份。下面要迁移的是管理 cache key、读写状态和主机内存位置的那段 CPU 工作。

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/01-kv-zh.webp" width="1280" height="720" alt="两个请求共享报告前缀，问题不同，前缀可以命中已有 KV Cache" loading="lazy">
  <figcaption>请求 A、B 共享报告前缀。LMCache 复用的是匹配块中已经计算的状态。</figcaption>
</figure>

## 2. 为什么是 Rust，为什么还需要 Python 和 C++

LMCache 的 MP server 跟推理引擎分开运行。L1 是这个服务最先查询的一层存储，可以放在主机 DRAM，也就是 CPU 一侧的内存。GPU 模型有它自己的工作内存，LMCache L1 管的是这个服务里的第一层存储。

在 Python 版本中，服务每次收到一批查询，都要用 Python 对象表示 key、跟踪读写状态、找到内存里的块。字节已经算好了，但管理它们还要付对象创建、hash、引用计数和扫描的成本。把索引和分配状态放到 Rust，允许核心按批在连续的 native 数据上做这些工作，也减少常驻的 Python 对象。

路线的原型同时试过 Rust 和 C++，两者都能让原生索引显著提速。Rust 的选择主要来自所有权、编译期并发检查、Cargo 和 PyO3 集成。Rust 的原生执行也允许批操作在适当的边界释放 CPython 的 GIL。锁竞争、分配成本和语言边界仍然存在，需要逐项测量。

| 层 | 负责什么 |
| --- | --- |
| **Python** | 当前的 MP 服务编排、StorageManager 和控制器。用户自定义的 eviction、store、prefetch 策略和 L2 存储适配器继续有 Python 接口。 |
| **Rust** | 第三步的 L1 索引、读写状态和内存池内部的分配。 |
| **C++ / CUDA** | 沿用已有 GPU kernel、设备传输和与厂商库相连的代码。 |

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/02-layers-zh.webp" width="1280" height="720" alt="Python 服务编排、Rust CPU 存储核心、C++ 和 CUDA 设备代码三层" loading="lazy">
  <figcaption>把设备和存储控制分开，才能在重用 CUDA 路径的同时替换 CPU 侧索引。</figcaption>
</figure>

## 3. 第一步 · 先把 Rust 做成 Python 能装的模块

Python 的 `import` 也可以加载编译后的扩展。这里没有启动第二个 Rust 服务。仓库新建了 `rust/core` crate，Cargo 编译它，PyO3 提供绑定。构建脚本通过 `setuptools-rust` 把它装进 LMCache wheel，对 Python 暴露为 `lmcache.v1.common._rust_core`。Linux 和 macOS 的 Python 扩展通常都以带 ABI 标签的 `.so` 文件出现在包内。

```python
RustExtension(
    "lmcache.v1.common._rust_core",
    path="rust/core/Cargo.toml",
    binding=Binding.PyO3,
    cargo_manifest_args=["--locked"],
)
```

源码构建可以显式设 `LMCACHE_BUILD_RUST_CORE=1`。默认源码安装还能沿用 Python 路径。第一步的另一个交付是用装好的 wheel 做加载和身份契约测试，并确保从源码包能拿到 Cargo 配置和锁文件。 [构建配置](https://github.com/LMCache/LMCache/blob/ed3582e6e3a71a4eed7aa87ac39bd1d11e24e246/setup.py#L125-L151) · [Step 1](https://github.com/LMCache/LMCache/pull/7350)

| 构建路线 | 已知边界 |
| --- | --- |
| Apple Silicon CPU | macOS 14+，ARM64，CPython 3.12 的 wheel。Step 3 的安装、功能和性能比较在 Apple Silicon CPU 上完成。 |
| Linux CUDA | 发布矩阵面向 x86-64 和 ARM64，构建配置覆盖常规 CPython 3.10–3.14 和 3.14 free-threaded 的 CUDA wheel。Step 1 的 wheel 构建和模块加载与 Step 3 的 CUDA DMA 功能验收是两项独立验证。 |
| 源码 / 其它平台 | 是否能加载这份扩展取决于平台、构建依赖与当前 wheel。这里的 macOS CPU 验证没有覆盖 Intel Mac、Windows 或 CUDA 传输。 |

[Linux 发布矩阵](https://github.com/LMCache/LMCache/blob/ed3582e6e3a71a4eed7aa87ac39bd1d11e24e246/.github/workflows/build_main_artifacts.yml#L23-L85) · [Apple Silicon 工作流](https://github.com/LMCache/LMCache/blob/ed3582e6e3a71a4eed7aa87ac39bd1d11e24e246/.github/workflows/build_cpu_artifacts.yml#L173-L292) · [PyO3](https://pyo3.rs/)

## 4. 第二步 · 一个 batch 一次带过语言边界

`ObjectKeyIdentity` 保存 cache key 的身份字段。除了 chunk hash，还有 model、KV rank、object group、salt 和身份 tags。这样的边界能让相同哈希在不同模型、分片或隔离范围下继续指向不同对象。

加入 `ObjectKeyBatch` 后，同一个组可以只存一份上下文，chunk hash 紧凑地放在同一块批次存储里。按序取元素时可以生成一个 identity，Rust 查表时则可以直接借用批次里的 key。到这一步，Python 的 `ObjectKey` 和适配器使用的 `extra_attributes` 仍兼容原来的调用点。真正的 L1 实现到第三步才消费这些类型。 [Step 2](https://github.com/maobaolong/LMCache/pull/36) · [批次实现](https://github.com/maobaolong/LMCache/blob/b9e2919c551175966760496acb181a3d9a383e3b/rust/core/src/object_key_batch.rs)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/04-keys-zh.webp" width="1280" height="720" alt="一个 ObjectKeyBatch 中多个哈希复用身份上下文，Rust 借用 key 查找" loading="lazy">
  <figcaption>共享上下文和借用 key 是热路径可以节省的部分。异构输入保留按 identity 转换的路径。</figcaption>
</figure>

## 5. 第三步 · 从配置读到一次真实的 L1 命中

### 5.1 工厂是换实现的位置

在 MP server 中，可以用一条 DRAM 配置选择 Rust。下面的配置片段要求 wheel 或源码构建已经带上扩展。

```sh
--l1-manager '{"type":"DRAM","tag":"_default","size_gb":8,"implementation":"rust"}'
```

Python 工厂在初始化时选择 `RustDramL1Manager`。从外面看，它还是 StorageManager 调用的一个 L1。这个 adapter 在内部创建 native `RustDramL1`，并把容量、对齐和 TTL 传进去。它也持有平台分配的 host buffer，Rust 在 buffer 的容量内管理分配偏移。当前 opt-in 针对固定大小的私有 DRAM pool。 [配置与工厂](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/factory.py#L21-L47) · [桥接层](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/rust_dram.py#L195)

### 5.2 请求如何穿过这条线

1. vLLM 处理相同前缀时，connector 把缓存 lookup 交给 LMCache MP server。提交给 LMCache 的是这条请求的缓存查询，模型的 forward 仍由引擎执行。
2. Python handler 调用 `StorageManager.submit_prefetch_task`。`PrefetchController._lock_l1_keys` 遍历请求的 key rows。Rust L1 提供只探测并锁住命中的接口。
3. `RustDramL1Manager` 把 row 放进 native batch，调用扩展对象上的 `reserve_prefetch_hits`。Rust 查 resident index、取读锁并记录预取状态，按 key 顺序返回一组布尔值。
4. 到真正的 retrieve，`read_prefetched_results` 取得可以读的对象。单 L1 全命中时，`_read_ordered_views` 可以直接取得按序的内存视图。读完经 `finish_read_prefetched` 释放读锁。GPU transfer 继续经过已有路径。

这条线在代码上非常窄：

```python
hits = self._core.reserve_prefetch_hits(
    self._batch(keys, reuse_read_batch=True),
    validate_read_locks(read_locks),
)
```

`self._core` 是从 `_rust_core` import 进来的 `RustDramL1`。在 Rust 文件里，`#[pymodule]` 注册了 `ObjectKeyIdentity`、`ObjectKeyBatch`、`RustDramL1` 和 `MemoryHandle`。调用上面的 Python 方法时，PyO3 取出 native 对象和参数，再运行 Rust 方法。 [Server lookup](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/multiprocess/modules/lookup.py#L580) · [Prefetch controller](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/storage_controllers/prefetch_controller.py#L1354) · [模块导出](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/rust/core/src/lib.rs#L12-L18) · [Rust 命中与加锁](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/rust/core/src/dram_l1.rs#L633)

下面是 Rust 方法的节选。`py.detach` 让这段批量查找和加读锁的工作脱离 Python 解释器执行。每个 key 对应一个布尔值，返回时由 PyO3 转成 Python 列表。

```rust
py.detach(|| {
    // …
    batch.keys().map(|key| {
        let Some(entry) = resident.get_mut(&key) else {
            return false;
        };
        entry.lock_read(now, self.read_ttl, count);
        entry.prefetched = true;
        // …
        true
    }).collect()
})
```

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/06-route-zh.webp" width="1280" height="720" alt="请求经过 vLLM、MP Server、StorageManager、PrefetchController、Python 桥接类，最终抵达 Rust DRAM L1" loading="lazy">
  <figcaption>控制流从右下的 PrefetchController 往左调用。KV payload 不会沿这串查找方法来回复制。</figcaption>
</figure>

### 5.3 删掉 key 以后，为什么还能读原来的 tensor

索引里的 entry 决定 key 是否已写完、能否读、当前还有多少读锁。Rust allocator 则跟踪 pool 中的偏移和可重用空间。两者和内存的物理寿命相关，但有不同的责任。

Python 得到读结果时先拿到一份 **lease**。就算日后索引删掉 key，只要这个 lease 还活着，allocator 就不能取回块。真的访问 tensor 或 byte view 时才创建 Python 视图，`torch.frombuffer` 指向原有的字节。Python 导出的 buffer owner 持有 pool 和 native handle，派生 tensor 也能通过 storage 保留这块内存。最后一个引用释放后，allocator 才能复用位置。测试覆盖了 L1 已经关闭、代码随后才访问 tensor 的情况。 [读视图实现](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/rust_dram.py#L131) · [租约测试](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/tests/v1/distributed/l1_manager/test_rust_dram_config.py) · [`torch.frombuffer`](https://docs.pytorch.org/docs/stable/generated/torch.frombuffer.html)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/07-lease-zh.webp" width="1280" height="720" alt="块从保留、发布、删除索引到视图释放之后重新分配" loading="lazy">
  <figcaption>读锁保护可见性和访问时序。lease 保证旧视图仍指向它原来的内存。</figcaption>
</figure>

## 6. 为什么核心基准更快，接到服务却变慢

先看两种计时里装了什么。单测式核心微基准直接把已经准备好的 Rust batch 交给 Rust core，计时主要覆盖查表、加锁、释放和轻量 handle。服务接入后的完整 L1 需要接受 Python key，返回可用的 `MemoryObj`。第一版到了 `reserve_read` 和 `finish_read` 都重建 native batch。命中还会为每个对象组装 metadata、buffer exporter 和 torch tensor，其中预取探测往往只看命中状态。

早期批量 128 的拆解，关闭自动 GC 以看清常态成本，显示这两笔账的大小：

| 临时诊断路径 | p50 |
| --- | ---: |
| Python 完整 L1 | 73.7 µs |
| 当时的 Rust 完整 L1 | 379.2 µs |
| 只复用预建 batch | 270.4 µs |
| 只跳过 Python 内存对象构造 | 183.2 µs |
| 两项都跳过 | 77.7 µs |

这些临时跳过逻辑只用于归因。正式结果仍然走正常接口、持有 lease，并打开自动 GC。

**GC 是另一张账单。** CPython 通过引用计数管理对象，也定期扫描有可能形成环的对象。在原生索引中，Rust 的驻留记录靠所有权和显式的释放路径管理，CPython 不需要遍历这些条目。读取每批数据时，如果 Python 又创建很多跟踪对象，自动 GC 仍可能插进请求。早期测试中，批量 1,024 最慢的一组请求与第 2 代 GC 暂停重合。Rust 让驻留表变轻，桥接层仍要控制对象数量。 [CPython GC](https://docs.python.org/3/library/gc.html)

另一组隔离诊断在 Apple M5 Pro 上给 L1 放入一百万个 64 字节的条目。Python 版新增约一千万个 GC 跟踪对象，Rust 版约三千个。对每个进程主动执行五次 `gc.collect()`，暂停中位数分别约为 576 毫秒和 26 毫秒。这里测的是主动触发的 full GC，实际的请求尾延迟另行测量。

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/08-gc-zh.webp" width="1280" height="720" alt="Python GC 扫描跟踪对象，Rust 驻留条目不进入这次扫描" loading="lazy">
  <figcaption>同一批长寿命条目换成 native 记录后，留给 Python GC 的对象少了。</figcaption>
</figure>

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/09-reversal-zh.webp" width="1280" height="720" alt="批量一百二十八时，直接 Rust 核心约十九微秒，Python L1 约七十五微秒，第一次 Rust 接入约四百微秒" loading="lazy">
  <figcaption>早期两种测量边界。直接核心数和完整接口数各有用途，不能把前者当成服务收益。</figcaption>
</figure>

## 7. 怎么把收益拿回完整路径

- **探测先只做探测。** Prefetch 在 Rust 内完成查找、加锁并记录预取状态，只把命中标记返回给 Python。需要把数据交给适配器的 store 路径仍能取到 `MemoryObj`。
- **读结果先保住内存。** `_RustReadMemoryObj` 持有 pool 和 handle；tensor、byte view 和兼容 metadata 在用到时才构造。
- **重复使用相同顺序的 batch。** Python bridge 只保留一个有上限的 packed read batch，要求不可变 identity 引用和顺序都匹配。不同请求形状仍走正常转换。
- **全命中从单 L1 按序返回。** StorageManager 的全命中读取可直接取得有序视图。缺失、异常和多个 L1 的路由仍有原来的回退路径。 [批次与按需视图](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/rust_dram.py) · [StorageManager 读取](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/storage_manager.py#L1556)

最终在 Apple M5 Pro 上，Python 与 Rust 分进程，开启自动 GC。4,096 个驻留对象，每个 4 KiB，轮换每批 1,024 个查询键。每种后端用单个调用线程测三轮，每轮 500 个样本，再取三轮指标的中位数。每个单元格是 **p50 / p95**，单位毫秒。p50 是中位数，p95 表示有 95% 的样本在这个时间内完成。

| CPU 命中调用路径 | Python | Rust |
| --- | ---: | ---: |
| 完整 L1，加锁和释放 | 0.97 / 1.14 | **0.57 / 0.68** |
| StorageManager，预取到读取和释放 | 2.87 / 3.28 | **2.13 / 2.68** |

StorageManager 的 p50 降低 **26%**，p95 降低 **18%**。源码测试通过 268 项，安装版 wheel 通过 55 项。单键直接调用完整 L1 仍有固定开销。此处的 StorageManager 路径取得 tensor 指针，不搬运 payload，也没有模型 forward、L2、RPC 或 GPU transfer 的计时。 [完整表格、环境与复现命令](https://github.com/maobaolong/LMCache/pull/37)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/11-results-zh.webp" width="1280" height="720" alt="轮换批量一千零二十四的两条路径，Rust 的中位数和九十五分位都降低" loading="lazy">
  <figcaption>完整接口重新成为验收基线。在这组 CPU 批量命中负载中，Rust 已经越过 Python 基线。</figcaption>
</figure>

## 8. 后四步要把什么接上去

| 步骤 | 计划迁移的边界 |
| --- | --- |
| **4. 策略边界** | Rust 记录批量事件，Python 自定义策略拉取事件、提交批量命令。内置 eviction 迁入 native core。 |
| **5. Storage controllers** | 先移入控制器状态，让 Python 控制循环通过 batch 调用驱动；再迁移循环。 |
| **6. StorageManager** | 迁移不同存储层级之间的上层协调。 |
| **7. Request path** | 让网络请求直接解码到 native key list，减少热路径中逐键构造 Python 对象。 |

前三步把一个可选的 Rust DRAM L1 接进现有服务。后四步会继续改变调用边界。每次移动边界，都需要重新用实际请求路径评估收益。

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/12-roadmap-zh.webp" width="1280" height="720" alt="后四步从策略边界开始，依次迁移控制器、存储协调和请求解码" loading="lazy">
  <figcaption>后四步依次缩短热路径上的 Python 边界。自定义策略和存储适配器仍持有 Python 接口。</figcaption>
</figure>

## 9. AI 会从 Python 换成 Rust 吗

Rust 已经在一些 AI 路径里长起来了。Hugging Face 的 Tokenizers 用 Rust 做核心，又给 Python 提供接口；Candle 则尝试让更多 ML 运行时工作直接在 Rust 中完成。推理服务、缓存、数据处理和 tokenizer 都有适合 Rust 的部分。模型研究和训练的工具生态仍给 Python 很强的优势，设备层也积累了成熟的 C++ 和 CUDA 路径。 [Tokenizers](https://github.com/huggingface/tokenizers) · [Candle](https://github.com/huggingface/candle)

更可能看到的是几种语言同时变得更重要。LMCache 这次给出的经验很具体：挑出经常重复的工作，让它尽量在同一层完成。下一次要跨边界时，把一批数据交过去，把返回对象留到真正需要的时候再造。
