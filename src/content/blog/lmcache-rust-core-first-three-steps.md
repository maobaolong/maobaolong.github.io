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

把缓存索引搬到 Rust 后，直接调用新索引确实更快。可服务切到 Rust L1 的第一版，完整读锁路径反而比 Python 慢了约 3–6 倍。原因藏在这样一串动作里：Python 先把一批 key 拆开再组装，Rust 查完表，Python 又为命中结果重新造了一批对象。真正的加速从减少这些工作开始。 后来的消融发现，最大的单项收益来自 batched prefetch probe。把它也给 Python 后，需要按具体 read path 比较两套 L1。

本文按 2026 年 12 月 10 日的代码快照展开。[#6973](https://github.com/LMCache/LMCache/pull/6973) 已合并，提供 Rust bootstrap。前三步的实现分别在 [#7350](https://github.com/LMCache/LMCache/pull/7350)、[#36](https://github.com/maobaolong/LMCache/pull/36) 和 [#37](https://github.com/maobaolong/LMCache/pull/37) 的叠加 Draft 中。第一轮 Step 3 测量来自 [`6d2ac2fe`](https://github.com/maobaolong/LMCache/commit/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288)。调用链和消融以 [`4695367c`](https://github.com/maobaolong/LMCache/commit/4695367c707c196ed220d31dfa081f032608448b) 为准。Python DRAM L1 仍是默认。

<figure style="margin:1.65rem 0">
  <video style="display:block;width:100%;height:auto;border-radius:12px" controls playsinline preload="metadata" width="1280" height="720" poster="/videos/blog/lmcache-rust-core/00-intro-zh.webp?v=2" aria-label="LMCache Rust core 前三步的中文动画讲解">
    <source src="/videos/blog/lmcache-rust-core/lmcache-rust-core-zh.mp4?v=2" type="video/mp4">
    <track kind="captions" src="/videos/blog/lmcache-rust-core/captions-zh.vtt?v=2" srclang="zh" label="中文字幕">
    <track kind="chapters" src="/videos/blog/lmcache-rust-core/chapters-zh.vtt?v=2" srclang="zh" label="章节">
  </video>
  <figcaption>中文 AI 旁白 · 9 分 39 秒。跟着一次请求走完 LOOKUP 和 RETRIEVE，再看每一项优化省了什么。<a href="/en/blog/lmcache-rust-core-first-three-steps/" data-language-toggle>切换英文旁白版</a></figcaption>
</figure>

## 1. 模型已经算过的前缀，为什么还要再算一次

想象两个请求先后带着同一份报告。一个问结论，一个问风险。报告的开头相同，后面的提问不同。

模型第一次读这段前缀时，Transformer 的 attention 层会为输入 token 计算 Key 和 Value 数组。后续 token 的 attention 会用到这些数组。推理引擎把它们存起来，这便是 **KV Cache**。LMCache 可以保存其中可复用的块。当新请求命中同一个兼容前缀，推理引擎就能加载已有的数组，减少前缀的重复计算。

这里有两个容易混淆的“key”。**Attention 的 Key** 是模型在 GPU 上算出的数组。**Cache key** 则是存储层用来找块的身份。下面要迁移的是管理 cache key、读写状态和主机内存位置的那段 CPU 工作。

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/01-kv-zh.webp?v=2" width="1280" height="720" alt="两个请求共享报告前缀，问题不同，前缀可以命中已有 KV Cache" loading="lazy">
  <figcaption>请求 A、B 共享报告前缀。LMCache 复用的是匹配块中已经计算的状态。</figcaption>
</figure>

## 2. 为什么是 Rust，为什么还需要 Python 和 C++

LMCache 的 MP server 跟推理引擎分开运行。L1 是这个服务最先查询的一层存储，可以放在主机 DRAM，也就是 CPU 一侧的内存。GPU 模型有它自己的工作内存，LMCache L1 管的是这个服务里的第一层存储。

在 Python 版本中，服务每次收到一批查询，都要用 Python 对象表示 key、跟踪读写状态、找到内存里的块。字节已经算好了，但管理它们还要付对象创建、hash、引用计数和扫描的成本。把索引和分配状态放到 Rust，允许核心按批在连续的 native 数据上做这些工作，也减少常驻的 Python 对象。

路线的原型同时试过 Rust 和 C++，两者都能让原生索引显著提速。Rust 的选择主要来自所有权、编译期并发检查、Cargo 和 PyO3 集成。Rust 的原生执行也允许批操作在适当的边界释放 CPython 的 GIL。锁竞争、分配成本和语言边界仍然存在，需要逐项测量。

| 层 | 负责什么 |
| --- | --- |
| **Python** | 当前的 MP 服务编排、StorageManager 和 controller。用户自定义的 eviction、store、prefetch 策略和 L2 storage adapter继续有 Python 接口。 |
| **Rust** | 第三步的 L1 索引、读写状态和内存池内部的分配。 |
| **C++ / CUDA** | 沿用已有 GPU kernel、设备传输和与厂商库相连的代码。 |

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/02-layers-zh.webp?v=2" width="1280" height="720" alt="Python 服务编排、Rust CPU 存储核心、C++ 和 CUDA 设备代码三层" loading="lazy">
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
  <img src="/videos/blog/lmcache-rust-core/04-keys-zh.webp?v=2" width="1280" height="720" alt="一个 ObjectKeyBatch 中多个哈希复用身份上下文，Rust 借用 key 查找" loading="lazy">
  <figcaption>共享上下文和借用 key 是热路径可以节省的部分。异构输入保留按 identity 转换的路径。</figcaption>
</figure>

## 5. 第三步 · 从配置读到一次真实的 L1 命中

### 5.1 工厂是换实现的位置

在 MP server 中，可以用一条 DRAM 配置选择 Rust。下面的配置片段要求 wheel 或源码构建已经带上扩展。

```sh
--l1-manager '{"type":"DRAM","tag":"_default","size_gb":8,"implementation":"rust"}'
```

Python 工厂在初始化时选择 `RustDramL1Manager`。从外面看，它还是 StorageManager 调用的一个 L1。这个 adapter 在内部创建 native `RustDramL1`，并把容量、对齐和 TTL 传进去。它也持有平台分配的 host buffer，Rust 在 buffer 的容量内管理分配偏移。当前 opt-in 针对固定大小的私有 DRAM pool。 [配置与工厂](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/factory.py#L21-L47) · [桥接层](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/rust_dram.py#L195)

### 5.2 跟同一个请求走完 LOOKUP 和 RETRIEVE

假设第一条请求已经把三个完整的 KV chunks 存进 LMCache 的 DRAM L1。第二条请求带着相同前缀，vLLM 的本地 GPU prefix cache 已经没有这三块。下面只追踪一个 rank、一个 object group、L1 全命中的 LMCache-driven CUDA 路径。把这三个 chunk hash 简写成 `A`、`B`、`C`，把 request ID 简写成 `R`。

#### 1. vLLM 发 LOOKUP，Server 把 token 整理成一行 ObjectKey

vLLM 的 scheduler adapter 为 `R` 构造 IPC key，带上模型、token 数据、查询范围和 `cache_salt` 等请求上下文，connector 将它发给 LMCache Server。Python 的 `LookupModule.lookup()` 对这段范围按 chunk 算 hash，再将 hash 与 rank、object group、模型和身份上下文组合成 `ObjectKey`。同组的 `A`、`B`、`C` 作为一行进入 `PrefetchTaskSpec`。这个阶段的消息携带查询所需的信息，三块 KV byte 仍在 Server 的 host DRAM。

```python
# In the server's lookup handler, after hashing the requested chunks
spec = PrefetchTaskSpec(key_groups=ipc_key_to_grouped_object_keys(...))
handle = self._ctx.storage_manager.submit_prefetch_task(
    spec, external_request_id=key.request_id
)
```

[vLLM scheduler adapter](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/integration/vllm/vllm_multi_process_adapter.py#L827-L915) · [LookupModule](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/multiprocess/modules/lookup.py#L392-L408) · [构造 PrefetchTaskSpec](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/multiprocess/modules/lookup.py#L569-L605)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/lookup-client-zh.webp?v=2" width="1280" height="720" alt="vLLM 发送 LOOKUP，Server 计算 hash 并组成一行 ObjectKey" loading="lazy">
  <figcaption>token 变成待查的 key。已经写入 L1 的 KV block 继续待在 DRAM。</figcaption>
</figure>

#### 2. PrefetchController 找到 L1，在 Python adapter 的一行调用进入 Rust

`StorageManager.submit_prefetch_task()` 将这行 key 交给 `PrefetchController`。在 `_lock_l1_keys()`，controller 检查 L1 是否实现了 batch probe。这个请求选中的 `RustDramL1Manager` 就有 `reserve_prefetch_hits()`。adapter 从 Python keys 取出 identity，共享上下文的行可以直接打包成 `ObjectKeyBatch`。`self._core` 是 PyO3 注册的 `RustDramL1`，下面第二行调用进入同一个 Server 进程里的 Rust。

```python
# RustDramL1Manager.reserve_prefetch_hits()
hits = self._core.reserve_prefetch_hits(
    self._batch(keys, reuse_read_batch=True), validate_read_locks(read_locks)
)
```

[PrefetchController](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/distributed/storage_controllers/prefetch_controller.py#L1354-L1423) · [Python adapter](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/distributed/l1_manager/rust_dram.py#L262-L295) · [PyO3 调用点](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/distributed/l1_manager/rust_dram.py#L390-L404)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/route-zh.webp?v=2" width="1280" height="720" alt="StorageManager 经 PrefetchController 和 Rust adapter 进入 PyO3" loading="lazy">
  <figcaption>把待查的 key batch 交给 Rust。</figcaption>
</figure>

#### 3. Rust 在同一趟查表、加 read lock、记录命中

Rust 在 `py.detach` 中取得 index 的 mutex，按输入顺序遍历 batch。对 `A`，它找到 resident entry，把 reader 数加上去，更新读锁时效，并记录这个 key 被 prefetch 锁住。对 `B` 和 `C` 重复。PyO3 带回 `[True, True, True]`，controller 可据此构建 hit bitmap。Rust 这一趟只需要 resident entry 的状态，Python 只需要 flags，所以不用给每个命中创建一份 `MemoryObj` 或 tensor view。下面保留了 Rust 实现的主干。

```rust
py.detach(|| {
    let mut state = self.state.lock().unwrap();
    // Borrow the resident index and prefetch-lock index from state.
    batch.keys().map(|key| {
        let Some(entry) = resident.get_mut(&key) else {
            return false;
        };
        entry.lock_read(now, self.read_ttl, count);
        entry.prefetched = true;
        // Record the prefetched key in prefetch_locks.
        true
    }).collect()
})
```

[Native probe](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/rust/core/src/dram_l1.rs#L633-L659)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/probe-zh.webp?v=2" width="1280" height="720" alt="Rust 在 resident index 对 A B C 加读锁并返回三个布尔值" loading="lazy">
  <figcaption>DRAM offset 在 index 里，返回给 controller 的只是哪些位置命中。</figcaption>
</figure>

#### 4. Server 回报可复用的 token 数，GPU 还没有收到数据

这次先收到 LOOKUP ack，connector 随即按 `R` 发 `QUERY_PREFETCH_STATUS`。`LookupModule` 消费 prefetch result，将各行 hit bitmap 折叠为连续可复用的前缀长度。它还在 session 里记住哪些 L1 owner 持有这些 read locks，供第二趟定位。vLLM 拿到 token 数后，worker 才提供目标 GPU block IDs。这里采用图中的非阻塞状态查询路径。

[connector 的状态查询](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/integration/vllm/mp_lookup_state.py#L316-L365) · [命中折叠与 session 记录](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/multiprocess/modules/lookup.py#L955-L1024)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/status-zh.webp?v=2" width="1280" height="720" alt="状态 RPC 回报可复用前缀长度，session 留住 owner 信息" loading="lazy">
  <figcaption>状态返回的是数量，session 中的信息用来接续同一个请求。</figcaption>
</figure>

#### 5. Worker 发 RETRIEVE，Server 通过已有读锁拿回 handle

第二趟传来的还是 `R`，还包含要取回的范围、目标 GPU block IDs 和用于同步的 event。Server 为这段范围重新解析 `ObjectKey(A)`、`ObjectKey(B)`、`ObjectKey(C)`，再用 session 的 owner 确定去哪一个 L1 读。这里调用 **`StorageManager.unsafe_read()`**。它依赖已有读锁，因此先拿到释放锁所需的 completion 信息，再读取每个 group。

```python
# LMCacheDrivenTransferModule.retrieve()
read_completion = self._ctx.storage_manager.prepare_read_completion(
    retained_keys, read_owners
)
found_keys, window_objs = self._ctx.storage_manager.unsafe_read(
    in_window_keys, l1_owners=read_owners
)
```

在 Rust adapter 里，`read_arrays()` 返回状态码数组和 `MemoryHandle` 数组。adapter 用它们组装兼容的 `MemoryObj` 结果。这个 MP 路径仍经逐 key 的结果字典。`read_prefetched_results()` 是另一条接口，它的单 L1 全命中路径可以用 `_read_ordered_views()`，直接按顺序取 leases。两个接口的区别会影响后面的跑分。

```python
# RustDramL1Manager.unsafe_read()
codes, handles = self._core.read_arrays(self._batch(keys, reuse_read_batch=True))
return self._read_results(keys, codes, handles)
```

[Server RETRIEVE](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/multiprocess/modules/lmcache_driven_transfer.py#L1372-L1444) · [StorageManager.unsafe_read](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/distributed/storage_manager.py#L738-L752) · [read_arrays](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/rust/core/src/dram_l1.rs#L672-L680)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/retrieve-zh.webp?v=2" width="1280" height="720" alt="vLLM worker 发送 RETRIEVE，Server 使用已有读锁调用 Rust read_arrays" loading="lazy">
  <figcaption>lookup 和 retrieve 可分别构造值相等的 key。两份 Python identity 引用可以不同。</figcaption>
</figure>

#### 6. 现有 transfer path 搬 KV，完成后按 owner 放锁

`MemoryHandle` 先持有原内存区域。访问 payload 时 Python 才创建 tensor view，lease 保证底层区域在 view 活着的时候一直有效。LMCache-driven transfer 用现有 C++ / CUDA 路径把 KV 搬进 vLLM 提供的目标 block。Server 返回完成 event 和成功标志。正常完成后，stream 上排队的回调执行 `finish_read_by_owner`，把本次使用的 read lock 交还给对应的 L1。这样 vLLM 能用 event 等待数据就绪，allocator 也能在所有引用释放后安全复用区域。

[H2D 和 stream callback](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/multiprocess/modules/lmcache_driven_transfer.py#L1420-L1500) · [按 owner 释放](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/distributed/storage_manager.py#L1460-L1495)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/lease-zh.webp?v=2" width="1280" height="720" alt="DRAM handle 转成 tensor view，沿 CUDA 路径传回 GPU，再释放读锁" loading="lazy">
  <figcaption>read lock 对应这次使用，lease 对应内存区域的寿命。</figcaption>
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
  <img src="/videos/blog/lmcache-rust-core/08-gc-zh.webp?v=2" width="1280" height="720" alt="Python GC 扫描跟踪对象，Rust 驻留条目不进入这次扫描" loading="lazy">
  <figcaption>同一批长寿命条目换成 native 记录后，留给 Python GC 的对象少了。</figcaption>
</figure>

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/09-reversal-zh.webp?v=2" width="1280" height="720" alt="批量一百二十八时，直接 Rust 核心约十九微秒，Python L1 约七十五微秒，第一次 Rust 接入约四百微秒" loading="lazy">
  <figcaption>早期两种测量边界。直接核心数和完整接口数各有用途，不能把前者当成服务收益。</figcaption>
</figure>

## 7. 怎么把收益拿回完整路径

- **探测先只做探测。** Prefetch 在 Rust 内完成查找、加锁并记录预取状态，只把命中标记返回给 Python。需要把数据交给适配器的 store 路径仍能取到 `MemoryObj`。
- **读结果先保住内存。** `_RustReadMemoryObj` 持有 pool 和 handle；tensor、byte view 和兼容 metadata 在用到时才构造。
- **重复使用相同顺序的 batch。** Python bridge 只保留一个有上限的 packed read batch，要求不可变 identity 引用和顺序都匹配。不同请求形状仍走正常转换。
- **全命中从单 L1 按序返回。** StorageManager 的全命中读取可直接取得有序视图。缺失、异常和多个 L1 的路由仍有原来的回退路径。 [批次与按需视图](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/rust_dram.py) · [StorageManager 读取](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/storage_manager.py#L1556)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/tune-zh.webp?v=2" width="1280" height="720" alt="旧 Prefetch 逐键构造结果，新 probe 一趟返回命中 flags" loading="lazy">
  <figcaption>输入 key 相同，返回协议变轻了。读取和 transfer 仍在下一趟完成。</figcaption>
</figure>

早期的完整调用对照用 Apple M5 Pro，Python 与 Rust 分进程，开启自动 GC。4,096 个驻留对象，每个 4 KiB，轮换每批 1,024 个查询键。每种后端用单个调用线程测三轮，每轮 500 个样本，再取三轮指标的中位数。每个单元格是 **p50 / p95**，单位毫秒。p50 是中位数，p95 表示有 95% 的样本在这个时间内完成。

| CPU 命中调用路径 | Python | Rust |
| --- | ---: | ---: |
| 完整 L1，加锁和释放 | 0.97 / 1.14 | **0.57 / 0.68** |
| StorageManager，预取到读取和释放 | 2.87 / 3.28 | **2.13 / 2.68** |

StorageManager 的 p50 降低 **26%**，p95 降低 **18%**。这一轮源码测试通过 268 项，安装版 wheel 通过 55 项。单键直接调用完整 L1 仍有固定开销。此处的 StorageManager 路径取得 tensor 指针，不搬运 payload，也没有模型 forward、L2、RPC 或 GPU transfer 的计时。 [完整表格、环境与复现命令](https://github.com/maobaolong/LMCache/pull/37)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/11-results-zh.webp" width="1280" height="720" alt="轮换批量一千零二十四的两条路径，Rust 的中位数和九十五分位都降低" loading="lazy">
  <figcaption>第一轮以原 Python 接口为 baseline，记录完整改造的幅度。</figcaption>
</figure>

### 7.1 单独给每项改动计时

上一张表用了最初的 Python baseline，对比的是整组改动。后续在 [`4695367c`](https://github.com/maobaolong/LMCache/commit/4695367c707c196ed220d31dfa081f032608448b) 做消融时，换成 MP 的 CPU 命中回放。Apple M5 Pro 单线程，4,096 个 4 KiB 的驻留对象，每批轮换 1,024 个全命中 key，GC 开启。每种配置跑三轮，每轮 500 个样本，报告每项分位数的三轮中位数。Python 查询 key 在计时前构造，native key 对照也一样。Rust adapter 的 batch 构造计入时间。这里计的是 lookup/lock、读取和释放这段 CPU 工作。

| MP CPU 回放 | p50 / p95 |
| --- | ---: |
| 原 Python L1 | 2.96 / 3.55 ms |
| Python L1，只用 `ObjectKeyBatch` 生成的 native identities | 2.67 / 3.16 ms |
| Python L1，保留原 key，只加 batched prefetch probe | **2.12 / 2.30 ms** |
| Rust L1，关闭 batched prefetch probe | 2.14 / 2.28 ms |
| Rust L1，每次重建 `ObjectKeyBatch` | 1.64 / 2.05 ms |
| Rust L1，完整实现 | **1.49 / 1.60 ms** |

Python 版 probe 还用原 dict 和原 read lock，只把操作合到一轮。对每个 key 查一次是否在 L1，命中就加锁、记录 prefetch 状态，在最后返回 flags。原路径先生成逐 key 的结果字典，然后 controller 再遍历它提取命中，并记录锁住的块。少造一份结果、少走几趟 Python loop，便追回了原 p50 差距的约 **57%**，即 `(2.96 - 2.12) / (2.96 - 1.49)`。只换 identity 能改变 key 的表示和比较成本，原路径仍要构造结果字典、提取命中、记录锁。Rust 的 batch 复用则只省去符合条件时的重建。两者影响都较小。 [消融方法和复跑数据](https://github.com/maobaolong/LMCache/pull/37#issuecomment-7581880046) · [基准脚本](https://github.com/user-attachments/files/36152840/lmcache-step-3-benchmark.zip)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/ablation-zh.webp?v=2" width="1280" height="720" alt="原 Python、native key、batched probe 和 Rust 各变体的 p50 p95" loading="lazy">
  <figcaption>最明显的单项改动是 batched prefetch probe，Python 也能做。</figcaption>
</figure>

### 7.2 给 Python 补齐批处理，再比较两条读取路径

| 调用路径 | 对照配置 | Python p50 / p95 | Rust p50 / p95 |
| --- | --- | ---: | ---: |
| `read_prefetched_results()` | 两边都做 batched probe 与按序返回 | **1.92 / 2.41 ms** | 2.04 / 2.69 ms |
| MP `unsafe_read()` | lookup 和 retrieve 分别拿到独立但相等的 key，Python 已加 batched probe | 2.77 / 3.10 ms | **2.14 / 2.69 ms** |
| MP `unsafe_read()` | 同上，Rust 关闭 batch 复用 | 2.77 / 3.10 ms | 2.09 / 2.86 ms |

第一条路径把按序返回补给 Python 后，两边延迟在同一个区间。第二条路径模拟 MP 的两趟请求。原 Python 为 3.53 / 3.82 ms，加入 batched probe 后是 2.77 / 3.10 ms。Rust 实现的 p50 比已做批处理的 Python 低约 **23%**。两趟会产生相等但不同引用的 key，adapter 的复用条件是相同 identity 引用和相同顺序。关掉复用以后，中位数略降、p95 反而升高，在这组数据里看不到稳定的复用收益。 [独立 key 对照](https://github.com/maobaolong/LMCache/pull/37#issuecomment-7581880046)

在 Rust 的 probe 里，resident entry 和 reader counter 都是 native 记录。adapter 一次把整批交给 PyO3，Rust 借用 batch 的 key，持有 index mutex 完成循环，最后返回 flags。读取路径仍要回到 Python，但 native 端用两个数组返回状态和 handle，tensor view 留到访问时才建。这些都是代码层面减少的工作。现有消融只测出了它们合在一起后的差距。

评估 Step 3 的热命中延迟，要拿补齐相同批处理的 Python L1 当 baseline。剩下的差距落在两套状态机、索引和返回对象方式的实现差异上，消融没有进一步隔离 Rust 语言本身的贡献。上节那组百万驻留对象的 GC 诊断另算一笔，它衡量的是从 Python 堆移走 resident state 后，full GC 少检查了多少对象。

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/matched-zh.webp?v=2" width="1280" height="720" alt="两条读路径采用匹配的批处理基线并对比 Rust batch 复用" loading="lazy">
  <figcaption>两种结果都来自 CPU 回放。真实服务的 GPU transfer 和模型吞吐要另测。</figcaption>
</figure>

## 8. 后四步要把什么接上去

| 步骤 | 计划迁移的边界 |
| --- | --- |
| **4. 策略边界** | Rust 记录批量事件，Python 自定义策略拉取事件、提交批量命令。内置 eviction 迁入 native core。 |
| **5. Storage controllers** | 先移入 controller state，让 Python loop 通过 batch 调用驱动，再迁移 loop。 |
| **6. StorageManager** | 迁移不同存储层级之间的上层协调。 |
| **7. Request path** | 让网络请求直接解码到 native key list，减少热路径中逐键构造 Python 对象。 |

前三步把一个可选的 Rust DRAM L1 接进现有服务。后四步会继续改变调用边界。每次移动边界，都需要重新用实际请求路径评估收益。

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/12-roadmap-zh.webp?v=2" width="1280" height="720" alt="后四步从策略边界开始，依次迁移 controller、存储协调和请求解码" loading="lazy">
  <figcaption>后四步依次缩短热路径上的 Python 边界。自定义策略和storage adapter仍持有 Python 接口。</figcaption>
</figure>

## 9. AI 会从 Python 换成 Rust 吗

Rust 已经在一些 AI 路径里长起来了。Hugging Face 的 Tokenizers 用 Rust 做核心，又给 Python 提供接口；Candle 则尝试让更多 ML 运行时工作直接在 Rust 中完成。推理服务、缓存、数据处理和 tokenizer 都有适合 Rust 的部分。模型研究和训练的工具生态仍给 Python 很强的优势，设备层也积累了成熟的 C++ 和 CUDA 路径。 [Tokenizers](https://github.com/huggingface/tokenizers) · [Candle](https://github.com/huggingface/candle)

更可能看到的是几种语言同时变得更重要。LMCache 这次给出的经验很具体：挑出经常重复的工作，让它尽量在同一层完成。下一次要跨边界时，把一批数据交过去，把返回对象留到真正需要的时候再造。
