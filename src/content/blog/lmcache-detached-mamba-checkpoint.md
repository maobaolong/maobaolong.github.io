---
title: "消失的第九个 chunk：vLLM 的 Mamba checkpoint 搬家之后"
description: "从 token、block 和 group 讲起，用动图看懂 vLLM #70994 为什么让 Kimi-Linear 少恢复 960 个 token，以及 LMCache #7215 怎么修。"
publishedAt: 2026-12-06
category: "AI Infra"
tags: ["LMCache", "vLLM", "Mamba", "KV Cache", "CI"]
author: "Maobaolong"
readingTime: "30 分钟导读"
featured: true
draft: false
---
<link rel="stylesheet" href="/videos/blog/mamba-detached-checkpoint/guide.css">
<script type="module" src="/videos/blog/mamba-detached-checkpoint/guide.js"></script>

<p><a href="/en/blog/lmcache-detached-mamba-checkpoint/" data-language-toggle>Read in English</a></p>

<section id="why">
<h2>1. 为什么这个问题最近才出现</h2>
<p>在 Kimi-Linear TP=2 的测试里，脚本先发一条 <strong>8,809 token</strong> 的 prompt 填充缓存。第二次用 vLLM 自己的 GPU prefix cache 做对照。下文把这个原生 Automatic Prefix Caching 路径简称 APC。第三次前只清掉 GPU prefix cache，保留 LMCache，再发完全相同的请求。最后既比较输出 token IDs，也检查两条路径复用的前缀长度。</p>
<div class="mamba-metrics"><div><strong>8,640</strong><br>vLLM 本地 APC 命中</div><div><strong>7,680</strong><br>LMCache 每个 TP rank 恢复</div><div><strong>960</strong><br>差一个完整 chunk</div></div>
<p>这不是 gRPC 启动问题。两次 replay 都完成，输出的 99 个 token ID 一致。失败的是精确恢复长度的断言。另一个 LMCache 分支用同一个新 vLLM pin 也观察到了相同结果。</p>
<p>时间线给出了线索。通过的构建 #7351 用 <code>dev206+ga3c49484e</code>；失败的 #7380 用 <code>dev290+gf8d351340</code>。两者之间合入了 vLLM <strong>#70994</strong>。它把 prefill 中间的 Mamba checkpoint 从请求的 block table 搬到独立 block。vLLM 自己知道新位置，所以本地 APC 仍正常。LMCache 的旧 full-chunk store 依赖旧位置，于是才在换 pin 后暴露。</p>
<p><a href="https://buildkite.com/lmcache/k3-multiprocess-test/builds/7351#01a24439-5cd1-413a-a83e-cf9a9fc9052a">旧 pin 通过</a> · <a href="https://buildkite.com/lmcache/k3-multiprocess-test/builds/7380#01a249f3-debc-4712-b067-816c8365d865">新 pin 失败</a> · <a href="https://buildkite.com/lmcache/k3-multiprocess-test/builds/7377#01a249c4-8554-4306-b992-8f3ea9116942">另一分支复现</a> · <a href="https://github.com/vllm-project/vllm/pull/70994">vLLM #70994</a></p>
<p>先用约 5 分钟看口播，再用 20 分钟读分解，最后留 5 分钟自测。</p><figure class="mamba-figure">
  <video controls playsinline preload="metadata" width="1280" height="720" poster="/videos/blog/mamba-detached-checkpoint/poster-zh.jpg" aria-label="动画短片 · 5:13 · 中文 AI 口播">
    <source src="/videos/blog/mamba-detached-checkpoint/explainer-zh.mp4" type="video/mp4">
    <track kind="captions" src="/videos/blog/mamba-detached-checkpoint/captions-zh.vtt" srclang="zh" label="中文字幕" default>
  </video>
  <figcaption><strong>动画短片 · 5:13 · 中文 AI 口播</strong> · <a href="/videos/blog/mamba-detached-checkpoint/transcript-zh.txt">阅读口播稿</a> · <a href="/videos/blog/mamba-detached-checkpoint/explainer-zh.mp4" download>下载视频</a></figcaption>
