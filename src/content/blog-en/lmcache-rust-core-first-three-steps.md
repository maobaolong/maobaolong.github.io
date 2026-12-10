---
title: "LMCache’s First Three Steps Toward Rust: From Importing a Module to a Faster Read Path"
description: "Follow a KV cache request through the Rust wheel, ObjectKeyBatch, and DRAM L1, and see why a faster native microbenchmark initially produced a slower server path."
publishedAt: 2026-12-10
category: "AI Infra"
tags: [lmcache, rust, python, kv-cache, performance]
author: "Maobaolong"
readingTime: "14 min"
featured: true
draft: false
---

<p><a href="/blog/lmcache-rust-core-first-three-steps/" data-language-toggle>阅读中文版</a></p>

The cache index got faster when called directly from a microbenchmark. The first time LMCache used it through the configured L1 interface, acquiring and releasing read locks took roughly three to six times as long as the Python path. Python was preparing the keys again and building a fresh set of objects for the hits. Improving the full path meant taking that work out of each request.

This article uses the December 10, 2026 code snapshot. [#6973](https://github.com/LMCache/LMCache/pull/6973) has merged as the Rust bootstrap. The three steps are implemented in the stacked drafts [#7350](https://github.com/LMCache/LMCache/pull/7350), [#36](https://github.com/maobaolong/LMCache/pull/36), and [#37](https://github.com/maobaolong/LMCache/pull/37). The Step 3 code and results below are pinned to [`6d2ac2fe`](https://github.com/maobaolong/LMCache/commit/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288). Python DRAM L1 is the default.

<figure style="margin:1.65rem 0">
  <video style="display:block;width:100%;height:auto;border-radius:12px" controls playsinline preload="metadata" width="1280" height="720" poster="/videos/blog/lmcache-rust-core/00-intro-en.webp" aria-label="Animated English walkthrough of the first three LMCache Rust core steps">
    <source src="/videos/blog/lmcache-rust-core/lmcache-rust-core-en.mp4" type="video/mp4">
    <track kind="captions" src="/videos/blog/lmcache-rust-core/captions-en.vtt" srclang="en" label="English captions">
    <track kind="chapters" src="/videos/blog/lmcache-rust-core/chapters-en.vtt" srclang="en" label="Chapters">
  </video>
  <figcaption>English AI narration · 7 min 43 sec. Follow one request through the wheel, key batch, DRAM L1, and performance reversal. <a href="/blog/lmcache-rust-core-first-three-steps/" data-language-toggle>Watch with Mandarin narration</a>.</figcaption>
</figure>

## 1. Reuse work the GPU has already done

Two requests arrive with the same long report. One asks for conclusions, the other asks about risks. They start with the same prefix of tokens.

When the model first processes the prefix, its attention layers compute Key and Value arrays for those tokens. The model needs those arrays again as later tokens arrive. The inference engine stores them in a **KV Cache**. LMCache can keep blocks of that state so a compatible prefix can load existing arrays and reduce repeated computation.

Attention **Keys** are part of what the model computes on the GPU. A **cache key** identifies a block in the storage system. The migration in this article concerns the host-side bookkeeping around cache keys, read and write state, and buffer locations.

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/01-kv-en.webp" width="1280" height="720" alt="Two different requests share their report prefix and can reuse cached computation for it" loading="lazy">
  <figcaption>Requests A and B share a prefix. LMCache can reuse the computed state in matching cache blocks.</figcaption>
</figure>

## 2. Why Rust, and what Python and C++ still do

The LMCache multiprocess server runs separately from the inference engine. Its first storage tier, L1, can live in host DRAM, separate from the model’s working GPU memory. On a hit, the server still has to find entries, record readers, and manage which regions of memory are in use.

The original Python path does that work with Python objects for keys and resident state. Each call can pay for object creation, hashing, reference management, and garbage collection. A Rust core can run a batch over compact native data, and CPython has fewer resident objects to track. At suitable boundaries, native batch work can also run detached from CPython’s GIL.

Both C++ and Rust indexes were fast in the design prototype. Rust’s compile-time ownership and concurrency checks, Cargo packaging, and PyO3 integration were reasons to pick it. Existing native device work remains where it already belongs.

| Layer | Responsibility |
| --- | --- |
| **Python** | Current MP service orchestration, StorageManager, and controllers. Custom eviction, store, and prefetch policies and L2 adapters retain Python interfaces. |
| **Rust** | The Step 3 L1 index, reservation state, and allocation within the DRAM pool. |
| **C++ / CUDA** | Existing device kernels, accelerator transfers, and vendor SDK integration. |

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/02-layers-en.webp" width="1280" height="720" alt="Python service layer, Rust CPU storage core, and C++ and CUDA device layer" loading="lazy">
  <figcaption>Keeping a device boundary allows the host index to change while reusing existing accelerator transfer code.</figcaption>
</figure>

## 3. Step 1 · Build a module that Python can install

Python can import a compiled extension. The repository adds a Rust crate under `rust/core`, Cargo compiles it, and PyO3 binds its functions and classes. The LMCache build uses `setuptools-rust` to place the module into the wheel as `lmcache.v1.common._rust_core`. Linux and macOS Python extensions usually appear as ABI-tagged `.so` files inside the package. The server loads the binary in its own process.

```python
RustExtension(
    "lmcache.v1.common._rust_core",
    path="rust/core/Cargo.toml",
    binding=Binding.PyO3,
    cargo_manifest_args=["--locked"],
)
```

A source build can opt in with `LMCACHE_BUILD_RUST_CORE=1`. The default source build can still use the Python implementation. Step 1 also adds checks for loading an installed wheel and for the identity contract, and includes the Rust build inputs in the source distribution. [Build registration](https://github.com/LMCache/LMCache/blob/ed3582e6e3a71a4eed7aa87ac39bd1d11e24e246/setup.py#L125-L151) · [Step 1](https://github.com/LMCache/LMCache/pull/7350)

| Build path | Scope |
| --- | --- |
| Apple Silicon CPU | macOS 14+, ARM64, CPython 3.12 wheel. The Step 3 installed-wheel functional and performance checks ran on Apple Silicon CPU. |
| Linux CUDA | The release matrix targets x86-64 and ARM64, with CUDA wheels for regular CPython 3.10–3.14 and free-threaded 3.14. Building and loading the Step 1 extension and validating Step 3 CUDA DMA are separate checks. |
| Source and other platforms | Import depends on the platform, build dependencies and available wheel. The macOS CPU validation did not cover Intel Mac, Windows or accelerator transfer. |

[Linux release matrix](https://github.com/LMCache/LMCache/blob/ed3582e6e3a71a4eed7aa87ac39bd1d11e24e246/.github/workflows/build_main_artifacts.yml#L23-L85) · [Apple Silicon workflow](https://github.com/LMCache/LMCache/blob/ed3582e6e3a71a4eed7aa87ac39bd1d11e24e246/.github/workflows/build_cpu_artifacts.yml#L173-L292) · [PyO3](https://pyo3.rs/)

## 4. Step 2 · Give the core a batch of keys

`ObjectKeyIdentity` holds the identity of a cache key. A chunk hash is one field. The model, KV rank, object group, salt, and identity tags can distinguish blocks with the same hash.

`ObjectKeyBatch` stores a group’s shared identity context once and packs its chunk hashes together. Python can index it to obtain an identity. The native index can borrow its keys for a lookup. Python callers can still use `ObjectKey`, and adapters retain their existing request metadata through `extra_attributes`. Step 3 puts the native types to work in an actual L1 implementation. [Step 2](https://github.com/maobaolong/LMCache/pull/36) · [Batch implementation](https://github.com/maobaolong/LMCache/blob/b9e2919c551175966760496acb181a3d9a383e3b/rust/core/src/object_key_batch.rs)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/04-keys-en.webp" width="1280" height="720" alt="Several packed hashes reuse one key context and can be borrowed during Rust lookups" loading="lazy">
  <figcaption>Grouped keys share context. Heterogeneous input keeps the per-identity conversion path.</figcaption>
</figure>

## 5. Step 3 · Connect the actual DRAM L1

### 5.1 Choose the implementation at the factory

The multiprocess server accepts a DRAM configuration that selects Rust. The extension must already be in the wheel or enabled in the source build.

```sh
--l1-manager '{"type":"DRAM","tag":"_default","size_gb":8,"implementation":"rust"}'
```

The Python factory now selects `RustDramL1Manager`. To the StorageManager it still looks like an L1 manager. Internally it constructs the native `RustDramL1` and passes capacity, alignment, and lock timeouts. The platform provides the backing host buffer. Rust allocates offsets within that buffer and owns the resident index and reservation state. The current option is a fixed-size private DRAM pool. [Configuration and factory](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/factory.py#L21-L47) · [Python bridge](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/rust_dram.py#L195)

### 5.2 Follow a cache request across the boundary

1. vLLM receives a repeated prefix and its connector sends a cache lookup to the LMCache MP server. The inference engine still executes the model.
2. The Python handler calls `StorageManager.submit_prefetch_task`. The prefetch controller runs `_lock_l1_keys` over the request’s key rows and reaches the Rust adapter’s hit probe.
3. `RustDramL1Manager` prepares a native batch and calls `reserve_prefetch_hits` on the extension object. Rust looks up resident entries, takes read locks, and records the prefetch state. It returns one boolean per key.
4. Retrieval comes through `read_prefetched_results`. For a full hit on a single L1, `_read_ordered_views` can return ordered views. The caller ultimately releases read locks through `finish_read_prefetched`. The existing device transfer path can use the data in those views.

The boundary in the Python bridge is small:

```python
hits = self._core.reserve_prefetch_hits(
    self._batch(keys, reuse_read_batch=True),
    validate_read_locks(read_locks),
)
```

The object at `self._core` is the `RustDramL1` imported from `_rust_core`. Rust’s `#[pymodule]` registers that class alongside `ObjectKeyIdentity`, `ObjectKeyBatch`, and `MemoryHandle`. PyO3 unwraps the native object and arguments and runs Rust. [Server lookup](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/multiprocess/modules/lookup.py#L580) · [Prefetch controller](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/storage_controllers/prefetch_controller.py#L1354) · [Module registration](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/rust/core/src/lib.rs#L12-L18) · [Native hit probe](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/rust/core/src/dram_l1.rs#L633)

The native method below is abridged. The Rust loop runs detached from the Python interpreter inside `py.detach`. PyO3 turns the booleans back into a Python list, in input order.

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
  <img src="/videos/blog/lmcache-rust-core/06-route-en.webp" width="1280" height="720" alt="vLLM reaches the MP Server and StorageManager, then follows prefetch through the Python bridge into Rust DRAM L1" loading="lazy">
  <figcaption>The control path snakes through the server and the adapter. These lookups do not shuttle the KV payload through Python and Rust.</figcaption>
</figure>

### 5.3 Removing a key and reclaiming its memory

The resident index records visibility and read locks. The allocator tracks occupied and reusable offsets. A writer reserves a region first, fills it, and then makes the entry visible to readers.

A read result first obtains a **lease**. If the index later removes the key, an outstanding lease still holds that region out of the allocator. The Python bridge constructs a tensor or byte view when the caller asks for it. `torch.frombuffer` makes a view over the existing bytes. The exporter holds the pool and native handle, and a derived tensor can retain them through its storage. The region becomes reusable after the final reference is released. Tests cover the case where a reader first accesses the tensor after the manager has closed. [Read views](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/rust_dram.py#L131) · [Lease tests](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/tests/v1/distributed/l1_manager/test_rust_dram_config.py) · [`torch.frombuffer`](https://docs.pytorch.org/docs/stable/generated/torch.frombuffer.html)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/07-lease-en.webp" width="1280" height="720" alt="A pool region is reserved, published, held by a view when its key is removed, and eventually made reusable" loading="lazy">
  <figcaption>Read locks govern access. Leases keep views backed by their original bytes.</figcaption>
</figure>

## 6. A faster core and a slower first integration

The direct, unit-test-style microbenchmark starts with a prepared Rust batch. The timer covers lookup, reservation, release, and lightweight handles. The configured L1 interface starts with Python keys and has to return usable memory objects. The first bridge rebuilt the native key batch on both read reservation and release. It built metadata, buffer exporters, and tensor views on each hit. Prefetch often needed just the hit status.

The early batch-128 profile turned off automatic GC to isolate baseline costs:

| Temporary diagnostic path | p50 |
| --- | ---: |
| Python full L1 | 73.7 µs |
| First Rust full L1 | 379.2 µs |
| Reuse a prepared batch only | 270.4 µs |
| Skip Python memory-object construction only | 183.2 µs |
| Bypass both costs | 77.7 µs |

Those bypasses isolated work during profiling. The final comparisons use the real interfaces and leases with automatic collection enabled.

**GC has its own cost.** CPython uses reference counting and periodically inspects tracked objects for cycles. A full collection can interrupt work while traversing a large set of objects, including live ones. Rust’s native index uses ownership and defined reclamation paths. CPython’s GC does not traverse all those resident records. The adapter can still produce temporary Python objects at read time, however. In the early batch-1,024 run, the slowest requests coincided with generation-2 collections. Fewer resident objects and fewer per-request objects are distinct gains. [CPython garbage collection](https://docs.python.org/3/library/gc.html)

A separate L1 diagnostic on the Apple M5 Pro held one million 64-byte entries. Python added about ten million GC-tracked objects, while Rust added about three thousand. Across five explicit `gc.collect()` calls in each process, the median full-collection pause was about 576 milliseconds for Python and 26 milliseconds for Rust. Request tail latency was measured separately.

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/08-gc-en.webp" width="1280" height="720" alt="Python GC inspects tracked objects while the Rust resident entries stay outside its traversal" loading="lazy">
  <figcaption>Moving long-lived entries into native records leaves fewer objects for Python to traverse.</figcaption>
</figure>

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/09-reversal-en.webp" width="1280" height="720" alt="At batch 128 the direct Rust core takes about 19 microseconds, Python L1 about 75, and the first integrated Rust version about 400" loading="lazy">
  <figcaption>Early profiles with different timing boundaries. The full-interface comparison captures work the direct-core test skips.</figcaption>
</figure>

## 7. Recovering the performance on the full path

- **Make prefetch a probe.** One native call looks up hits, takes read locks, and records the prefetch state. Python receives the hit flags. Store can still reserve real memory objects.
- **Take the lease first.** `_RustReadMemoryObj` holds the pool and handle, then creates tensor views, byte views, or compatibility metadata when accessed.
- **Reuse a matching packed batch.** The bridge keeps one bounded prepared read batch. Reuse requires the same immutable identity references in the same order. Other inputs go through conversion.
- **Return ordered views for a single-L1 full hit.** StorageManager can skip per-key result dictionaries on this path. Misses, errors, and multi-L1 reads retain their routing and fallback behavior. [Views and batch reuse](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/rust_dram.py) · [StorageManager retrieval](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/storage_manager.py#L1556)

The final run used Apple M5 Pro, isolated Python and Rust processes, and automatic GC enabled. It held 4,096 resident objects of 4 KiB each and rotated groups of 1,024 query keys. Each backend ran three rounds of 500 samples on one calling thread. The table takes the median of each metric across those rounds. Each cell is **p50 / p95** in milliseconds. The p50 is the median and the p95 is the latency at or below which 95 percent of samples completed.

| CPU hit path | Python | Rust |
| --- | ---: | ---: |
| Full L1 reserve and release | 0.97 / 1.14 | **0.57 / 0.68** |
| StorageManager prefetch, retrieve, and release | 2.87 / 3.28 | **2.13 / 2.68** |

StorageManager p50 fell **26%** and p95 fell **18%**. The validation passed 268 source tests and 55 installed-wheel tests. A single direct L1 call still carries extra fixed overhead. The StorageManager workload accesses each tensor’s pointer and excludes payload movement, L2 work, RPCs, and model execution. [Full results and reproduction commands](https://github.com/maobaolong/LMCache/pull/37)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/11-results-en.webp" width="1280" height="720" alt="Rust lowers both median and p95 latency on both full L1 and StorageManager paths for rotating 1,024-key batches" loading="lazy">
  <figcaption>With the full call paths back in the measurement, Rust beats the Python baseline on this CPU workload.</figcaption>
</figure>

## 8. The next four steps

| Step | Planned boundary |
| --- | --- |
| **4. Policy boundary** | Native code records batches of events. Custom Python policies pull events and send commands in batches. Built-in eviction moves into the core. |
| **5. Storage controllers** | Move controller state first, with Python driving it in batches. Move the control loops afterwards. |
| **6. StorageManager** | Move higher-level coordination across storage tiers. |
| **7. Request path** | Decode network input into a native key list, removing repeated per-key Python object construction from the hot path. |

The first three steps connect one selectable Rust DRAM L1 to the existing server. The remaining steps change more boundaries. Each move needs its own full-path measurements.

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/12-roadmap-en.webp" width="1280" height="720" alt="Steps four through seven move the policy boundary, controllers, storage orchestration, and request decoding" loading="lazy">
  <figcaption>The next steps move the boundaries encountered by a cache request. Custom policies and storage adapters keep their Python interfaces.</figcaption>
</figure>

## 9. Will Rust replace Python in AI?

Rust already fits parts of the AI stack. Hugging Face Tokenizers exposes a Rust engine to Python, and Candle explores running machine learning computation in Rust. More tokenizers, data tools, inference services, and cache engines may follow. Python still has an ecosystem advantage for research and training, and device code has mature C++ and CUDA paths. [Tokenizers](https://github.com/huggingface/tokenizers) · [Candle](https://github.com/huggingface/candle)

A more likely outcome is that several languages become more important at different layers. LMCache provides a concrete design rule for that future. Put repeated work where it can run together, move data in batches, and create objects when a caller needs them.
