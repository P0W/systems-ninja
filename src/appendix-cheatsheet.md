# Appendix — The Laminated On-Call & Interview Cheat Sheet

> *"Let's just eyeball the L3 miss latency in the design doc—how wrong could we be, a factor of ten?"*  
> — **An Engineer About to Discover Why Light Moves at 200 km/ms**

Print this. Laminate it. Tape it next to your monitor. When PagerDuty detonates at 3 AM — or an interviewer leans in and asks *"so how long does a cache miss actually take?"* — guessing is how people end up maintaining legacy billing scripts.

---

## A.1 Latency Numbers Every Systems Engineer Should Know (2026 Edition)

Measured on modern x86-64 / ARM64 server silicon (~3.5–4.5 GHz, PCIe Gen4/5, Linux 6.x). Treat these as order-of-magnitude mental rulers, not sacred stone tablets.

| Operation | Typical Latency | Human-Scale Analogy (`1 ns = 1 sec`) |
|---|---|---|
| CPU Register / ALU op | **~0.25–0.3 ns** | Blink of an eye (0.3 sec) |
| L1 Cache hit (32–48 KB/core) | **~1 ns** (4–5 cyc) | Reaching into your pocket (1 sec) |
| Branch misprediction penalty | **~4–5 ns** (15–20 cyc) | Confidently walking into the wrong conference room (5 sec) |
| L2 Cache hit (512 KB–2 MB/core) | **~4 ns** (~14 cyc) | Opening your desk drawer (4 sec) |
| Uncontended atomic / `lock xadd` | **~5–8 ns** | Clicking a pen (7 sec) |
| L3 Cache hit (32–96 MB shared) | **~15–20 ns** (~50 cyc) | Walking to the office fridge (18 sec) |
| Cross-core cache line bounce (**HITM**) | **~40–70 ns** | Yelling across an open-plan office (1 min) |
| Local Main RAM (DDR5) | **~80–100 ns** | Walking down the block (1.5 min) |
| Remote NUMA RAM (cross-socket) | **~140–220 ns** | Driving to the next neighborhood for salt (3 min) |
| `vDSO` `clock_gettime()` (no syscall!) | **~15–25 ns** | Glancing at your wristwatch (20 sec) |
| Linux syscall (`getpid` / empty, KPTI off/on) | **~150–400 ns** | Waiting outside the boss's door (5 min) |
| Uncontended `pthread_mutex` (futex fast path) | **~15–25 ns** | Turning an unlocked doorknob (20 sec) |
| Contended `futex` sleep + wake | **~2–10 µs** | Standing in line at the airport coffee kiosk (1–3 hrs) |
| Thread context switch (direct / with cold caches) | **~1–3 µs / 10–200+ µs** | Hot-desking and unpacking your backpack again (1 hr) |
| **Kernel-Bypass NIC RTT (DPDK / `ef_vi`)** | **~1–3 µs** | Sprinting across the building (40 min) |
| **Standard Linux Kernel TCP/UDP stack** | **~8–25 µs** | Commuting across town in rush hour (4–7 hrs) |
| NVMe Gen4/5 4 KB random read (`io_uring`) | **~15–60 µs** | Short domestic flight with boarding delays (12 hrs) |
| CPU C6 deep-sleep wakeup | **~80–200 µs** | Waking up from a 3-hour nap wondering what year it is (2 days) |
| Same-rack 10/25/100 GbE switch hop | **~0.3–1 µs** | Crossing the hallway (~15 min) |
| Same-city metro fiber RTT (20 km) | **~200 µs** | Weekend road trip (2.3 days) |
| Cross-continent fiber RTT (NYC ↔ London) | **~68–75 ms** | **2.2 years** |

> **Speed-of-Light Reality Check:** Light in optical fiber crawls at **~200 km/ms** (~5 µs per km, round-trip ~10 µs per km). No amount of C11 heroics, inline assembly, or executive urgency can out-negotiate Einstein.

---

