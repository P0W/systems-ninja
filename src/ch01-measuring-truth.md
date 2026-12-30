# Chapter 1 — Your Averages Are Lying to You

> *"Average latency is 12 microseconds! Please ignore the 99.99th percentile; it is statistically shy."*  
> — **Every Dashboard Built by Someone Not on PagerDuty**

## The 3 AM Crime Scene

Your Grafana dashboard is glowing a soothing, corporate-approved green: **Average Latency: 12 µs.**

Meanwhile, the trading desk is drafting your obituary in Slack because orders are missing fills every few seconds. You swear the server is fast. You paste the screenshot of your serene green line. They paste the screenshot of the P&L.

Both of you are looking at the exact same machine. Your dashboard is just committing statistical fraud.

> **The Street Analogy (Bill Gates Walks Into a Coffee Shop):**
> Nine people sit in a coffee shop with a net worth of $50,000 each. Bill Gates walks in to buy a latte. Suddenly, the **average** person in the shop is a billionaire—even though 9 out of 10 people still flinch when the barista asks about oat milk.
>
> **Mean latency** runs the exact same scam: one extreme outlier drags the summary number into fantasy land, or 999 breezy requests bury the 1 catastrophic stall that just blew past your SLA (service-level agreement).

---

## 1.1 Tail Latency: Where Production Actually Lives

If your service handles **10,000 messages per second**, a **p99.99** (1-in-10,000) stall hits **~1× every second on average**. Calling that an "edge case" is like calling a flat tire every mile a "minor vibration." That's not an edge case—that's your system's resting pulse. *(Rule of thumb: to estimate p99.99 honestly, collect at least 1 million samples in a log-bucket histogram like HdrHistogram—not a 500-sample array you averaged in Python.)*

<div class="diagram-card">
  <img src="assets/ch01-tail-latency.svg" alt="Average latency vs p99 and p99.99 tail cliff">
  <div class="diagram-caption">Your mean says "promote this engineer." Your p99.99 says "revoke their prod access and change the Wi-Fi password."</div>
</div>

| Percentile | Meaning | At 10,000 req/s, exceeds ~... | Who cares? |
|---|---|---|---|
| **p50 (median)** | Half faster, half slower | 5,000× / sec | Marketing decks & conference slides |
| **p99** | Worst 1 in 100 | **100× / sec** | Backend teams who like sleep |
| **p99.9** | Worst 1 in 1,000 | **10× / sec** | Latency-sensitive services |
| **p99.99** | Worst 1 in 10,000 | **1× / sec** | HFT / Exchange gateways |

---

## 1.2 Coordinated Omission: The Benchmark That Cheats for You

Here is the #1 bug in homemade benchmarks—even ones written by 15-year veterans who should know better:

```text
// PSEUDOCODE: How almost everyone writes a benchmark (WRONG)
for i in 1..100_000:
    t0 = now()
    send_and_wait_for_reply()   // <-- if server freezes 50ms, loop politely pauses!
    record(now() - t0)
```

If your server freezes for 50 ms, your client loop politely folds its hands and waits before sending the next request. You record **one** sad sample and **zero** queued victims—as if the stock exchange graciously paused global markets while your kernel took a nap. Your benchmark isn't measuring your server; it's measuring how empathetic your test harness is.

<div class="diagram-card">
  <img src="assets/ch01-coordinated-omission.svg" alt="Closed-loop coordinated omission vs open-loop measurement">
  <div class="diagram-caption">Closed-loop benchmarks measure how polite your client is. Open-loop benchmarks measure how long your server survives contact with reality.</div>
</div>

```c
// Snippet (assumes now_ns() using CLOCK_MONOTONIC_RAW, N, and INTERVAL_NS):

// broken — closed-loop: hides stalls behind polite waiting
for (int i = 0; i < N; ++i) {
    uint64_t t0 = now_ns();
    run_request();
    samples[i] = now_ns() - t0;
}

// better — wrk2-style scheduled-arrival correction (tracks stall debt!)
// Note: true open-loop load testing uses an independent sender thread/async I/O
// so new requests keep arriving concurrently while earlier ones are still in flight.
uint64_t next_arrival = now_ns();
for (int i = 0; i < N; ++i) {
    next_arrival += INTERVAL_NS;
    while (now_ns() < next_arrival) { /* short spin; use clock_nanosleep for long waits */ }
    run_request();
    samples[i] = now_ns() - next_arrival;  // includes stall/queue wait from scheduled tick!
}
```

---

## 1.3 Which Stopwatch Is Lying Least?

Not all clocks are created equal. Pick the wrong one and you'll either burn hundreds of nanoseconds trapping into the kernel, or record `-3,200 ns` when **NTP** (Network Time Protocol) steps your wall clock backward—congratulations, your parser apparently finished before the packet arrived.

*(Quick glossary: **vDSO** is a tiny kernel-mapped page inside your process so Linux can read the clock in ~20 ns without paying for a real syscall; **C-states** are CPU power-saving naps.)*

