---
title: "The Missing Ninth Chunk: After vLLM Moved the Mamba Checkpoint"
description: "Follow tokens, blocks, and cache groups to see why vLLM #70994 cost Kimi-Linear a 960-token cache hit and how LMCache #7215 fixes the store."
publishedAt: 2026-12-06
category: "AI Infra"
tags: ["LMCache", "vLLM", "Mamba", "KV Cache", "CI"]
author: "Maobaolong"
readingTime: "30-minute walkthrough"
featured: true
draft: false
---
<link rel="stylesheet" href="/videos/blog/mamba-detached-checkpoint/guide.css">
<script type="module" src="/videos/blog/mamba-detached-checkpoint/guide.js"></script>

<p><a href="/blog/lmcache-detached-mamba-checkpoint/" data-language-toggle>阅读中文版</a></p>

<section id="why">
<h2>1. Why did this suddenly start failing?</h2>
<p>The Kimi-Linear TP=2 test first sends an <strong>8,809-token prompt</strong> to fill both caches. It then replays the request through vLLM's local GPU prefix cache. For the third request it clears just that local cache, leaves LMCache intact, and sends the same prompt again.</p>
<p>vLLM reuses <strong>8,640 tokens</strong>. LMCache restores <strong>7,680</strong> on each rank, exactly <strong>one 960-token chunk</strong> short. Both replays finish and their 99 generated token IDs match. CI fails because it also checks the exact reuse length.</p>
<p>The passing pin was <code>dev206+ga3c49484e</code>. The failing pin was <code>dev290+gf8d351340</code>. In between, <strong>vLLM #70994</strong> moved the intermediate Mamba checkpoint from the request's block table into a detached block. vLLM's local cache could still find it. The old LMCache store was still reading only the table. A different LMCache branch reproduced the same failure with the new pin.</p>
<p><a href="https://buildkite.com/lmcache/k3-multiprocess-test/builds/7351#01a24439-5cd1-413a-a83e-cf9a9fc9052a">Passing build #7351</a> · <a href="https://buildkite.com/lmcache/k3-multiprocess-test/builds/7380#01a249f3-debc-4712-b067-816c8365d865">Failing build #7380</a> · <a href="https://buildkite.com/lmcache/k3-multiprocess-test/builds/7377#01a249c4-8554-4306-b992-8f3ea9116942">Same failure in #7377</a> · <a href="https://github.com/vllm-project/vllm/pull/70994">vLLM #70994</a></p>
<p>Spend about five minutes on the video, twenty on the walkthrough, and five on the self-check.</p><figure class="mamba-figure">
  <video controls playsinline preload="metadata" width="1280" height="720" poster="/videos/blog/mamba-detached-checkpoint/poster-en.jpg" aria-label="Animated explainer · 4:14 · English AI narration">
    <source src="/videos/blog/mamba-detached-checkpoint/explainer-en.mp4" type="video/mp4">
    <track kind="captions" src="/videos/blog/mamba-detached-checkpoint/captions-en.vtt" srclang="en" label="English captions" default>
  </video>
  <figcaption><strong>Animated explainer · 4:14 · English AI narration</strong> · <a href="/videos/blog/mamba-detached-checkpoint/transcript-en.txt">Read the transcript</a> · <a href="/videos/blog/mamba-detached-checkpoint/explainer-en.mp4" download>Download MP4</a></figcaption>
</figure>
</section>
<section id="units">
<h2>2. Chunks cut across tokens. Groups organize layers.</h2>
<p>A tokenizer turns text into tokens. Processing the prompt is <strong>prefill</strong>. Generating subsequent tokens is <strong>decode</strong>. When two prompts share their start, prefix caching reuses earlier work. Here APC means vLLM's native Automatic Prefix Caching.</p>
<dl><dt>Token position</dt><dd>A coordinate in the sequence.</dd>
<dt>vLLM block</dt><dd>A GPU cache page for one engine group. The request's block table holds that group's physical block IDs.</dd>
<dt>LMCache chunk</dt><dd>A span of tokens LMCache indexes and transfers. One chunk can involve multiple GPU blocks and multiple cache objects.</dd>
<dt>Scheduler step</dt><dd>The amount of work scheduled in one round. It can end at a chunk boundary or cross it.</dd></dl>
<p>In this test each group block covers 960 tokens, the same as one LMCache chunk. Other models can use different geometries. <code>8809 = 9 × 960 + 169</code>. Chunk nine is <code>[7680, 8640)</code> and the 169-token tail is <code>[8640, 8809)</code>. <code>state@8640</code> is the state after consuming the first 8,640 tokens.</p>
<figure class="mamba-figure" data-mamba-ranks>
  <div class="mamba-controls" hidden><button type="button" data-rank="0" aria-pressed="true">TP rank 0</button><button type="button" data-rank="1" aria-pressed="false">TP rank 1</button></div>
  <div class="mamba-grid">
    <span></span><span>Chunk 8</span><span>Chunk 9</span><span>Tail</span>
    <span>Attention</span><span class="kv">KV 8</span><span class="kv">KV 9</span><span class="kv">KV tail</span>
    <span>KDA state</span><span class="state" data-position="7680">R0 · 7680</span><span class="state" data-position="8640">R0 · 8640</span><span class="state" data-position="8809">R0 · 8809</span>
  </div>
  <figcaption>Switch TP ranks. Labels show logical positions, not physical block IDs.</figcaption>
