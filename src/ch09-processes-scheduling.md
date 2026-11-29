# Chapter 9 — Cloning, Context Switches & Who Gets the Mic

## The 3 AM Crime Scene

Your in-memory C database holds **64 GB** of hot key-value data and serves 500,000 requests/sec at **80 µs p99**.
* Every hour on the hour, a tiny housekeeping routine runs `system("gzip /var/log/audit.log")` to compress a 2 MB log file.
* At the exact top of every hour, your entire 64 GB server **freezes dead for 180 milliseconds**, followed by **3 seconds of 400 µs latency spikes**.

Why did compressing a 2 MB file paralyze a 64 GB server? Because `system()` calls **`fork()`**—and `fork()` on a multi-GB process is a loaded latency grenade.

> **The Street Analogy:**
> Imagine a concert stage with one microphone (**a CPU core**).
> * **Calling `fork()`** to fetch a glass of water is like photocopying the entire 10,000-page sheet-music library (**page tables**) before sending an intern backstage—and then putting "DO NOT WRITE" tape over every single page so the pianist has to photocopy a page every time they scribble a note (**Copy-on-Write faults**).
> * **Context switching** between 50 musicians every 2 milliseconds means every musician spends 90% of their time tuning their instrument and finding their sheet music (**cold L1/L2 cache & TLB**) instead of playing!

---

## 9.1 `fork()` Copy-on-Write Bombs vs. `posix_spawn()`

Textbooks love to say *"`fork()` is cheap because Linux uses Copy-on-Write (CoW)!"* That's only half true. Linux skips copying the *data* pages during `fork()`, **but it still has to duplicate the entire page table**—and mark every writable page read-only, then flush TLBs!

On a 64 GB process using 4 KB pages, there are **16.7 million PTEs (~128 MB of page tables)**. Copying 128 MB of kernel page tables freezes the parent for **50–250+ ms**. Then, as soon as the parent resumes and mutates memory, every first write to a shared page traps into the kernel for a **CoW page fault** (+2–10 µs per 4 KB page—or much worse if THP copies a full 2 MB page on a 1-byte write!).

<div class="diagram-card">
  <img src="assets/ch09-fork-cow-trap.svg" alt="fork() page-table copy freeze and Copy-on-Write page fault storm vs posix_spawn()">
  <div class="diagram-caption">To launch a subprocess from a large C process, use posix_spawn(). It uses clone(CLONE_VM | CLONE_VFORK) with zero page-table copying!</div>
</div>

---

## 9.2 The Context-Switch Iceberg (Direct vs. Indirect Cost)

Ask a developer what a thread context switch costs and they'll quote **~1–3 microseconds**. That's only the **direct cost**—saving registers, running the kernel's `schedule()`, and swapping kernel stacks.

The **indirect cost** is the underwater part of the iceberg: when Thread B wakes up on a core that Thread A just used, Thread B's hot working set has been **evicted from L1i, L1d, L2, TLB, and the branch predictor (BTB)**. Refilling those caches from L3/RAM costs **10–200+ microseconds** of crippled IPC!

<div class="diagram-card">
  <img src="assets/ch09-context-switch-cost.svg" alt="Direct 1-3 us context switch cost vs 10-200+ us indirect cold cache refill cost">
  <div class="diagram-caption">Oversubscribing cores (e.g., 200 runnable threads on 16 cores) turns your CPU into a full-time cache-refilling machine.</div>
</div>

---

## 9.3 EEVDF (Fair Share) vs. `SCHED_FIFO` & Priority Inversion

By default, Linux schedules threads under `SCHED_OTHER` using **CFS** (or **EEVDF**—*Earliest Eligible Virtual Deadline First*—on Linux 6.6+). EEVDF is awesome for fairness: it slices CPU time among your app, logging daemons, and monitoring agents.

For ultra-low-latency threads, fairness is the enemy—you don't want a cron job preempting your hot loop. Setting **`SCHED_FIFO`** (Real-Time priority 1–99) plus CPU pinning (`sched_setaffinity`) prevents normal timeslice preemptions (though higher-priority RT tasks, hardware IRQs, NMIs, and SMIs can still preempt). Just beware two classic traps:
1. **Priority Inversion:** Low-priority thread **L** holds a mutex; high-priority `SCHED_FIFO` thread **H** blocks on it; medium-priority thread **M** preempts **L** forever! Fix it with **Priority Inheritance (`PTHREAD_PRIO_INHERIT`)**.
2. **RT Throttling:** By default, Linux's `kernel.sched_rt_runtime_us = 950000` forcibly pauses spinning `SCHED_FIFO` threads for **50 ms every second**—even on `isolcpus`! You must explicitly disable it with `sysctl -w kernel.sched_rt_runtime_us=-1` on dedicated isolated cores.

<div class="diagram-card">
  <img src="assets/ch09-scheduler-eevdf-fifo.svg" alt="Linux EEVDF fair-share scheduling vs SCHED_FIFO real-time pinning and priority inversion">
  <div class="diagram-caption">SCHED_FIFO prevents involuntary timeslice preemptions—just never share a plain mutex between RT and non-RT threads without PTHREAD_PRIO_INHERIT!</div>
</div>

---

### The Proof: `posix_spawn()` + Priority-Inheritance Mutex

```c
#define _GNU_SOURCE
#include <pthread.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

// broken — duplicates 128 MB of page tables + triggers CoW fault storm!
int launch_broken(char *const argv[]) {
    pid_t pid = fork();
    if (pid == 0) { execvp(argv[0], argv); _exit(127); }
    int st = 0; return (pid > 0 && waitpid(pid, &st, 0) > 0) ? st : -1;
}

// fixed — posix_spawn() skips page-table copy (~150 us even on 64 GB RSS!)
int launch_fixed(char *const argv[]) {
    pid_t pid = 0;
    if (posix_spawnp(&pid, argv[0], NULL, NULL, argv, environ) != 0) return -1;
    int st = 0; return (waitpid(pid, &st, 0) > 0) ? st : -1;
}

// fixed — prevent priority inversion when an RT thread shares a mutex
int init_pi_mutex(pthread_mutex_t *m) {
    pthread_mutexattr_t attr;
    pthread_mutexattr_init(&attr);
    pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT);
    int rc = pthread_mutex_init(m, &attr);
    pthread_mutexattr_destroy(&attr);
    return rc;
}
```

> **Verify with `perf` & `pidstat`:**
> `perf stat -e context-switches,cpu-migrations,minor-faults ./app`
> `pidstat -w -p $(pidof app) 1` — watch `nvcswch/s` (involuntary preemptions) drop to **0** once you pin your thread with `sched_setaffinity()` on an uncontested core, and watch `minor-faults` vanish when replacing `fork()` with `posix_spawn()`!

---

## Chapter 9 Pocket Summary

* **`fork()` is NOT free on multi-GB processes:** copying page tables stalls the parent for tens/hundreds of milliseconds and triggers a CoW fault storm afterward. Use **`posix_spawn()`**.
* **Context switches cost ~1–3 µs directly, but 10–200+ µs indirectly** from cold L1/L2 caches, TLB, and branch predictors. Pin 1 hot thread per physical core.
* **Linux EEVDF/CFS optimizes for fairness, not p99.99.** Use `SCHED_FIFO` + core pinning for hard real-time threads, guard shared locks with **`PTHREAD_PRIO_INHERIT`**, and watch out for the 50 ms RT-throttling cliff.