<div class="diagram-card">
  <img src="assets/ch01-clock-hierarchy.svg" alt="Clock ladder from CLOCK_REALTIME to NIC HW timestamps">
  <div class="diagram-caption">Default to CLOCK_MONOTONIC_RAW, use fenced RDTSCP for sub-100 ns micro-work, and let NIC hardware timestamps settle arguments over the wire.</div>
</div>

### The `RDTSC` Reordering Trap (Why Unfenced Timers Lie)

Modern CPUs execute instructions **out of order** (Chapter 3). Slap a bare `rdtsc` before and after your function, and the CPU (plus your compiler) will gleefully reorder `rdtsc` *early* or *late*—measuring pure, artisanal vacuum instead of your code.

```c
#include <stdint.h>
#include <x86intrin.h>

// broken — CPU (and compiler!) can reorder rdtsc across work_under_test()
uint64_t t0 = __rdtsc();
uint64_t out = work_under_test();
uint64_t t1 = __rdtsc();

// fixed — Intel-recommended LFENCE; RDTSC; LFENCE at start, RDTSCP; LFENCE at end
// Pin the thread to one core, consume `out` (prevent dead-code elimination),
// and remember: RDTSC counts fixed-rate reference ticks, NOT variable core cycles.
static inline uint64_t rdtsc_start(void) {
    _mm_lfence();
    uint64_t t = __rdtsc();
    _mm_lfence();                 // stops work_under_test() from starting BEFORE t is read
    return t;
}
static inline uint64_t rdtsc_end(void) {
    unsigned int aux;
    uint64_t t = __rdtscp(&aux);  // waits for prior instructions to retire (orders loads, not store-buffer drain)
    _mm_lfence();                 // stops later instructions from sneaking before t
    return t;
}
// In your harness: asm volatile("" : "+r"(out) : : "memory");  // force compiler to keep result
```

> **Linux Sanity Checks (run before trusting a single nanosecond):**
> 1. `grep -o 'constant_tsc\|nonstop_tsc' /proc/cpuinfo | sort -u` — you want **both** (constant rate + doesn't stop in C-states).
> 2. `cat /sys/devices/system/clocksource/clocksource0/current_clocksource` — must say `tsc`. If Linux quietly fell back to `hpet`, your "20 ns vDSO" just turned into a ~1 µs syscall and your profiler is now your biggest bottleneck.

---

## 1.4 `perf`: Stop Guessing, Interrogate the Silicon

Before you "optimize" a single line of code based on vibes, ask the CPU's built-in hardware counters (**PMU** — Performance Monitoring Unit) where the crime actually happened.

*(Note: Most x86 cores only have 4–8 general hardware counters; ask for 20 events at once and `perf` starts time-sharing/multiplexing them, turning hard facts into fuzzy estimates. Keep groups small, or run `perf stat --topdown` on supported Intel CPUs (`perf stat -M PipelineL1` on AMD Zen, because agreeing on a name would have been too easy).)*

```bash
# Group 1 (Pipeline & Branches):
perf stat -e cycles,instructions,branches,branch-misses ./my_app

# Group 2 (Caches & Virtual Memory):
perf stat -e L1-dcache-load-misses,LLC-load-misses,dTLB-load-misses ./my_app
```

| Counter | What to Watch (Compare Against Your Baseline!) | Jump to Chapter |
|---|---|---|
| **IPC** (`insn per cycle`) | Low IPC on compute = stalls; memory-bound code naturally has lower IPC | Ch 3 (Pipeline) |
| **Branch misses** | Spiking miss rate (> 2–5%) = pipeline flushing constantly | Ch 4 (Branches) |
| **L1 / LLC load misses** | Rising LLC misses = expensive DRAM/remote-NUMA trips | Ch 5 & 6 (Caches/NUMA) |
| **dTLB load misses** | High misses = hardware page-table walks (try Huge Pages!) | Ch 7 (Virtual Memory) |

And when you suspect the OS—not the CPU—is mugging your thread in broad daylight:

```bash
strace -fc ./my_app                           # Did your "lock-free" hot path make 50,000 syscalls?
grep ctxt /proc/<pid>/task/<tid>/status       # Per thread! Sample before & after: rising nonvoluntary_ctxt_switches = preempted!
```

---

## Chapter 1 Pocket Summary

* **Mean lies;** collect ≥ 1 million samples and report **p50 / p99 / p99.9 / p99.99** (e.g., HdrHistogram). Anyone bragging about their average latency is hiding a body in the tail.
* **Closed-loop benchmarks hide freezes;** use open-loop pacing (or at minimum scheduled-arrival correction) so your client stops covering for your server.
* **Never time intervals with `CLOCK_REALTIME`;** use `CLOCK_MONOTONIC_RAW` (verify `clocksource == tsc`), fenced `LFENCE; RDTSC; LFENCE` / `RDTSCP; LFENCE`, or NIC HW timestamps + PTP (`phc2sys`).
* **Measure with `perf stat` first.** Intuition without hardware counters is just astrology with a compiler.
