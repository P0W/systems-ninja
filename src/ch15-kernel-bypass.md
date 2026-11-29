# Chapter 15 — Firing the Kernel (Kernel Bypass & the Wire)

## The 3 AM Crime Scene

You applied every single trick from Chapter 14: `TCP_NODELAY`, `SO_BUSY_POLL`, RSS pinned to isolated cores, `ethtool -C` coalescing set to zero, 64 MB `SO_RCVBUF`, and `recvmmsg()`. Your pure-C11 trading engine now responds wire-to-wire in **~9 microseconds**. You feel invincible.

At `09:30:00`, your strategy fires 10,000 aggressive IOC orders—and gets **0% fill rate**. Every single tick was sniped before your packet even left the NIC. Your competitor two racks away in the same colocation cage didn't out-tune Linux—**they fired Linux**. Their user-space poll-mode driver responds in **700 nanoseconds** (and their FPGA desk responds in **180 nanoseconds**).

In high-frequency trading, a tuned 10 µs kernel stack is like showing up to a Formula 1 race in a turbocharged minivan.

> **The Street Analogy:**
> Chapter 14 gave the corporate mailroom clerk roller skates (`SO_BUSY_POLL`) and a bigger cart (`SO_RCVBUF`).
> **Kernel bypass** fires the mailroom, knocks a hole straight through the loading-dock wall, and backs the delivery truck up to your desk while you stare unblinkingly at the tailgate (**100% CPU busy-poll on an isolated core**).
> No receptionist bell (IRQ). No bureaucracy folder (`sk_buff`). No photocopy (`copy_to_user`).

---

## 15.1 The Wire-to-App Latency Ladder

Even with every sysctl cranked to 11, the Linux kernel is a **general-purpose** OS: it still allocates/frees `sk_buff`s, runs generic protocol hooks, checks routing tables, and crosses the **Ring 0 ↔ Ring 3** boundary. That irreducible tax sits around **~5–15 µs**.

To go sub-microsecond, you step down the latency ladder—trading away convenience and portability at every rung:

<div class="diagram-card">
  <img src="assets/ch15-bypass-latency-ladder.svg" alt="Wire-to-app latency ladder comparing Standard Socket, SO_BUSY_POLL, XDP/AF_XDP, DPDK/ef_vi/OpenOnload, and FPGA">
  <div class="diagram-caption">Approximate wire-to-app (or tick-to-trade) latencies on 10/25 GbE colocation hardware. OpenOnload gives POSIX sockets on top of Solarflare ef_vi; raw DPDK/ef_vi hands you raw Ethernet frames.</div>
</div>