## A.2 The One-Line `perf` & Linux Forensics Command Matrix

Bookmark this table. Every row maps a 3 AM symptom straight to the single command that settles the argument in `#incidents` in under ten seconds.

| Symptom / Question | Exact Linux / `perf` One-Liner | What to Look For |
|---|---|---|
| **Overall CPU efficiency (IPC, cache, branches)** | `perf stat -d -d -p <PID> -- sleep 5` | `IPC < 1.0`, `LLC-load-misses > 5%`, `branch-misses > 2%` |
| **Where is CPU time actually spent?** | `perf record -F 999 -g -p <PID> -- sleep 10 && perf report --stdio` | Top self-time functions & hot call stacks |
| **False sharing / cache-line ping-pong** | `sudo perf c2c record -a -- sleep 10 && sudo perf c2c report --stdio` | High `Tot Hitm` % on a single 64B cache-line offset |
| **Which syscalls are stalling my thread?** | `sudo perf trace -p <PID> --duration 0.5` | Any syscall taking `> 0.5 ms` (`futex`, `fsync`, `clone`, `mmap`) |
| **Scheduler / wakeup jitter** | `sudo perf sched record -- sleep 5 && sudo perf sched latency` | `Max delay` > 100 µs on latency-sensitive threads |
| **C-state sleep / frequency throttling** | `sudo turbostat --quiet --show Core,CPU,Busy%,Bzy_MHz,IRQ,C1%,C6% -i 1` | Non-zero `C6%` or dropping `Bzy_MHz` on pinned cores |
| **NIC / SoftIRQ stealing my core** | `watch -n 1 "grep -E 'CPU\|eth0' /proc/interrupts"` | IRQ counters rising on your isolated app cores |
| **SoftIRQ backlog (`NET_RX` / `TIMER`)** | `watch -n 1 cat /proc/softirqs` | Rapid spikes in `NET_RX` or `RCU` on hot cores |
| **NUMA memory misplacement** | `numastat -p <PID>` & `cat /sys/class/net/eth0/device/numa_node` | Memory allocated on Node 0 while NIC/threads run on Node 1 |
| **Page faults & THP compaction stalls** | `grep -E 'thp_split\|compact_stall\|pgmajfault' /proc/vmstat` (diff it) | Incrementing counters aligned with freeze windows |
| **UDP silent packet drops** | `nstat -az UdpInErrors UdpRcvbufErrors` | Rising `UdpRcvbufErrors` = some socket's `SO_RCVBUF` overflowed (netns-wide; `ss -uanm` names names) |
| **TCP Nagle / retransmits / queues** | `ss -tin '( dport = :9000 or sport = :9000 )'` & `tcpdump -ttt` | 40 ms ACK gaps in `tcpdump`, rising `retrans`, non-zero `Send-Q`/`Recv-Q` |
| **NIC hardware ring drops** | `ethtool -S eth0 \| grep -iE 'drop\|miss\|err\|fifo\|ovf'` | `rx_missed_errors` / `rx_no_buffer_count` rising → enlarge ring (`ethtool -G`) |
| **Disk / `fsync()` stalls** | `iostat -xz 1` | High `w_await` / `f_await` (ms) with a growing `aqu-sz` (ignore `%util` on NVMe: 100% means "not napping", not "full") |

---

## A.3 The 10 Classic `// broken` vs `// fixed` One-Liners (HFT Interview Rapid-Fire)

Pure C11 / POSIX. Every single one of these has starred in real low-latency interviews — and real postmortems written at 4 AM.

### 1. False Sharing Across Adjacent Counters
```c
// broken — counters[0] and counters[1] share a 64B cache line (10x HITM ping-pong!)
struct slot { uint64_t count; } slots[8];

// fixed — each thread owns an isolated 64B cache line
struct slot { _Alignas(64) uint64_t count; } slots[8];
```

