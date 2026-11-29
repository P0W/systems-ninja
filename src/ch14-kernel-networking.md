# Chapter 14 — From Fiber Cable to Your Buffer

## The 3 AM Crime Scene

Two production alarms fire on the same morning. Neither has a stack trace.

* **Crime #1 (The 40 ms Cliff):** Your pure-C11 order router sends tiny 32-byte headers followed by 64-byte payloads over a local 10 GbE TCP link. Expected RTT: **~25 microseconds**. Actual p99 RTT: **40.000 milliseconds**—a **1,600×** cliff! CPU is at 3%, zero packet loss, zero GC.
* **Crime #2 (The Ghost Drops):** At `09:30:00.000` (market open), your UDP multicast market-data handler screams about missing sequence numbers. You check the switch mirror port in Wireshark: *every single packet hit the NIC*. The exchange didn't drop them. Your C code didn't return an error. **Linux quietly threw them in the shredder.**

> **The Street Analogy:**
> A packet arriving at a Linux server is like an **express FedEx parcel arriving at a Fortune 500 headquarters**:
> 1. The delivery truck dumps it on the loading dock (**NIC DMA → RX Ring**).
> 2. The driver rings the bell (**MSI-X IRQ**).
> 3. A mailroom clerk wheels out a batch cart (**NAPI poll loop**), wraps every envelope in a giant bureaucracy folder (**`sk_buff`**), and sorts it by floor (**RSS queue**).
> 4. Security & Compliance x-ray it (**TCP/IP stack + Netfilter**) and drop it in your department's inbox (**socket receive buffer**).
> 5. Finally, someone pages you to walk downstairs and photocopy it onto your desk (**`recv()`**).
>
> And the 40 ms TCP stall? That's two overly polite engineers stuck in a doorway—*"After you!"* / *"No, after you!"*—until a 40 ms timer forces one of them to move.

---

## 14.1 The Linux RX Pipeline (And `SO_BUSY_POLL`)

When light pulses hit your SFP+ transceiver, your `recv()` call is still **seven toll booths away**. The NIC DMAs the raw Ethernet frame over PCIe into a pre-allocated **RX Ring Buffer** in RAM, then fires an **MSI-X interrupt** (often delayed by *interrupt coalescing*, `ethtool -c`).

Linux doesn't process packets inside the hard IRQ—that would starve the machine. Instead, the IRQ schedules `NET_RX_SOFTIRQ`, where **NAPI** polls the ring in batches (default `budget = 64`), allocates a hefty `struct sk_buff` metadata wrapper for each frame, steers it via **RSS** (Receive Side Scaling) to a CPU queue, marches it through the TCP/IP stack, and appends it to the socket's `sk_receive_queue`. Only *then* does the kernel wake your sleeping thread and `copy_to_user()` the bytes across the Ring 0 / Ring 3 wall.

<div class="diagram-card">
  <img src="assets/ch14-linux-rx-pipeline.svg" alt="Linux RX packet journey from NIC DMA through RX ring, MSI-X, NAPI, sk_buff, RSS, TCP/IP stack, and socket buffer to recv()">
  <div class="diagram-caption">Every layer adds cache misses and jitter. Pinning the NIC IRQ/RSS queue to your app's core avoids cross-core cache bouncing; SO_BUSY_POLL skips the scheduler wakeup altogether.</div>
</div>

**The quick kernel turbocharger: `SO_BUSY_POLL`.** Instead of putting your thread to sleep when `recv()` or `epoll_wait()` finds an empty socket buffer, `SO_BUSY_POLL` tells the kernel: *"Spin inside the syscall for N microseconds (e.g., 50 µs) and poll the NAPI RX queue directly."* You skip the interrupt-wakeup + scheduler latency (saving ~3–10 µs of tail jitter) in exchange for burning CPU while waiting.

---

## 14.2 The Infamous 40 ms Deadlock: Nagle + Delayed ACK

In 1984, two well-meaning RFCs were invented to save dial-up bandwidth:

1. **Nagle's Algorithm (Sender, ON by default):** *"If you have an unacknowledged small packet (`< MSS`) in flight, hold any further small `write()`s until either the ACK arrives or you accumulate a full MSS (~1460 bytes)."*
2. **TCP Delayed ACK (Receiver, ON by default):** *"Don't rush to send a bare ACK! Wait up to **40 ms** (`TCP_DELACK_MIN` on Linux) hoping the app replies so we can piggyback the ACK on data, or a second segment arrives."*

Put them together with a classic C pattern—**`write(header); write(body); read(reply);`**—and you get a textbook distributed deadlock:

<div class="diagram-card">
  <img src="assets/ch14-nagle-delayed-ack.svg" alt="Sequence diagram showing 40ms deadlock between Nagle's algorithm on the sender and Delayed ACK on the receiver">
  <div class="diagram-caption">Write #1 goes out immediately. Write #2 is trapped by Nagle waiting for ACK #1. The receiver holds ACK #1 waiting for Write #2. Boom: 40,000 microseconds gone.</div>
</div>