</figure>
<ol><li><strong>vLLM engine group</strong> is the allocation layer. Each group organizes layers by cache specification and policy and owns its block address space.</li>
<li><strong>LMCache kernel group</strong> is the transfer layer. It uses tensor shape, dtype, stride, layout, and engine group to decide which data can move together.</li>
<li><strong>LMCache object group</strong> is the storage and lookup layer. With object-group separation enabled, recurrent state and attention KV can use separate cache objects and lookup windows.</li></ol>
<p>The run logs show four engine groups per rank with a 960-token span each. The diagram combines three recurrent tracks into one row. Kimi-Linear's MLA latent can be replicated, while its KDA recurrent state is sharded across TP ranks. A chunk is a token range, a group organizes cache data, and a TP rank identifies a parallel shard.</p>
<p><a href="https://github.com/LMCache/LMCache/blob/0947a910df3ce4716f60d54efe4d4dff667e8788/docs/design/integration/vllm/hybrid-kv-cache-groups.md">Hybrid group design</a> · <a href="https://github.com/LMCache/LMCache/blob/0947a910df3ce4716f60d54efe4d4dff667e8788/lmcache/v1/common/kv_layer_groups.py#L670-L727">Object group grouping rules</a></p>
</section>
<section id="move">
<h2>3. Follow the bookmark at 8,640</h2>
<p>Attention typically reads a history of KV entries. A recurrent layer carries its history in a state. Think of it as a bookmark that remembers both where you stopped and what you read. Continuing at 8,640 needs <code>state@8640</code>. The state at 8,809 already incorporates the next 169 tokens.</p>
<p>With a batch token budget of 1,500, the last prefill step in this run went from 7,680 straight to 8,809. It crossed 8,640, so vLLM needed both the running state at the prompt end and the intermediate checkpoint. The old implementation could put that checkpoint in slot nine of the block table for this request. LMCache sliced the table and got the right state.</p>
<p><strong>#70994 changed the block-table invariant.</strong> In other request shapes, an intermediate checkpoint could borrow a neighboring slot and later be mistaken for that slot's own boundary state. The new implementation keeps every slot tied to its own range. The scheduler allocates an independent checkpoint block and tells the worker where to write the state. Now slot nine is <code>null</code>, the tail slot holds <code>state@8809</code>, and the detached block holds <code>state@8640</code>. vLLM can still use its local index. It also offers the group, block ID, and boundary to the connector through <code>boundary_state_offloads</code>. <a href="https://github.com/vllm-project/vllm/pull/70994">vLLM #70994 and the checkpoint lifetime</a></p>
<figure class="mamba-figure" data-mamba-demo="en">
  <h3>Where did the chunk-nine checkpoint go?</h3>
  <div class="mamba-controls" hidden><button type="button" data-go="play">Play all four steps</button><button type="button" data-go="previous">Previous</button><button type="button" data-go="next">Next</button></div>
  <p data-caption aria-live="polite">1 / 4 · Before: the checkpoint is in the block table</p>
  <div class="mamba-grid">
    <span></span><span>6,720–7,680</span><span>7,680–8,640</span><span>8,640–8,809</span>
    <span>Attention</span><span class="kv">KV</span><span class="kv">KV</span><span class="kv">KV</span>
    <span>Mamba table</span><span class="state">state@7680</span><span class="state" data-cell="table">state@8640</span><span class="state">state@8809</span>
    <span>Detached block</span><span></span><span class="empty" data-cell="detached">—</span><span></span>
    <span>LMCache store</span><span class="state">state@7680</span><span class="state" data-cell="stored">state@8640</span><span class="empty">Not a full chunk</span>
  </div>
  <figcaption><span data-result>Recoverable prefix · 8,640 tokens / rank</span></figcaption>
