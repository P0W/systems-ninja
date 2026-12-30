# Chapter 11 — Passing Notes Between Processes

> *"I just wanted to log 'Shutting down cleanly!' from my `SIGTERM` handler. Anyway, I've been waiting on my own `malloc` lock since Friday."*  
> — **A Frozen Production Process, Still Holding Its Own Key**

## The 3 AM Crime Scene

A low-latency market-data service turns into a lawn ornament on Friday night—frozen solid, 0% CPU, zero error logs. You attach `gdb` to the comatose PID and pull this masterpiece of a backtrace:

```text
#0  futex_wait_queue () at kernel/futex.c
#1  __lll_lock_wait_private () from libc.so.6
#2  _int_malloc () from libc.so.6
#3  <signal handler called>       <-- SIGTERM arrived right here!
#4  _int_malloc () from libc.so.6 <-- The thread ALREADY held malloc's arena lock!
```

Someone put an adorable, "totally harmless" `printf("Shutting down...\n")` inside a `SIGTERM` handler. `printf` called `malloc`, `SIGTERM` happened to interrupt the thread *mid-`malloc`*, and the thread bravely stood in line waiting for a non-reentrant mutex **it was already holding**. A flawless, single-threaded self-deadlock—zero coworkers required.

Meanwhile, inside the very same service, two processes sitting on the *exact same machine* were chatting over `127.0.0.1` TCP—torching **20 microseconds** per message through the entire TCP/IP stack just to whisper to the desk next door.

> **The Street Analogy:**
> * **Signals** are someone tapping your shoulder mid-sentence while you're clutching the only bathroom key. Do *not* try to unlock the bathroom door again—scribble a 1-bit sticky note (`volatile sig_atomic_t`) and get back to what you were doing before you lock yourself in the hallway forever.
> * **Pipes** are a one-way pneumatic tube between desks: dead simple, strictly one direction.
> * **Unix Domain Sockets (`AF_UNIX`)** are a two-way intercom that can even teleport house keys (open file descriptors via `SCM_RIGHTS`).
> * **Shared Memory (`shm_open` + `mmap`)** is a giant whiteboard both desks read and write at RAM speed—zero postal clerks, zero kernel copies, and 100% your funeral when you smear each other's handwriting without proper memory ordering.

---

## 11.1 `futex`: The Fast Path That Keeps Mutexes Sane

Ever wonder why every `pthread_mutex_lock()` doesn't pay a 1,000-cycle round-trip into the Linux kernel? Because Linux mutexes sit on **`futex`** (*Fast Userspace Mutex*).

A futex is just an aligned 32-bit integer living in shared or process memory. When nobody else wants the lock, `pthread_mutex_lock()` executes a single user-space atomic **CAS** (`0 → 1`)—**~10–20 ns, zero syscalls, kernel never even hears about it**. Only when the CAS *loses* (real contention) does the thread stamp the word as contended (`2`) and call `syscall(SYS_futex, &word, FUTEX_WAIT, 2, ...)` so the kernel can park it at 0% CPU until the owner rings the bell with `FUTEX_WAKE`.

<div class="diagram-card">
  <img src="assets/ch11-futex-fast-slow.svg" alt="Linux futex uncontended user-space fast path versus contended kernel sleep path">
  <div class="diagram-caption">Uncontended locks never bother ring 0. Contended locks re-verify the futex word inside the kernel so you don't sleep forever on a lost wakeup.</div>
</div>

---

## 11.2 Pipes, `AF_UNIX`, and `shm_open`: Picking Your IPC Weapon

Every local IPC mechanism forces the same ugly trade: **convenience and kernel babysitting** versus **copy count and latency**:

* **Pipes (`pipe()` / FIFOs):** Unidirectional kernel ring buffer (default 64 KB). Two copies (`user → kernel → user`) and two syscalls (`write`/`read`). Great for streaming byte pipelines; atomic for writes `<= PIPE_BUF` (4096 bytes on Linux).
* **Unix Domain Sockets (`AF_UNIX`):** Full-duplex, preserves message boundaries (`SOCK_DGRAM` / `SOCK_SEQPACKET`), plays nicely with `epoll`, and can smuggle open file descriptors across processes (`SCM_RIGHTS`). ~2–5 µs round-trip.
* **POSIX Shared Memory (`shm_open` + `ftruncate` + `mmap`):** Maps the *exact same physical RAM pages* into both processes' page tables. Zero copies, zero syscalls on the hot path—just raw cache-coherence traffic (~50–150 ns cross-core).

