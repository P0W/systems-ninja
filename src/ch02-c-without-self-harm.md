# Chapter 2 — C: The Loaded Gun With No Safety

> *"You promised signed overflow would never happen. I merely respected your wishes and deleted the check."*  
> — **GCC `-O2`, Declining Further Comment**

## The 3 AM Crime Scene

You are a responsible, defensive engineer. You add an overflow guard `if (qty + delta < qty) return -1;` (with signed `int`), run your debug suite (`-O0`), watch every test turn a reassuring shade of green, and ship `-O2` to production.

At 3 AM, an order overflows straight past your guard and fires a **negative quantity** into the exchange. You open the disassembly with trembling hands. **Your overflow check isn't in the binary. An impostor is.** The compiler didn't miscompile `if (qty + delta < qty)`—it *legally rewrote it* as `if (delta < 0)`, because signed integer overflow is **Undefined Behavior (UB)** and therefore "can't happen." Your positive overflow strolls straight past. (Write `x + 1 < x` and the whole check vanishes. The same disappearing act happens when an inlined helper dereferences a pointer right before your pious `if (p == NULL)` check.)

> **The Street Analogy (The Malicious Genie Contract):**
> C is not a safety-checked language. C is a blood oath with a sociopathic lawyer called the optimizer.
> You sign on the dotted line: *"I swear I will NEVER dereference NULL, overflow signed `int`, or alias incompatible pointers."*
> In exchange, the optimizer hands you ferocious assembly. Break the contract once, and it doesn't throw a polite exception—it assumes that entire branch of reality is mathematically impossible and bulldozes your safety checks to prove a point.

---

## 2.1 How UB Erases Your Code at `-O2`

<div class="diagram-card">
  <img src="assets/ch02-ub-optimizer.svg" alt="How Undefined Behavior causes the compiler to delete safety checks">
  <div class="diagram-caption">Undefined Behavior doesn't mean "you might get a weird number." It means the compiler gets to delete your guardrails and bill you for the privilege.</div>
</div>

### The Top 4 Silent C Footguns

