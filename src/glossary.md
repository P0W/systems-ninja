# Glossary — Jargon Translated to Human

Every scary acronym from Chapters 1–16, decoded into plain English with zero academic throat-clearing.

---

**ABI / Alignment**
The binary handshake (calling convention, struct layout, padding) that lets compiled object files talk without corrupting the stack. Natural alignment puts an *N*-byte value at an address divisible by *N* so the CPU doesn't split one load across two cache lines.

**AoS vs SoA (Array of Structures vs Structure of Arrays)**
`struct { float x, y, z; } pts[N]` (AoS) versus `struct { float x[N], y[N], z[N]; }` (SoA). SoA lets SIMD lanes and hardware prefetchers chew through contiguous hot fields without hauling cold fields into L1 cache.

**Branch Misprediction**
When the CPU bets wrong on an `if` statement, flushes ~15–20 cycles of speculative work out of the pipeline, and walks back to the fork in shame. Predictable branches are basically free; 50/50 random branches are latency poison.

**C-states (C0, C1, C3, C6)**
CPU idle power-saving modes, where **C0** means wide awake and **C6** means the core flushed its caches and went into a coma. Great for your laptop battery; a 100–200 µs P99.9 catastrophe on a quiet trading server.

**Cache Line**
The atomic unit of CPU memory transfer — **64 bytes** on almost all modern x86-64 and ARM64 chips. Even if you only read a single `uint8_t`, the hardware fetches all 64 surrounding bytes whether you asked for them or not.

**Coordinated Omission**
The #1 benchmark bug: a closed-loop load generator politely pauses while the server freezes, recording one bad sample instead of the thousands of real requests that would have queued up. If your benchmark waits for the server to recover, it is lying to you.

**CoW (Copy-on-Write)**
The kernel's lazy-copying trick (used by `fork()`): parent and child share read-only memory pages until one of them writes, triggering a page fault and a copy. Harmless for tiny tools; a 150 ms latency bomb when combined with a 32 GB heap and Huge Pages.

**DMA (Direct Memory Access)**
Hardware devices (like NICs and NVMe drives) reading and writing straight to RAM (or L3 cache via Intel DDIO) without bothering the CPU to copy every byte. The CPU just rings a doorbell and gets out of the way.

**DPDK (Data Plane Development Kit)**
A user-space C library that evicts the Linux kernel from the network hot path by mapping NIC rings directly into your process and polling them in a tight busy-loop. Trades 100% of one CPU core for ~1–3 µs wire-to-wire latency.

**EEVDF (Earliest Eligible Virtual Deadline First)**
Linux's modern default CPU scheduler (replacing CFS in Linux 6.6+), which slices CPU time using virtual deadlines so latency-sensitive tasks wake up faster. Still no match for pinning critical threads with `isolcpus` and `SCHED_FIFO`.

**`epoll` ET / LT (Edge-Triggered vs Level-Triggered)**
Linux's scalable I/O readiness multiplexer: **LT** keeps nagging you while data remains unread; **ET** taps you on the shoulder *once* when new bytes arrive. Forget to drain an `EPOLLET` socket until `EAGAIN` and your connection will silently hang forever.

**False Sharing**
When two cores modify *completely different* variables that happen to live in the same 64-byte cache line, triggering nonstop cache-coherence ping-pong. You wrote lock-free code, and the hardware helpfully turned it into a slow global lock anyway.

**First-Touch Policy**
Linux's NUMA memory rule: `malloc()`/`mmap()` only reserves virtual addresses, and physical RAM is allocated on whichever CPU socket *first writes* to that page. Zeroing a buffer on Socket 0 before handing it to Socket 1 workers dooms you to cross-socket memory traffic.

**`fsync`**
The POSIX syscall that forces dirty page-cache buffers all the way down to non-volatile disk platters/flash before returning. Essential for durability; lethal if called on your hot path because it turns a 500 ns write into a multi-millisecond stall.

