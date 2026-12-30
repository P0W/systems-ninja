# Chapter 3 — The Assembly Line That Cheats

> *"I executed your next 140 instructions while you were still waiting on that one pointer. You're welcome."*  
> — **An Out-of-Order Core Carrying Your Code on Its Back**

## The 3 AM Crime Scene

You sum the exact same **L1-resident** array of 2,048 `double`s (16 KB) 50,000 times in two tiny C loops. Same algorithm. Same `-O3` compiler flags. Zero allocations. *(If you used an 80 MB array, you'd just be benchmarking DRAM bandwidth instead of the CPU—don't fool yourself.)*

Loop A takes **~110 milliseconds**. Loop B takes **~28 milliseconds**—nearly **4× faster**.

Your college textbook solemnly assured you that a CPU executes one instruction per clock tick, strictly in order, like a Victorian clerk with a quill pen. **Your college textbook lied.** A modern CPU is a manic, superscalar, out-of-order (OoO) engine that peeks hundreds of instructions into the future, secretly renames your registers behind your back, and fires 4–6 operations *simultaneously*—unless your code handcuffs them together in a single conga line.

> **The Street Analogy (The Caffeinated Restaurant Kitchen):**
> You picture a CPU as one calm chef cooking Order #1 to perfection before even glancing at Order #2.
> In reality, it's a 6-station kitchen with a 500-ticket rail (**Reorder Buffer / ROB**). If Order #1 is waiting 20 minutes for a steak to thaw from the walk-in freezer (RAM), the kitchen does *not* stand around admiring the freezer door—it immediately fires Orders #2, #3, and #4. It only slides finished plates to the waiter **in order** so the dining room thinks it's fine dining instead of controlled culinary anarchy.

---

## 3.1 Inside the Out-of-Order Engine

<div class="diagram-card">
  <img src="assets/ch03-ooo-pipeline.svg" alt="Modern out-of-order CPU pipeline: Front-end, Rename, Scheduler, Execution Ports, ROB">
  <div class="diagram-caption">In-order fetch → Register Rename (murders false dependencies) → Out-of-order chaos → In-order retirement (ROB).</div>
</div>

### Why Register Renaming Matters

x86-64 only gives you **16 architectural general-purpose registers** (`rax`, `rbx`, …)—a cramped studio apartment inherited from the 1970s. If your code reuses `rax` in two independent calculations, a naive CPU would sit on its hands waiting for the first one to finish.

Instead, the **Rename / Allocate** stage (sitting right between the Front-End and the Out-of-Order Back-End) silently maps `rax` onto **~180–330+ hidden physical registers** (on modern Intel/AMD cores) and reserves a slot in the **Reorder Buffer (ROB)**. Two writes to `rax` quietly become `phys_41` and `phys_89` and run in parallel—vaporizing false **WAR** (Write-After-Read) and **WAW** (Write-After-Write) hazards. **The only thing the CPU cannot rename away is a *true* RAW (Read-After-Write) data dependency**, where instruction B genuinely needs instruction A's output before it can move.

---

## 3.2 Latency vs. Throughput (And Why Multiple Accumulators Beat 1)

Every CPU instruction has **two** completely different numbers, and confusing them is how you leave 75% of your silicon unemployed:
* **Latency:** How many cycles until *this* instruction's result is ready (e.g., `addsd` floating-point add ≈ **2–4 cycles** depending on microarchitecture; 4 cycles on Skylake-class cores).
* **Reciprocal Throughput:** How often the CPU can *launch* a new independent one (e.g., **0.5 cycles** — two per cycle!).

To completely saturate two FP-add ports at 4-cycle latency, you need `4 × 2 = 8` independent chains in flight (4 chains already gets you ~4× faster—1 add/cycle—over a single serial chain). Because IEEE-754 floating-point addition isn't associative, `-O3` without `-ffast-math` cannot legally reorder a single `sum += a[i]` accumulator—it has to obey your accidental bottleneck. Break the chain yourself and watch the silicon wake up:

<div class="diagram-card">
  <img src="assets/ch03-ilp-dependency.svg" alt="1 accumulator serial dependency chain vs 4 accumulators ILP">
  <div class="diagram-caption">Breaking one 4-cycle dependency chain unlocks Instruction-Level Parallelism (ILP) on the exact same silicon—no hardware upgrade required.</div>
</div>

