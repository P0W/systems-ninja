# Chapter 11 — Passing Notes Between Processes

## The 3 AM Crime Scene

A low-latency market-data service dies on a Friday night—frozen solid, 0% CPU, zero error logs. You attach `gdb` to the hung PID and print the backtrace:

```text
#0  futex_wait_queue () at kernel/futex.c
#1  __lll_lock_wait_private () from libc.so.6
#2  _int_malloc () from libc.so.6
#3  <signal handler called>       <-- SIGTERM arrived right here!
#4  _int_malloc () from libc.so.6 <-- The thread ALREADY held malloc's arena lock!
```

The developer put a harmless-looking `printf("Shutting down...\n")` inside a `SIGTERM` handler. `printf` called `malloc`, `SIGTERM` had interrupted the thread *mid-`malloc`*, and the thread tried to acquire a non-reentrant mutex **it already owned**. Instant self-deadlock.

Meanwhile, in the same service, two processes on the same box were talking over `127.0.0.1` TCP—burning **20 microseconds** per message through the full TCP/IP stack just to whisper to their next-door neighbor.

> **The Street Analogy:**
> * **Signals** are someone tapping you on the shoulder while you're mid-sentence holding the only bathroom key. Don't try to walk into the bathroom again—just jot down a 1-bit sticky note (`volatile sig_atomic_t`) and finish what you were doing!
> * **Pipes** are a one-way pneumatic tube between desks.
> * **Unix Domain Sockets (`AF_UNIX`)** are a two-way intercom that can even teleport house keys (file descriptors via `SCM_RIGHTS`).
> * **Shared Memory (`shm_open` + `mmap`)** is a giant whiteboard both desks can read and write at RAM speed—zero postal clerks, zero kernel copies, and 100% your fault if you overwrite each other's handwriting.

---

## 11.1 `futex`: The Fast Path That Keeps Mutexes Sane

Why doesn't every `pthread_mutex_lock()` crawl into the Linux kernel? Because Linux locks are built on **`futex`** (*Fast Userspace Mutex*).

A futex is just an aligned 32-bit integer in shared or process memory. When nobody else holds the lock, `pthread_mutex_lock()` runs a single user-space atomic **CAS** (`0 → 1`)—**~10–20 ns, zero syscalls**. Only when the CAS *fails* (actual contention) does the thread mark the word as contended (`2`) and invoke `syscall(SYS_futex, &word, FUTEX_WAIT, 2, ...)` so the kernel can park it at 0% CPU until the owner calls `FUTEX_WAKE`.

<div class="diagram-card">
  <img src="assets/ch11-futex-fast-slow.svg" alt="Linux futex uncontended user-space fast path versus contended kernel sleep path">
  <div class="diagram-caption">Uncontended locks never touch ring 0. Contended locks re-verify the futex word inside the kernel to prevent lost wakeups.</div>
</div>

---

## 11.2 Pipes, `AF_UNIX`, and `shm_open`: Picking Your IPC Weapon

Every local IPC mechanism trades **convenience and kernel mediation** against **copy count and latency**:

* **Pipes (`pipe()` / FIFOs):** Unidirectional kernel ring buffer (default 64 KB). Two copies (`user → kernel → user`) and two syscalls (`write`/`read`). Great for streaming byte pipelines; atomic for writes `<= PIPE_BUF` (4096 bytes on Linux).
* **Unix Domain Sockets (`AF_UNIX`):** Full-duplex, supports message boundaries (`SOCK_DGRAM` / `SOCK_SEQPACKET`), integrates cleanly with `epoll`, and can pass open file descriptors between processes (`SCM_RIGHTS`). ~2–5 µs round-trip.
* **POSIX Shared Memory (`shm_open` + `ftruncate` + `mmap`):** Maps the *same physical RAM pages* into both processes' page tables. Zero copies, zero syscalls on the hot path—just raw cache-coherence traffic (~50–150 ns cross-core).

<div class="diagram-card">
  <img src="assets/ch11-ipc-latency-ladder.svg" alt="IPC latency and copy-tax comparison across shared memory, pipes, Unix sockets, and TCP loopback">
  <div class="diagram-caption">TCP loopback runs your local bytes through checksums, routing, and TCP state machines for no reason. Use AF_UNIX for local RPCs and shm_open + mmap for ultra-low-latency feeds.</div>
</div>

---

## 11.3 Async-Signal-Safety & The Lock-Free SPSC Ring Buffer