</figure>
</section>
<section id="units"><h2>2. 横着切 chunk，纵着分 group</h2>
<dl class="box">
<dt>Token 位置</dt><dd>序列上的坐标。有了它，才能说清“处理到哪”和“缓存能恢复到哪”。</dd>
<dt>vLLM block</dt><dd>某个 engine group 的 GPU 缓存页。请求的 block table 按组列出物理 block ID。这里每页覆盖 960 tokens，在其他模型中不同组可能不同。</dd>
<dt>LMCache chunk</dt><dd>LMCache 用于切分与索引的一段 token 范围，同一个 chunk 可以有多个对象组的缓存数据。它不是 GPU 的物理页。</dd>
<dt>Scheduler step</dt><dd>这一轮实际处理多少 token。它受 batch token 预算和边界规则影响，可跨 chunk，也可在 chunk 内结束。</dd>
</dl>
<p>这个案例的收尾是 <code>8,809 = 9 × 960 + 169</code>。第 9 个完整 chunk 是 <code>[7680, 8640)</code>。它右边的尾段是 <code>[8640, 8809)</code>。读 <code>state@8640</code> 的意思是，已经消费了前 8,640 个 token 的状态。</p>
<figure class="mamba-figure" data-mamba-ranks>
  <div class="mamba-controls" hidden><button type="button" data-rank="0" aria-pressed="true">TP rank 0</button><button type="button" data-rank="1" aria-pressed="false">TP rank 1</button></div>
  <div class="mamba-grid">
    <span></span><span>第 8 段</span><span>第 9 段</span><span>尾段</span>
    <span>Attention</span><span class="kv">KV 8</span><span class="kv">KV 9</span><span class="kv">KV tail</span>
    <span>KDA state</span><span class="state" data-position="7680">R0 · 7680</span><span class="state" data-position="8640">R0 · 8640</span><span class="state" data-position="8809">R0 · 8809</span>
  </div>
  <figcaption>切换 TP rank，观察同一边界属于哪个分片。标签是逻辑位置，不是实际 block ID。</figcaption>
