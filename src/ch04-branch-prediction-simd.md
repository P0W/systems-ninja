# Chapter 4 — The Fortune Teller Inside Your CPU

## The 3 AM Crime Scene

You run the exact same `for` loop over an array of 100,000 integers:
`if (a[i] >= 128) sum += a[i];`

On an **unsorted** array, it takes **1.4 milliseconds**.
On a **sorted** array, it takes **0.25 milliseconds**—nearly **6× faster** for the exact same additions and comparisons.

Nothing changed in your math. You just stopped making the CPU's built-in fortune teller look like an idiot.

> **The Street Analogy (The Railway Switchman):**
> A bullet train approaches a fork in the track at 300 km/h. Stopping to read the destination sign takes forever. So the switchman **guesses** which track the train wants based on the last 20 trains and flips the switch *early*.
> * Guess right? Train rockets through at full speed.
> * Guess wrong? Emergency brakes, back the train up 2 miles, flip the switch, accelerate all over again. That's a **branch misprediction**.

---

## 4.1 Speculative Execution & The 15-Cycle Nuke

Modern x86/ARM CPUs use sophisticated **TAGE-like** hardware predictors (plus dedicated loop and indirect-branch predictors) that learn repeating patterns and branch history. When they hit (>98% of the time on real control flow), branches are nearly free.

When they miss (50/50 random data), the CPU must **squash** all wrong-path speculative micro-ops behind that branch and refill the pipeline—paying **~10–25 cycles** of recovery latency (typically **~15–20 cycles** on modern Intel/AMD cores).

<div class="diagram-card">
  <img src="assets/ch04-branch-mispredict.svg" alt="Branch prediction hit vs 15-20 cycle pipeline flush on misprediction">
  <div class="diagram-caption">One unpredictable `if` inside a hot loop can easily burn more cycles than the actual math.</div>
</div>

---

## 4.2 Branch vs. Branchless (`CMOV`): Don't Cargo-Cult

Junior engineers discover branchless code and try to make *every* `if` branchless. **Don't.** A predictable branch is *faster* than a conditional move (`cmov`) because `cmov` forces the CPU to wait for the condition as a data dependency.

<div class="diagram-card">
  <img src="assets/ch04-branch-vs-cmov.svg" alt="Decision matrix: predictable branch vs unpredictable CMOV vs unsafe arm">
  <div class="diagram-caption">Use normal `if` for biased branches (&gt;95%). Use branchless `cmov` / arithmetic for 50/50 unpredictable branches.</div>
</div>

```c
#include <stddef.h>
#include <stdint.h>

// broken (on random 50/50 data) — unpredictable branch flushes pipeline every ~2 iterations
uint64_t sum_above_branchy(const uint32_t *a, size_t n, uint32_t thresh) {
    uint64_t sum = 0;
    for (size_t i = 0; i < n; ++i) {
        if (a[i] >= thresh) sum += a[i];   // check perf: branch-misses spikes!
    }
    return sum;
}

// fixed (on random 50/50 data, compiled at -O2) — guaranteed branchless bitmask!
// Note: ternary `(v >= thresh) ? v : 0` often compiles to `cmov`, but GCC/Clang
// heuristics may still emit a branch (`jcc`)—always verify in godbolt.org!
uint64_t sum_above_branchless(const uint32_t *a, size_t n, uint32_t thresh) {
    uint64_t sum = 0;
    for (size_t i = 0; i < n; ++i) {
        uint32_t v = a[i];
        uint32_t mask = 0u - (uint32_t)(v >= thresh); // 0xFFFFFFFF or 0x00000000
        sum += v & mask;                               // zero mispredicts!
    }
    return sum;
}
```

> **Quick `perf` check:** Run `perf stat -e branches,branch-misses ./app`.
> If `branch-misses` is under 1%, leave the `if` alone. If it's 10–30%, go branchless (or sort/partition the input).

---

## 4.3 SIMD & Why Data Layout (AoS vs. SoA) Is Half the Battle

**SIMD** (*Single Instruction, Multiple Data*) lets **one vector instruction** process **4 `double`s** (or 8 `float`s) with 256-bit AVX2, or **8 `double`s** (16 `float`s) with 512-bit AVX-512 (note: each `vaddpd` still has ~4-cycle latency, so throughput is 1–2 vector ops/cycle).

The catch? SIMD hates scattered memory. If your 8-byte `price` is trapped inside a 32-byte **Array of Structs (AoS)** alongside 24 bytes of IDs, timestamps, and flags, 75% of every 64-byte cache line you drag from RAM is irrelevant to a price-only scan. Flip it to a **Struct of Arrays (SoA)** and the compiler can auto-vectorize contiguous loads effortlessly!

<div class="diagram-card">
  <img src="assets/ch04-aos-vs-soa-simd.svg" alt="Array of Structs cache waste vs Struct of Arrays contiguous AVX2 SIMD">
  <div class="diagram-caption">Layout unlocks SIMD. Give the compiler contiguous arrays + `restrict` and `-O3 -march=native` does the heavy lifting.</div>
</div>

```c
#include <stddef.h>

// Give the compiler `restrict` so it knows `out`, `bid`, and `ask` don't overlap!
// With `-O3 -march=native`, GCC/Clang auto-vectorizes this to AVX2 `vaddpd`/`vmulpd`.
void calc_mid_prices(double *restrict mid,
                     const double *restrict bid,
                     const double *restrict ask,
                     size_t n) {
    for (size_t i = 0; i < n; ++i) {
        mid[i] = 0.5 * (bid[i] + ask[i]);
    }
}
```

> **Two Real-World SIMD Gotchas:**
> 1. **Forgetting `restrict`:** `restrict` is a **caller contract** promising `mid`, `bid`, and `ask` don't overlap (violating it is UB!). Without it, the compiler must emit runtime overlap checks or bail out of vectorization. Also note `-march=native` builds for *this* CPU only—running that binary on an older server can crash with `SIGILL`.
> 2. **The AVX-512 Frequency Trap:** On older Intel Xeon chips (Skylake/Cascade Lake), heavy 256-bit FMA and 512-bit SIMD triggered lower turbo license bins—slowing down scalar code on the same core! Newer chips (Sapphire Rapids, AMD Zen 4/5) largely eliminated hard license-bin cliffs (Zen 4 double-pumps 512-bit), though power/thermal limits still apply. Always benchmark end-to-end with `perf`.

---

## Chapter 4 Pocket Summary

* Branch mispredictions cost **~15–20 cycles** of flushed speculative work.
* **Predictable (>95%) → keep `if`** (help with PGO). **Unpredictable (~50%) → go branchless (`cmov`)**. Never make a NULL-deref arm branchless!
* **SoA + `restrict` + `-O3 -march=native`** unlocks auto-vectorized SIMD without writing raw intrinsics—just verify in `godbolt.org` and `perf`.
