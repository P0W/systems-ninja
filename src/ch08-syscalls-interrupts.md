# Chapter 8 — Crossing the Border Wall

> *"One `write()` per 64-byte record keeps the loop super clean."*  
> — **A Border-Control Officer Reviewing 1,000,000 Identical Passports**

## The 3 AM Crime Scene

A well-meaning junior engineer writes a "clean, idiomatic" C audit logger that dumps 1 million 64-byte binary records to disk.
* Engineer A calls `write(fd, &rec, 64)` right inside the `for` loop. Runtime: **~420 milliseconds**.
* Engineer B copies records into a 64 KB stack buffer and calls `write(fd, buf, 65536)` only when it fills up. Runtime: **~8 milliseconds**—**>50× faster** for the exact same 64 MB of bytes!

Same CPU. Same SSD. Same Linux kernel. The only difference? Engineer A cleared customs at the **Ring 3 → Ring 0 border wall** 1,000,000 times, while Engineer B crossed it a mere **977 times**.

> **The Street Analogy:**
> A normal C function call is walking from your living room to your kitchen (~1 second).
> A Linux **system call** is crossing an international border checkpoint: stand in line, surrender your passport (**save registers**), swap into a government-issue sedan (**KPTI page-table switch**), get patted down for speculative contraband (**Spectre/MDS mitigations**), pick up one paperclip, and clear customs all over again on the way home.
>
> Doing that 1,000,000 times to smuggle one paperclip per trip is how you turn a 4 GHz core into a very loud paperweight.

---

## 8.1 Ring 3 → Ring 0: The Real Cost of `syscall`

x86-64 CPUs enforce hardware privilege rings because the kernel rightfully trusts your C code about as far as it can throw it: your program lives in unprivileged **Ring 3** (User Space), while Linux runs in privileged **Ring 0** (Kernel Space). Whenever you want I/O, sockets, or memory mappings, `glibc` stuffs the syscall number into `rax` and fires the `syscall` instruction.

Before 2018, a minimal `syscall`/`sysret` round-trip cost a quaint ~50–80 ns. Then **Meltdown** and **Spectre** walked into the room and flipped the table. Linux responded with **KPTI (Kernel Page Table Isolation)**—forcing a `CR3` page-table switch on *every* kernel entry and exit on Meltdown-vulnerable CPUs (AMD and newer Intel skip this tollbooth; check `/sys/devices/system/cpu/vulnerabilities/meltdown`)—plus, where needed, branch-prediction barriers (`IBRS`/`retpoline`) and CPU buffer clears (`verw`). On a fully mitigated box, even a do-nothing syscall bills you **~150–400+ ns** up front, plus **indirect cache pollution** as kernel code casually bulldozes your hot L1i/L1d cache lines.

<div class="diagram-card">
  <img src="assets/ch08-syscall-border.svg" alt="Ring 3 to Ring 0 syscall border crossing showing KPTI CR3 switch and Spectre mitigations">
  <div class="diagram-caption">Every syscall is a full hardware pat-down. Even with PCID hardware support, KPTI + Spectre mitigations can make a syscall 100×–200× slower than a plain C function call.</div>
</div>

---

## 8.2 The vDSO Shortcut: Cheating the Border Wall

Some "syscalls" get hammered millions of times a second—especially `clock_gettime()` for timestamps, latency histograms, and timeouts. Paying a 300 ns border toll just to ask the kernel what time it is would bankrupt high-frequency telemetry.

So Linux cheats via the **vDSO (Virtual Dynamic Shared Object)**: the kernel maps a tiny read-only shared library (`linux-vdso.so.1`) and a read-only data page (`[vvar]`) straight into every process's Ring 3 address space. Call `clock_gettime(CLOCK_MONOTONIC, &ts)`, and `glibc` jumps into the vDSO, reads the hardware `RDTSC` counter, applies the kernel's calibration math in a lock-free seqcount loop, and returns in **~15–25 ns**—never once setting foot in Ring 0.

