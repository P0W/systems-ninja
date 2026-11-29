# Chapter 6 — When Cores Fight Over the Same Notebook

## The 3 AM Crime Scene

You have 2 threads. Thread 0 increments `stats.rx_count++`. Thread 1 increments `stats.tx_count++`. They **never touch each other's variable**. There are zero mutexes.

Yet when both threads run in parallel, your program runs **8× slower** than running them one after the other on a single core.

Congratulations—you just discovered **False Sharing** and the **MESI Cache Coherence Protocol**.

> **The Street Analogy (The Shared Notebook):**
> You and a coworker are writing in the *same* physical notebook, even though you only write on the left page and they only write on the right page. Because only one person can hold the notebook at a time, you spend all day yanking the notebook across the room every time either of you writes a single word.
>
> **The fix:** Buy two separate notebooks (two separate 64-byte cache lines).

---

## 6.1 MESI & Cache-Line Ping-Pong

Every CPU core has its own private L1 and L2 cache. To stop cores from seeing stale garbage, hardware runs a coherence protocol (**MESI**, extended to **MESIF** on Intel—where **F** forwards clean shared data—and **MOESI** on AMD—where **O** owns dirty shared data) at **cache-line granularity** (64 bytes on x86-64; 128 bytes on Apple Silicon).

Writes must acquire **exclusive ownership** before modifying a line:
* Already **Modified (M)**? Write locally—fast!
* **Exclusive (E)**? Silently upgrade **E → M**—fast!
* **Shared (S)** or **Invalid (I)**? Core 0 must issue a **Read For Ownership (RFO)** / upgrade to invalidate every other core's copy of that entire 64-byte line. When Core 1 writes an adjacent byte 5 nanoseconds later, it yanks the line right back!

<div class="diagram-card">
  <img src="assets/ch06-mesi-pingpong.svg" alt="MESI cache coherence states and cache-line ping-pong between cores">
  <div class="diagram-caption">Coherence happens per 64-byte line, NOT per variable. Contended atomic writes bounce across the ring bus/mesh at ~30–60 ns per hop.</div>
</div>

---

## 6.2 Store Buffers & Invalidation Queues (Why Memory Reordering Exists)

Back in Chapter 2, we saw that CPUs reorder loads and stores. *Why* would a CPU designer ever do that to us?

Because waiting 40+ cycles for an RFO invalidation acknowledgment on every write would make modern CPUs painfully slow! Think of two microarchitectural mechanisms that explain why hardware reorders memory:
1. **Store Buffer (between Core and L1):** The core buffers its write here and moves on—so a *later* load to a **different address** can read from L1 before that store becomes globally visible (**Store → Load reordering**, which even x86-64 TSO permits!).
2. **Weakly Ordered Reads/Invalidation Buffering (ARM64):** Weaker architectures like ARM64 also allow load-load and store-store reordering unless you pair a **release** store with an **acquire** load that actually observes it (so the acquire synchronizes-with the release).

<div class="diagram-card">
  <img src="assets/ch06-store-buffer-invalidation.svg" alt="Store Buffer and Invalidation Queue causing hardware memory reordering">
  <div class="diagram-caption">Memory fences aren't magic software pixie dust—they literally tell the silicon to drain its Store Buffer or Invalidation Queue.</div>
</div>

---

## 6.3 False Sharing & NUMA (The Dual-Socket Trap)

False sharing is bad on one CPU socket (~30–60 ns per bounce). On a **dual-socket NUMA** server, bouncing a cache line or accessing RAM across the interconnect (Intel UPI / AMD Infinity Fabric) jumps to **130–200+ ns**!

Even worse: by default, Linux allocates anonymous physical RAM pages on the NUMA node of the thread that **first touches (writes)** the page (**first-touch policy**, unless overridden by `mbind`/`numactl` or NUMA balancing). If Thread 0 on Socket 0 initializes a 4 GB order book, and Worker Threads on Socket 1 read it all day, every single RAM miss crosses the interconnect.

<div class="diagram-card">
  <img src="assets/ch06-false-sharing-numa.svg" alt="False sharing inside one 64B cache line and dual-socket NUMA remote RAM latency">
  <div class="diagram-caption">Pad per-thread hot counters to separate cache lines (`alignas(64)` / `128`), and pin threads + memory + NIC IRQs to the SAME NUMA node.</div>
</div>

### The 15-Line Proof: Killing False Sharing

```c
#include <stdatomic.h>
#include <stdint.h>
#include <stdalign.h>

// broken — when aligned to 64B, rx and tx sit 8 bytes apart in the SAME 64B line!
struct alignas(64) StatsBad {
    _Atomic uint64_t rx_count; // Thread 0: atomic_fetch_add_explicit(..., memory_order_relaxed)
    _Atomic uint64_t tx_count; // Thread 1: atomic_fetch_add_explicit(..., memory_order_relaxed)
};

// fixed — each hot writer sits on its own cache line (use 128B on Apple Silicon,
// or on Intel x86 to also dodge the L2 adjacent-line spatial prefetcher!).
// For heap allocation, use `aligned_alloc(64, sizeof(struct StatsGood))`.
struct StatsGood {
    alignas(64) _Atomic uint64_t rx_count;
    alignas(64) _Atomic uint64_t tx_count;
};
```

> **Catch it in production with `perf c2c`:**
> ```bash
> perf c2c record -- ./trading_engine
> perf c2c report --stdio
> ```
> Look for **`HITM`** (*Hit Modified*)—sampled hits on dirty lines owned by another core—and inspect the **byte offsets** inside the cache line to confirm whether it's true sharing or false sharing! (Intel-centric; on ARM64 servers, use SPE peer sampling where supported.)
>
> **Lock down NUMA:** Run `numactl --hardware` to inspect topology, check your NIC's node (`cat /sys/class/net/<iface>/device/numa_node`; `-1` means single-node/unspecified), and launch with `numactl --cpunodebind=<N> --membind=<N> ./app` (note: `--membind` controls *new* allocations—it doesn't migrate already-faulted pages or pin NIC IRQs!).

---

## Chapter 6 Pocket Summary

* Cache coherence operates on **64-byte lines**, not individual variables. Two threads writing adjacent fields cause catastrophic **false sharing**.
* **Store Buffers** and **Invalidation Queues** are the physical hardware reason C11 memory orderings (`acquire`/`release`/`seq_cst`) exist.
* Fix false sharing with **`alignas(64)`** (or `128` to dodge adjacent-line prefetchers), hunt it with **`perf c2c`** (`HITM`), and pin threads + RAM + NIC to the **same NUMA node**.
