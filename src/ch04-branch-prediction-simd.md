# Chapter 4 — The Fortune Teller Inside Your CPU

> *"You fed me unsorted coin-flip integers and expected me to guess right? Enjoy your 15-cycle pipeline flush."*  
> — **An Overworked Branch Predictor Filing for Worker's Comp**

## The 3 AM Crime Scene

You run the exact same `for` loop over an array of 500,000 integers:
`if (a[i] >= 128) sum += a[i];`

On an **unsorted** array, it takes **1.4 milliseconds**.
On a **sorted** array, it takes **0.25 milliseconds**—nearly **6× faster** for the exact same additions, the exact same comparisons, and the exact same binary.

Nothing changed in your math. You just stopped making the CPU's built-in fortune teller look like a strip-mall psychic.

> **The Street Analogy (The Railway Switchman):**
> A bullet train screams toward a fork in the track at 300 km/h. Stopping to read the destination sign takes forever. So the switchman **guesses** which track the train wants based on the last 20 trains and flips the switch *early*.
> * Guess right? Train rockets through at full speed.
> * Guess wrong? Slam the emergency brakes, reverse the train 2 miles in shame, flip the switch, and accelerate from zero all over again. That's a **branch misprediction**.

---

## 4.1 Speculative Execution & The 15-Cycle Nuke

Modern x86/ARM CPUs pack frighteningly smart **TAGE-like** hardware predictors (plus dedicated loop and indirect-branch predictors) that memorize repeating patterns and branch history. When they hit (>98% of the time on real control flow), branches are practically free.

When you feed them 50/50 coin-flip data and they miss, the CPU has to **squash** every wrong-path speculative micro-op behind that branch and refill the pipeline—paying **~10–25 cycles** of recovery latency (typically **~15–20 cycles** on modern Intel/AMD cores) just to undo its own overconfidence.

<div class="diagram-card">
  <img src="assets/ch04-branch-mispredict.svg" alt="Branch prediction hit vs 15-20 cycle pipeline flush on misprediction">
  <div class="diagram-caption">One unpredictable `if` inside a hot loop can easily burn more cycles apologizing than doing actual math.</div>
</div>

---

## 4.2 Branch vs. Branchless (`CMOV`): Don't Cargo-Cult

Every engineer goes through a phase: they discover branchless code on Tuesday, feel like a silicon wizard, and by Wednesday have rewritten every `if` in the codebase into unreadable bit-twiddling—including `if (ptr != NULL)` (enjoy the branchless segfault). **Don't.** A predictable branch is *faster* than a conditional move (`cmov`), because `cmov` turns control flow into a data dependency that forces the CPU to wait for the condition before moving on.

<div class="diagram-card">
  <img src="assets/ch04-branch-vs-cmov.svg" alt="Decision matrix: predictable branch vs unpredictable CMOV vs unsafe arm">
  <div class="diagram-caption">Keep normal `if` for biased branches (&gt;95%). Save branchless `cmov` / bitmasks for 50/50 coin-flip branches.</div>
</div>

```c
#include <stddef.h>
#include <stdint.h>

// broken (on random 50/50 data) — unpredictable branch flushes pipeline every ~2 iterations
// GCC/Clang often "fix" this behind your back with cmov/SIMD. To see the crime, build with GCC:
//   -O2 -fno-if-conversion -fno-if-conversion2 -fno-tree-vectorize
// and confirm there's a conditional jump (jb/jae) around the add before blaming perf.
uint64_t sum_above_branchy(const uint32_t *a, size_t n, uint32_t thresh) {
    uint64_t sum = 0;
    for (size_t i = 0; i < n; ++i) {
        if (a[i] >= thresh) sum += a[i];   // check perf: branch-misses spikes!
    }
    return sum;
}

// fixed (on random 50/50 data, compiled at -O2) — branchless bitmask!
// Note: ternary `(v >= thresh) ? v : 0` often compiles to `cmov`, but GCC/Clang
// heuristics may still emit a branch (`jcc`)—always verify the disassembly!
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
> If `branch-misses` is under 1%, step away from the keyboard and leave the `if` alone. If it's 10–30%, go branchless (or sort/partition the input).

---

## 4.3 SIMD & Why Data Layout (AoS vs. SoA) Is Half the Battle

**SIMD** (*Single Instruction, Multiple Data*) lets **one vector instruction** chew through **4 `double`s** (or 8 `float`s) with 256-bit AVX2, or **8 `double`s** (16 `float`s) with 512-bit AVX-512 (note: each `vaddpd` still has ~4-cycle latency, so throughput is 1–2 vector ops/cycle).

The catch? SIMD despises scattered memory. If your 8-byte `price` is handcuffed inside a 32-byte **Array of Structs (AoS)** next to 24 bytes of IDs, timestamps, and flags, 75% of every 64-byte cache line you haul from RAM is dead weight during a price-only scan. Flip it to a **Struct of Arrays (SoA)** and the compiler auto-vectorizes contiguous loads without you writing a single ugly intrinsic:

<div class="diagram-card">
  <img src="assets/ch04-aos-vs-soa-simd.svg" alt="Array of Structs cache waste vs Struct of Arrays contiguous AVX2 SIMD">
  <div class="diagram-caption">Layout unlocks SIMD. Hand the compiler contiguous arrays + `restrict`, and `-O3 -march=native` does the heavy lifting for free.</div>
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

> **Two Real-World SIMD Gotchas (Learned the Hard Way):**
> 1. **Forgetting `restrict`:** `restrict` is a **caller contract** swearing the `mid` you write never overlaps the `bid` and `ask` you read (lying about it is UB!). Without it, the compiler either emits runtime overlap checks or gives up on vectorization entirely. Also remember `-march=native` builds for *this* CPU only—copy that binary to an older box and watch it face-plant with `SIGILL`.
> 2. **The AVX-512 Frequency Trap:** On older Intel Xeon chips (Skylake/Cascade Lake), heavy 256-bit FMA and 512-bit SIMD tripped lower turbo license bins—quietly throttling scalar code on the same core! Newer chips (Sapphire Rapids, AMD Zen 4/5) largely retired hard license-bin cliffs (Zen 4 double-pumps 512-bit), though power/thermal limits still apply. Always benchmark end-to-end with `perf` before celebrating.

---

## Chapter 4 Pocket Summary

* Branch mispredictions cost **~15–20 cycles** of flushed speculative work—don't force the CPU to guess coin flips in your hot loop.
* **Predictable (>95%) → keep `if`** (help with PGO). **Unpredictable (~50%) → go branchless (`cmov`)**. Never make a NULL-deref arm branchless unless you enjoy core dumps!
* **SoA + `restrict` + `-O3 -march=native`** unlocks auto-vectorized SIMD without raw intrinsics—just verify the assembly in `godbolt.org` and the counters in `perf`.