<div class="diagram-card">
  <img src="assets/ch08-vdso-shortcut.svg" alt="Comparison of slow kernel syscall vs 15-25 ns user-space vDSO clock_gettime">
  <div class="diagram-caption">vDSO turns clock_gettime(), gettimeofday(), and getcpu() into pure Ring 3 reads (~15–25 ns)—provided your kernel clocksource is "tsc" and didn't silently downgrade to "hpet"!</div>
</div>

---

## 8.3 Hardware Interrupts (Top-Half) vs. SoftIRQs (Bottom-Half)

Syscalls are *synchronous*—at least you volunteered for the border crossing. **Hardware interrupts (IRQs)** are *asynchronous*—a network card, NVMe drive, or timer kicks down your door and yanks the CPU core out from under your C code without asking permission.

To avoid blocking every other hardware device while slogging through the massive TCP/IP stack, Linux splits interrupt handling in two:
1. **Top-Half (HardIRQ):** Runs immediately with local interrupts disabled. Does the bare minimum—acknowledges the NIC, mutes further NIC interrupts (NAPI), and raises `NET_RX_SOFTIRQ`.
2. **Bottom-Half (SoftIRQ):** Runs with hardware IRQs re-enabled, either right as the HardIRQ finishes or punted to a per-core `ksoftirqd/N` kernel thread when traffic gets ugly.

<div class="diagram-card">
  <img src="assets/ch08-irq-softirq.svg" alt="Top-half HardIRQ and bottom-half SoftIRQ timeline hijacking an application core">
  <div class="diagram-caption">Let a NIC interrupt land on your application's core and HardIRQ + NET_RX_SOFTIRQ will happily mug your hot loop for 10–500+ µs—no locks, no logs, just mystery tail latency.</div>
</div>

---

### The Proof: Syscall-Per-Record vs. User-Space Batching

```c
#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <string.h>
#include <unistd.h>

struct Record { uint64_t ts; uint64_t id; uint8_t pad[48]; }; // 64 bytes

// broken — 100,000 Ring 3 -> Ring 0 crossings + 100,000 VFS locks!
void log_broken(int fd, const struct Record *recs, size_t n) {
    for (size_t i = 0; i < n; ++i) {
        (void)write(fd, &recs[i], sizeof(recs[i]));
    }
}

// fixed — batch 1,024 records (64 KB) per write() = ~1,000x fewer syscalls!
// Uses send_all_good() from Chapter 2: batching 1,024 records also batches the data loss!
// (For sockets, use sendmmsg()/recvmmsg() or io_uring for the same win.)
int log_fixed(int fd, const struct Record *recs, size_t n) {
    uint8_t buf[65536];
    size_t used = 0;
    for (size_t i = 0; i < n; ++i) {
        if (used + sizeof(recs[i]) > sizeof(buf)) {
            if (send_all_good(fd, buf, used, NULL) < 0) return -1;
            used = 0;
        }
        memcpy(buf + used, &recs[i], sizeof(recs[i]));
        used += sizeof(recs[i]);
    }
    return used ? send_all_good(fd, buf, used, NULL) : 0;
}
```

> **Verify with `strace` & `perf`:**
> `strace -c ./app` hands you the exact syscall receipt and time burned in `write`.
> `perf stat -e syscalls:sys_enter_write,cycles,instructions ./app` watches `sys_enter_write` nose-dive from **100,000** down to **98** while wall-clock time plunges by **10×–50×**!

---

## Chapter 8 Pocket Summary

* **Every `syscall` collects a border tax (~150–400+ ns)** for KPTI `CR3` swaps (Meltdown-vulnerable CPUs only), Spectre mitigations, and L1/BTB cache eviction.
* **Lean on vDSO** (`clock_gettime(CLOCK_MONOTONIC)`) for ~15–25 ns Ring 3 timestamps—and verify `current_clocksource` is `tsc`, not some antique fallback.
* **Batch I/O like your bonus depends on it** (user-space buffers, `writev`, `sendmmsg`/`recvmmsg`, `io_uring`) so syscalls never live inside tight inner loops.
* **Audit `/proc/interrupts` and `/proc/softirqs`**—unpinned HardIRQs and SoftIRQs will quietly hijack your hottest CPU cores right when the market moves.
