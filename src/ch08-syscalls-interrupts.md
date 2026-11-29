# Chapter 8 — Crossing the Border Wall

## The 3 AM Crime Scene

A junior engineer writes a sleek C audit logger that writes 1 million 64-byte binary records to disk.
* Engineer A calls `write(fd, &rec, 64)` inside the `for` loop. Runtime: **~420 milliseconds**.
* Engineer B copies records into a 64 KB stack buffer and calls `write(fd, buf, 65536)` only when full. Runtime: **~8 milliseconds**—**>50× faster** for the exact same 64 MB of bytes!

Same CPU. Same SSD. Same Linux kernel. The only difference? Engineer A crossed the **Ring 3 → Ring 0 border wall** 1,000,000 times, while Engineer B crossed it **1,024 times**.

> **The Street Analogy:**
> A normal C function call is walking from your living room to your kitchen (~1 second).
> A Linux **system call** is crossing an international border checkpoint: wait in line, hand over your passport (**save registers**), swap into a government-issued car (**KPTI page-table switch**), get patted down for contraband (**Spectre/MDS mitigations**), pick up one paperclip, and cross back through customs on the way home.
>
> Doing that 1,000,000 times to carry one paperclip per trip is how you burn an entire CPU core doing nothing.

---

## 8.1 Ring 3 → Ring 0: The Real Cost of `syscall`

x86-64 CPUs enforce hardware privilege rings: your C program runs in unprivileged **Ring 3** (User Space), while the Linux kernel runs in privileged **Ring 0** (Kernel Space). Whenever your code needs I/O, sockets, or memory mappings, `glibc` loads the syscall number into `rax` and executes the `syscall` instruction.

Before 2018, a minimal `syscall`/`sysret` round-trip cost ~50–80 ns. After **Meltdown** and **Spectre**, Linux added **KPTI (Kernel Page Table Isolation)**—forcing a `CR3` page-table switch on *every* kernel entry and exit—plus branch-prediction barriers (`IBRS`/`retpoline`) and CPU buffer clears (`verw`). Today, even a do-nothing syscall costs **~150–400+ ns**, plus **indirect cache pollution** as kernel code evicts your hot L1i/L1d cache lines.

<div class="diagram-card">
  <img src="assets/ch08-syscall-border.svg" alt="Ring 3 to Ring 0 syscall border crossing showing KPTI CR3 switch and Spectre mitigations">
  <div class="diagram-caption">Every syscall crosses a hardware security checkpoint. Even with PCID hardware support, KPTI + Spectre mitigations make syscalls 100×–200× slower than a C function call.</div>
</div>

---

## 8.2 The vDSO Shortcut: Cheating the Border Wall

Some "syscalls" are called millions of times per second—especially `clock_gettime()` for timestamps, latency histograms, and timeouts. Paying 300 ns just to read the clock would ruin high-frequency telemetry.

Linux solves this with the **vDSO (Virtual Dynamic Shared Object)**: the kernel maps a tiny read-only shared library (`linux-vdso.so.1`) and a read-only data page (`[vvar]`) directly into every process's Ring 3 address space. When you call `clock_gettime(CLOCK_MONOTONIC, &ts)`, `glibc` jumps into the vDSO, reads the hardware `RDTSC` counter, applies the kernel's calibration math via a lock-free seqcount loop, and returns in **~15–25 ns**—without ever entering Ring 0!

<div class="diagram-card">
  <img src="assets/ch08-vdso-shortcut.svg" alt="Comparison of slow kernel syscall vs 15-25 ns user-space vDSO clock_gettime">
  <div class="diagram-caption">vDSO turns clock_gettime(), gettimeofday(), and getcpu() into pure Ring 3 reads (~15–25 ns)—as long as your kernel clocksource is "tsc" and not "hpet"!</div>
</div>

---

## 8.3 Hardware Interrupts (Top-Half) vs. SoftIRQs (Bottom-Half)

Syscalls are *synchronous*—you asked to enter the kernel. **Hardware interrupts (IRQs)** are *asynchronous*—a network card, NVMe drive, or timer yanks your CPU core off your C code without asking permission.

To avoid blocking other hardware devices while running the giant TCP/IP stack, Linux splits interrupt handling in two:
1. **Top-Half (HardIRQ):** Runs immediately with local interrupts disabled. Does the bare minimum—acknowledges the NIC, disables further NIC interrupts (NAPI), and raises `NET_RX_SOFTIRQ`.
2. **Bottom-Half (SoftIRQ):** Runs with hardware IRQs re-enabled, either right as the HardIRQ finishes or deferred to a per-core `ksoftirqd/N` kernel thread under heavy load.

<div class="diagram-card">
  <img src="assets/ch08-irq-softirq.svg" alt="Top-half HardIRQ and bottom-half SoftIRQ timeline hijacking an application core">
  <div class="diagram-caption">If a NIC interrupt lands on your application's core, HardIRQ + NET_RX_SOFTIRQ can silently steal 10–500+ µs right in the middle of your hot loop.</div>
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
// (For sockets, use sendmmsg()/recvmmsg() or io_uring for the same win.)
void log_fixed(int fd, const struct Record *recs, size_t n) {
    uint8_t buf[65536];
    size_t used = 0;
    for (size_t i = 0; i < n; ++i) {
        if (used + sizeof(recs[i]) > sizeof(buf)) {
            (void)write(fd, buf, used);
            used = 0;
        }
        memcpy(buf + used, &recs[i], sizeof(recs[i]));
        used += sizeof(recs[i]);
    }
    if (used > 0) (void)write(fd, buf, used);
}
```

> **Verify with `strace` & `perf`:**
> `strace -c ./app` shows total syscall count and time spent in `write`.
> `perf stat -e syscalls:sys_enter_write,cycles,instructions ./app` shows `sys_enter_write` drop from **100,000** down to **98** while total wall-clock time plunges by **10×–50×**!

---

## Chapter 8 Pocket Summary

* **Every `syscall` pays a border-crossing tax (~150–400+ ns)** for KPTI `CR3` swaps, Spectre mitigations, and L1/BTB cache pollution.
* **Use vDSO** (`clock_gettime(CLOCK_MONOTONIC)`) for ~15–25 ns Ring 3 timestamps—and verify `current_clocksource` is `tsc`.
* **Batch I/O relentlessly** (user-space buffers, `writev`, `sendmmsg`/`recvmmsg`, `io_uring`) so syscalls never sit inside tight inner loops.
* **Watch `/proc/interrupts` and `/proc/softirqs`**—unpinned HardIRQs and SoftIRQs will silently hijack your hottest CPU cores.
