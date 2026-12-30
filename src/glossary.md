# Glossary — Jargon Translated to Human

> *"We don't have a false-sharing problem, we don't even use locks."*  
> — **Every Postmortem Ever Filed Under `perf c2c`**

Every terrifying acronym from Chapters 1–16, decoded into plain English with zero academic throat-clearing and maximum disrespect for leaky abstractions.

---

**ABI / Alignment**
The binary treaty (calling convention, struct layout, padding) that lets compiled object files talk without shredding the stack. Natural alignment parks an *N*-byte value at an address divisible by *N* so the CPU doesn't have to split one load across two cache lines like an amateur.

**AoS vs SoA (Array of Structures vs Structure of Arrays)**
`struct { float x, y, z; } pts[N]` (AoS) versus `struct { float x[N], y[N], z[N]; }` (SoA). SoA lets SIMD lanes and hardware prefetchers devour contiguous hot fields without dragging cold fields along as dead weight into L1 cache.

**Branch Misprediction**
When the CPU bets wrong on an `if` statement, flushes ~15–20 cycles of speculative work down the drain, and trudges back to the fork in shame. Predictable branches are basically free; 50/50 random branches are pure latency venom.

**C-states (C0, C1, C3, C6)**
CPU idle power-saving modes, where **C0** means wide awake and **C6** means the core flushed its caches and slipped into a coma. Fantastic for your laptop battery; a 100–200 µs P99.9 crime scene on a quiet trading server.

**Cache Line**
The atomic currency of CPU memory — **64 bytes** on almost all modern x86-64 and ARM64 chips. Even if you only touch a single `uint8_t`, the hardware hauls all 64 surrounding bytes into cache whether you invited them or not.

**Coordinated Omission**
The #1 benchmark hallucination: a closed-loop load generator politely pauses while the server freezes, recording one bad sample instead of the thousands of real requests piling up at the door. If your benchmark waits for the server to catch its breath, it is lying to your face.

**CoW (Copy-on-Write)**
The kernel's lazy-copying trick (used by `fork()`): parent and child share read-only memory pages until one dares to write, triggering a page fault and a copy. Adorable for tiny CLI utilities; a 150 ms latency grenade when paired with a 32 GB heap and Huge Pages.

**DMA (Direct Memory Access)**
Hardware devices (like NICs and NVMe drives) reading and writing straight to RAM (or L3 cache via Intel DDIO) without making the CPU babysit every byte. The CPU just rings a doorbell and gets out of the way.

**DPDK (Data Plane Development Kit)**
A user-space C library that hands the Linux kernel a pink slip on the network hot path by mapping NIC rings straight into your process and polling them in a ruthless busy-loop. Trades 100% of one CPU core for ~1–3 µs wire-to-wire latency.

**EEVDF (Earliest Eligible Virtual Deadline First)**
Linux's modern default CPU scheduler (replacing CFS in Linux 6.6+), slicing CPU time with virtual deadlines so latency-sensitive tasks wake up faster. Nice upgrade, still no substitute for pinning hot threads (`sched_setaffinity`) onto `isolcpus` cores under `SCHED_FIFO`.

**`epoll` ET / LT (Edge-Triggered vs Level-Triggered)**
Linux's scalable I/O readiness multiplexer: **LT** keeps nagging you while bytes remain unread; **ET** taps you on the shoulder *once* when fresh bytes arrive. Forget to drain an `EPOLLET` socket until `EAGAIN` and that client will silently hang until the next solar eclipse.

**False Sharing**
When two cores mutate *completely unrelated* variables that happen to share a 64-byte cache line, igniting nonstop cache-coherence ping-pong. Congratulations: you wrote lock-free code, and the silicon helpfully converted it into a slow global lock anyway.

**First-Touch Policy**
Linux's NUMA memory rule: `malloc()`/`mmap()` only reserves virtual addresses, and physical RAM is allocated on whichever CPU socket *first writes* to that page. Zeroing a buffer on Socket 0 before handing it to Socket 1 workers sentences you to cross-socket memory commutes forever.

**`fsync`**
The POSIX syscall that forces dirty page-cache buffers all the way down to non-volatile platters or flash before returning. Mandatory for durability; career-limiting on a hot path because it turns a 500 ns write into a multi-millisecond brick wall.