* **Fix #1 (Mandatory on every low-latency TCP socket):** Set `TCP_NODELAY = 1` to disable Nagle, **and** coalesce small frames with `writev()` or a single flat buffer so you don't spam tiny packets anyway.
* **Fix #2 (The `TCP_QUICKACK` Gotcha):** Setting `TCP_QUICKACK = 1` tells the *receiver* to ACK immediately instead of waiting 40 ms. **Trap:** On Linux, `TCP_QUICKACK` is *not* permanent! The kernel's TCP state machine silently flips Delayed ACK back on after subsequent reads/writes/pings. If you truly need `TCP_QUICKACK`, you must **re-arm it after every `recv()`**—and never rely on it as a substitute for fixing `TCP_NODELAY` on the sender.

---

## 14.3 Silent UDP Multicast Drops & Market-Data Realities

Financial exchanges don't send market data over TCP—one slow subscriber with a stalled ACK would backpressure the entire street. Instead, they blast **UDP multicast** (`224.0.0.0/4`) over dedicated fiber. Your host joins a group via IGMP (`IP_ADD_MEMBERSHIP`), and the switch replicates packets to everyone subscribed.

Because UDP has **zero flow control and zero retransmission**, a 2-millisecond microburst at market open (`09:30:00`) will overflow any undersized queue in the RX path—and Linux won't return `-1` from `recv()`. It just increments a counter and silently drops the packet:

<div class="diagram-card">
  <img src="assets/ch14-udp-drop-points.svg" alt="Four silent UDP multicast drop points in Linux: NIC RX ring, SoftIRQ backlog, SO_RCVBUF socket buffer, and slow user-space app">
  <div class="diagram-caption">Always hunt drops from wire to app: ethtool -S -> /proc/net/softnet_stat -> /proc/net/snmp (Udp: RcvbufErrors) -> app sequence gaps.</div>
</div>

**The Sneakiest Linux Trap in Networking:**
By default, `net.core.rmem_max` is a puny **~212 KB** (`212992` bytes). If your C code asks for a 32 MB receive buffer via `setsockopt(fd, SOL_SOCKET, SO_RCVBUF, ...)`, **Linux returns `0` (success!) while silently clamping it down to `rmem_max`** (and doubles whatever it grants internally for `sk_buff` bookkeeping). Always bump `net.core.rmem_max` via `sysctl` **and** verify with `getsockopt()`!

> **Verify in 5 seconds:**
> * `netstat -su` or `grep -A1 '^Udp:' /proc/net/snmp` → watch **`RcvbufErrors`** (socket buffer overflow!).
> * `ethtool -S eth0 | grep -iE 'miss|drop|err'` → NIC RX ring drops.
> * `cat /proc/net/softnet_stat` → column 2 = SoftIRQ drops, column 3 = `time_squeeze` (NAPI budget hit).

---

### The Proof: Low-Latency TCP + Verified UDP Multicast Setup

```c
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <stdio.h>
#include <sys/socket.h>

// Tune a low-latency TCP socket: kill Nagle, enable kernel busy-poll.
int tune_tcp_low_latency(int fd) {
    int one = 1, busy_us = 50;
    if (setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one)) < 0) return -1;
    // Requires CAP_NET_ADMIN or net.core.busy_poll sysctl enabled:
    setsockopt(fd, SOL_SOCKET, SO_BUSY_POLL, &busy_us, sizeof(busy_us));
    return 0;
}

// Note: if using TCP_QUICKACK on RX, re-arm it after recv() — Linux resets it!
static inline void rearm_quickack(int fd) {
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_QUICKACK, &one, sizeof(one));
}
```

### `// broken` vs. `// fixed`: Silent UDP Buffer Clamp

```c
// broken — trusts setsockopt() blindly; Linux silently clamps 16 MB -> 212 KB!
void setup_udp_broken(int fd) {
    int req = 16 * 1024 * 1024;
    setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &req, sizeof(req)); // returns 0 even if clamped!
}

// fixed — verifies Linux granted the FULL 2x doubled size (clamping happens BEFORE doubling!)
int setup_udp_fixed(int fd, int req_bytes) {
    if (req_bytes <= 0) return -1;
    int actual = 0;
    socklen_t len = sizeof(actual);
    if (setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &req_bytes, sizeof(req_bytes)) < 0)
        return -1;
    if (getsockopt(fd, SOL_SOCKET, SO_RCVBUF, &actual, &len) < 0)
        return -1;
    if ((int64_t)actual < (int64_t)req_bytes * 2) {
        fprintf(stderr, "FATAL: SO_RCVBUF clamped to %d (expected >= %lld; bump net.core.rmem_max!)\n",
                actual, (long long)req_bytes * 2);
        return -1;
    }
    return 0;
}
```

---

## Chapter 14 Pocket Summary

* **7 toll booths:** A Linux packet crosses NIC DMA → RX Ring → MSI-X IRQ → NAPI → `sk_buff` → RSS → TCP/IP → Socket Buffer → `recv()`. Use **`SO_BUSY_POLL`** + IRQ/RSS pinning to cut wakeup jitter.
* **Kill the 40 ms cliff:** Always set **`TCP_NODELAY`** and batch small frames with `writev()`. Remember that **`TCP_QUICKACK`** is ephemeral on Linux and silently resets.
* **Catch silent UDP drops:** Check **`RcvbufErrors`** in `/proc/net/snmp` (`netstat -su`), raise `net.core.rmem_max`, and **always verify `SO_RCVBUF` with `getsockopt()`**.