</figure>
<h3>三个名字相近的 group</h3>
<ol>
<li><strong>vLLM engine group</strong> 是分配层。按缓存规格和管理规则组织层。每组各有自己的 block IDs。</li>
<li><strong>LMCache kernel group</strong> 是搬运层。考虑 shape、dtype、stride 和所属 engine group 等。即使 shape 一样，两个独立的 block 地址空间也不能混成一个 kernel group。</li>
<li><strong>LMCache object group</strong> 是存取层。开启 separate object groups 时，按是否是 recurrent state、窗口大小等语义对 kernel group 分桶。一个对象组一个逻辑缓存对象，注意力和 recurrent state 可以有独立的写入、查找与窗口规则。</li>
</ol>
<p>#7380 实际日志每个 rank 注册了四个 engine group，token spans 都是 960。图把三个 recurrent 轨道简化成一行，并把 MLA attention 画成另一行。TP 则是在这些 group 之外的并行维度。Kimi-Linear 的 MLA latent 可复制，KDA recurrent state 需要保留各自的 TP shard。</p>
<p><a href="https://github.com/LMCache/LMCache/blob/0947a910df3ce4716f60d54efe4d4dff667e8788/docs/design/integration/vllm/hybrid-kv-cache-groups.md">Hybrid KV cache groups 设计</a> · <a href="https://github.com/LMCache/LMCache/blob/0947a910df3ce4716f60d54efe4d4dff667e8788/lmcache/v1/common/kv_layer_groups.py#L670-L727">object group 分桶代码</a></p>
</section>
<section id="move"><h2>3. 追踪 8,640 处的书签</h2>
<p>Attention 通常要读一段历史 KV。Recurrent 层则把历史累积进一个 state，从正确的边界 state 继续递推。把它想成会记录“读到哪里、读出了什么”的书签。<strong>在 8,640 接着算，需要 state@8640。已经递推到 8,809 的 state 会把后面的内容混进来。</strong></p>
<p>在 1,500 的调度预算下，最后一个 prefill step 在这个案例中从 7,680 直接走到 8,809。它跨过了 8,640，所以 vLLM 除了产生 prompt 末尾的运行状态，还需要导出中间边界的 checkpoint。之前这条测试能通过，因为旧实现在本例能把 <code>state@8640</code> 保存到第 9 个表槽，LMCache 切表正好拿对。</p>
<p>#70994 让请求表每一列严格对应自己的 block 范围。这主要是为了解决旧机制可能借用相邻列存 checkpoint、随后把该列误当成另一边界状态的问题。新版由 scheduler 计划独立 checkpoint block，worker 按显式元数据写数据。vLLM 本地索引仍能命中它。外部 connector 则从 <code>boundary_state_offloads</code> 接收 <strong>group、block ID、boundary</strong>。这个案例里的第 9 个表槽是 <code>null</code>，但独立 block 仍然持有 <code>state@8640</code>。</p>
<figure class="mamba-figure" data-mamba-demo="zh">
  <h3>第 9 个 chunk 的 checkpoint 去了哪？</h3>
  <div class="mamba-controls" hidden><button type="button" data-go="play">播放四步</button><button type="button" data-go="previous">上一步</button><button type="button" data-go="next">下一步</button></div>
  <p data-caption aria-live="polite">1 / 4 · 旧布局：checkpoint 在表内</p>
  <div class="mamba-grid">
    <span></span><span>6,720–7,680</span><span>7,680–8,640</span><span>8,640–8,809</span>
    <span>Attention</span><span class="kv">KV</span><span class="kv">KV</span><span class="kv">KV</span>
    <span>Mamba 表</span><span class="state">state@7680</span><span class="state" data-cell="table">state@8640</span><span class="state">state@8809</span>
    <span>独立 block</span><span></span><span class="empty" data-cell="detached">—</span><span></span>
    <span>LMCache 写入</span><span class="state">state@7680</span><span class="state" data-cell="stored">state@8640</span><span class="empty">非 full chunk</span>
  </div>
  <figcaption><span data-result>可恢复前缀 · 8,640 tokens / rank</span> · <a href="/videos/blog/mamba-detached-checkpoint/ninth-chunk-zh.gif">顺序动画（GIF）</a></figcaption>
