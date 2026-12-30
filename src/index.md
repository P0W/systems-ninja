<div class="book-cover">

![Systems Ninja cover](assets/cover.svg)

</div>

# Book Map & Index

> One unforgettable mental model per chapter. Visuals first, jargon last, hardware truth always.
>
> **Read it online:** [p0w.github.io/systems-ninja](https://p0w.github.io/systems-ninja/) · **Take it offline:** [PDF](https://p0w.github.io/systems-ninja/downloads/Systems-Ninja.pdf)

## How to Use This Index

Every chapter is self-contained and follows the exact same 5-beat rhythm:
**3 AM Crime Scene → Street Analogy → Visual Blueprint (SVG) → 15-Line Proof → `// broken` vs `// fixed`.**

| Part | Ch | Title | Core Mental Model |
|---|---|---|---|
| **Front** | — | [Preface](preface.md) | Why abstractions lie at 3 AM |
| **Part I: Stop Guessing** | **01** | [Your Averages Are Lying to You](ch01-measuring-truth.md) | Tail latency, coordinated omission, clocks, `perf` |
| | **02** | [C: The Loaded Gun With No Safety](ch02-c-without-self-harm.md) | UB, strict aliasing, `malloc` cliffs, C11 atomics, sanitizers |
| **Part II: The Silicon** | **03** | [The Assembly Line That Cheats](ch03-cpu-pipeline.md) | OoO execution, ROB, register renaming, `-O3` assembly |
| | **04** | [The Fortune Teller Inside Your CPU](ch04-branch-prediction-simd.md) | Branch prediction, speculative flushes, SIMD & AoS/SoA |
| | **05** | [The Fridge, The Pantry & The Grocery Store](ch05-caches-memory.md) | L1/L2/L3 caches, cache lines, prefetchers, latency ladder |
| | **06** | [When Cores Fight Over the Same Notebook](ch06-coherence-numa.md) | MESI coherence, store buffers, false sharing, NUMA |
| **Part III: The Illusionist** | **07** | [The Greatest Lie Your OS Ever Told](ch07-virtual-memory.md) | Virtual memory, 4-level page walks, TLB shootdowns, Huge Pages |
| | **08** | [Crossing the Border Wall](ch08-syscalls-interrupts.md) | User/kernel rings, `syscall` cost, vDSO, SoftIRQs, KPTI |
| | **09** | [Cloning, Context Switches & Who Gets the Mic](ch09-processes-scheduling.md) | `fork()` CoW traps, `posix_spawn`, CFS/EEVDF vs `SCHED_FIFO` |
| | **10** | [Why Your "Idle" Server Is Sabotaging You](ch10-hunting-jitter.md) | C-states, turbo, SMT, `isolcpus`/`nohz_full`, IRQ affinity, SMIs |
| **Part IV: Outside World** | **11** | [Passing Notes Between Processes](ch11-sync-ipc.md) | `futex`, SHM `mmap`, signals, lock-free SHM ring buffer |
| | **12** | [Disks Are Liars and `fsync` Has Trust Issues](ch12-storage-page-cache.md) | Page cache, dirty writeback, `O_DIRECT`, NVMe, `sendfile` |
| | **13** | [Stop Calling Me, I'll Call You (`epoll` & `io_uring`)](ch13-async-io.md) | Non-blocking I/O, `epoll` ET traps, `io_uring` SQ/CQ rings |
| | **14** | [From Fiber Cable to Your Buffer](ch14-kernel-networking.md) | NIC DMA rings, NAPI, RSS, TCP 40ms Nagle trap, UDP multicast |
| | **15** | [Firing the Kernel (Kernel Bypass & the Wire)](ch15-kernel-bypass.md) | XDP vs `AF_XDP` vs DPDK vs `ef_vi`, HW timestamps, sequence gaps |
| **Part V: Forensics** | **16** | [Six 3 AM Latency Autopsies](ch16-latency-autopsies.md) | Full-stack nanosecond map + 6 real production mysteries |
| **Back** | — | [Appendix: The Laminated Cheat Sheet](appendix-cheatsheet.md) | Latency numbers + `// broken` vs `// fixed` rapid lookup |
| | — | [Glossary: Jargon Translated to Human](glossary.md) | Every scary systems term in one sarcastic sentence |