* **XDP / `AF_XDP` (~2–5 µs):** Runs an eBPF program inside the NIC driver *before* `sk_buff` allocation and redirects matching packets zero-copy into a user-space UMEM ring. Great middle ground—keeps standard Linux NIC management.
* **DPDK / Solarflare `ef_vi` / OpenOnload (~0.7–2 µs):** Unbinds the NIC from the kernel (or uses Solarflare's user-space VI). **OpenOnload** intercepts POSIX `socket()`/`recv()` via `LD_PRELOAD` and runs a user-space TCP/IP stack; **DPDK** and **`ef_vi`** drop the POSIX illusion completely and hand your C code raw L2 frames.
* **FPGA (~80–300 ns):** Skips PCIe, RAM, and the CPU entirely. The packet enters the SFP+ cage, flows through custom Verilog/VHDL state machines, and exits as an order packet before a CPU could even wake up from L3.

---

## 15.2 Inside Kernel Bypass: PMD, Hugepages & Hardware Timestamps

How does DPDK or `ef_vi` shave ~10 µs down to **<1 µs**? Three ruthless hardware moves:

1. **Zero-Copy DMA into User-Space Hugepages:** The NIC's RX/TX descriptor rings are mapped directly into your process's address space via VFIO/IOMMU using **2 MB or 1 GB hugepages** (virtually eliminating TLB misses). Better yet, on modern Intel Xeons (**DDIO**), the NIC DMAs packets straight into **L3 cache**, so your CPU never even touches DRAM!
2. **Poll-Mode Driver (PMD) at 100% CPU:** Interrupts are disabled. One dedicated core—isolated from the OS scheduler, timer ticks, and RCU callbacks (`isolcpus=... nohz_full=... rcu_nocbs=...`)—spins forever checking a single descriptor status bit in L1/L3 cache.
3. **NIC Hardware Timestamps (`SO_TIMESTAMPING` / PTP):** Calling `clock_gettime()` *after* `recv()` lies to you—it includes kernel queuing and wakeup delay. Modern NICs carry a **PTP Hardware Clock (PHC)** synced via IEEE 1588 to nanosecond accuracy, stamping every packet **in silicon** the instant it crosses the MAC/PHY boundary.

<div class="diagram-card">
  <img src="assets/ch15-kernel-vs-bypass-path.svg" alt="Side-by-side comparison of standard Linux kernel networking path versus user-space kernel bypass poll-mode driver">
  <div class="diagram-caption">In kernel bypass, Linux only sets up the PCIe/VFIO mapping at startup. During the trading day, Ring 0 never touches a single market-data packet.</div>
</div>

---

## 15.3 A/B Multicast Feed Arbitration & Gap Recovery

When you fire the kernel and drink raw UDP multicast from the wire, **packet loss is your problem**. Exchanges solve this by publishing every numbered market-data packet (`seq = 101, 102, 103...`) simultaneously over **two physically separate networks: Feed A and Feed B**.

Your PMD polls **both** feeds in the same tight loop. Whichever packet arrives first wins (**first-packet-wins arbitration**), cutting both tail latency *and* single-path packet loss to near zero:

<div class="diagram-card">
  <img src="assets/ch15-ab-feed-arbitration.svg" alt="A/B UDP multicast feed arbitration diagram showing Feed A drop recovered by Feed B, duplicate discard, and TCP replay fallback">
  <div class="diagram-caption">Feed A drops #102; Feed B delivers #102 cleanly. Duplicates (#101*, #103*) are discarded in 2 CPU cycles. Only if BOTH feeds drop #N do we ask the out-of-band TCP replay server.</div>
</div>

* **`seq < expected`:** Duplicate from the slower feed → drop immediately.
* **`seq == expected`:** Next in-order packet → apply to order book, increment `expected`, and drain any contiguous packets already sitting in the reorder ring!
* **`seq > expected`:** Gap! Stash the future packet in a tiny power-of-2 reorder ring and start a microsecond gap timer. Usually the sibling feed fills the hole within ~5–50 µs. If the timer expires, trigger an **out-of-band TCP Replay / Snapshot**—never block the hot poll loop!

---

### The Proof: Zero-Allocation A/B Arbitrator (Pure C11)

```c
#include <stdint.h>
#include <stddef.h>

#define REORDER_MASK 63u // 64-slot ring, zero heap allocations

typedef struct {
    uint64_t next_seq;
    uint64_t seen_mask; // bitmask of buffered future seqs [next_seq+1 .. +63]
    const void *slots[REORDER_MASK + 1];
} AbArbitrator;

typedef void (*ApplyFn)(const void *pkt);

// Called on every raw packet from Feed A or Feed B inside the 100% CPU PMD loop.
// Returns: 0 = duplicate/dropped, 1 = applied in-order, -1 = gap too wide (need TCP replay).
int arbitrate_pkt(AbArbitrator *a, uint64_t seq, const void *pkt, ApplyFn apply) {
    if (seq < a->next_seq) return 0; // slower feed duplicate — discard in ~2 cycles
    if (seq == a->next_seq) {
        apply(pkt);
        a->next_seq++;
        while (a->seen_mask & 1ULL) { // drain any stashed packets that are now contiguous
            a->seen_mask >>= 1;
            apply(a->slots[a->next_seq & REORDER_MASK]);
            a->next_seq++;
        }
        a->seen_mask >>= 1; // restore invariant: bit 0 == next_seq + 1
        return 1;
    }
    uint64_t delta = seq - a->next_seq;
    if (delta >= 64) return -1; // massive burst drop -> trigger out-of-band TCP snapshot!
    uint64_t bit = 1ULL << (delta - 1);
    if (a->seen_mask & bit) return 0; // duplicate from sibling feed: ignore! (Never overwrite winner!)
    // Copy payload or hold refcount before returning DMA buffer to NIC ring!
    a->slots[seq & REORDER_MASK] = pkt;
    a->seen_mask |= bit;
    return 0; // stashed; wait (with a short gap timer) for sibling feed or TCP replay
}
```

### `// broken` vs. `// fixed`: Timestamping & Feed Polling

```c
// broken — software timestamp AFTER kernel wakeup + single feed (blind to latency & drops!)
void poll_broken(int fd_a, uint8_t *buf, size_t cap) {
    ssize_t n = recv(fd_a, buf, cap, 0);          // sleeps in kernel (+5-20 us wakeup!)
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);           // lies! measures wakeup, not wire arrival!
    (void)n;
}

// fixed — enable NIC hardware PTP timestamps (SO_TIMESTAMPING) + non-blocking A/B poll
#include <linux/net_tstamp.h>

int enable_hw_timestamps(int fd) {
    int flags = SOF_TIMESTAMPING_RX_HARDWARE | SOF_TIMESTAMPING_RAW_HARDWARE;
    return setsockopt(fd, SOL_SOCKET, SO_TIMESTAMPING, &flags, sizeof(flags));
    // Read wire-exact ns timestamp from cmsg SCM_TIMESTAMPING via recvmsg() —
    // or directly from the NIC RX descriptor in DPDK / ef_vi!
}
```

---

## Chapter 15 Pocket Summary

* **Know the ladder:** Standard socket (~15–40 µs) → `SO_BUSY_POLL` (~5–12 µs) → `AF_XDP` (~2–5 µs) → DPDK / `ef_vi` / OpenOnload (~0.7–2 µs) → FPGA (~80–300 ns).
* **How bypass wins:** Direct PCIe DMA into pinned **hugepage** user-space rings (landing in L3 via DDIO) + a **PMD** burning 100% CPU on an isolated core = **zero IRQs, zero `sk_buff`, zero syscalls**.
* **Measure in silicon & survive drops:** Use **NIC hardware timestamps** (`SO_TIMESTAMPING` / PTP PHC) for wire truth, and run **A/B multicast arbitration** with a fixed reorder ring + out-of-band TCP replay recovery.
