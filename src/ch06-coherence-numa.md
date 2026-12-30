# Chapter 6 — When Cores Fight Over the Same Notebook

> *"We didn't use a single mutex, so the two threads can't possibly be contending."*  
> — **Two CPU Cores Actively Playing 64-Byte Ping-Pong Across the Ring Bus**

## The 3 AM Crime Scene

You spin up 2 threads. Thread 0 increments `stats.rx_count++`. Thread 1 increments `stats.tx_count++`. They **never touch each other's variable**. Zero mutexes. Zero shared state. "Embarrassingly parallel," you brag in the PR description.

Then you benchmark it—and running both threads in parallel is **8× slower** than running them one after the other on a single core like it's 1998.

Congratulations: you just threw a party for **False Sharing** and the **MESI Cache Coherence Protocol**, and your two cores are in a full-blown custody battle over 64 bytes of silicon.

> **The Street Analogy (The Shared Notebook):**
> You and a coworker are writing in the *same* physical notebook, even though you strictly own the left page and they strictly own the right page. Because only one human can hold the notebook at a time, you spend your entire workday violently yanking it across the conference room every time either of you writes a single digit.
>
> **The fix:** Stop being cheap and buy two notebooks (two separate 64-byte cache lines).

---

## 6.1 MESI & Cache-Line Ping-Pong

Every CPU core hoards its own private L1 and L2 cache. To keep cores from reading stale archaeological artifacts, the silicon runs a coherence protocol (**MESI**, extended to **MESIF** on Intel—where **F** forwards clean shared data—and **MOESI** on AMD—where **O** owns dirty shared data) at **cache-line granularity** (64 bytes on x86-64; 128 bytes on Apple Silicon). Notice what the hardware does *not* care about: your tidy C struct field names.

Before a core can write to a line, it must hold **exclusive ownership**:
* Already **Modified (M)**? Write locally—blazing fast.
* **Exclusive (E)**? Silently upgrade **E → M**—blazing fast.
* **Shared (S)** or **Invalid (I)**? Core 0 has to broadcast a **Read For Ownership (RFO)** / upgrade to nuke every other core's copy of that entire 64-byte line. Then, 5 nanoseconds later, Core 1 writes to the *adjacent* 8 bytes and yanks the whole line right back across the interconnect!

<div class="diagram-card">
  <img src="assets/ch06-mesi-pingpong.svg" alt="MESI cache coherence states and cache-line ping-pong between cores">
  <div class="diagram-caption">Coherence is enforced per 64-byte line, NOT per variable. Contended writes turn your ring bus/mesh into a ~30–60 ns-per-hop ping-pong tournament.</div>
</div>

---

## 6.2 Store Buffers & Invalidation Queues (Why Memory Reordering Exists)

Back in Chapter 2, we saw that CPUs reorder loads and stores behind your back. Did silicon designers add that purely to ruin your weekend?

Not quite. Sitting around for 40+ cycles waiting on an RFO invalidation receipt after every single store would make a modern CPU run like a graphing calculator. Two microarchitectural shortcuts keep the pipeline fed—and explain why hardware reorders memory:
1. **Store Buffer (between Core and L1):** The core dumps its write into a local staging queue and immediately moves on—which means a *later* load to a **different address** can read from L1 before that store ever becomes globally visible (**Store → Load reordering**, which even "strongly ordered" x86-64 TSO happily permits!).
2. **Weakly Ordered Reads/Invalidation Buffering (ARM64):** Weaker architectures like ARM64 also allow load-load and store-store reordering unless you pair a **release** store with an **acquire** load that actually observes it (so the acquire synchronizes-with the release).

<div class="diagram-card">
  <img src="assets/ch06-store-buffer-invalidation.svg" alt="Store Buffer and Invalidation Queue causing hardware memory reordering">
  <div class="diagram-caption">Memory fences aren't mystical compiler incense—they are you grabbing the silicon by the collar and yelling, "These memory operations do NOT cut the queue." How it enforces that restraining order is silicon's problem.</div>
</div>

---

## 6.3 False Sharing & NUMA (The Dual-Socket Trap)

False sharing on one CPU socket (~30–60 ns per bounce) is already embarrassing. On a **dual-socket NUMA** server, bouncing a cache line or fetching RAM across the interconnect (Intel UPI / AMD Infinity Fabric) jumps to **130–200+ ns**—practically an international flight in CPU time.

Better yet: by default, Linux allocates anonymous physical RAM pages on the NUMA node of the thread that **first touches (writes)** the page (**first-touch policy**, unless overridden by `mbind`/`numactl` or NUMA balancing). So when Thread 0 on Socket 0 helpfully initializes your 4 GB order book at startup, and your Worker Threads on Socket 1 read it all day, every single RAM miss pays the cross-socket tollbooth.

<div class="diagram-card">
  <img src="assets/ch06-false-sharing-numa.svg" alt="False sharing inside one 64B cache line and dual-socket NUMA remote RAM latency">
  <div class="diagram-caption">Give every hot writer its own cache line (`alignas(64)` / `128`), and pin threads + memory + NIC IRQs to the SAME NUMA node—unless you enjoy paying the UPI tax.</div>
</div>

### The 15-Line Proof: Killing False Sharing

```c
#include <stdatomic.h>
#include <stdint.h>
#include <stdalign.h>

// broken — when aligned to 64B, rx and tx sit 8 bytes apart in the SAME 64B line!
struct StatsBad {
    alignas(64) _Atomic uint64_t rx_count; // Thread 0: atomic_fetch_add_explicit(..., memory_order_relaxed)
    _Atomic uint64_t tx_count;             // Thread 1: atomic_fetch_add_explicit(..., memory_order_relaxed)
};

// fixed — each hot writer sits on its own cache line (use 128B on Apple Silicon,
// or on Intel x86 to also dodge the L2 adjacent-line spatial prefetcher!).
// For heap allocation, use `aligned_alloc(64, sizeof(struct StatsGood))`.
struct StatsGood {
    alignas(64) _Atomic uint64_t rx_count;
    alignas(64) _Atomic uint64_t tx_count;
};
```

> **Catch it red-handed with `perf c2c`:**
> ```bash
> perf c2c record -- ./trading_engine
> perf c2c report --stdio
> ```
> Hunt for **`HITM`** (*Hit Modified*)—sampled hits on dirty lines currently held hostage by another core—then check the **byte offsets** inside the cache line to prove whether you're looking at true sharing or false sharing. (Intel-centric; on ARM64 servers, use SPE peer sampling where supported.)
>
> **Lock down NUMA:** Run `numactl --hardware` to see the real topology, check which socket actually owns your NIC (`cat /sys/class/net/<iface>/device/numa_node`; `-1` means single-node/unspecified), and launch with `numactl --cpunodebind=<N> --membind=<N> ./app` (careful: `--membind` only governs *new* allocations—it won't magically migrate already-faulted pages or pin your NIC IRQs!).

---

## Chapter 6 Pocket Summary

* Cache coherence happens in **64-byte lines**, not polite individual variables. Put two hot writers side by side and you've engineered a multi-core downgrade via **false sharing**.
* **Store Buffers** and **Invalidation Queues** are the physical silicon reason C11 memory orderings (`acquire`/`release`/`seq_cst`) exist—not because the standards committee was bored.
* Pad hot per-thread fields with **`alignas(64)`** (or `128` to dodge adjacent-line prefetchers), catch offenders with **`perf c2c`** (`HITM`), and pin threads + RAM + NIC to the **same NUMA node**.