```c
#include <stddef.h>

// broken (for speed) — 1 dependency chain; CPU executes 1 add every ~4 cycles
double sum_serial(const double *a, size_t n) {
    double s = 0.0;
    for (size_t i = 0; i < n; ++i) s += a[i];
    return s;
}

// fixed — 4 independent chains (~1 add/cycle; use 8 to saturate both FP ports!)
// Note: changes reduction order; with catastrophic cancellation, results can materially differ.
double sum_ilp(const double *a, size_t n) {
    double s0 = 0.0, s1 = 0.0, s2 = 0.0, s3 = 0.0;
    size_t i = 0;
    for (; i + 3 < n; i += 4) {
        s0 += a[i];
        s1 += a[i + 1];
        s2 += a[i + 2];
        s3 += a[i + 3];
    }
    double s = (s0 + s1) + (s2 + s3);
    for (; i < n; ++i) s += a[i];
    return s;
}
```

---

## 3.3 The L1 Instruction Cache Trap (Hot vs. Cold Code)

Everyone obsesses over data caches and forgets that **your instructions live in cache too**. Your L1 Instruction Cache (**L1-I**) is typically a tiny **32 KB** (backed by an even smaller decoded µop cache).

If your hot order-parsing loop inlines a bloated error-logging path (`snprintf`, stack-trace formatting, metrics JSON) that fires once a week, those dead cold bytes squat in your hot fetch lines, pollute your **decoded µop cache (DSB)**, and crowd your **instruction TLB (iTLB)**—forcing the front-end to stall fetching instructions from L2 just to step around code you hope never runs.

<div class="diagram-card">
  <img src="assets/ch03-icache-layout.svg" alt="Hot and cold code interleaved in L1-I vs split with cold/noinline and PGO">
  <div class="diagram-caption">Evict cold error handlers from your hot fetch lines with __attribute__((cold, noinline)) and Profile-Guided Optimization (PGO).</div>
</div>

```c
#include <stdint.h>

// Alternative A (broken) — compiler may inline error formatting right into the hot loop
static void log_bad_packet_bad(int err, uint64_t seq) { /* heavy formatting... */ }

// Alternative B (fixed) — `noinline` prevents inlining; `cold` hints layout out of hot path
__attribute__((cold, noinline))
static void log_bad_packet_good(int err, uint64_t seq) { /* heavy formatting... */ }
```

### Reading `-O3` Assembly Without Tears (2 Things to Check on `godbolt.org`)
1. **Did the compiler hoist loop-invariant loads?** If you spot a redundant `mov` from memory inside a tight loop, the compiler is terrified of pointer aliasing—hand it `restrict` (only if the pointers *truly* never overlap; lying here is UB).
2. **Are there unexpected `call` instructions?** A stray `call` inside a hot loop means inlining failed and the CPU is now busy spilling caller-saved registers to the stack like it's 1995.

### PGO, LTO & BOLT (With One Huge HFT Warning!)
Compiling with consistent LTO (`-flto`) + Profile-Guided Optimization (`-fprofile-generate` → replay → `-fprofile-use -flto`)—or post-link layout with **BOLT**—often delivers free latency wins purely from tighter branch and I-cache layout.

> **HFT Warning:** Naive PGO will happily sabotage an ultra-low-latency trading engine. Your **order-send path** might fire only 0.01% of the time (while market-data parsing fires 99.99%). Naive PGO sees 0.01%, stamps your money-making order-send path **"cold,"** and banishes it out of L1-I—slowing down the *exact* path that pays your bonus! Always profile with representative (or artificially warmed) order-send traffic, or explicitly annotate hot paths.

---

## Chapter 3 Pocket Summary

* Modern CPUs execute **out of order** (via register renaming + scheduler) and commit **in order** (via the ROB).
* **Latency ≠ Throughput:** break long dependency chains with multiple accumulators (`latency × throughput` chains) so all execution ports actually earn their keep.
* Keep **L1-I / µop cache** dense: exile cold error handlers with `__attribute__((cold, noinline))` and wield **PGO + LTO / BOLT** without letting it demote your order-send path.
* Run `perf stat --topdown` (on supported Intel PMUs) or `perf stat -M PipelineL1` (on AMD Zen) to split pipeline slots (not cycles!) into the 4 top-down buckets: **Retiring**, **Bad Speculation**, **Front-End Bound**, and **Back-End Bound**.
