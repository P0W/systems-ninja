# Chapter 15 — Firing the Kernel (Kernel Bypass & the Wire)

> *"Your kernel stack is very clean and well-tuned. Thank you for the free liquidity."*  
> — **The Colocation Desk Two Racks Over, 180 Nanoseconds Later**

## The 3 AM Crime Scene

You applied every single incantation from Chapter 14: `TCP_NODELAY`, `SO_BUSY_POLL`, RSS pinned to isolated cores, `ethtool -C` coalescing slammed to zero, 64 MB `SO_RCVBUF`, and `recvmmsg()`. Your pure-C11 trading engine now responds wire-to-wire in **~9 microseconds**. You feel like a demigod and are already drafting your promotion doc.

At `09:30:00`, your strategy fires 10,000 aggressive IOC orders—and achieves a heroic **0% fill rate**. Every single tick was already eaten before your packet even cleared the NIC. Your competitor two racks away in the same colocation cage didn't out-tune Linux—**they fired Linux**. Their user-space poll-mode driver responds in **700 nanoseconds** (and their FPGA desk replies in **180 nanoseconds**, before your CPU even realizes an interrupt happened).

In high-frequency trading, a tuned 10 µs kernel stack is like showing up to Formula 1 in a turbocharged minivan with racing stripes.

> **The Street Analogy:**
> Chapter 14 gave the corporate mailroom clerk roller skates (`SO_BUSY_POLL`) and a bigger cart (`SO_RCVBUF`).
> **Kernel bypass** fires the entire mailroom, blows a hole straight through the loading-dock wall, and backs the delivery truck up to your desk while you stare unblinkingly at the tailgate (**100% CPU busy-poll on an isolated core**).
> No receptionist buzzer (IRQ). No bureaucracy binder (`sk_buff`). No photocopy across the hall (`copy_to_user`).

---

## 15.1 The Wire-to-App Latency Ladder

Even with every `sysctl` cranked past eleven, the Linux kernel is still a **general-purpose** OS: it insists on allocating/freeing `sk_buff`s, running generic protocol hooks, consulting routing tables, and charging you a toll at the **Ring 0 ↔ Ring 3** border. That irreducible kernel tax sits around **~5–15 µs**.

To go sub-microsecond, you climb down the latency ladder—throwing convenience, portability, and polite abstractions overboard at every rung:

<div class="diagram-card">
  <img src="assets/ch15-bypass-latency-ladder.svg" alt="Wire-to-app latency ladder comparing Standard Socket, SO_BUSY_POLL, XDP/AF_XDP, DPDK/ef_vi/OpenOnload, and FPGA">
  <div class="diagram-caption">Approximate wire-to-app (or tick-to-trade) latencies on 10/25 GbE colocation gear. OpenOnload keeps POSIX sockets alive on top of Solarflare ef_vi; raw DPDK/ef_vi hands you naked Ethernet frames and wishes you luck.</div>
</div>

