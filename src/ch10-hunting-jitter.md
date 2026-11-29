# Chapter 10 — Why Your "Idle" Server Is Sabotaging You

## The 3 AM Crime Scene

Your C trading engine runs on a shiny bare-metal Linux server.
* During a busy market burst (50,000 messages/sec), p99.9 latency is a razor-sharp **6 microseconds**.
* During a quiet afternoon lull (5 messages/sec), p99.9 latency **explodes to 140 microseconds**—over **20× worse** when the server has *nothing to do*!
* And once every 17 minutes, like clockwork, every single core freezes simultaneously for **1.8 milliseconds**, even though `perf` and `ftrace` swear nothing ran on the CPU.

Your C code didn't get slower in the afternoon. Your "helpful" server put its CPU cores to sleep (**C-states**), downclocked its frequency (**P-states**), and let BIOS firmware (**SMIs**) hijack the hardware behind Linux's back.

> **The Street Analogy:**
> Imagine a firefighter who saves energy during quiet afternoons by climbing into pajamas, taking a sleeping pill (**C6 deep sleep**), turning off the station lights (**downclocking P-states**), and locking the fire truck in the garage (**flushing L1/L2 caches**).
>
> When the 3 AM alarm rings, it takes 150 microseconds just to put on pants and find the keys! Meanwhile, the building landlord (**BIOS SMI**) occasionally cuts the power for 2 milliseconds to inspect the wiring—and doesn't even leave a note for the fire chief (**Linux**).

---

## 10.1 C-States, P-States & Turbo Frequency Cliffs

Modern CPUs obsess over watts. If a core is idle for even a fraction of a millisecond, Linux's `cpuidle` governor drops it through progressively deeper **C-states**—eventually power-gating the core (**C6**) and flushing its L1/L2 caches! Waking back up takes **60–150+ µs**.

Simultaneously, **P-states** (DVFS) slash the clock speed from 3.8 GHz down to 800 MHz (`powersave` / `schedutil`), and even at full tilt, **Turbo / AVX-512 frequency cliffs** can abruptly downclock cores when heavy vector instructions or thermal limits hit.

<div class="diagram-card">
  <img src="assets/ch10-cstate-wakeup.svg" alt="CPU C-state wakeup latency ladder from C0 to C6 deep sleep">
  <div class="diagram-caption">C0 is instant; C6 power-gates the core and flushes L1/L2. Never let a latency-critical core nap!</div>
</div>

---

## 10.2 SMT Contention & The Core Isolation Floorplan

Even if a core stays awake at max frequency, three silent roommates will still ruin your tail latency:
1. **SMT / Hyper-Threading siblings:** Two logical CPUs share *one* physical core's L1i, L1d, L2, and execution ports. Turn SMT off (`nosmt`) or leave sibling threads empty.
2. **OS Timer Ticks & RCU:** Linux normally fires a 250–1000 Hz scheduler tick on every core.
3. **Hardware IRQs & `irqbalance`:** By default, `irqbalance` sprays NIC and NVMe interrupts across *all* cores.

The cure is a clean floorplan: herd all OS noise onto **Housekeeping Cores (0–1)** and quarantine **Isolated Cores (2–7)** using `isolcpus`, `nohz_full`, and `rcu_nocbs`.

<div class="diagram-card">
  <img src="assets/ch10-core-isolation-map.svg" alt="8-core socket floorplan separating housekeeping cores 0-1 from isolated tickless cores 2-7">
  <div class="diagram-caption">Quarantine OS daemons, RCU callbacks, and hardware IRQs on Cores 0–1 so your pinned C threads own Cores 2–7 undisturbed.</div>
</div>

---

## 10.3 BIOS SMIs (Ring -2) & Proving Clean Cores with `oslat` / `cyclictest`

If you've disabled C-states, locked P-states, disabled SMT, and isolated your cores—and you *still* see mysterious 100 µs–5 ms freezes—meet the final boss: **BIOS System Management Interrupts (SMIs)**.

SMIs execute in **Ring -2 (SMM)** inside motherboard firmware. Linux **cannot mask them, cannot preempt them, and cannot even log them** in normal tracers! You catch SMIs by checking hardware MSR counters with **`turbostat`** (watch the `SMI` column) or running **`hwlatdetect`**. To verify your entire isolated-core setup end-to-end, run **`oslat`** (busy-spin jitter detector) and **`cyclictest`** (timer wakeup latency).

<div class="diagram-card">
  <img src="assets/ch10-jitter-checklist.svg" alt="Jitter hunter field guide mapping spike sizes to SMT, IRQs, C-states, BIOS SMIs, and diagnostic tools">
  <div class="diagram-caption">Match the latency spike fingerprint to the hardware culprit—then prove the fix with oslat, cyclictest, hwlatdetect, and turbostat.</div>
</div>

---

### The Proof: Disabling C-States via `/dev/cpu_dma_latency` + Mini-`oslat`

```c
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <time.h>
#include <unistd.h>

static uint64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

// fixed — keep this fd open for the lifetime of your process to lock C0!
// (broken: omitting this lets Linux drop idle cores into C6: +100 us spikes!)
int disable_cstates_pm_qos(void) {
    int fd = open("/dev/cpu_dma_latency", O_RDWR);
    int32_t zero = 0;
    if (fd >= 0 && write(fd, &zero, sizeof(zero)) != sizeof(zero)) {
        close(fd); return -1;
    }
    return fd; // DO NOT close(fd) until shutdown!
}

// Mini-oslat: spin for 5 seconds and print the worst OS/IRQ/SMI stall in ns
uint64_t measure_max_jitter_ns(void) {
    uint64_t prev = now_ns(), end = prev + 5000000000ULL, worst = 0;
    while (prev < end) {
        uint64_t cur = now_ns(), gap = cur - prev;
        if (gap > worst) worst = gap;
        prev = cur;
    }
    return worst;
}
```

> **Verify with `oslat`, `cyclictest`, & `turbostat`:**
> * `sudo oslat --cpu-list 2-7 --rtprio 1 --duration 30s` (target: max stall **< 3–5 µs**)
> * `sudo cyclictest -m -Sp99 -i200 -D 30s` (catches C-state + scheduler wake-up latency)
> * `sudo turbostat --quiet --show Core,CPU,Avg_MHz,Busy%,Bzy_MHz,C1%,C6%,SMI -i 1` (verify `C6% == 0.00` and `SMI == 0`!)

---

## Chapter 10 Pocket Summary

* **An "idle" server is a slow server:** C6 deep sleep adds **80–200 µs** of wakeup latency and flushes L1/L2 caches. Prevent deep sleep via `/dev/cpu_dma_latency = 0` (system-wide) or boot flags `intel_idle.max_cstate=0 processor.max_cstate=1` (note: `intel_idle.max_cstate=0` alone falls back to `acpi_idle`!), or `idle=poll` for true C0, and set governor to `performance`.
* **Isolate your hot cores:** Disable SMT (`nosmt`), boot with `isolcpus`, `nohz_full`, and `rcu_nocbs`, stop `irqbalance`, and pin all NIC/NVMe IRQs to housekeeping cores.
* **Hunt Ring -2 ghosts:** Use `hwlatdetect` and `turbostat` (`SMI` column) to expose BIOS SMIs, and prove <5 µs max jitter with `oslat` and `cyclictest`.