<div class="diagram-card">
  <img src="assets/ch11-ipc-latency-ladder.svg" alt="IPC latency and copy-tax comparison across shared memory, pipes, Unix sockets, and TCP loopback">
  <div class="diagram-caption">TCP loopback drags local bytes through checksums, routing tables, and TCP state machines like mailing a letter to your own kitchen. Use AF_UNIX for local RPCs and shm_open + mmap for hot feeds.</div>
</div>

---

## 11.3 Async-Signal-Safety & The Lock-Free SPSC Ring Buffer

POSIX signals don't wait for a polite pause—they ambush your thread *between any two machine instructions*. Inside a signal handler, you are legally allowed to call **only** **async-signal-safe** functions (listed in `man 7 signal-safety`—minimalists like `write()`, `_exit()`, `sem_post()`, and assigning to `volatile sig_atomic_t`). Dropping `printf()`, `malloc()`, `free()`, or `pthread_mutex_lock()` inside a handler is just scheduling a future postmortem.

> **Modern Linux cheat code:** **First block the signals with `pthread_sigmask()` in `main()` before spawning any threads** (skip this and SIGTERM still shoots you the old-fashioned way). Then add a `signalfd()` to your `epoll` loop so signals show up as boring, synchronous file-descriptor events—zero asynchronous ambushes! (Or park a thread in `sigwait()` and have it ring an `eventfd`; `sigwait()` doesn't moonlight as a file descriptor.)

When you *do* graduate to `shm_open` + `mmap` for inter-process messaging, the cleanest lock-free primitive in all of systems engineering is the **Single-Producer, Single-Consumer (SPSC) Ring Buffer**:

1. Power-of-2 capacity (`CAP = 1024`, `MASK = CAP - 1`) replaces sluggish `%` division with a 1-cycle `& MASK`.
2. Monotonic `uint64_t` `head` and `tail` counters sit on **separate 64-byte cache lines** (`_Alignas(64)`) so your producer and consumer cores don't turn MESI cache coherence into a ping-pong tournament (false sharing).
3. Producer publishes data with `memory_order_release`; consumer observes it with `memory_order_acquire`. Zero locks, zero CAS retry loops, zero syscalls.

<div class="diagram-card">
  <img src="assets/ch11-spsc-ring-buffer.svg" alt="Cache-line padded lock-free SPSC shared-memory ring buffer with acquire-release semantics">
  <div class="diagram-caption">Producer owns tail (Cache Line 0); consumer owns head (Cache Line 1). Release/acquire pairs guarantee the payload lands before the updated index ever becomes visible.</div>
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

// Two processes? Map it MAP_SHARED, let ONE creator atomic_init() both counters before
// the peer shows up, and insist on real lock-free atomics: two private locks aren't teamwork.
_Static_assert(ATOMIC_LONG_LOCK_FREE == 2 && ATOMIC_LLONG_LOCK_FREE == 2, "need lock-free u64");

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

* **`futex` = user-space atomic fast path + kernel sleep slow path.** Never roll a naive user-space spinlock; the second the OS preempts the holder, every spinner turns into an expensive space heater.
* **IPC latency ladder:** `shm_open` + `mmap` (~100 ns, 0 copies) < `pipe` (~2 µs) < `AF_UNIX` (~3 µs, full-duplex + FD passing) < `127.0.0.1` TCP (~15 µs of pointless networking cosplay).
* **Signal handlers are live minefields:** stick strictly to async-signal-safe calls (`man 7 signal-safety`), flip `volatile sig_atomic_t`, or funnel signals into `signalfd()`.
* **SPSC ring buffers** need only power-of-2 masking, `alignas(64)` cache-line isolation on `head`/`tail`, and `acquire`/`release` atomics (genuinely lock-free ones, in `MAP_SHARED` memory, if two processes share it)—no locks, no CAS loops, no drama.
