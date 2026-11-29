# Chapter 5 — The Fridge, The Pantry & The Grocery Store

## The 3 AM Crime Scene

Two engineers sum 10 million integers. Both algorithms are textbook **O(N)**.
* Engineer A stores them in a flat array (`int64_t arr[N]`). Runtime: **~4 milliseconds** (limited by RAM bandwidth).
* Engineer B stores them in a shuffled heap-allocated linked list (`struct Node *next`). Runtime: **~800+ milliseconds**—**>100× slower** (and even a semi-ordered heap list is routinely **10×–40× slower**) for the exact same Big-O!

Big-O counts arithmetic operations. On modern hardware, arithmetic is practically free—**moving bytes from RAM to the CPU is the entire bill**.

> **The Street Analogy:**
> * **Registers:** The salt shaker in your hand (1 second).
> * **L1 Cache:** Your desk drawer (4 seconds).
> * **L2 Cache:** Your kitchen fridge (14 seconds).
> * **L3 Cache:** The basement pantry shared with your roommates (~1 minute).
> * **Main RAM:** Driving to the grocery store (~5–6 minutes).
>
> If you make 100 individual trips to the grocery store for one grape at a time (a linked list), don't be shocked when dinner takes 6 hours.

---

## 5.1 The Latency Ladder

Every time your data misses L1, L2, and L3, your 4 GHz superscalar out-of-order CPU—capable of retiring 6 instructions per cycle—sits idle for **~320–400 cycles** (`80–100 ns × 4 GHz`) staring at the RAM bus.

<div class="diagram-card">
  <img src="assets/ch05-latency-ladder.svg" alt="CPU memory hierarchy latency ladder from Registers to Main RAM">
  <div class="diagram-caption">Approximate modern x86-64 desktop/server latencies. Keeping hot working sets inside L1/L2 is the #1 systems optimization.</div>
</div>

---

## 5.2 Cache Lines (64 Bytes) & The Power-of-2 Conflict Trap

CPUs never fetch a single byte from RAM; they fetch an entire **64-byte cache line** (on x86-64 and most ARM64; Apple Silicon uses 128 bytes, and Intel's L2 adjacent-line prefetcher often pulls 128-byte pairs).

Most x86 L1 data caches are **8-way or 12-way set-associative** (e.g., 32 KB = 64 sets × 8 ways × 64 bytes, or 48 KB = 64 sets × 12 ways × 64 bytes) and **VIPT** (Virtually Indexed, Physically Tagged—using page-offset bits 11..6 as the set index so address translation and cache lookup happen in parallel!). Because `same-set stride = #sets × line_size = 64 × 64 = 4,096 bytes`, any two addresses separated by a multiple of **4 KB** map to the **exact same L1 cache set**.

<div class="diagram-card">
  <img src="assets/ch05-cache-line-associativity.svg" alt="64-byte cache line anatomy and 4KB power-of-2 stride conflict misses">
  <div class="diagram-caption">Stride through a 4096-byte-aligned 2D array by column and you thrash 1 single cache set while the other 63 sets sit empty!</div>
</div>

---

## 5.3 Hardware Prefetcher vs. Pointer Chasing

Modern CPUs have built-in **hardware prefetchers** that watch your memory access pattern. Walk sequentially (`a[0], a[1], a[2]...`), and the prefetcher silently pulls future cache lines into L1/L2 *before* your loop gets there—turning a latency-bound crawl into a **memory-bandwidth-bound** sprint.

Chase pointers (`node = node->next`), and the CPU **cannot know** the address of `node->next` until `node` finishes its ~80 ns trip from RAM. That destroys both prefetching and **Memory-Level Parallelism (MLP)**—unless you have multiple independent pointer streams in flight.

<div class="diagram-card">
  <img src="assets/ch05-prefetch-vs-pointer-chase.svg" alt="Contiguous array prefetching vs linked list pointer chasing stalls">
  <div class="diagram-caption">Same O(N) complexity, massive real-world latency gap. Prefer flat arrays, arenas, and open-addressed hash tables over scattered heap nodes.</div>
</div>

### The Proof: Row-Major vs. Column-Major Matrix Walk

```c
#include <stddef.h>
#include <stdint.h>

#define N 2048
// Allocate a 32 MB matrix as `static` or via `malloc`, NEVER on the stack!
static uint64_t matrix[N][N];

// Compile with `-O2 -fno-tree-vectorize` so GCC's `-O3` loop-interchange pass
// doesn't silently rewrite `sum_col_major` into row-major behind your back!

// broken — column-major walk jumps N*8 = 16 KB per step (a multiple of 4 KB!)
// Uses 1 element per 64B line (wastes 87.5%) and triggers heavy L1 set conflicts.
uint64_t sum_col_major(void) {
    uint64_t sum = 0;
    for (size_t col = 0; col < N; ++col)
        for (size_t row = 0; row < N; ++row)
            sum += matrix[row][col];
    return sum;
}

// fixed — row-major walk uses all 8 uint64_ts per 64B line + feeds prefetcher!
uint64_t sum_row_major(void) {
    uint64_t sum = 0;
    for (size_t row = 0; row < N; ++row)
        for (size_t col = 0; col < N; ++col)
            sum += matrix[row][col];
    return sum;
}
```

> **Verify with `perf`:** (Run `perf list` first—exact counter names vary between Intel and AMD!)
> `perf stat -e cycles,instructions,L1-dcache-loads,L1-dcache-load-misses,cache-misses ./app`
> Watch `L1-dcache-load-misses` plummet from near-every-access on the column-major walk down to single digits (well below 12.5% thanks to the L1 prefetcher) on the row-major walk.

> **When to use `__builtin_prefetch(addr)`?** Almost NEVER for sequential loops—the hardware prefetcher is smarter than you. Only reach for software prefetching when doing **random lookups** where you know the *next* index ahead of time (e.g., batching hash table probes 4–8 steps ahead).

---

## Chapter 5 Pocket Summary

* **RAM is slow (~80–100 ns); L1 is fast (~1 ns).** Data layout beats clever math every single day.
* Memory moves in **64-byte cache lines**. Use every byte you fetch (flat arrays, hot/cold struct splitting).
* Avoid **pointer chasing** (linked lists, tree nodes scattered on the heap) and **power-of-2 strides** (4 KB multiples) that cause set-associativity conflict misses.