### 2. The 40 ms TCP Standoff (Nagle + Delayed ACK)
```c
// broken — default TCP socket buffers small writes waiting for peer's delayed ACK
int fd = socket(AF_INET, SOCK_STREAM, 0);

// fixed — disable Nagle immediately on latency-sensitive TCP sockets
int one = 1; setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
```

### 3. Type-Punning Strict Aliasing UB
```c
// broken — violates C11 strict aliasing (6.5p7); optimizer may delete/reorder!
uint64_t bits = *(uint64_t *)&price_double;

// fixed — legal C11; GCC/Clang compiles this to a single MOV/MOVQ register move
uint64_t bits; memcpy(&bits, &price_double, sizeof(bits));
```

### 4. Signed Integer Overflow UB (Security & Bounds-Check Vaporizer)
```c
// broken — signed overflow is UB; compiler can rewrite this as `delta < 0` and wave overflow through!
if (qty + delta < qty) return ERR_OVERFLOW;

// fixed — let the CPU's overflow flag snitch, in both directions (GCC/Clang)
int64_t sum;
if (__builtin_add_overflow(qty, delta, &sum)) return ERR_OVERFLOW;
```

### 5. Using `volatile` Instead of C11 `<stdatomic.h>` for Thread Sync
```c
// broken — volatile has NO acquire/release barrier; CPU/compiler may reorder payload!
volatile int ready = 0;

// fixed — proper C11 acquire/release synchronizes-with edge
_Atomic int ready = 0; // writer: atomic_store_explicit(&ready, 1, memory_order_release);
```

### 6. `epoll` Edge-Triggered (`EPOLLET`) Partial Drain Deadlock
```c
// broken — single read() leaves unread bytes in kernel; EPOLLET never fires again!
n = read(fd, buf, sizeof(buf));

// fixed — drain non-blocking fd in a loop until EAGAIN / EWOULDBLOCK
while ((n = read(fd, buf, sizeof(buf))) > 0 || (n < 0 && errno == EINTR))
    if (n > 0) handle(buf, n);
// n == 0: peer hung up. n < 0: EAGAIN = drained, anything else = real error.
```

### 7. Blindly Trusting `setsockopt(SO_RCVBUF)`
```c
// broken — silently clamped to net.core.rmem_max (~212 KB) with return value 0!
setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &want_32mb, sizeof(want_32mb));

// fixed — read back with getsockopt() and fail loud if Linux clamped your buffer
if (setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &want, sizeof(want)) < 0 ||
    getsockopt(fd, SOL_SOCKET, SO_RCVBUF, &got, &len) < 0 ||
    got < 2 * want) return -1; // Linux clamps first, THEN doubles
```

### 8. NUMA First-Touch on the Wrong Socket
```c
// broken — main() on Socket 0 zeroes the arena; Socket 1 workers pay remote NUMA forever
void *arena = mmap(NULL, sz, PROT_READ|PROT_WRITE, MAP_PRIVATE|MAP_ANONYMOUS, -1, 0);
memset(arena, 0, sz); // <-- first-touch happens on main()'s socket!

// fixed — touch/zero pages ONLY inside the worker thread AFTER sched_setaffinity()
```

### 9. Measuring Latency With `CLOCK_REALTIME` (NTP Jump Landmine)
```c
// broken — NTP or leap seconds can jump CLOCK_REALTIME backward -> negative latency!
clock_gettime(CLOCK_REALTIME, &ts);

// fixed — POSIX monotonic clock, immune to NTP wall-clock jumps (use CLOCK_MONOTONIC_RAW on Linux to also skip NTP slewing)
clock_gettime(CLOCK_MONOTONIC, &ts);
```

### 10. Hot-Path `malloc()` + `free()` Under Lock Contention
```c
// broken — allocator locks, sbrk/mmap syscalls, and TLB shootdowns in the order path
Order *o = malloc(sizeof(*o)); process(o); free(o);

// fixed — pre-allocated fixed-size pool / SPSC ring buffer (zero syscalls, O(1))
Order *o = pool_alloc(&order_pool); process(o); pool_free(&order_pool, o);
```
