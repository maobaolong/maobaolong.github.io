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

The cache index got faster when called directly from a microbenchmark. The first time LMCache used it through the configured L1 interface, acquiring and releasing read locks took roughly three to six times as long as the Python path. Python was preparing the keys again and building a fresh set of objects for the hits. Improving the full path meant taking that work out of each request. The follow-up ablation found its largest isolated gain in the batched prefetch probe, which Python can also use. With equivalent batching, the result depends on the read path.

This article uses the December 10, 2026 code snapshot. [#6973](https://github.com/LMCache/LMCache/pull/6973) has merged as the Rust bootstrap. The three steps are implemented in the stacked drafts [#7350](https://github.com/LMCache/LMCache/pull/7350), [#36](https://github.com/maobaolong/LMCache/pull/36), and [#37](https://github.com/maobaolong/LMCache/pull/37). The earlier Step 3 measurements come from [`6d2ac2fe`](https://github.com/maobaolong/LMCache/commit/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288). The request trace and ablation use [`4695367c`](https://github.com/maobaolong/LMCache/commit/4695367c707c196ed220d31dfa081f032608448b). Python DRAM L1 is the default.

<figure style="margin:1.65rem 0">
  <video style="display:block;width:100%;height:auto;border-radius:12px" controls playsinline preload="metadata" width="1280" height="720" poster="/videos/blog/lmcache-rust-core/00-intro-en.webp?v=2" aria-label="Animated English walkthrough of the first three LMCache Rust core steps">
    <source src="/videos/blog/lmcache-rust-core/lmcache-rust-core-en.mp4?v=2" type="video/mp4">
    <track kind="captions" src="/videos/blog/lmcache-rust-core/captions-en.vtt?v=2" srclang="en" label="English captions">
    <track kind="chapters" src="/videos/blog/lmcache-rust-core/chapters-en.vtt?v=2" srclang="en" label="Chapters">
  </video>
  <figcaption>English AI narration · 8 min 21 sec. Follow one request through LOOKUP and RETRIEVE, then see what each change saves. <a href="/blog/lmcache-rust-core-first-three-steps/" data-language-toggle>Watch with Mandarin narration</a>.</figcaption>
</figure>

## 1. Reuse work the GPU has already done

Two requests arrive with the same long report. One asks for conclusions, the other asks about risks. They start with the same prefix of tokens.

When the model first processes the prefix, its attention layers compute Key and Value arrays for those tokens. The model needs those arrays again as later tokens arrive. The inference engine stores them in a **KV Cache**. LMCache can keep blocks of that state so a compatible prefix can load existing arrays and reduce repeated computation.

Attention **Keys** are part of what the model computes on the GPU. A **cache key** identifies a block in the storage system. The migration in this article concerns the host-side bookkeeping around cache keys, read and write state, and buffer locations.

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/01-kv-en.webp?v=2" width="1280" height="720" alt="Two different requests share their report prefix and can reuse cached computation for it" loading="lazy">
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
  <img src="/videos/blog/lmcache-rust-core/02-layers-en.webp?v=2" width="1280" height="720" alt="Python service layer, Rust CPU storage core, and C++ and CUDA device layer" loading="lazy">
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
  <img src="/videos/blog/lmcache-rust-core/04-keys-en.webp?v=2" width="1280" height="720" alt="Several packed hashes reuse one key context and can be borrowed during Rust lookups" loading="lazy">
  <figcaption>Grouped keys share context. Heterogeneous input keeps the per-identity conversion path.</figcaption>
</figure>

## 5. Step 3 · Connect the actual DRAM L1

### 5.1 Choose the implementation at the factory

The multiprocess server accepts a DRAM configuration that selects Rust. The extension must already be in the wheel or enabled in the source build.

```sh
--l1-manager '{"type":"DRAM","tag":"_default","size_gb":8,"implementation":"rust"}'
```

The Python factory now selects `RustDramL1Manager`. To the StorageManager it still looks like an L1 manager. Internally it constructs the native `RustDramL1` and passes capacity, alignment, and lock timeouts. The platform provides the backing host buffer. Rust allocates offsets within that buffer and owns the resident index and reservation state. The current option is a fixed-size private DRAM pool. [Configuration and factory](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/factory.py#L21-L47) · [Python bridge](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/rust_dram.py#L195)

### 5.2 Follow one request through LOOKUP and RETRIEVE

Start with three full KV chunks already in LMCache’s DRAM L1 from the first request. A second request has the same prefix, and those chunks are no longer in vLLM’s local GPU prefix cache. Follow the LMCache-driven CUDA path for one rank, one object group, and three full L1 hits. Call the chunk hashes `A`, `B`, and `C`, and the request ID `R`.

#### 1. vLLM sends LOOKUP. The server builds a row of object keys.

The vLLM scheduler adapter builds an IPC key for `R` with the model, token data, lookup range, and a request context such as `cache_salt`. The connector sends it to LMCache Server. The Python `LookupModule.lookup()` hashes each full chunk in the range, then combines the hashes with the model, rank, object group, and identity context. The resulting row of `ObjectKey` values goes into a `PrefetchTaskSpec`. The three KV blocks are already in host DRAM.

```python
# In the server's lookup handler, after hashing the requested chunks
spec = PrefetchTaskSpec(key_groups=ipc_key_to_grouped_object_keys(...))
handle = self._ctx.storage_manager.submit_prefetch_task(
    spec, external_request_id=key.request_id
)
```

[Scheduler adapter](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/integration/vllm/vllm_multi_process_adapter.py#L827-L915) · [Server hashes the chunks](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/multiprocess/modules/lookup.py#L392-L408) · [Build the prefetch task](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/multiprocess/modules/lookup.py#L569-L605)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/lookup-client-en.webp?v=2" width="1280" height="720" alt="vLLM sends LOOKUP and the server hashes chunks into a row of object keys" loading="lazy">
  <figcaption>The tokens become query keys. The original KV blocks stay in DRAM.</figcaption>
</figure>

#### 2. The prefetch controller reaches the backend. The adapter calls Rust.

`StorageManager.submit_prefetch_task()` passes the row to `PrefetchController`. Inside `_lock_l1_keys()`, the controller checks whether the selected L1 supports a batched probe. `RustDramL1Manager` exposes `reserve_prefetch_hits()`. The adapter takes the identities out of the Python keys and can pack a homogeneous row into `ObjectKeyBatch`. The call to `self._core`, a `RustDramL1` object registered by PyO3, enters Rust in the same server process.

```python
# RustDramL1Manager.reserve_prefetch_hits()
hits = self._core.reserve_prefetch_hits(
    self._batch(keys, reuse_read_batch=True), validate_read_locks(read_locks)
)
```

[Controller dispatch](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/distributed/storage_controllers/prefetch_controller.py#L1354-L1423) · [Key packing](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/distributed/l1_manager/rust_dram.py#L262-L295) · [PyO3 call site](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/distributed/l1_manager/rust_dram.py#L390-L404)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/route-en.webp?v=2" width="1280" height="720" alt="StorageManager reaches the Rust core through PrefetchController and the adapter" loading="lazy">
  <figcaption>The data crossing PyO3 here is a batch of query keys.</figcaption>
</figure>

#### 3. The native probe finds and locks the blocks in one pass.

Inside `py.detach`, Rust takes the index mutex and walks the batch in order. For `A`, it finds the resident entry, increments its reader count, updates the read-lock expiry, and records the prefetch lock. It repeats the work for `B` and `C`. PyO3 returns `[True, True, True]`; the controller can turn the flags into a hit bitmap. The probe consults resident state and returns flags, so it can skip per-hit memory objects and tensor views. Here is the main loop, abridged.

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
  <img src="/videos/blog/lmcache-rust-core/probe-en.webp?v=2" width="1280" height="720" alt="The native probe takes read locks for A B C and returns three true values" loading="lazy">
  <figcaption>The index knows the DRAM offsets. The controller needs the hit flags.</figcaption>
</figure>

#### 4. The server reports how many tokens can be reused.

After the LOOKUP acknowledgement, the connector sends `QUERY_PREFETCH_STATUS` for `R` in the nonblocking path shown here. The server folds the per-row hit maps into a contiguous reusable prefix length. It stores which L1 owns each of the retained read locks in the session. The scheduler learns how much of the prefix it can cover, then the worker can provide the destination GPU block IDs.

[Status request](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/integration/vllm/mp_lookup_state.py#L316-L365) · [Fold hits and record owners](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/multiprocess/modules/lookup.py#L955-L1024)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/status-en.webp?v=2" width="1280" height="720" alt="The status response reports reusable tokens and the session keeps lock owners" loading="lazy">
  <figcaption>This response carries a count. The session carries state into the next trip.</figcaption>
</figure>

#### 5. RETRIEVE uses the existing read locks to get memory handles.

The worker sends `RETRIEVE` with `R`, the range, destination GPU block IDs, and a synchronization event. The server resolves object keys for the range again and uses the session’s owners to find the L1 that holds the locks. The actual MP path calls **`StorageManager.unsafe_read()`**. It captures the completion information for the retained locks, then reads each relevant group while those locks are held.

```python
# LMCacheDrivenTransferModule.retrieve()
read_completion = self._ctx.storage_manager.prepare_read_completion(
    retained_keys, read_owners
)
found_keys, window_objs = self._ctx.storage_manager.unsafe_read(
    in_window_keys, l1_owners=read_owners
)
```

The Rust adapter calls `read_arrays()` and receives separate status and `MemoryHandle` arrays. It builds compatible `MemoryObj` results. This MP path still uses per-key result dictionaries. `read_prefetched_results()` is a separate interface with an ordered-view shortcut for a single L1 and a full hit. That distinction matters in the benchmark.

```python
# RustDramL1Manager.unsafe_read()
codes, handles = self._core.read_arrays(self._batch(keys, reuse_read_batch=True))
return self._read_results(keys, codes, handles)
```

[Server RETRIEVE](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/multiprocess/modules/lmcache_driven_transfer.py#L1372-L1444) · [StorageManager.unsafe_read](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/distributed/storage_manager.py#L738-L752) · [read_arrays](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/rust/core/src/dram_l1.rs#L672-L680)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/retrieve-en.webp?v=2" width="1280" height="720" alt="The worker sends RETRIEVE and the server reaches read_arrays under existing locks" loading="lazy">
  <figcaption>Lookup and retrieve can build equal keys with different Python identity references.</figcaption>
</figure>

#### 6. The transfer path copies the data and schedules lock release.

A `MemoryHandle` holds the original region. When the copy path accesses the bytes, Python can materialize a tensor view that points into the pool. The existing C++ / CUDA path copies the KV into the engine’s destination blocks. The server returns a completion event and a success flag. On normal completion, a callback queued on the stream calls `finish_read_by_owner` to release the read locks. An outstanding view still holds its lease, so the allocator can reuse the region once its last reference goes away.

[H2D and stream callback](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/multiprocess/modules/lmcache_driven_transfer.py#L1420-L1500) · [Release by owner](https://github.com/maobaolong/LMCache/blob/4695367c707c196ed220d31dfa081f032608448b/lmcache/v1/distributed/storage_manager.py#L1460-L1495)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/lease-en.webp?v=2" width="1280" height="720" alt="A host view reaches the CUDA transfer path and read locks are released after the copy" loading="lazy">
  <figcaption>The read lock protects this operation. The lease protects the allocation’s lifetime.</figcaption>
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
  <img src="/videos/blog/lmcache-rust-core/08-gc-en.webp?v=2" width="1280" height="720" alt="Python GC inspects tracked objects while the Rust resident entries stay outside its traversal" loading="lazy">
  <figcaption>Moving long-lived entries into native records leaves fewer objects for Python to traverse.</figcaption>
</figure>

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/09-reversal-en.webp?v=2" width="1280" height="720" alt="At batch 128 the direct Rust core takes about 19 microseconds, Python L1 about 75, and the first integrated Rust version about 400" loading="lazy">
  <figcaption>Early profiles with different timing boundaries. The full-interface comparison captures work the direct-core test skips.</figcaption>
</figure>

## 7. Recovering the performance on the full path

- **Make prefetch a probe.** One native call looks up hits, takes read locks, and records the prefetch state. Python receives the hit flags. Store can still reserve real memory objects.
- **Take the lease first.** `_RustReadMemoryObj` holds the pool and handle, then creates tensor views, byte views, or compatibility metadata when accessed.
- **Reuse a matching packed batch.** The bridge keeps one bounded prepared read batch. Reuse requires the same immutable identity references in the same order. Other inputs go through conversion.
- **Return ordered views for a single-L1 full hit.** StorageManager can skip per-key result dictionaries on this path. Misses, errors, and multi-L1 reads retain their routing and fallback behavior. [Views and batch reuse](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/l1_manager/rust_dram.py) · [StorageManager retrieval](https://github.com/maobaolong/LMCache/blob/6d2ac2fe47c8e80c381cbf8e99a28f3da7460288/lmcache/v1/distributed/storage_manager.py#L1556)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/tune-en.webp?v=2" width="1280" height="720" alt="The old path builds per-key results while the new batched probe returns hit flags in one pass" loading="lazy">
  <figcaption>The same input keys get a lighter response. Retrieval and transfer run on the second trip.</figcaption>
</figure>

The earlier full-path comparison used Apple M5 Pro, isolated Python and Rust processes, and automatic GC enabled. It held 4,096 resident objects of 4 KiB each and rotated groups of 1,024 query keys. Each backend ran three rounds of 500 samples on one calling thread. The table takes the median of each metric across those rounds. Each cell is **p50 / p95** in milliseconds. The p50 is the median and the p95 is the latency at or below which 95 percent of samples completed.

| CPU hit path | Python | Rust |
| --- | ---: | ---: |
| Full L1 reserve and release | 0.97 / 1.14 | **0.57 / 0.68** |
| StorageManager prefetch, retrieve, and release | 2.87 / 3.28 | **2.13 / 2.68** |

StorageManager p50 fell **26%** and p95 fell **18%**. That revision passed 268 source tests and 55 installed-wheel tests. A single direct L1 call still carries extra fixed overhead. The StorageManager workload accesses each tensor’s pointer and excludes payload movement, L2 work, RPCs, and model execution. [Full results and reproduction commands](https://github.com/maobaolong/LMCache/pull/37)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/11-results-en.webp" width="1280" height="720" alt="Rust lowers both median and p95 latency on both full L1 and StorageManager paths for rotating 1,024-key batches" loading="lazy">
  <figcaption>The first full-path comparison measures all changes against the original Python baseline.</figcaption>
</figure>

### 7.1 Time each change separately

The earlier table compares the full set of changes with the original Python baseline. The follow-up ablation uses an MP CPU hit replay at [`4695367c`](https://github.com/maobaolong/LMCache/commit/4695367c707c196ed220d31dfa081f032608448b). It runs on one Apple M5 Pro thread with 4,096 resident 4 KiB objects, rotating batches of 1,024 all-hit keys, and GC enabled. Each variant runs three sets of 500 samples. The table reports the median of each percentile across the runs. Python query keys are prebuilt, including the native identities for the key-only variant. The timer includes batch construction in the Rust adapter, plus the CPU work to probe, read, and release.

| MP CPU replay | p50 / p95 |
| --- | ---: |
| Original Python L1 | 2.96 / 3.55 ms |
| Python L1 with native identities from `ObjectKeyBatch` only | 2.67 / 3.16 ms |
| Python L1 with original keys and a batched prefetch probe | **2.12 / 2.30 ms** |
| Rust L1 with the batched prefetch probe disabled | 2.14 / 2.28 ms |
| Rust L1 rebuilding `ObjectKeyBatch` every time | 1.64 / 2.05 ms |
| Rust L1 with all changes | **1.49 / 1.60 ms** |

The Python probe keeps the same dictionary and read locks. It finds each entry, locks it, records its prefetch status, and returns flags. The previous path built a result dictionary per batch, then the controller walked those results to extract hits and track the locked blocks. Folding that work into one pass cuts allocation and repeated Python loops. That one change closes about **57%** of the original p50 gap, calculated as `(2.96 - 2.12) / (2.96 - 1.49)`. Switching the key representation still leaves the result dictionary, the hit scan, and lock tracking in place. Batch reuse only saves rebuilding when the existing batch can be used again. Both changes moved the result less. [Ablation and follow-up data](https://github.com/maobaolong/LMCache/pull/37#issuecomment-7581880046) · [Benchmark scripts](https://github.com/user-attachments/files/36152840/lmcache-step-3-benchmark.zip)

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/ablation-en.webp?v=2" width="1280" height="720" alt="Original Python, native identities, batched probe, and the Rust variants with p50 and p95" loading="lazy">
  <figcaption>The biggest isolated gain was the batched prefetch probe. Python can use it too.</figcaption>
</figure>

### 7.2 Give Python the same batching, then separate the two read paths

| Read path | Comparison | Python p50 / p95 | Rust p50 / p95 |
| --- | --- | ---: | ---: |
| `read_prefetched_results()` | Both sides do batched probing and ordered retrieval | **1.92 / 2.41 ms** | 2.04 / 2.69 ms |
| MP `unsafe_read()` | Lookup and retrieve use separate but equal keys, with a batched Python probe | 2.77 / 3.10 ms | **2.14 / 2.69 ms** |
| MP `unsafe_read()` | Same test with Rust batch reuse disabled | 2.77 / 3.10 ms | 2.09 / 2.86 ms |

Python reaches the same latency range once it also returns ordered results on the first path. In the two-trip MP replay, the original Python path takes 3.53 / 3.82 ms and its batched version takes 2.77 / 3.10 ms. The Rust implementation has a p50 about **23%** lower than the batched Python baseline. Equal keys from separate trips can have different identity references, and reuse requires the same references in the same order. Disabling reuse lowers the median a little and raises p95 in that test. [Separate-key results](https://github.com/maobaolong/LMCache/pull/37#issuecomment-7581880046)

The Rust probe keeps resident entries and reader counts in native records. The adapter crosses PyO3 once with a batch. Rust borrows its keys, holds the index mutex for the loop, then sends flags back. Retrieval still returns to Python, but the native call exports separate status and handle arrays, and the tensor view waits until access. These are concrete changes in the work done by the implementation. The replay measures their combined effect.

Use the Python L1 with equivalent batching as the Step 3 hot-hit baseline. The residual gap reflects the two state machines, indexes, and result paths together. The ablation leaves the effect of the Rust language itself unresolved. Treat the earlier one-million-entry full GC diagnostic separately. It measures how much work leaves the collector when resident state moves out of the Python heap.

<figure style="margin:1.65rem 0">
  <img src="/videos/blog/lmcache-rust-core/matched-en.webp?v=2" width="1280" height="720" alt="Two read paths with matched batching and a separate reuse toggle in MP" loading="lazy">
  <figcaption>The replay measures CPU hits. GPU transfer and model throughput need their own measurements.</figcaption>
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
  <img src="/videos/blog/lmcache-rust-core/12-roadmap-en.webp?v=2" width="1280" height="720" alt="Steps four through seven move the policy boundary, controllers, storage orchestration, and request decoding" loading="lazy">
  <figcaption>The next steps move the boundaries encountered by a cache request. Custom policies and storage adapters keep their Python interfaces.</figcaption>
</figure>

## 9. Will Rust replace Python in AI?

Rust already fits parts of the AI stack. Hugging Face Tokenizers exposes a Rust engine to Python, and Candle explores running machine learning computation in Rust. More tokenizers, data tools, inference services, and cache engines may follow. Python still has an ecosystem advantage for research and training, and device code has mature C++ and CUDA paths. [Tokenizers](https://github.com/huggingface/tokenizers) · [Candle](https://github.com/huggingface/candle)

A more likely outcome is that several languages become more important at different layers. LMCache provides a concrete design rule for that future. Put repeated work where it can run together, move data in batches, and create objects when a caller needs them.