| Footgun | Why It Explodes | The Clean Fix |
|---|---|---|
| **Signed integer overflow** | `int x + 1 < x` is UB → compiler folds check to `false`! | Check bounds before adding, or use `__builtin_add_overflow()` (unsigned wraps modulo 2<sup>N</sup> instead of UB) |
| **Strict aliasing violation** | Casting `uint8_t*` buffer directly to `struct Msg*` | Use `memcpy(&msg, buf, sizeof(msg))` (GCC/Clang `-O2` on x86-64 folds it into a single `mov`!) |
| **`volatile` for threads** | Tells compiler "don't cache in register"—does **NOT** stop CPU reordering or data races! | Use C11 `<stdatomic.h>` (save `volatile` for MMIO hardware registers) |
| **Uninitialized reads** | Reading an uninitialized local variable is UB (and `{0}` doesn't guarantee zeroed struct padding for `memcmp`) | Initialize locals explicitly; for hashing/comparing, go field by field (even `memset` padding can go stale after later writes) |

```c
#include <stdint.h>
#include <string.h>

// broken — strict aliasing UB + unaligned access trap on strict-alignment CPUs
uint64_t read_price_bad(const uint8_t *wire_buf) {
    return *(const uint64_t *)wire_buf;   // UB!
}

// fixed — 100% legal C11; GCC/Clang -O2 on x86-64 compiles this to one `mov rax, [rdi]`
uint64_t read_price_good(const uint8_t *wire_buf) {
    uint64_t price;
    memcpy(&price, wire_buf, sizeof(price));
    return price;
}
```

---

## 2.2 Struct Padding & `malloc()` Arena Cliffs

Two silent latency killers hide in plain sight inside everyday C code:
1. **Hidden struct padding** makes you pay prime L1 cache rent for empty air, so fewer structs fit inside a 64-byte cache line.
2. **Hot-path `malloc()`** lulls you into a false sense of security in unit tests (~25 ns), then drops a `glibc` arena lock or `mmap()` page-fault anvil (~50 µs) on your head the moment real traffic hits.

<div class="diagram-card">
  <img src="assets/ch02-struct-padding-arena.svg" alt="Struct padding layout and malloc arena cliff vs fixed slab pool">
  <div class="diagram-caption">Sort struct fields largest-to-smallest, police them with _Static_assert(sizeof(...)), and deport malloc() from the hot path.</div>
</div>

```c
#include <stddef.h>
#include <stdint.h>

struct Order {
    uint64_t price;   // 8B (offset 0)
    uint32_t qty;     // 4B (offset 8)
    uint8_t  side;    // 1B (offset 12) + 3B tail padding
};
_Static_assert(sizeof(struct Order) == 16, "Unexpected padding bloat!");

// Align the pool base to 64B so 4 Orders pack cleanly into each cache line:
_Alignas(64) static struct Order g_order_pool[4096];
```

---

## 2.3 C11 Atomics & Memory Order (Without the PhD Thesis)

If two threads touch the same memory without synchronization, at least one writes, and at least one access isn't atomic, that's a **data race**—which is UB, not "eventual consistency." You don't need a 40-page memory-model monograph to get 99% of C11 atomics right. Just memorize three tiers:

1. **`memory_order_relaxed`** — No torn read/write, **zero ordering** of surrounding data (fine for telemetry counters, catastrophic for publishing structs).
2. **`memory_order_release` + `memory_order_acquire`** — The **baton handoff**. Producer writes payload → `atomic_store_explicit(..., memory_order_release)`. When Consumer's `atomic_load_explicit(..., memory_order_acquire)` *observes that stored value*, all of Producer's prior writes are guaranteed visible.
3. **`memory_order_seq_cst`** — Single total order across all `seq_cst` ops (the safe default; x86 compilers emit locked `XCHG` or `MFENCE` on `seq_cst` stores).

<div class="diagram-card">
  <img src="assets/ch02-c11-memory-order.svg" alt="C11 release-acquire baton handoff and x86 vs ARM64 ordering">
  <div class="diagram-caption">If your lock-free queue "works fine" with relaxed on x86, migrating to ARM64 will expose your felony at 3 AM.</div>
</div>

---

## 2.4 Syscall Error Discipline (`EINTR` & Partial I/O)

POSIX syscalls are legally allowed to do **half the job and walk away**—either because a signal interrupted them (`errno == EINTR`) or because the kernel buffer only had room for part of your payload. Assuming `write()` wrote everything you handed it is how you silently corrupt wire protocols and blame the exchange.

```c
#include <errno.h>
#include <limits.h>
#include <stddef.h>
#include <stdint.h>
#include <unistd.h>

// broken — silently drops half your message on partial write or signal!
void send_all_bad(int fd, const void *buf, size_t n) {
    write(fd, buf, n);
}

// fixed (for blocking fds) — loop until all bytes are written, retrying EINTR,
// guarding r == 0 / SSIZE_MAX, and reporting partial progress via *written_out.
// (Sockets: ignore SIGPIPE or use send(..., MSG_NOSIGNAL), or a dead peer kills *you* before EPIPE shows up.)
// (Note: on non-blocking fds, EAGAIN/EWOULDBLOCK means "try later"; on read(), r == 0 means EOF.)
int send_all_good(int fd, const uint8_t *buf, size_t n, size_t *written_out) {
    if (written_out) *written_out = 0;
    if (n > (size_t)SSIZE_MAX) { errno = EINVAL; return -1; }
    size_t sent = 0;
    while (sent < n) {
        ssize_t r = write(fd, buf + sent, n - sent);
        if (r < 0) {
            if (errno == EINTR) continue;   // signal interrupted us; retry
            if (written_out) *written_out = sent;
            return -1;                      // real error (EPIPE, ECONNRESET, ...)
        }
        if (r == 0) {
            if (written_out) *written_out = sent;
            errno = EIO;
            return -1;
        }
        sent += (size_t)r;
    }
    if (written_out) *written_out = sent;
    return 0;
}
```

---

## 2.5 Your Free Bug-Hunting Army (Sanitizers)

Stop squinting at C code like a Victorian detective hoping to spot UB, leaks, or data races by eye. Make the compiler wiretap every single memory access in CI:

```bash
# Catch buffer overflows, use-after-free, leaks, and UB at runtime:
cc -O1 -g -Wall -Wextra -Werror -fsanitize=address,undefined app.c -o app_asan

# Catch data races and lock-order inversions (run in a separate build—TSan can't mix with ASan):
cc -O1 -g -Wall -Wextra -Werror -fsanitize=thread app.c -o app_tsan
```

---

## Chapter 2 Pocket Summary

* **UB isn't "weird behavior"**—it's a legal warrant for `-O2` to delete your safety checks and smile while doing it.
* Use `memcpy` instead of type-punning casts, sort struct fields largest-to-smallest, and **ban `malloc()` from the hot path**.
* **`volatile` is not for threads;** use C11 `<stdatomic.h>` (`release`/`acquire` for publishing data, unless you enjoy debugging ARM64 ghosts).
* Always handle partial transfers & `EINTR` on `read()`/`write()` (remember: `read() == 0` is EOF), and run **ASan + UBSan**, **TSan** (separate build), and **MSan** (for uninit reads) in CI.