**Futex (Fast Userspace Mutex)**
Linux's hybrid lock primitive: stay completely in user space with a single atomic CAS when uncontended (~20 ns), and only trap into the kernel to sleep when someone else holds the lock. Underlies `pthread_mutex_t` and most modern synchronization.

**HITM (Hit Modified)**
A hardware performance counter event meaning Core A tried to read/write a cache line that was sitting *dirty* in Core B's private cache. High `Tot Hitm` in `perf c2c` is the smoking gun for false sharing or brutal lock contention.

**Huge Pages (2 MB / 1 GB)**
Oversized virtual memory pages that let a single TLB entry cover 512× (or 262,144×) more RAM than standard 4 KB pages, slashing TLB misses on large datasets. Use **explicit** `hugetlbfs` pages in low-latency apps, and turn *off* Transparent Huge Pages (THP) to avoid compaction stalls.

**ILP (Instruction-Level Parallelism)**
A single core executing 4–8 independent instructions in the *same* clock cycle across multiple ALU/load/store ports. Destroyed by long serial dependency chains (like chasing a linked list).

**`io_uring`**
Linux's modern async I/O interface built on two shared-memory lock-free ring buffers (Submission Queue and Completion Queue) between user space and kernel. Lets you fire thousands of disk or network ops with zero syscalls per I/O in `SQPOLL` mode.

**KPTI (Kernel Page-Table Isolation)**
The Meltdown mitigation that splits user and kernel page tables, making every syscall and interrupt slightly more expensive due to CR3 switches/PCID pressure. Another great reason to batch syscalls or bypass the kernel entirely.

**MESI / MESIF / MOESI**
The cache-coherence state machines (Modified, Exclusive, Shared, Invalid, plus Forward/Owned) that keep every core's L1/L2 cache agreeing on memory. The invisible protocol behind every RFO stall and cross-core latency spike.

**MLP (Memory-Level Parallelism)**
Keeping 10+ independent cache misses in flight to RAM simultaneously so their ~90 ns latencies overlap instead of stacking end-to-end. Contiguous arrays unlock MLP; pointer-chasing trees and linked lists murder it.

**Nagle's Algorithm**
A 1984 TCP optimization that buffers tiny outgoing writes until prior un-ACKed data is acknowledged, preventing small-packet storms. When paired with TCP Delayed ACK on the receiver, it creates the infamous **40 ms standoff** — disable it with `TCP_NODELAY`.

**NAPI (New API)**
Linux's interrupt-mitigation mechanism for NICs: instead of firing a hardware interrupt for every single packet (which causes livelock), the first packet triggers an IRQ and switches the driver to polling batches inside SoftIRQ.

**NUMA (Non-Uniform Memory Access)**
Multi-socket server architecture where each CPU socket has its own local RAM controller; accessing the *other* socket's RAM crosses an interconnect and costs ~1.5–2× the latency. Always keep NIC, IRQs, threads, and memory on the same NUMA node.

**`O_DIRECT`**
An `open()` flag that bypasses the Linux Page Cache and DMAs straight between your aligned user buffer and the NVMe drive. Prevents double-buffering and unpredictable kernel writeback stalls when your database or journal manages its own cache.

**OoO Execution (Out-of-Order Execution)**
Modern CPUs dynamically executing instructions as soon as their operands are ready — not in the order you typed them — then retiring results in program order so you never notice. The reason microbenchmarks without data dependencies lie through their teeth.

**Page Cache**
Linux's automatic RAM cache of recently read/written disk blocks. Makes normal file I/O look blazing fast until dirty-page writeback (`dirty_ratio`) suddenly stalls your thread while flushing gigabytes to disk.

**PGO (Profile-Guided Optimization)**
Compiling your binary twice: run it on realistic traffic to record which branches are hot, then recompile so the compiler lays out hot basic blocks linearly in I-cache. Often a free 5–15% speedup without touching a single line of C.

**Register Renaming**
The CPU's trick of mapping your 16 architectural x86-64 registers onto hundreds of physical silicon registers behind the scenes. Eliminates false write-after-read/write-after-write hazards so Out-of-Order execution can fly.