</figure>
<p>按上图第 3 步看失败点：旧 LMCache 自己按 block table 做 full-chunk store。第 9 段 attention KV 可以成功写入，Mamba 那组全为 null 时会被服务端跳过。<code>Stored 960 of 960</code> 可以只反映至少有一个组写完；它不证明这个 chunk 的 recurrent state 存进去了。后续 lookup 没法以 8,640 的正确 state 恢复，复用前缀只到 7,680。</p>
<p><a href="https://github.com/vllm-project/vllm/pull/70994">vLLM 的新旧槽位不变量与生命周期</a> · <a href="https://github.com/LMCache/LMCache/blob/0947a910df3ce4716f60d54efe4d4dff667e8788/lmcache/v1/multiprocess/modules/lmcache_driven_transfer.py#L930-L956">store 的 null 检测</a></p>
</section>
<section id="fix"><h2>4. #7215 怎么补回来</h2>
<ol>
<li><strong>先走原本的 full-chunk 切分。</strong> 新请求和继续 prefill 的请求共用 store 入口。正常构造这次写入的 token 范围和每组 block IDs。</li>
<li><strong>再用同一步的 hand-off 补空槽。</strong> 必须是同一请求的 align-mode Mamba group、处于本次 store 范围、落在完整 chunk 的右边界，并且原表槽为空。补进的是 store metadata 的 block ID，原表和 tracker 里的表不被改写。非空槽用原值。</li>
<li><strong>保证 block 在异步拷贝期间有效。</strong> Eager store 复用已有的 pin，收到 <code>finished_sending</code> 后释放。Lazy offload 仍由它自己的队列保存 block hash，提交前重新验证并 pin，收到完成回执再释放。</li>
</ol>
<div class="box"><strong>修复边界</strong><p>#7215 修的是默认 full-chunk store。新版 hand-off 缺失时仍沿用已有表路径。粒度更细的 unfull-chunk 有自己的存取路径。#7188 的 prompt-end-only 功能则会主动少存中间 state，属于另外一个缓存策略。</p></div>
<p>回归测试用空表槽、同边界的 checkpoint 和不相关的边界模拟故障，并验证已有表项、早先已存 chunk、eager pin/release 与 lazy hand-off。创建 Draft PR 时本地 206 个相关用例通过，原始 Kimi-Linear GPU E2E 尚待验证。因此图中 8,640 是修复后的预期值。</p>
<p><a href="https://github.com/LMCache/LMCache/pull/7215">#7215 与当前验证状态</a> · <a href="https://github.com/LMCache/LMCache/blob/97f2fa69c7f0bf98f958987f412f18e409c211a8/lmcache/integration/vllm/lmcache_mp_connector.py#L2341-L2391">full-chunk 修复代码</a> · <a href="https://github.com/LMCache/LMCache/blob/97f2fa69c7f0bf98f958987f412f18e409c211a8/tests/v1/test_mp_connector_unfull_chunk.py#L443-L502">回归测试</a></p>
</section>
<section id="nightly"><h2>5. Nightly 为什么放行了这个版本</h2>
<dl class="box">
<dt>Buildkite nightly pin canary</dt><dd><code>VERIFY_AND_PIN_VLLM=true</code> 时，跳过包括 <code>kimi_linear_tp</code> 在内的完整 multiprocess 测试组，改跑 gRPC 上的 <code>vllm_bench</code>。该 workload 默认是 Qwen3-14B，因此没有 Kimi-Linear 的 Mamba/KDA checkpoint 场景。</dd>
<dt>GitHub Actions CPU nightly</dt><dd>相关 CPU matrix 用 OPT-125M 和 DeepSeek-V2-Lite。后者有 MLA，可覆盖 MLA 相关路径，但并不等于 Kimi-Linear 的 MLA + KDA 混合、TP=2、独立 checkpoint 写回这条路径。</dd>
<dt>真正击中问题的 GPU lane</dt><dd>用 Kimi-Linear TP=2，加上跨过边界的 prefill，清掉 GPU APC 后精确要求每个 rank 恢复 8,640 tokens，还要求输出 token IDs 一致。普通 benchmark 可以通过，这条断言仍能抓到“少复用一段”的回归。</dd>
</dl>
<p><a href="https://github.com/LMCache/LMCache/blob/0947a910df3ce4716f60d54efe4d4dff667e8788/.buildkite/k3_tests/multiprocess/pipeline.yml#L645-L665">Buildkite canary 入口</a> · <a href="https://github.com/LMCache/LMCache/blob/0947a910df3ce4716f60d54efe4d4dff667e8788/.github/workflows/cpu_device.yml#L123-L163">CPU matrix</a> · <a href="https://github.com/LMCache/LMCache/blob/0947a910df3ce4716f60d54efe4d4dff667e8788/.buildkite/k3_tests/multiprocess/scripts/workloads/vllm/kimi_linear_tp_verify.py#L149-L200">Kimi-Linear verifier</a></p>
<h3>合上图，试着回答</h3>
<details><summary>① 第 9 个 chunk 是哪个区间？为什么 8,809 的状态不能用？</summary><p>[7,680, 8,640)。要从 8,640 继续计算，必须用恰好处理完前 8,640 token 的状态。8,809 已经吸收了尾段 169 tokens。</p></details>
<details><summary>② 为什么 vLLM 可命中，LMCache 却少一个？</summary><p>vLLM 的本地索引跟着 checkpoint 搬到了独立 block。旧 LMCache store 只看表，写入时跳过 null Mamba 槽。LMCache lookup 看到的是已经少了状态的缓存。</p></details>
<details><summary>③ PR 为什么要 pin？可以把 prefill 步长设成 960 吗？</summary><p>Pin 是为了让异步搬运期间独立 block 不被回收。把预算改为 960 可绕开本例跨边界的形状，但也会让测试不再覆盖这个 detached checkpoint 形状。#7215 直接修 store，因此保留原预算。</p></details>
</section>
