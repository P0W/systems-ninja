# Chapter 7 — The Greatest Lie Your OS Ever Told

> *"Sure, here's your 2 GB pointer. I'll go find some actual RAM for it when you're in production."*  
> — **The Linux Virtual Memory Subsystem, Winking Behind `mmap()`**

## The 3 AM Crime Scene

Your C service `malloc()`s a **2 GB** lookup table at startup, admires how suspiciously instant that was, and opens for business, filling in entries lazily as live requests arrive.
* Average lookup latency: a crisp **120 nanoseconds**.
* Then, every few seconds, a lone lookup randomly explodes to **18 microseconds**—and right after startup, the very first wave of live requests gets slapped with **40-microsecond** spikes across the board.
* Best of all: some unrelated background thread calls `free()` on a temporary 64 MB buffer, and **all 15 other worker threads freeze in unison for 12 microseconds**, even though they share exactly zero locks!

Not a single line of your C code changed. You just got mugged in broad daylight by **virtual memory**: demand-paging faults, TLB misses, and cross-core TLB shootdowns.

> **The Street Analogy:**
> Your OS hands every process a glossy real-estate brochure: *"Congratulations! You own an entire 128-terabyte private mansion, starting at Room #0!"*
>
> In reality, you're staying in a shady motel. Your "contiguous" rooms are scattered across 12 different buildings, half of them aren't even drywalled until you jiggle the doorknob (**demand paging**), and the front desk (**the MMU**) has to dig through a 4-binder filing cabinet (**page tables**) just to figure out where Room #4097 actually is—unless the receptionist scribbled it on a tiny sticky note (**the TLB**).

---

## 7.1 The 4-Level Page Table Walk & TLB Thrashing

Every pointer in your C program is a polite fiction called a **virtual address**. Before the CPU can touch actual RAM, the **Memory Management Unit (MMU)** has to translate that fiction into a physical address.

If the mapping is sitting in the **TLB (Translation Lookaside Buffer)**, translation is practically free (~0.5–1 ns). Miss the TLB, and the hardware page-table walker starts at the `CR3` register and chases **4 dependent pointers** through RAM (**PML4 → PDPT → PD → PT**) just to find out *where* your single byte actually lives.

<div class="diagram-card">
  <img src="assets/ch07-page-table-walk.svg" alt="x86-64 4-level page table walk from CR3 through PML4, PDPT, PD, PT to physical RAM frame">
  <div class="diagram-caption">A 48-bit virtual address slices into four 9-bit table indices plus a 12-bit offset inside a 4 KB page. A cold TLB miss turns 1 innocent load into a 5-load pointer-chasing scavenger hunt.</div>
</div>

Modern x86-64 CPUs give you a microscopic L1 dTLB (~64–96 entries for 4 KB pages = **256–384 KB** of reach) and an L2 STLB (~1,536–2,048 entries = **6–8 MB** of reach). Randomly probe a 1 GB hash table backed by 4 KB pages, and your TLB isn't a cache anymore—it's a revolving door.

---

## 7.2 Cracking Open a Page Table: What's Actually Inside a 64-Bit PTE?

Interviewers love asking *"Okay, you drew four boxes—what's actually stored **inside** a page table?"* and watching candidates suddenly discover an urgent need to sip water.

There is zero magic in there. Every page table (PML4, PDPT, PD, or PT) is just a **4 KB array of 512 × 64-bit integers** (`512 × 8 bytes = 4,096 bytes`—which is literally why each level of the walk consumes `9 bits`, since `2^9 = 512`). Each 8-byte integer is a **Page Table Entry (PTE)**.

And because every 4 KB physical frame starts on a 4,096-byte boundary, the bottom 12 bits of its physical address are *always zero*. Hardware engineers hate wasting bits, so they stuffed **all of Linux's virtual-memory superpowers** into those spare 12 bits (plus bit 63 at the top):

<div class="diagram-card">
  <img src="assets/ch07-pte-anatomy.svg" alt="Bit-level anatomy of a 64-bit x86-64 Page Table Entry showing NX, PFN, G, PS/PAT, D, A, PCD, PWT, U/S, R/W, and P bits">
  <div class="diagram-caption">Every 64-bit PTE packs the real 4 KB physical frame address (bits 51..12) alongside the exact hardware switches that power demand paging (P), fork() Copy-on-Write (R/W), Huge Pages (PS), LRU eviction (A/D), uncached NIC MMIO (PAT/PCD/PWT), and W^X security (NX).</div>
