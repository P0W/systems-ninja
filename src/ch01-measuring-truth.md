# Chapter 1 — Your Averages Are Lying to You

## The 3 AM Crime Scene

Your dashboard is glowing a soothing, peaceful green: **Average Latency: 12 µs.**

Meanwhile, the trading desk is screaming into Slack because orders are missing fills every few seconds. You swear the server is fast. You show them the graph. They show you the P&L.

Both of you are looking at the same machine. Your dashboard is just committing statistical fraud.

> **The Street Analogy (Bill Gates Walks Into a Coffee Shop):**
> Nine people sit in a coffee shop with a net worth of $50,000 each. Bill Gates walks in. Suddenly, the **average** person in the shop is a billionaire—even though 9 out of 10 people still can't afford a yacht.
>
> **Mean latency** pulls the exact same trick: one extreme outlier drags the summary number away from reality, or 999 fast requests bury the 1 catastrophic stall that broke your SLA (service-level agreement).

---

## 1.1 Tail Latency: Where Production Actually Lives

If your service handles **10,000 messages per second**, a **p99.99** (1-in-10,000) stall hits **~1× every second on average**. That's not an "edge case"—that's your product's heartbeat. *(Rule of thumb: to estimate p99.99 honestly, collect at least $10^6$ samples in a log-bucket histogram like HdrHistogram.)*

<div class="diagram-card">
  <img src="assets/ch01-tail-latency.svg" alt="Average latency vs p99 and p99.99 tail cliff">
  <div class="diagram-caption">Your mean says "promote this engineer." Your p99.99 says "revoke their prod access."</div>
</div>

| Percentile | Meaning | At 10,000 req/s, exceeds ~... | Who cares? |
|---|---|---|---|
| **p50 (median)** | Half faster, half slower | 5,000× / sec | Marketing decks |
| **p99** | Worst 1 in 100 | **100× / sec** | Backend teams |
| **p99.9** | Worst 1 in 1,000 | **10× / sec** | Latency-sensitive services |
| **p99.99** | Worst 1 in 10,000 | **1× / sec** | HFT / Exchange gateways |

---

## 1.2 Coordinated Omission: The Benchmark That Cheats for You

Here is the #1 bug in homemade benchmarks—even ones written by 15-year veterans:

```text
// PSEUDOCODE: How almost everyone writes a benchmark (WRONG)
for i in 1..100_000:
    t0 = now()
    send_and_wait_for_reply()   // <-- if server freezes 50ms, loop politely pauses!
    record(now() - t0)
```

If your server freezes for 50 ms, your loop waits politely before sending the next request. You record **one** bad sample and **zero** queued victims. In real life, the stock exchange does *not* pause while your kernel naps.

<div class="diagram-card">
  <img src="assets/ch01-coordinated-omission.svg" alt="Closed-loop coordinated omission vs open-loop measurement">
  <div class="diagram-caption">Closed-loop benchmarks test how polite your client is. Open-loop benchmarks test how honest your server is.</div>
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

Not all clocks are created equal. Pick the wrong one and you'll either waste hundreds of nanoseconds trapping into the kernel, or record `-3,200 ns` when **NTP** (Network Time Protocol) steps your wall clock backward.

*(Quick glossary: **vDSO** is a tiny kernel-mapped page in your process so Linux can read the clock in ~20 ns without a real syscall; **C-states** are CPU power-saving naps.)*

<div class="diagram-card">
  <img src="assets/ch01-clock-hierarchy.svg" alt="Clock ladder from CLOCK_REALTIME to NIC HW timestamps">
  <div class="diagram-caption">Use CLOCK_MONOTONIC_RAW by default, fenced RDTSCP for sub-100 ns micro-work, and NIC hardware timestamps when packets cross the wire.</div>
</div>

### The `RDTSC` Reordering Trap (Why Unfenced Timers Lie)

Modern CPUs execute instructions **out of order** (Chapter 3). If you put a bare `rdtsc` before and after your function, the CPU can literally run `rdtsc` *early* or *late*—measuring air instead of your code!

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

> **Linux Sanity Checks (run before trusting any timer):**
> 1. `grep -o 'constant_tsc\|nonstop_tsc' /proc/cpuinfo | sort -u` — you want **both** (constant rate + doesn't stop in C-states).
> 2. `cat /sys/devices/system/clocksource/clocksource0/current_clocksource` — must say `tsc` (if it fell back to `hpet`, your "20 ns vDSO" silently became a ~1 µs syscall!).

---

## 1.4 `perf`: Stop Guessing, Interrogate the Silicon

Before you "optimize" a single line of code, ask the CPU's built-in hardware counters (**PMU** — Performance Monitoring Unit) what actually hurt.

*(Note: Most x86 cores have 4–8 general hardware counters; requesting too many events at once causes `perf` to time-share/multiplex them. Keep groups small, or run `perf stat --topdown` on modern Intel/AMD CPUs.)*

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

And when you suspect the OS—not the CPU—is stalling you:

```bash
strace -fc ./my_app                           # Did a "lock-free" hot path make 50,000 syscalls?
grep ctxt /proc/<pid>/status                  # Sample before & after: rising nonvoluntary_ctxt_switches = preempted!
```

---

## Chapter 1 Pocket Summary

* **Mean lies;** collect $\ge 10^6$ samples and report **p50 / p99 / p99.9 / p99.99** (e.g., HdrHistogram).
* **Closed-loop benchmarks hide freezes;** use open-loop pacing (or at minimum scheduled-arrival correction).
* **Never time intervals with `CLOCK_REALTIME`;** use `CLOCK_MONOTONIC_RAW` (verify `clocksource == tsc`), fenced `LFENCE; RDTSC; LFENCE` / `RDTSCP; LFENCE`, or NIC HW timestamps + PTP (`phc2sys`).
* **Measure with `perf stat` first.** Intuition without counters is just astrology with a compiler.