* **XDP / `AF_XDP` (~2–5 µs):** Runs an eBPF program inside the NIC driver *before* `sk_buff` allocation and redirects matching packets into a user-space UMEM ring (zero-copy if your driver supports it, copy mode if it doesn't). The civilized compromise—you still keep standard Linux NIC management.
* **DPDK / Solarflare `ef_vi` / OpenOnload (~0.7–2 µs):** Unbinds the NIC from the kernel (or uses Solarflare's user-space VI). **OpenOnload** intercepts POSIX `socket()`/`recv()` via `LD_PRELOAD` and runs a user-space TCP/IP stack; **DPDK** and **`ef_vi`** drop the POSIX theater completely and dump raw L2 frames straight into your C11 lap.
* **FPGA (~80–300 ns):** Fires PCIe, RAM, and the CPU altogether. The packet enters the SFP+ cage, flows through custom Verilog/VHDL state machines, and exits as an order packet before a Xeon could even finish fetching the first cache line from L3.

---

## 15.2 Inside Kernel Bypass: PMD, Hugepages & Hardware Timestamps

How do DPDK and `ef_vi` shave ~10 µs down to **<1 µs**? Three ruthless hardware moves:

1. **Zero-Copy DMA into User-Space Hugepages:** The NIC's RX/TX descriptor rings are mapped straight into your process's address space via VFIO/IOMMU using **2 MB or 1 GB hugepages** (virtually wiping out TLB misses). Even better, on modern Intel Xeons (**DDIO**), the NIC DMAs packets directly into **L3 cache**, so your CPU doesn't even have to take the scenic route to DRAM.
2. **Poll-Mode Driver (PMD) at 100% CPU:** Interrupts are dead. One dedicated core—quarantined from the OS scheduler, timer ticks, and RCU callbacks (`isolcpus=... nohz_full=... rcu_nocbs=...`)—spins forever checking a single descriptor status bit in L1/L3 cache. Your ops team will complain that `top` shows 100% CPU; tell them that's what they paid for.
3. **NIC Hardware Timestamps (`SO_TIMESTAMPING` / PTP):** Calling `clock_gettime()` *after* `recv()` is pure self-deception—it measures when the kernel finally remembered to wake you up, not when the packet hit the wire. Modern NICs carry a **PTP Hardware Clock (PHC)** synced via IEEE 1588 (nanosecond *units*; the accuracy is whatever your PTP setup earns), stamping every packet **in silicon** the instant it crosses the MAC/PHY boundary.

<div class="diagram-card">
  <img src="assets/ch15-kernel-vs-bypass-path.svg" alt="Side-by-side comparison of standard Linux kernel networking path versus user-space kernel bypass poll-mode driver">
  <div class="diagram-caption">In kernel bypass, Linux is only invited to the startup party to wire up PCIe/VFIO. Once the market opens, Ring 0 never touches a single tick.</div>
</div>

---

## 15.3 A/B Multicast Feed Arbitration & Gap Recovery

When you fire the kernel and drink raw UDP multicast straight off the fiber, **packet loss is now your personal problem**. Exchanges hedge this by blasting every numbered market-data packet (`seq = 101, 102, 103...`) simultaneously down **two physically separate networks: Feed A and Feed B**.

Your PMD polls **both** feeds in the same tight loop. Whichever packet crosses the finish line first wins (**first-packet-wins arbitration**), slashing both tail latency *and* single-path packet loss to near zero:

<div class="diagram-card">
  <img src="assets/ch15-ab-feed-arbitration.svg" alt="A/B UDP multicast feed arbitration diagram showing Feed A drop recovered by Feed B, duplicate discard, and TCP replay fallback">
  <div class="diagram-caption">Feed A drops #102; Feed B saves the day. Duplicates (#101*, #103*) get tossed in 2 CPU cycles. Only if BOTH feeds fumble #N do we sheepishly call the out-of-band TCP replay server.</div>
</div>

* **`seq < expected`:** Slower feed showing up late to the party → discard immediately.
* **`seq == expected`:** Next in-order packet → apply to the order book, bump `expected`, and drain any contiguous packets already waiting in the reorder ring.
* **`seq > expected`:** Gap! Park the future packet in a tiny power-of-2 reorder ring and start a microsecond gap timer. Most of the time, the sibling feed plugs the hole within ~5–50 µs. If the timer expires, kick off an **out-of-band TCP Replay / Snapshot**—and never, ever block the hot poll loop waiting for it.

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
// Returns: 0 = duplicate (recycle it), 1 = applied in-order, 2 = stashed (we own pkt now! start gap timer),
//         -1 = gap too wide (need TCP replay).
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
    return 2; // stashed; wait (with a short gap timer) for sibling feed or TCP replay
}
```

### `// broken` vs. `// fixed`: Timestamping & Feed Polling

```c
#define _GNU_SOURCE
#include <linux/net_tstamp.h>
#include <linux/sockios.h>
#include <net/if.h>
#include <stdint.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <time.h>

// broken — software timestamp AFTER kernel wakeup + single feed (blind to latency & drops!)
void poll_broken(int fd_a, uint8_t *buf, size_t cap) {
    ssize_t n = recv(fd_a, buf, cap, 0);          // sleeps in kernel (+5-20 us wakeup!)
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);           // lies! measures wakeup, not wire arrival!
    (void)n;
}

// fixed — enable NIC hardware PTP timestamps (SO_TIMESTAMPING)
int enable_hw_timestamps(int fd, const char *ifname) {
    // Step 1: wake up the NIC (needs CAP_NET_ADMIN; affects the WHOLE interface, so ask ptp4l first)
    struct hwtstamp_config cfg = {0};
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    strncpy(ifr.ifr_name, ifname, sizeof(ifr.ifr_name) - 1);
    ifr.ifr_data = (char *)&cfg;
    if (ioctl(fd, SIOCGHWTSTAMP, &ifr) < 0) return -1; // read first: ptp4l needs its TX stamps!
    cfg.rx_filter = HWTSTAMP_FILTER_ALL;               // change RX only, leave tx_type alone
    if (ioctl(fd, SIOCSHWTSTAMP, &ifr) < 0) return -1;
    if (cfg.rx_filter == HWTSTAMP_FILTER_NONE) return -1; // driver smiled and did nothing

    // Step 2: ask the socket to actually hand you the stamps
    int flags = SOF_TIMESTAMPING_RX_HARDWARE | SOF_TIMESTAMPING_RAW_HARDWARE;
    return setsockopt(fd, SOL_SOCKET, SO_TIMESTAMPING, &flags, sizeof(flags));
    // Read the NIC timestamp from cmsg SCM_TIMESTAMPING (ts[2]; all zeros = no stamp) via recvmsg() —
    // or directly from the NIC RX descriptor in DPDK / ef_vi!
}
```

---

## Chapter 15 Pocket Summary

* **Know the ladder:** Standard socket (~15–40 µs) → `SO_BUSY_POLL` (~5–12 µs) → `AF_XDP` (~2–5 µs) → DPDK / `ef_vi` / OpenOnload (~0.7–2 µs) → FPGA (~80–300 ns).
* **How bypass wins:** Direct PCIe DMA into pinned **hugepage** user-space rings (landing straight in L3 via DDIO) + a **PMD** burning 100% CPU on an isolated core = **zero IRQs, zero `sk_buff`, zero syscalls**.
* **Measure in silicon & survive drops:** Trust **NIC hardware timestamps** (`SO_TIMESTAMPING` / PTP PHC) instead of post-wakeup `clock_gettime()`, and run **A/B multicast arbitration** with a fixed reorder ring + out-of-band TCP replay recovery.