**RFO (Read For Ownership)**
The cache-coherence message a core broadcasts before writing to a cache line, demanding exclusive rights and invalidating every other core's copy. The exact hardware transaction that makes false sharing and naive `malloc` arenas crawl.

**ROB (Reorder Buffer)**
The hardware queue (often 300–600+ entries deep on modern cores) tracking every in-flight speculative instruction until it retires cleanly in program order. When a RAM load misses at the head of the ROB, the whole core stalls waiting for it to clear.

**RSS (Receive Side Scaling)**
NIC hardware hashing incoming packet headers (5-tuple) to steer flows across multiple RX queues and CPU cores in parallel. Without RSS, a single core drowns in SoftIRQs while 31 other cores sit idle.

**`SCHED_FIFO`**
A Linux real-time scheduling policy where a runnable thread runs until it explicitly blocks or yields — never preempted by normal `SCHED_OTHER` tasks. Powerful for pinned hot-path threads, and an instant way to hang SSH if you spin-loop on an un-isolated core.

**SIMD (Single Instruction, Multiple Data)**
CPU vector instructions (SSE, AVX2, AVX-512, ARM NEON) that apply one operation to 4, 8, or 16 numbers simultaneously in a single wide register. Turns linear scans, parsing, and checksums from scalar crawls into memory-bandwidth-limited rockets.

**SMI (System Management Interrupt)**
A stealth, non-maskable firmware interrupt triggered by the BIOS/motherboard that hijacks your CPU into invisible SMM mode for hundreds of microseconds — completely hidden from Linux `perf`. The ultimate boss fight when you've tuned everything else and still see mystery spikes.

**SoftIRQ**
Deferred kernel interrupt work (like `NET_RX` packet processing and `TIMER` callbacks) that runs immediately after a hardware IRQ — potentially preempting your user-space thread on that core. Isolate hot cores and steer IRQs elsewhere so SoftIRQs never photobomb your P99.9.

**Store Buffer**
A small per-core hardware queue that absorbs memory writes so the CPU doesn't stall waiting for cache ownership, letting subsequent reads from *other* addresses bypass pending stores. The reason x86 TSO still allows Store-Load reordering unless you emit a barrier (`mfence` / `memory_order_seq_cst`).

**Strict Aliasing**
The C11 rule (6.5p7) forbidding you from accessing an object through a pointer of an unrelated type (except `char *`). Violate it and the optimizer is legally allowed to assume the two pointers never overlap and silently break your code — use `memcpy()` for type-punning.

**Tail Latency (P99 / P99.9 / P99.99)**
The slowest 1%, 0.1%, or 0.01% of requests — which, at 10,000 req/sec, happen 100×, 10×, or 1× *every single second*. Averages tell you how your code feels on a good day; tail latency tells you when you get paged.

**TLB Shootdown**
When one core unmaps or changes virtual memory (`munmap`, `mprotect`), the kernel must send an Inter-Processor Interrupt (IPI) to every other core running that process to flush stale TLB entries. A classic hidden stall behind multi-threaded `free()` storms.

**TSO (Total Store Order)**
x86-64's relatively forgiving hardware memory model: loads aren't reordered with loads, stores aren't reordered with stores, *only* a later load can pass an earlier store (via the store buffer). ARM64 is much weaker — write portable C11 `<stdatomic.h>` instead of betting on x86 TSO.

**UB (Undefined Behavior)**
Operations the C11 standard refuses to define (signed overflow, null deref, out-of-bounds access, data races), giving the compiler license to assume they *never* happen. Never "test what GCC does" for UB — the next compiler version will cheerfully delete your security check.

**vDSO (Virtual Dynamic Shared Object)**
A tiny kernel-mapped shared library injected into every Linux process so hot read-only queries like `clock_gettime()` execute in ~20 ns of pure user-space code without a real syscall trap.

**XDP (eXpress Data Path)**
An eBPF hook running right inside the NIC driver's RX ring *before* Linux even allocates an `sk_buff`. Lets you drop DDoS floods, forward packets, or redirect frames to user space (`AF_XDP`) at tens of millions of packets per second.