</figure>
<p><strong>The state went missing during store.</strong> The old full-chunk store copied block IDs only from the table. The ninth chunk's attention KV could still be stored, while the Mamba object group had a null input and was skipped. A <code>Stored 960 of 960</code> log can mean one group stored successfully. It does not certify that the recurrent state exists. The next lookup can restore only the first eight chunks. <a href="https://github.com/LMCache/LMCache/blob/0947a910df3ce4716f60d54efe4d4dff667e8788/lmcache/v1/multiprocess/modules/lmcache_driven_transfer.py#L930-L956">Null-block detection</a></p>
</section>
<section id="fix">
<h2>4. How #7215 repairs the store</h2>
<ol><li>New and continuing requests first build their usual full-chunk store range and the block IDs for each group.</li>
<li>If vLLM offers a checkpoint in the same step, fill the null slot in <strong>store metadata</strong> only when it belongs to the request's align-mode Mamba group and matches the end of a full chunk in that store. The request's original block table is left alone.</li>
<li>In eager mode, pin the block and release it at <code>finished_sending</code>. Lazy offload keeps its own hash checks and pins when it submits a batch. That prevents the detached GPU page from being recycled while an asynchronous copy is still reading it.</li></ol>
<p>The change applies in the default full-chunk path. The prompt-end-only policy in #7188 is separate: it saves space by keeping fewer intermediate states. Lowering the test's prefill budget to 960 avoids the failure by avoiding the cross-boundary shape. #7215 preserves that shape and repairs the underlying store instead.</p>
<p>The Draft PR reported 206 local CPU tests passing. GPU end-to-end testing on the affected nightly remains the explicit validation target in this walkthrough. <a href="https://github.com/LMCache/LMCache/pull/7215">#7215 and current checks</a> · <a href="https://github.com/LMCache/LMCache/pull/7188">#7188's separate retention policy</a></p>
</section>
<section id="nightly">
<h2>5. Why nightly verification missed it</h2>
<dl>
<dt>Buildkite nightly pin canary</dt><dd>With <code>VERIFY_AND_PIN_VLLM=true</code>, it runs the gRPC <code>vllm_bench</code> canary with Qwen3-14B as the default model and skips the full multiprocess group containing <code>kimi_linear_tp</code>. <a href="https://github.com/LMCache/LMCache/blob/0947a910df3ce4716f60d54efe4d4dff667e8788/.buildkite/k3_tests/multiprocess/pipeline.yml#L645-L665">Canary configuration</a></dd>
<dt>GitHub Actions CPU nightly</dt><dd>Its relevant matrix uses OPT and DeepSeek-V2-Lite. It covers CPU paths and MLA, but does not run this Kimi-Linear GPU TP=2 recurrent-state case. <a href="https://github.com/LMCache/LMCache/blob/0947a910df3ce4716f60d54efe4d4dff667e8788/.github/workflows/cpu_device.yml#L123-L163">CPU matrix</a></dd>
<dt>Full Kimi-Linear GPU lane</dt><dd>It clears local APC, keeps LMCache, and asserts exactly 8,640 tokens restored on each rank. That combination caught the problem after the canary accepted the pin. <a href="https://github.com/LMCache/LMCache/blob/0947a910df3ce4716f60d54efe4d4dff667e8788/.buildkite/k3_tests/multiprocess/scripts/workloads/vllm/kimi_linear_tp_verify.py#L149-L200">Restore verifier</a></dd>
</dl>
<h3>Five-minute self-check</h3>
<details><summary>Which range belongs to chunk nine, and why can't we use the tail state?</summary><p>[7680, 8640). State at 8809 has already seen the next 169 tokens.</p></details>
<details><summary>The checkpoint exists. Why does LMCache's next lookup still fall short?</summary><p>The preceding store saw a null slot and never wrote the ninth Mamba object.</p></details>
<details><summary>Why keep the detached block pinned after selecting its ID?</summary><p>The copy is asynchronous. Holding a reference keeps vLLM from recycling its source page before the worker has finished.</p></details>
</section>
