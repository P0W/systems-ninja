# Chapter 7 — The Greatest Lie Your OS Ever Told

## The 3 AM Crime Scene

Your C service allocates a **2 GB** lookup table at startup using `malloc()`, loads it in 200 ms, and goes live.
* Average lookup latency: **120 nanoseconds**.
* Then, randomly every few seconds, a single lookup spikes to **18 microseconds**—and worse, right after startup, the very first wave of requests hits **40-microsecond** spikes across the board.
* Even weirder: an unrelated background thread calls `free()` on a temporary 64 MB buffer, and **all 15 other worker threads freeze simultaneously for 12 microseconds**, even though they share zero locks!

Nothing in your C code changed. You just got ambushed by **virtual memory**: demand-paging faults, TLB misses, and cross-core TLB shootdowns.

> **The Street Analogy:**
> Your OS hands every process a glossy brochure saying: *"Congratulations! You own an entire 256-terabyte private mansion, starting at Room #0!"*
>
> In reality, you're living in a crowded motel. Your "contiguous" rooms are scattered across 12 different buildings, some rooms aren't even built until you try to open the door (**demand paging**), and the front desk (**the MMU**) has to consult a 4-binder filing cabinet (**page tables**) to find out where Room #4097 actually is—unless the receptionist still remembers it on a tiny sticky note (**the TLB**).

---

## 7.1 The 4-Level Page Table Walk & TLB Thrashing

Every pointer in your C program is a **virtual address**. Before the CPU can touch RAM, the **Memory Management Unit (MMU)** translates that virtual address into a physical address.

If the translation is in the **TLB (Translation Lookaside Buffer)**, it's virtually free (~0.5–1 ns). If it misses, the hardware page-table walker starts at the `CR3` register and chases **4 dependent pointers** through RAM (**PML4 → PDPT → PD → PT**) just to discover *where* your actual byte lives!

<div class="diagram-card">
  <img src="assets/ch07-page-table-walk.svg" alt="x86-64 4-level page table walk from CR3 through PML4, PDPT, PD, PT to physical RAM frame">
  <div class="diagram-caption">A 48-bit virtual address slices into four 9-bit table indices plus a 12-bit offset inside a 4 KB page. A cold TLB miss turns 1 load into 5 dependent loads!</div>
</div>

Modern x86-64 CPUs have a tiny L1 dTLB (~64–96 entries for 4 KB pages = **256–384 KB** of reach) and an L2 STLB (~1,536–2,048 entries = **6–8 MB** of reach). Randomly probe a 1 GB hash table backed by 4 KB pages, and almost *every* probe misses the TLB.

---

## 7.2 TLB Shootdowns: The Invisible Cross-Core Freeze

Each CPU core has its **own private TLB**, and x86 hardware does *not* automatically keep TLBs coherent across cores (unlike L1/L2 data caches).

So what happens when Thread A calls `munmap()` (which `glibc` `malloc`/`free` does for large allocations ≥ 128 KB) or tightens permissions with `mprotect()`? Another core might still have the old virtual-to-physical mapping cached in its TLB! To prevent a use-after-free into another process's memory, the Linux kernel blasts an **Inter-Processor Interrupt (IPI)** to every core running a thread of your process, forcing each core to stop what it's doing, flush its TLB (`invlpg`), and send an acknowledgment back.

<div class="diagram-card">
  <img src="assets/ch07-tlb-shootdown.svg" alt="TLB shootdown diagram showing Core 0 broadcasting IPIs to Cores 1-3 on munmap">
  <div class="diagram-caption">A single munmap() or mprotect() on a 32-core server can stall every sibling thread for 2–20+ microseconds while waiting for IPI acknowledgments.</div>
</div>

---

## 7.3 Demand Paging, `mlockall`, & Huge Pages (vs. THP Pitfalls)

When you call `mmap()` or `malloc()`, Linux is gloriously lazy: it records a Virtual Memory Area (VMA) in kernel metadata and hands you a pointer—with **zero physical RAM attached**. The first time your code touches each 4 KB page, the CPU traps into the kernel with a **page fault**:
* **Minor (soft) page fault (~1–5 µs):** Kernel grabs a free RAM frame, zeros it, wires up the PTE, and returns.
* **Major (hard) page fault (~50 µs on NVMe, ~5–10 ms on HDD):** Page isn't in RAM at all—kernel blocks your thread to fetch it from disk or swap.

