# Chapter 9 — Cloning, Context Switches & Who Gets the Mic

> *"It's just one tiny `fork()` + `exec("gzip")` on a 64 GB process, how long could it possibly take?"*  
> — **The Linux Scheduler, Right Before Photocopying 16.7 Million Page-Table Entries**

## The 3 AM Crime Scene

Your in-memory C database holds **64 GB** of red-hot key-value state and hums along at 500,000 requests/sec with an **80 µs p99**. Life is good. Your dashboards are green. You are foolishly considering sleep.
* Every hour on the hour, a "tiny, harmless" housekeeping routine does a hand-rolled `fork()` + `execvp("gzip", ...)` to squash a 2 MB log file.
* At the exact top of every hour, your entire 64 GB server **flatlines for 180 milliseconds**, followed by **3 seconds of 400 µs latency spikes** while PagerDuty plays the song of its people.

How did compressing a 2 MB log file kneecap a 64 GB server? Because somebody hand-rolled a **`fork()`**—and calling `fork()` inside a multi-GB process is the systems-engineering equivalent of pulling the pin on a latency grenade just to open a bag of chips. (Even glibc's own `system()` quietly switched to `posix_spawn()` in 2.29. *It* learned.)

> **The Street Analogy:**
> Imagine a concert stage with one microphone (**a CPU core**).
> * **Calling `fork()`** to run a 2-second shell command is like stopping the entire symphony so you can photocopy all 10,000 pages of sheet music (**page tables**) before sending an intern to fetch a glass of water—and then slapping "DO NOT TOUCH" tape on every page so the pianist has to sprint to the Xerox machine every time they scribble a single note (**Copy-on-Write faults**).
> * **Context switching** between 50 musicians every 2 milliseconds guarantees that nobody plays a bar of music; everyone just spends 90% of the gig tuning their instrument and hunting for their sheet music (**cold L1/L2 cache & TLB**).

---

## 9.1 `fork()` Copy-on-Write Bombs vs. `posix_spawn()`

Operating systems textbooks love to pat themselves on the back and tell you, *"`fork()` is basically free because Linux uses Copy-on-Write (CoW)!"* That is the kind of polite half-truth written by people who have never been woken up at 3 AM by a 64 GB production process. Yes, Linux skips copying the *data* pages during `fork()`, **but it still has to duplicate your entire page table**—mark every single writable page read-only, and shoot down TLBs across your cores!

On a 64 GB process using 4 KB pages, that's **16.7 million PTEs (~128 MB of page tables)**. Copying 128 MB of kernel page-table metadata locks the parent in carbonite for **50–250+ ms**. And the fun doesn't stop when `fork()` returns: the millisecond your parent resumes and mutates memory, every first write to a shared page traps into the kernel for a **CoW page fault** (+2–10 µs per 4 KB page—plus a bonus huge-page **split** if Transparent Huge Pages got involved; kernels before 5.8 could copy the full 2 MB for your 1-byte write!).

<div class="diagram-card">
  <img src="assets/ch09-fork-cow-trap.svg" alt="fork() page-table copy freeze and Copy-on-Write page fault storm vs posix_spawn()">
  <div class="diagram-caption">Launching a subprocess from a multi-GB C server with fork() is self-sabotage. Use posix_spawn()—it rides clone(CLONE_VM | CLONE_VFORK) with zero page-table copying.</div>
</div>

---

## 9.2 Cracking Open `struct task_struct`: What Is a Thread, Actually?

Ask a systems candidate *"What is the difference between a process and a thread on Linux?"* and they'll recite *"a thread is a lightweight process"* like a sleepy parrot. Ask them *"Okay, what **struct** does the Linux kernel allocate for a thread?"* and suddenly everyone needs to check their shoes.

Plot twist: **Linux does not have a `struct thread`.** Every single schedulable thing—whether spawned by `fork()`, `pthread_create()`, or `posix_spawn()`—is a **`struct task_struct`** (~7–10 KB of kernel slab memory per thread, *plus* a 16 KB kernel stack). The *only* difference between a "process" and a "thread" is which flags `clone()` passed (`CLONE_THREAD`, `CLONE_VM`, `CLONE_FILES`, `CLONE_SIGHAND`) when wiring up the new `task_struct`:

<div class="diagram-card">
  <img src="assets/ch09-task-struct-anatomy.svg" alt="Anatomy of Linux struct task_struct comparing Process A Thread 1 and Thread 2 sharing mm_struct, files_struct, and sighand_struct against isolated Process B, highlighting thread switch vs process switch costs">
  <div class="diagram-caption">A POSIX thread is just a task_struct whose mm, files, and sighand pointers aim at the exact same kernel objects as its siblings—sparing you a CR3 swap, while still keeping per-thread registers, TLS, and FPU/XSAVE state private.</div>
</div>

Crack open `struct task_struct` and the whole "thread switch vs. process switch" mystery collapses into six fields:
* **`pid` vs. `tgid` (The Naming Prank):** Inside the kernel, `pid` is actually your **Thread ID (`gettid()`)**—unique per thread. Passing `CLONE_THREAD` makes every thread in the same process share one `tgid` (**Thread Group ID**, which is what user space calls `getpid()`). Yes, Linux named the kernel's thread ID `pid` just to keep you humble.
* **`mm` (`struct mm_struct *`):** Points to your virtual address space—the root page table `pgd` (loaded into **`CR3`**) plus all your VMAs (code, heap, `mmap` regions). Threads in the same process share one `mm` (`CLONE_VM`) → **zero `CR3` swap**. Switch to a different process (`prev->mm != next->mm`) → **`CR3` reload** (PCID can keep some TLB entries alive, while Spectre mitigation may conditionally issue an `IBPB` branch-predictor barrier depending on `spectre_v2_user` policy).
* **`files` (`struct files_struct *`):** Your open file-descriptor table (`0`, `1`, `2`, sockets, epoll fds). Shared across threads via `CLONE_FILES`—which is why closing a socket on Thread 1 while Thread 2 is still calling `read()` on that fd is an instant race-condition crime scene.
* **`signal` / `sighand` vs. `pending` / `blocked`:** Signal *dispositions* (`sighand_struct`, via `CLONE_SIGHAND`) and `signal_struct.shared_pending` are process-wide, while each task's own `pending` queue and `blocked` mask are **private per thread**—so you can block `SIGTERM` on hot worker threads with `pthread_sigmask()` and funnel signals to one boring housekeeping thread.
* **`thread` (`struct thread_struct` — Strictly PRIVATE):** Stores the saved kernel `sp` (callee-saved registers sit on the kernel stack in `inactive_task_frame`, while user `RSP`/GPRs live in `pt_regs` at the top of the kernel stack), **`fsbase`/`gsbase`** (how C11 `_Thread_local` / `errno` finds each thread's TLS in 1 instruction), and **`struct fpu`** (`XSAVE` buffer: ~2.6 KB with AVX-512, ~11 KB with AMX—restored lazily on return to user space via `TIF_NEED_FPU_LOAD`).
* **`se` (`struct sched_entity`) + `cpus_mask`:** The scheduler's ledger—EEVDF `vruntime`, virtual `deadline`, `nice` weight, and the CPU affinity bitmask (`cpus_mask`, read via `cpus_ptr`) set by `sched_setaffinity()`.

---

## 9.3 The Context-Switch Iceberg (Direct vs. Indirect Cost)

Ask a developer what a thread context switch costs and they'll recite **~1–3 microseconds** straight from an interview prep blog. That's only the **direct cost**—saving registers, running the kernel's `schedule()`, and swapping kernel stacks. It is also the tip of the iceberg that sinks your tail latency.

The **indirect cost** is the giant slab of frozen water waiting underneath: when Thread B wakes up on a core that Thread A just finished stomping all over, much of Thread B's hot working set may have been **evicted from L1i, L1d, L2, TLB, and the branch predictor (BTB)**. Dragging a displaced working set back from L3 and RAM burns **10–200+ microseconds** of crippled IPC—a bill you risk every time the OS plays musical chairs with your threads.

<div class="diagram-card">
  <img src="assets/ch09-context-switch-cost.svg" alt="Direct 1-3 us context switch cost vs 10-200+ us indirect cold cache refill cost">
  <div class="diagram-caption">Spawn 200 runnable threads on 16 cores and congratulations: you didn't build a server, you built a full-time cache-eviction furnace.</div>
</div>

---

## 9.4 EEVDF (Fair Share) vs. `SCHED_FIFO` & Priority Inversion

By default, Linux schedules threads under `SCHED_OTHER` using **CFS** (or **EEVDF**—*Earliest Eligible Virtual Deadline First*—on Linux 6.6+). EEVDF is a masterpiece of democracy: it generously hands out CPU slices to your hot engine, your logging daemons, and your monitoring daemons so everyone gets a participation trophy.

In ultra-low-latency systems, democracy is the enemy. You do *not* want a log rotator or a cron job politely stealing the microphone from your hot loop. Moving to **`SCHED_FIFO`** (Real-Time priority 1–99) plus CPU pinning (`sched_setaffinity`) shuts down normal timeslice preemptions (though higher-priority RT tasks, hardware IRQs, NMIs, and SMIs can still crash the party). Before you declare victory, survive two classic footguns:
1. **Priority Inversion:** Low-priority thread **L** grabs a mutex; high-priority `SCHED_FIFO` thread **H** blocks on it; medium-priority thread **M** preempts **L** and starves **H** into the next century! Fix it with **Priority Inheritance (`PTHREAD_PRIO_INHERIT`)** so **L** temporarily inherits **H**'s priority and gets out of the way.
2. **RT Throttling:** By default, Linux's nanny guardrail `kernel.sched_rt_runtime_us = 950000` caps RT tasks at 950 ms per second. A `SCHED_FIFO` thread that spins through that budget can get yanked off the CPU for **up to 50 ms until the next refill**—even on `isolcpus`! Do that every second and your latency graph turns into a comb. `sysctl -w kernel.sched_rt_runtime_us=-1` disarms it—but **for the whole machine, not just your isolated cores**. One runaway `SCHED_FIFO` loop on a housekeeping core can now lock you out of your own box, so keep RT spinners off those cores. (Newer kernels, 6.12 included, also reserve CPU time for starving normal tasks via the *fair server*—best fix: leave nothing else runnable on the hot core.)

<div class="diagram-card">
  <img src="assets/ch09-scheduler-eevdf-fifo.svg" alt="Linux EEVDF fair-share scheduling vs SCHED_FIFO real-time pinning and priority inversion">
  <div class="diagram-caption">SCHED_FIFO evicts normal timeslice preemptions—just never share a plain mutex between RT and non-RT threads without PTHREAD_PRIO_INHERIT, unless you enjoy debugging deadlocks at 3 AM.</div>
</div>

---

### The Proof: `posix_spawn()` + Priority-Inheritance Mutex

```c
#define _GNU_SOURCE
#include <errno.h>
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
    int st = 0;
    while (waitpid(pid, &st, 0) < 0) if (errno != EINTR) return -1;
    return st;
}

// fixed — prevent priority inversion when an RT thread shares a mutex
int init_pi_mutex(pthread_mutex_t *m) {
    pthread_mutexattr_t attr;
    int rc = pthread_mutexattr_init(&attr);
    if (rc != 0) return rc;
    rc = pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT);
    if (rc == 0) rc = pthread_mutex_init(m, &attr); // no silent downgrade to a plain mutex!
    pthread_mutexattr_destroy(&attr);
    return rc;
}
```

> **Verify with `perf` & `pidstat`:**
> `perf stat -e context-switches,cpu-migrations,minor-faults ./app`
> `pidstat -w -p $(pidof app) 1` — watch `nvcswch/s` (involuntary preemptions) flatline to **0** once you pin your thread with `sched_setaffinity()` on an uncontested core, and watch `minor-faults` disappear into thin air when you evict `fork()` in favor of `posix_spawn()`.

---

## Chapter 9 Pocket Summary

* **`fork()` is a latency grenade on multi-GB processes:** duplicating page tables freezes the parent for tens to hundreds of milliseconds, and the ensuing CoW fault storm finishes the job. Use **`posix_spawn()`**.
* **Context switches cost ~1–3 µs on paper and 10–200+ µs in reality** once you pay the cold L1/L2, TLB, and branch-predictor tax. Pin 1 hot thread per physical core and stop oversubscribing.
* **Linux EEVDF/CFS optimizes for fairness, not your p99.99 SLA.** Use `SCHED_FIFO` + core pinning for hard real-time threads, armor shared locks with **`PTHREAD_PRIO_INHERIT`**, and disarm the 50 ms RT-throttling cliff with `kernel.sched_rt_runtime_us=-1` (host-wide, so mind your housekeeping cores).