**Futex (Fast Userspace Mutex)**
Linux's hybrid lock primitive: stay completely in user space with a single atomic CAS when uncontended (~20 ns), and only trap into the kernel to nap when someone else holds the lock. Underlies `pthread_mutex_t` and most modern synchronization.

**HITM (Hit Modified)**
A hardware performance counter event meaning Core A tried to touch a cache line sitting *dirty* in Core B's private cache. High `Tot Hitm` in `perf c2c` is the smoking gun for false sharing or savage lock contention.

**Huge Pages (2 MB / 1 GB)**
Oversized virtual memory pages that let a single TLB entry cover 512× (or 262,144×) more RAM than tiny 4 KB pages, slashing TLB misses on huge datasets. Use **explicit** `hugetlbfs` pages in low-latency apps, and shoot Transparent Huge Pages (THP) on sight to avoid compaction stalls.

**ILP (Instruction-Level Parallelism)**
A single core executing 4–8 independent instructions in the *same* clock cycle across multiple ALU/load/store ports. Immediately murdered by serial pointer-chasing chains (hello, linked lists).

**`io_uring`**
Linux's modern async I/O interface built on two shared-memory lock-free ring buffers (Submission Queue and Completion Queue) between user space and kernel. Fires thousands of disk or network ops with zero syscalls per I/O in `SQPOLL` mode.

**KPTI (Kernel Page-Table Isolation)**
The Meltdown mitigation that splits user and kernel page tables, taxing every syscall and interrupt with CR3 switches and PCID pressure on Meltdown-vulnerable CPUs (AMD and newer Intel are excused). Yet another reason to batch syscalls or fire the kernel entirely.

**MESI / MESIF / MOESI**
The cache-coherence state machines (Modified, Exclusive, Shared, Invalid, plus Forward/Owned) forcing every core's L1/L2 cache to agree on reality. The invisible protocol behind every RFO stall and cross-core latency cliff.

**MLP (Memory-Level Parallelism)**
Keeping 10+ independent cache misses in flight to RAM simultaneously so their ~90 ns latencies overlap instead of queuing end-to-end. Contiguous arrays unleash MLP; pointer-chasing trees and linked lists execute it at dawn.

**Nagle's Algorithm**
A 1984 TCP relic that buffers tiny outgoing writes until prior un-ACKed data is acknowledged, designed to save dial-up modems from small-packet storms. Paired with TCP Delayed ACK on the receiver, it manufactures the infamous **40 ms standoff** — kill it with `TCP_NODELAY`.

**NAPI (New API)**
Linux's interrupt-mitigation scheme for NICs: instead of letting every single packet hammer the CPU with a hardware interrupt (instant livelock), the first packet fires an IRQ and switches the driver to polling batches inside SoftIRQ.

**NUMA (Non-Uniform Memory Access)**
Multi-socket server architecture where each CPU socket owns its own local RAM controller; fetching from the *other* socket's RAM crosses an interconnect and costs ~1.5–2× the latency. Always keep NIC, IRQs, threads, and memory on the exact same NUMA node.

**`O_DIRECT`**
An `open()` flag that bypasses the Linux Page Cache and DMAs straight between your aligned user buffer and the NVMe drive. Stops double-buffering and ambush kernel writeback stalls when your database or journal already manages its own cache.

**OoO Execution (Out-of-Order Execution)**
Modern CPUs dynamically executing instructions the instant their operands are ready — ignoring the order you typed them — then retiring results in program order so you stay blissfully unaware. The reason sloppy microbenchmarks without data dependencies lie through their teeth.

**Page Cache**
Linux's automatic RAM cache of recently read/written disk blocks. Makes naive file I/O look heroically fast right up until dirty-page writeback (`dirty_ratio`) ambushes your thread while flushing gigabytes to disk.

**PGO (Profile-Guided Optimization)**
Compiling your binary twice: run it on real traffic to record hot branches, then recompile so the compiler packs hot basic blocks linearly in I-cache. Often a free 5–15% speedup without writing a single extra line of C.

**Register Renaming**
The CPU's sleight of hand mapping your 16 architectural x86-64 registers onto hundreds of physical silicon registers under the hood. Erases false write-after-read/write-after-write hazards so Out-of-Order execution can actually stretch its legs.