</div>

Look how many "mysterious" OS features are literally just **one bit** in an 8-byte 4 KB leaf PTE:
* **`P` (Bit 0 — Present):** `1` means the hardware mapping is valid. `0` means *"lol, I lied—go trap into Linux (`#PF`)!"* Even better: when `P=0`, hardware ignores bits `63..1`, so Linux quietly stuffs the **swap-slot offset** right inside the empty PTE.
* **`R/W` (Bit 1 — Read/Write):** `0` = read-only, `1` = writable. Remember `fork()` Copy-on-Write (Chapter 9)? Linux doesn't copy your 10 GB heap—it flips `R/W = 0` on both parent and child PTEs, and waits for your first write to blow up with a `#PF` so it can copy that 4 KB page on demand.
* **`U/S` (Bit 2 — User/Supervisor):** `1` = Ring 3 user space allowed; `0` = Ring 0 kernel only. Dereference a kernel pointer from C and the MMU checks this single bit before handing you a fresh `SIGSEGV`.
* **`PAT` / `PCD` / `PWT` (Bits 7, 4, 3 — Memory Caching Type):** Together, `PAT:PCD:PWT` form a 3-bit index into the CPU's caching-policy menu (the `PAT` register: write-back, write-combining, uncacheable…). Marking a page uncacheable (`UC`) is essential when `mmap()`-ing PCIe / NIC **MMIO registers** (Chapter 15)—caching a hardware doorbell register would be comedy gold.
* **`A` & `D` (Bits 5 & 6 — Accessed & Dirty):** Flipped automatically by **CPU hardware** on read/write! `A=1` tells Linux's LRU scanner *"this page is hot"*; `D=1` records that the page was written (so Linux knows whether it must be written back to disk/swap before eviction).
* **`PS` (Bit 7 on PD/PDPT entries — Page Size):** On a Page Directory (`PD`) or `PDPT` entry (never `PML4`, where bit 7 is reserved), setting `PS=1` tells the MMU *"shortcut! Stop walking—this is a 2 MB (21-bit offset) or 1 GB (30-bit offset) huge page"* (and `PAT` moves to bit 12).
* **`G` (Bit 8 — Global):** When `CR4.PGE` is enabled, *"don't evict this TLB entry on `CR3` switch"* (used for shared kernel mappings—though KPTI clears `G` on most kernel pages for Meltdown isolation).
* **`PFN` (Bits `MAXPHYADDR-1..12` — Physical Frame Number):** Up to 40 bits (`51..12` on 52-bit `MAXPHYADDR` CPUs) giving the physical frame: `(PTE.PFN << 12) | (VirtAddr & 0xFFF)`.
* **`NX` (Bit 63 — No-Execute, when `EFER.NXE=1`):** Hardware security bouncer. Try executing shellcode off the stack or heap where `NX=1` → instant `SIGSEGV`.

---

## 7.3 TLB Shootdowns: The Invisible Cross-Core Freeze

Every CPU core keeps its **own private TLB**, and—plot twist—x86 hardware does *not* automatically keep TLBs coherent across cores (unlike L1/L2 data caches).

So what happens when Thread A calls `munmap()` (which `glibc` `malloc`/`free` quietly fires behind your back for large allocations ≥ 128 KB) or tightens permissions with `mprotect()`? Another core might still be holding the stale virtual-to-physical mapping in its TLB. Rather than letting you casually read some other process's memory, the Linux kernel blasts an **Inter-Processor Interrupt (IPI)** to every core running a thread of your process—yanking every single one off your hot path to flush its TLB (`invlpg`) and mail back a receipt.

<div class="diagram-card">
  <img src="assets/ch07-tlb-shootdown.svg" alt="TLB shootdown diagram showing Core 0 broadcasting IPIs to Cores 1-3 on munmap">
  <div class="diagram-caption">One casual munmap() or mprotect() on a 32-core box can slam the brakes on every sibling thread for 2–20+ microseconds while the kernel waits for IPI receipts.</div>
</div>

---

## 7.4 Demand Paging, `mlockall`, & Huge Pages (vs. THP Pitfalls)

