# Chapter 2 — C: The Loaded Gun With No Safety

## The 3 AM Crime Scene

You add a defensive overflow guard `if (qty + delta < qty) return -1;` (with signed `int`), run your debug tests (`-O0`), watch every test turn green, and deploy `-O2` to production.

At 3 AM, an order overflows straight past your guard and places a **negative quantity**. You open the disassembly in horror. **Your `if (qty + delta < qty)` check isn't even in the binary.** The compiler literally deleted it—legally—because signed integer overflow is **Undefined Behavior (UB)**. (The same thing happens when an inlined helper dereferences a pointer before your `if (p == NULL)` check.)

> **The Street Analogy (The Genie Contract):**
> C is not a safety-checked language. C is a legal contract with a malicious genie called the optimizer.
> You promise: *"I will NEVER dereference NULL, overflow signed `int`, or alias incompatible pointers."*
> In exchange, the genie generates blazing-fast assembly. Break the promise once, and the genie doesn't throw an exception—it assumes that universe doesn't exist and deletes your guardrails.

---

## 2.1 How UB Erases Your Code at `-O2`

<div class="diagram-card">
  <img src="assets/ch02-ub-optimizer.svg" alt="How Undefined Behavior causes the compiler to delete safety checks">
  <div class="diagram-caption">Undefined Behavior is not "garbage value." It is a license for the compiler to rewrite reality.</div>
</div>

### The Top 4 Silent C Footguns

| Footgun | Why It Explodes | The Clean Fix |
|---|---|---|
| **Signed integer overflow** | `int x + 1 < x` is UB → compiler folds check to `false`! | Check bounds before adding, or use `__builtin_add_overflow()` (unsigned wraps modulo $2^N$ instead of UB) |
| **Strict aliasing violation** | Casting `uint8_t*` buffer directly to `struct Msg*` | Use `memcpy(&msg, buf, sizeof(msg))` (GCC/Clang `-O2` on x86-64 folds it into a single `mov`!) |
| **`volatile` for threads** | Tells compiler "don't cache in register"—does **NOT** stop CPU reordering or data races! | Use C11 `<stdatomic.h>` (save `volatile` for MMIO hardware registers) |
| **Uninitialized reads** | Reading an uninitialized local variable is UB (and `{0}` doesn't guarantee zeroed struct padding for `memcmp`) | Initialize locals explicitly; `memset(&m, 0, sizeof(m))` if hashing/comparing raw bytes |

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

Two silent performance killers live right inside basic C data structures:
1. **Hidden struct padding** bloats your objects so fewer fit in a 64-byte L1 cache line.
2. **Hot-path `malloc()`** looks fast in unit tests (~25 ns), then hits a `glibc` arena lock or `mmap()` page fault in production (~50 µs).

<div class="diagram-card">
  <img src="assets/ch02-struct-padding-arena.svg" alt="Struct padding layout and malloc arena cliff vs fixed slab pool">
  <div class="diagram-caption">Order struct fields largest-to-smallest, check with _Static_assert(sizeof(...)), and ban malloc() from the hot path.</div>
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

If two threads touch the same memory and at least one writes without synchronization, that's a **data race**—which is UB. You don't need 40 pages of formalism to get 99% of C11 atomics right. Remember three levels:

1. **`memory_order_relaxed`** — No torn read/write, **zero ordering** of surrounding data (good for stats counters, terrible for publishing structs).
2. **`memory_order_release` + `memory_order_acquire`** — The **baton handoff**. Producer writes payload → `atomic_store_explicit(..., memory_order_release)`. When Consumer's `atomic_load_explicit(..., memory_order_acquire)` *observes that stored value*, all of Producer's prior writes are guaranteed visible.
3. **`memory_order_seq_cst`** — Single total order across all `seq_cst` ops (the safe default; x86 compilers emit locked `XCHG` or `MFENCE` on `seq_cst` stores).

<div class="diagram-card">
  <img src="assets/ch02-c11-memory-order.svg" alt="C11 release-acquire baton handoff and x86 vs ARM64 ordering">
  <div class="diagram-caption">If your lock-free queue "works" with relaxed on x86, ARM64 will expose your crime at 3 AM.</div>
</div>

---

## 2.4 Syscall Error Discipline (`EINTR` & Partial I/O)

POSIX syscalls are allowed to return **early**—either because a signal interrupted them (`errno == EINTR`) or because the kernel only had room to copy half your bytes. Ignoring return values is a classic production corruption bug.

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
// (Note: on non-blocking fds, EAGAIN/EWOULDBLOCK means "try later"; on read(), r == 0 means EOF.)
int send_all_good(int fd, const uint8_t *buf, size_t n, size_t *written_out) {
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

Don't squint at C code hoping to spot UB, leaks, or data races. Let the compiler instrument every memory access in CI:

```bash
# Catch buffer overflows, use-after-free, leaks, and UB at runtime:
cc -O1 -g -Wall -Wextra -Werror -fsanitize=address,undefined app.c -o app_asan

# Catch data races and lock-order inversions (run in a separate build—TSan can't mix with ASan):
cc -O1 -g -Wall -Wextra -Werror -fsanitize=thread app.c -o app_tsan
```

---

## Chapter 2 Pocket Summary

* **UB isn't "weird behavior"**—it lets `-O2` delete your safety checks.
* Use `memcpy` instead of type-punning casts, order struct fields largest-to-smallest, and **ban `malloc()` from the hot path**.
* **`volatile` is not for threads;** use C11 `<stdatomic.h>` (`release`/`acquire` for publishing data).
* Always handle partial transfers & `EINTR` on `read()`/`write()` (remember: `read() == 0` is EOF), and run **ASan + UBSan**, **TSan** (separate build), and **MSan** (for uninit reads) in CI.