**RFO (Read For Ownership)**
The cache-coherence broadcast a core fires before writing to a cache line, demanding exclusive custody and invalidating every other core's copy. The exact hardware transaction that turns false sharing and naive `malloc` arenas into molasses.

**ROB (Reorder Buffer)**
The hardware queue (often 300–600+ entries deep on modern cores) tracking every in-flight speculative instruction until it retires cleanly in program order. When a RAM load misses at the head of the ROB, the whole core sits in traffic waiting for it to clear.

**RSS (Receive Side Scaling)**
NIC hardware hashing incoming packet headers (5-tuple) to spray flows across multiple RX queues and CPU cores in parallel. Without RSS, Core 0 drowns in SoftIRQs while 31 other cores sit around watching.

**`SCHED_FIFO`**
A Linux real-time scheduling policy where a runnable thread keeps the core until it explicitly blocks or yields — never preempted by ordinary `SCHED_OTHER` peasants. Great for pinned hot-path threads, and the fastest known way to lock yourself out of SSH if you spin-loop on an un-isolated core.

**SIMD (Single Instruction, Multiple Data)**
CPU vector instructions (SSE, AVX2, AVX-512, ARM NEON) that apply one operation to 4, 8, or 16 numbers simultaneously inside a single wide register. Upgrades linear scans, parsing, and checksums from scalar crawls to memory-bandwidth rockets.

**SMI (System Management Interrupt)**
A stealth, non-maskable firmware interrupt from the BIOS/motherboard that kidnaps your CPU into invisible SMM mode for hundreds of microseconds — invisible to ordinary `perf` profiles, though `perf stat --smi-cost` (Intel), `turbostat`, and `hwlatdetect` will happily testify against it. The final boss when you've tuned everything else and still see ghost spikes.

**SoftIRQ**
Deferred kernel interrupt work (like `NET_RX` packet processing and `TIMER` callbacks) that runs right after a hardware IRQ — happily preempting your user-space thread on that core. Isolate hot cores and herd IRQs elsewhere so SoftIRQs never photobomb your P99.9.

**Store Buffer**
A tiny per-core hardware queue that absorbs memory writes so the CPU doesn't stall waiting for cache ownership, letting later reads from *other* addresses cut ahead of pending stores. The reason x86 TSO still allows Store-Load reordering unless you drop a barrier (`mfence` / `memory_order_seq_cst`).

**Strict Aliasing**
The C11 rule (6.5p7) forbidding you from accessing an object through a pointer of an unrelated type (except character types like `char *`). Break it and the optimizer is legally empowered to assume the pointers never overlap and quietly vaporize your logic — use `memcpy()` for type-punning.

**Tail Latency (P99 / P99.9 / P99.99)**
The slowest 1%, 0.1%, or 0.01% of requests — which, at 10,000 req/sec, strike 100×, 10×, or 1× *every single second*. Averages tell you how your service feels in a PowerPoint deck; tail latency tells you when you get paged at 3 AM.

**TLB Shootdown**
When one core unmaps or alters virtual memory (`munmap`, `mprotect`), the kernel blasts an Inter-Processor Interrupt (IPI) to every other core running that process to flush stale TLB entries. The hidden tax lurking behind multi-threaded `free()` storms.

**TSO (Total Store Order)**
x86-64's relatively forgiving hardware memory model: loads stay ordered with loads, stores stay ordered with stores, and *only* a later load can sneak past an earlier store (via the store buffer). ARM64 is far weaker — write portable C11 `<stdatomic.h>` instead of betting your career on x86 TSO.

**UB (Undefined Behavior)**
Operations the C11 standard refuses to define (signed overflow, null deref, out-of-bounds access, data races), granting the compiler a blank check to assume they *never* happen. Never "just test what GCC does" for UB — the next compiler upgrade will cheerfully delete your bounds check and call it an optimization.

**vDSO (Virtual Dynamic Shared Object)**
A tiny kernel-mapped shared library injected into every Linux process so hot read-only queries like `clock_gettime()` finish in ~20 ns of pure user-space code without paying the syscall toll.

**XDP (eXpress Data Path)**
An eBPF hook bolted right inside the NIC driver's RX ring *before* Linux even allocates an `sk_buff`. Lets you drop DDoS floods, forward packets, or redirect frames straight to user space (`AF_XDP`) at tens of millions of packets per second.