POSIX signals interrupt your thread *between any two machine instructions*. Inside a signal handler, you may **only** call **async-signal-safe** functions (listed in `man 7 signal-safety`—things like `write()`, `_exit()`, `sem_post()`, and writing to `volatile sig_atomic_t`). Calling `printf()`, `malloc()`, `free()`, or `pthread_mutex_lock()` inside a handler is a ticking deadlock bomb.

> **Modern Linux cheat code:** Prefer `signalfd()` (or a dedicated thread running `sigwait()`) so signals become ordinary readable events in your `epoll` loop—zero asynchronous interruption!

When you *do* graduate to `shm_open` + `mmap` for inter-process messaging, the cleanest lock-free primitive in all of systems programming is the **Single-Producer, Single-Consumer (SPSC) Ring Buffer**:

1. Power-of-2 capacity (`CAP = 1024`, `MASK = CAP - 1`) replaces slow `%` division with a 1-cycle `& MASK`.
2. Monotonic `uint64_t` `head` and `tail` counters live on **separate 64-byte cache lines** (`_Alignas(64)`) to eliminate false sharing.
3. Producer publishes data with `memory_order_release`; consumer observes it with `memory_order_acquire`. Zero locks, zero CAS loops, zero syscalls.

<div class="diagram-card">
  <img src="assets/ch11-spsc-ring-buffer.svg" alt="Cache-line padded lock-free SPSC shared-memory ring buffer with acquire-release semantics">
  <div class="diagram-caption">Producer owns tail (Cache Line 0); consumer owns head (Cache Line 1). Release/acquire pairs guarantee the payload bytes are visible before the updated index.</div>
</div>

### The Proof: Minimal Lock-Free SPSC Ring Buffer (C11)

```c
#include <stdatomic.h>
#include <stdalign.h>
#include <stdbool.h>
#include <stdint.h>

#define RING_CAP  1024u                 // Must be a power of 2
#define RING_MASK (RING_CAP - 1u)

typedef struct {
    alignas(64) _Atomic uint64_t tail;  // Written only by producer
    alignas(64) _Atomic uint64_t head;  // Written only by consumer
    alignas(64) uint64_t slots[RING_CAP];
} spsc_ring_t;

bool spsc_push(spsc_ring_t *r, uint64_t val) {
    uint64_t t = atomic_load_explicit(&r->tail, memory_order_relaxed);
    uint64_t h = atomic_load_explicit(&r->head, memory_order_acquire);
    if (t - h == RING_CAP) return false;                    // Full
    r->slots[t & RING_MASK] = val;                          // Write payload first
    atomic_store_explicit(&r->tail, t + 1, memory_order_release);
    return true;
}

bool spsc_pop(spsc_ring_t *r, uint64_t *out) {
    uint64_t h = atomic_load_explicit(&r->head, memory_order_relaxed);
    uint64_t t = atomic_load_explicit(&r->tail, memory_order_acquire);
    if (h == t) return false;                               // Empty
    *out = r->slots[h & RING_MASK];                         // Read payload first
    atomic_store_explicit(&r->head, h + 1, memory_order_release);
    return true;
}
```

### Signal Handler Self-Deadlock: Broken vs. Fixed

```c
#include <signal.h>
#include <stdio.h>
#include <unistd.h>

// broken — printf() acquires stdio/malloc locks! If SIGINT hits mid-malloc,
// this thread deadlocks on itself forever.
void bad_handler(int sig) {
    printf("Caught signal %d, exiting!\n", sig);
}

// fixed — only flip a sig_atomic_t flag (or write() a constant byte to a
// self-pipe). Handle shutdown cleanly in the main loop.
static volatile sig_atomic_t g_stop = 0;

void good_handler(int sig) {
    (void)sig;
    g_stop = 1;
}
```

---

## Chapter 11 Pocket Summary

* **`futex` = user-space atomic fast path + kernel sleep slow path.** Never write a naive user-space spinlock; preempted holders turn spinners into space heaters.
* **IPC ladder:** `shm_open` + `mmap` (~100 ns, 0 copies) < `pipe` (~2 µs) < `AF_UNIX` (~3 µs, full-duplex + FD passing) < `127.0.0.1` TCP (~15 µs).
* **Signal handlers are minefields:** only call async-signal-safe functions (`man 7 signal-safety`), flip `volatile sig_atomic_t`, or route signals into `signalfd()`.
* **SPSC ring buffers** need only power-of-2 masking, `alignas(64)` padding on `head`/`tail`, and `acquire`/`release` atomics—no locks required.