How do systems engineers kill both page faults *and* TLB misses?
1. **`mlockall(MCL_CURRENT | MCL_FUTURE)` + pre-faulting:** Locks pages in RAM (no swap) and writes 1 byte per page at startup so zero faults occur on the hot path.
2. **Explicit Huge Pages (`MAP_HUGETLB`):** Instead of 4 KB pages, map **2 MB** (3-level walk) or **1 GB** (2-level walk) pages pre-reserved at boot (`vm.nr_hugepages`).

<div class="diagram-card">
  <img src="assets/ch07-huge-pages.svg" alt="Comparison of 4 KB, 2 MB, and 1 GB pages showing TLB reach and THP warning">
  <div class="diagram-caption">One 2 MB TLB entry covers 512 standard 4 KB pages. One 1 GB entry covers 262,144 of them—and eliminates two entire page-table walk levels!</div>
</div>

> **The Transparent Huge Pages (THP) Trap:**
> Linux's `/sys/kernel/mm/transparent_hugepage/enabled = always` sounds magical—"free huge pages without code changes!" In reality, when RAM fragments, the kernel pauses your allocation to run **synchronous memory compaction** (defragmenting 512 contiguous 4 KB frames on the spot), causing **10–100+ ms latency spikes**, while `khugepaged` burns CPU scanning memory in the background. For low-latency C services, set THP to `madvise` or `never`, and use explicit pre-reserved `MAP_HUGETLB`!

---

### The Proof: Pre-Faulted Huge-Page Arena vs. Lazy 4 KB `mmap`

```c
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <sys/mman.h>
#include <unistd.h>

#define ARENA_SZ (64ULL * 1024 * 1024) // 64 MB

// broken — lazy 4 KB pages: 16,384 minor page faults during first hot requests,
// swappable under memory pressure, and thrashes the ~6-8 MB 4KB L2 STLB!
uint8_t *alloc_broken(void) {
    return mmap(NULL, ARENA_SZ, PROT_READ | PROT_WRITE,
                MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
}

// fixed — lock RAM, request explicit 2 MB huge pages (fallback to 4 KB),
// and pre-fault every page at startup so the hot path takes 0 faults!
uint8_t *alloc_fixed(void) {
    if (mlockall(MCL_CURRENT | MCL_FUTURE) != 0) perror("mlockall"); // needs CAP_IPC_LOCK / RLIMIT_MEMLOCK
    int flags = MAP_PRIVATE | MAP_ANONYMOUS | MAP_HUGETLB | MAP_HUGE_2MB | MAP_POPULATE;
    uint8_t *p = mmap(NULL, ARENA_SZ, PROT_READ | PROT_WRITE, flags, -1, 0);
    if (p == MAP_FAILED) { // fallback if vm.nr_hugepages == 0
        p = mmap(NULL, ARENA_SZ, PROT_READ | PROT_WRITE,
                 MAP_PRIVATE | MAP_ANONYMOUS | MAP_POPULATE, -1, 0);
        if (p == MAP_FAILED) return NULL;
    }
    long pg = sysconf(_SC_PAGESIZE);
    for (size_t i = 0; i < ARENA_SZ; i += (size_t)pg) ((volatile uint8_t *)p)[i] = 0;
    return p;
}
```

> **Verify with `perf`:**
> `perf stat -e dTLB-loads,dTLB-load-misses,minor-faults,major-faults ./app`
> Compare a random 64 MB walk with `alloc_broken()` vs. `alloc_fixed()` (after `sudo sysctl -w vm.nr_hugepages=64`). Watch `minor-faults` drop to **0** during the hot loop and `dTLB-load-misses` collapse by **>95%**!

---

## Chapter 7 Pocket Summary

* **Virtual memory is an illusion backed by a 4-level page table.** A cold TLB miss turns 1 memory read into up to 5.
* **Never `munmap()` or `mprotect()` on hot paths**—you'll trigger cross-core **TLB shootdown IPIs** that freeze sibling threads for microseconds.
* **Pre-fault and `mlockall()` at startup** so demand-paging minor/major faults never ambush live traffic.
* **Use explicit `MAP_HUGETLB` (2 MB / 1 GB)** for large random-access working sets; avoid THP `always` mode due to compaction stalls.