When you call `mmap()` or `malloc()`, Linux is professionally lazy: it scribbles a Virtual Memory Area (VMA) IOU in kernel metadata and hands you a pointer backed by **zero physical RAM**. The first time your code actually touches each 4 KB page, the CPU traps into the kernel with a **page fault**:
* **Minor (soft) page fault (~1–5 µs):** The kernel grabs a free RAM frame, zeros it, wires up the PTE, and hands control back.
* **Major (hard) page fault (~50 µs on NVMe, ~5–10 ms on HDD):** The page isn't even in RAM—the kernel parks your thread to haul it off disk or swap while your p99 graph goes vertical.

How do battle-scarred systems engineers exterminate both page faults *and* TLB misses?
1. **`mlockall(MCL_CURRENT | MCL_FUTURE)` + pre-faulting:** Bolts your pages into RAM (no swap, ever) and writes 1 byte per page at startup so the hot path takes zero faults.
2. **Explicit Huge Pages (`MAP_HUGETLB`):** Ditch 4 KB pages and map **2 MB** (3-level walk) or **1 GB** (2-level walk) pages pre-reserved at boot (`vm.nr_hugepages`).

<div class="diagram-card">
  <img src="assets/ch07-huge-pages.svg" alt="Comparison of 4 KB, 2 MB, and 1 GB pages showing TLB reach and THP warning">
  <div class="diagram-caption">One 2 MB TLB entry covers 512 standard 4 KB pages. One 1 GB entry covers 262,144 of them—and deletes two entire levels of page-table bureaucracy.</div>
</div>

> **The Transparent Huge Pages (THP) Trap:**
> Linux's `/sys/kernel/mm/transparent_hugepage/enabled = always` sounds like the ultimate free lunch: *"Huge pages with zero code changes!"* In production, once RAM fragments, the kernel freezes your allocation right on the hot path (how eagerly depends on its sidekick knob, `defrag`) to run **synchronous memory compaction** (frantically defragmenting 512 contiguous 4 KB frames on the spot), gifting you **10–100+ ms latency spikes** while `khugepaged` quietly sets a CPU core on fire scanning memory in the background. For low-latency C services, set THP to `madvise` or `never`, and use explicit pre-reserved `MAP_HUGETLB`.

---

### The Proof: Pre-Faulted Huge-Page Arena vs. Lazy 4 KB `mmap`

```c
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <sys/mman.h>
#include <linux/mman.h> // MAP_HUGE_2MB — glibc didn't feel like mentioning it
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
    if (mlockall(MCL_CURRENT | MCL_FUTURE) != 0) { // needs CAP_IPC_LOCK / RLIMIT_MEMLOCK
        perror("mlockall"); return NULL;           // die at startup, not at market open
    }
    int flags = MAP_PRIVATE | MAP_ANONYMOUS | MAP_HUGETLB | MAP_HUGE_2MB | MAP_POPULATE;
    uint8_t *p = mmap(NULL, ARENA_SZ, PROT_READ | PROT_WRITE, flags, -1, 0);
    if (p == MAP_FAILED) { // no huge pages reserved? Fall back, but be loud about it
        fputs("arena: no huge pages, limping along on 4 KB\n", stderr);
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
> `perf stat -e dTLB-loads,dTLB-load-misses,minor-faults,major-faults -p $(pidof app) -- sleep 10` (attach before warmup to see the lazy arena's fault bill; attach after to compare pure TLB misses)
> Pit a random 64 MB walk on `alloc_broken()` against `alloc_fixed()` (after `sudo sysctl -w vm.nr_hugepages=64`). The lazy arena pays its `minor-faults` on first touch, mid-request; the fixed one paid at startup and shows **0**. Once both are warm, `dTLB-load-misses` should collapse—*if* you really got huge pages. Check `/proc/<pid>/smaps` for `KernelPageSize: 2048 kB` before awarding yourself a huge-page victory on 4 KB pages.

---

## Chapter 7 Pocket Summary

* **Virtual memory is a polite lie backed by a 4-level page table.** A cold TLB miss turns 1 memory read into up to 5.
* **Never `munmap()` or `mprotect()` on hot paths**—unless you enjoy firing cross-core **TLB shootdown IPIs** that freeze your own sibling threads for microseconds.
* **Pre-fault and `mlockall()` at startup** so Linux's lazy demand-paging minor/major faults never ambush live traffic.
* **Use explicit `MAP_HUGETLB` (2 MB / 1 GB)** for large random-access working sets; treat THP `always` mode like a live grenade due to compaction stalls.
