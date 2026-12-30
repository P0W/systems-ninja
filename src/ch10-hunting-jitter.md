# Chapter 10 — Why Your "Idle" Server Is Sabotaging You

> *"Nobody sent a packet for 400 microseconds, so I turned off the core, flushed L2, and went into a coma. You're welcome for the 3 cents of electricity."*  
> — **Your CPU's Power-Management Governor**

## The 3 AM Crime Scene

Your C trading engine runs on a brand-new, six-figure bare-metal Linux box.
* During a raging market burst (50,000 messages/sec), p99.9 latency is a scalpel-sharp **6 microseconds**.
* During a sleepy afternoon lull (5 messages/sec), p99.9 latency **detonates to 140 microseconds**—over **20× worse** specifically when the machine has *nothing to do*.
* And every 17 minutes, with the punctual malice of a Swiss tax collector, every single core freezes in unison for **1.8 milliseconds**, while `perf` and `ftrace` shrug and swear nothing ran on the CPU.

Your C code didn't develop afternoon narcolepsy. Your "helpful" server tried to save 40 cents on the electric bill by putting CPU cores into a coma (**C-states**), throttling its own clock speed (**P-states**), and letting motherboard firmware (**SMIs**) hijack the silicon behind Linux's back.

> **The Street Analogy:**
> Imagine a firefighter who saves energy during quiet afternoons by changing into silk pajamas, popping a sleeping pill (**C6 deep sleep**), cutting the station breakers (**downclocking P-states**), and draining the fire truck's fuel tank (**flushing L1/L2 caches**).
>
> When the 3 AM alarm shrieks, it takes 150 microseconds just to find his pants and remember where he lives. Meanwhile, the building landlord (**BIOS SMI**) kills the power for 2 milliseconds whenever he feels like inspecting the fuse box—and doesn't even leave a sticky note for the fire chief (**Linux**).

---

## 10.1 C-States, P-States & Turbo Frequency Cliffs

Modern CPUs are obsessed with watts like a CFO auditing coffee pods. Leave a core idle for a fraction of a millisecond and Linux's `cpuidle` governor happily drops it down the **C-state** rabbit hole—eventually power-gating the core (**C6**) and torching its L1/L2 caches! Dragging that core back from the dead takes **60–150+ µs**.

Meanwhile, **P-states** (DVFS) under `powersave` / `schedutil` slash your proud 3.8 GHz Xeon down to a pathetic 800 MHz—basically turning your Ferrari into a golf cart between packets. And even when you think you're floored at max speed, **Turbo / AVX-512 frequency cliffs** can abruptly yank your clocks downward the moment heavy vector instructions or thermal limits trip.

<div class="diagram-card">
  <img src="assets/ch10-cstate-wakeup.svg" alt="CPU C-state wakeup latency ladder from C0 to C6 deep sleep">
  <div class="diagram-caption">C0 is instant; C6 power-gates the core and nukes L1/L2. Never let a latency-critical core take a power nap on company time.</div>
</div>

---

## 10.2 SMT Contention & The Core Isolation Floorplan

Even if you caffeinate a core at max frequency, three uninvited roommates will still trash your tail latency:
1. **SMT / Hyper-Threading siblings:** Two logical CPUs sharing *one* physical core's L1i, L1d, L2, and execution ports is not "free parallelism"—it's two race cars sharing one steering wheel. Kill SMT (`nosmt`) or leave the sibling thread barren.
2. **OS Timer Ticks & RCU:** Left unchecked, Linux fires a 250–1000 Hz scheduler tick on every core just to poke your hot loop in the ribs.
3. **Hardware IRQs & `irqbalance`:** By default, `irqbalance` plays Santa Claus and sprays NIC and NVMe interrupts across *every* core—including the one running your order router.

The cure is ruthless zoning: herd all OS noise onto **Housekeeping Cores (0–1)** and build a moat around **Isolated Cores (2–7)** using `isolcpus`, `nohz_full`, and `rcu_nocbs`.

<div class="diagram-card">
  <img src="assets/ch10-core-isolation-map.svg" alt="8-core socket floorplan separating housekeeping cores 0-1 from isolated tickless cores 2-7">
  <div class="diagram-caption">Banish OS daemons, RCU callbacks, and hardware IRQs to Cores 0–1 so your pinned C threads rule Cores 2–7 in glorious, tickless solitude.</div>
</div>

---

## 10.3 BIOS SMIs (Ring -2) & Proving Clean Cores with `oslat` / `cyclictest`

So you disabled C-states, nailed P-states to the floor, nuked SMT, and isolated your cores—and you *still* get mysterious 100 µs–5 ms freezes? Congratulations, you've unlocked the secret final boss: **BIOS System Management Interrupts (SMIs)**.

SMIs run in **Ring -2 (SMM)** inside motherboard firmware, well below your OS kernel's pay grade. Linux **cannot mask them, cannot preempt them, and cannot even log them** in normal tracers—your OS wakes up two milliseconds later with zero memory of the abduction. You bust SMIs by interrogating hardware MSR counters with **`turbostat`** (stare hard at the `SMI` column) or running **`hwlatdetect`**. Once you've exorcised the firmware, prove your isolated cores are actually clean end-to-end with **`oslat`** (busy-spin jitter detector) and **`cyclictest`** (timer wakeup latency).

<div class="diagram-card">
  <img src="assets/ch10-jitter-checklist.svg" alt="Jitter hunter field guide mapping spike sizes to SMT, IRQs, C-states, BIOS SMIs, and diagnostic tools">
  <div class="diagram-caption">Stop guessing what caused the spike. Match the latency crime scene to the culprit—then make oslat, cyclictest, hwlatdetect, and turbostat sign the receipt.</div>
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

// fixed — keep this fd open for the lifetime of your process to request zero exit latency!
// (a request, not a padlock: verify residency with turbostat or `cpupower monitor`)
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
> * `sudo oslat --cpu-list 2-7 --rtprio 1 --duration 30s` (target: max stall **< 3–5 µs**—anything higher means something is still squatting on your cores)
> * `sudo cyclictest --default-system -m -Sp99 -i200 -D 30s` (exposes C-state and scheduler wake-up latency; without `--default-system`, cyclictest politely bans deep sleep first, then congratulates you on having none)
> * `sudo turbostat --quiet --show Core,CPU,Avg_MHz,Busy%,Bzy_MHz,C1%,C6%,SMI -i 1` (don't leave the room until `C6% == 0.00` and `SMI == 0`)

---

## Chapter 10 Pocket Summary

* **An "idle" server is a slow server:** C6 deep sleep slaps you with **80–200 µs** of wakeup latency and wipes L1/L2 clean. Ban deep sleep via `/dev/cpu_dma_latency = 0` (system-wide) or boot flags `intel_idle.max_cstate=0 processor.max_cstate=1` (note: `intel_idle.max_cstate=0` alone just hands the keys to `acpi_idle`!), or `idle=poll` for true C0, and lock the governor to `performance`.
* **Quarantine your hot cores:** Disable SMT (`nosmt`), boot with `isolcpus`, `nohz_full`, and `rcu_nocbs`, shoot `irqbalance`, and evict every movable IRQ your hot thread doesn't personally need to housekeeping cores.
* **Hunt Ring -2 ghosts:** Linux tracers can't see BIOS SMIs; expose them with `hwlatdetect` and `turbostat` (`SMI` column), then prove <5 µs max jitter with `oslat` and `cyclictest`.
