# Chapter 14 — From Fiber Cable to Your Buffer

> *"Of course you can have a 32 MB receive buffer. Here is 212 KB, a return code of `0`, and my warmest regards."*  
> — **Linux `setsockopt(SO_RCVBUF)` at 09:30:00.000**

## The 3 AM Crime Scene

Two production alarms detonate on the same morning. Neither bothers to leave a stack trace.

* **Crime #1 (The 40 ms Cliff):** Your pure-C11 order router fires tiny 32-byte headers followed by 64-byte payloads over a local 10 GbE TCP link. Expected RTT: **~25 microseconds**. Actual p99 RTT: **40.000 milliseconds**—a crisp, flat **1,600×** cliff. CPU is lounging at 3%, zero packet loss, zero GC. Your dashboard is practically gaslighting you.
* **Crime #2 (The Ghost Drops):** At `09:30:00.000` (market open), your UDP multicast market-data handler starts screaming about missing sequence numbers. You inspect the switch mirror port in Wireshark: *every single packet hit the NIC*. The exchange didn't drop them. Your C code didn't return `-1`. **Linux quietly fed them into the paper shredder and smiled.**

> **The Street Analogy:**
> A packet arriving at a Linux server is like an **overnight FedEx parcel arriving at a Fortune 500 headquarters**:
> 1. The guard at the gate reads the label, picks a loading dock (**RSS queue**), and the truck dumps it there (**NIC DMA → RX Ring**).
> 2. The driver rings the buzzer (**MSI-X IRQ**).
> 3. A mailroom clerk wheels out a batch cart (**NAPI poll loop**), and staples every envelope inside a three-inch bureaucracy binder (**`sk_buff`**).
> 4. Security & Compliance x-ray it (**TCP/IP stack + Netfilter**) and toss it into your department's inbox (**socket receive buffer**).
> 5. Finally, someone pages you to walk downstairs and photocopy it onto your desk (**`recv()`**).
>
> And that 40 ms TCP stall? That's two aggressively polite engineers wedged in a doorway—*"After you!"* / *"No, I insist!"*—until a 40 ms fire alarm finally forces someone to step through.

---

## 14.1 The Linux RX Pipeline (And `SO_BUSY_POLL`)

When photons hit your SFP+ transceiver, your `recv()` call is still **seven toll booths away**. The NIC DMAs the raw Ethernet frame over PCIe into a pre-allocated **RX Ring Buffer** in RAM, then rings an **MSI-X interrupt** (often intentionally delayed by *interrupt coalescing*, `ethtool -c`, because Linux assumes you care more about throughput than your P99.9).

Linux refuses to process packets inside the hard IRQ—that would starve the rest of the box. Instead, the IRQ schedules `NET_RX_SOFTIRQ`, where **NAPI** polls the ring in batches (default `budget = 64`), wraps each frame in a hefty `struct sk_buff` metadata coat, marches it through the TCP/IP stack, and drops it onto the socket's `sk_receive_queue`. Only *then* does the kernel wake your sleeping thread and `copy_to_user()` the bytes across the Ring 0 / Ring 3 border wall.

<div class="diagram-card">
  <img src="assets/ch14-linux-rx-pipeline.svg" alt="Linux RX packet journey from NIC RSS and DMA through RX ring, MSI-X, NAPI, sk_buff, TCP/IP stack, and socket buffer to recv()">
  <div class="diagram-caption">Seven layers of polite kernel bureaucracy, each charging its own cache-miss toll. Pin the NIC IRQ/RSS queue to your app's core to stop cross-core cache ping-pong; turn on SO_BUSY_POLL to skip the scheduler wakeup entirely.</div>
</div>

**The quick kernel turbocharger: `SO_BUSY_POLL`.** Instead of putting your thread to sleep whenever a blocking `recv()` sees an empty socket buffer, `SO_BUSY_POLL` tells the kernel: *"Don't nap—spin inside the syscall for N microseconds (e.g., 50 µs) and poll the NAPI RX queue yourself."* You dodge the interrupt-wakeup + scheduler latency (saving ~3–10 µs of tail jitter) in exchange for happily roasting a CPU core while waiting. (`epoll_wait()` doesn't get the memo from this socket option alone—set `net.core.busy_poll` too.)

---

## 14.2 Crack Open the Box: Wire Frame vs. Linux `struct sk_buff`

Everyone casually says *"a packet arrived"* as if your 32-byte market-data tick teleported straight off the fiber into your `uint8_t buf[64]`. In reality, your tick arrives dressed like a Russian nesting doll—first wrapped in **46 bytes of wire framing**, and then immediately stuffed by Linux into a **~232–256-byte `struct sk_buff` bureaucracy jacket**:

<div class="diagram-card">
  <img src="assets/ch14-packet-skb-anatomy.svg" alt="Byte-by-byte anatomy of an Ethernet/IPv4/UDP-or-TCP wire frame compared with Linux struct sk_buff metadata and its four linear buffer pointers (head, data, tail, end)">
  <div class="diagram-caption">Top: what actually rides the fiber (42 B headers + 4 B FCS for UDP; 54 B + 4 B FCS for TCP). Bottom: Linux's struct sk_buff metadata (~232–256 B) and its four magic pointers (head, data, tail, end) that let the stack peel or prepend headers in O(1) without touching your payload.</div>
</div>

Two numbers here belong tattooed on the back of every systems engineer's hand:

* **The L2 Frame Tax (Byte-by-Byte):** Before a single byte of your payload sees daylight, an untagged Ethernet L2 frame takes **14 B** (`6 B` Dst MAC + `6 B` Src MAC + `2 B` EtherType), IPv4 takes **20 B** (no options), and UDP takes **8 B** (or TCP **20 B**, no options), followed by a **4 B Ethernet FCS** (CRC-32) trailer—**42 B of headers (+ 4 B FCS)** for UDP and **54 B (+ 4 B FCS)** for TCP. *(At physical line rate on the fiber, Ethernet also adds an **8 B Preamble/SFD + 12 B Inter-Frame Gap = 20 B**, making the minimum 64 B L2 frame occupy **84 byte-times** on the wire!)* With a standard **1500 B MTU**, your max unfragmented UDP payload is **1472 B** (`1500 - 20 - 8`) and standard TCP MSS is **1460 B** (`1500 - 20 - 20`).
* **The `struct sk_buff` Pointer Trick (`head` / `data` / `tail` / `end`):** Linux's network stack is *actually* clever about one thing: for linear frames with writable headroom, it never `memmove()`s your payload as the packet climbs from Ethernet → IP → UDP/TCP. Instead, `struct sk_buff` tracks four bounds over a linear data buffer (`head` and `data` are pointers; on 64-bit Linux, `tail` and `end` are compact `unsigned int` offsets from `head`, followed by `skb_shared_info` for refcounting and any non-linear page fragments). On RX, **`skb_pull()`** strips headers by bumping `data` forward and shrinking `len` in **O(1)**. On TX, **`skb_push()`** retreats `data` into the pre-reserved Headroom and grows `len` to stamp headers in place with zero payload copy.
* **The HFT Punchline:** Zero-copy header peeling is slick, *but* managing a **~232–256-byte `struct sk_buff`** (nearly **4 cache lines** of `next`/`prev`, `dev`, `sk`, `len`, `protocol`, `tstamp`, etc.) **plus** the separate **~320-byte `skb_shared_info`** at `end` (even when modern `page_pool` drivers recycle DMA mappings) is still a massive chunk of why kernel networking costs **microseconds**—and why Chapter 15's kernel bypass throws `sk_buff` straight out the airlock.

---

## 14.3 The Infamous 40 ms Deadlock: Nagle + Delayed ACK

Back in 1984—when people still worried about 1-byte Telnet packets clogging dial-up lines—two well-meaning RFCs were born:

1. **Nagle's Algorithm (Sender, ON by default):** *"If you have an unacknowledged small packet (`< MSS`) in flight, hold any further small `write()`s hostage until either the ACK returns or you accumulate a full MSS (~1460 bytes)."*
2. **TCP Delayed ACK (Receiver, ON by default):** *"Why rush to send a bare ACK? Sit on it for **40 ms** (`TCP_DELACK_MIN` on Linux), or up to **200 ms** if we're feeling lazy (`TCP_DELACK_MAX`), hoping the app sends a reply we can piggyback on, or a second segment shows up."*

Combine these two museum pieces with the most innocent C pattern on earth—**`write(header); write(body); read(reply);`**—and you have engineered a masterpiece of distributed awkwardness:

<div class="diagram-card">
  <img src="assets/ch14-nagle-delayed-ack.svg" alt="Sequence diagram showing 40ms deadlock between Nagle's algorithm on the sender and Delayed ACK on the receiver">
  <div class="diagram-caption">Write #1 leaves immediately. Write #2 is held hostage by Nagle waiting for ACK #1. Receiver holds ACK #1 hostage waiting for Write #2. Congratulations: you just burned 40,000 microseconds honoring 1984 dial-up etiquette.</div>
</div>

* **Fix #1 (Non-negotiable on every low-latency TCP socket):** Set `TCP_NODELAY = 1` to evict Nagle, **and** coalesce small frames with `writev()` or a single flat buffer so you don't spray microscopic packets onto the wire anyway.
* **Fix #2 (The `TCP_QUICKACK` Booby Trap):** Setting `TCP_QUICKACK = 1` tells the *receiver* to ACK immediately instead of stalling 40 ms. **Catch:** On Linux, `TCP_QUICKACK` is *not* sticky! The kernel's TCP state machine silently flips Delayed ACK right back on after subsequent reads, writes, or pings. If you genuinely need `TCP_QUICKACK`, you must **re-arm it after every `recv()`**—and never treat it as an excuse to skip `TCP_NODELAY` on the sender.

---

## 14.4 Silent UDP Multicast Drops & Market-Data Realities

Major exchanges don't blast their fastest market data over TCP—that means one connection, one send queue, and one copy of every tick per subscriber, with somebody always last in line. Instead, they firehose **UDP multicast** (`224.0.0.0/4`) over dedicated fiber. Your host joins a group via IGMP (`IP_ADD_MEMBERSHIP`), and the switch replicates frames to every subscriber.

Because UDP offers **zero flow control, zero retransmission, and zero sympathy**, a 2-millisecond microburst at market open (`09:30:00`) will overflow any undersized queue in the RX path—and Linux won't even dignify it with a `-1` from `recv()`. It just bumps an obscure counter and quietly incinerates your ticks:

<div class="diagram-card">
  <img src="assets/ch14-udp-drop-points.svg" alt="Four silent UDP multicast drop points in Linux: NIC RX ring, SoftIRQ backlog, SO_RCVBUF socket buffer, and slow user-space app">
  <div class="diagram-caption">Hunt silent drops from fiber to user space: ethtool -S -> /proc/net/softnet_stat -> /proc/net/snmp (Udp: RcvbufErrors) -> your app's sequence-gap panic log.</div>
</div>

**The Most Passive-Aggressive Syscall in Linux:**
By default, `net.core.rmem_max` is a microscopic **~212 KB** (`212992` bytes). Ask Linux for a 32 MB receive buffer via `setsockopt(fd, SOL_SOCKET, SO_RCVBUF, ...)`, and **Linux grins, returns `0` (success!), and silently clamps you down to `rmem_max`** (doubling whatever it actually grants internally for `sk_buff` bookkeeping). Always raise `net.core.rmem_max` via `sysctl` **and** interrogate the kernel back with `getsockopt()`!

> **Verify in 5 seconds:**
> * `netstat -su` or `grep -A1 '^Udp:' /proc/net/snmp` → watch **`RcvbufErrors`** (somebody's socket buffer just overflowed! These counters cover every UDP socket in the netns; `ss -uanm` shows the per-socket `d` drop count).
> * `ethtool -S eth0 | grep -iE 'miss|drop|err'` → NIC RX ring drops.
> * `cat /proc/net/softnet_stat` → column 2 = SoftIRQ drops, column 3 = `time_squeeze` (NAPI ran out of budget mid-burst).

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
    // Older kernels demand CAP_NET_ADMIN to raise this. Covers blocking recv(); epoll_wait() also needs
    // the net.core.busy_poll sysctl (or EPIOCSPARAMS on newer kernels).
    if (setsockopt(fd, SOL_SOCKET, SO_BUSY_POLL, &busy_us, sizeof(busy_us)) < 0)
        perror("SO_BUSY_POLL"); // not fatal, but don't brag about it either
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

* **7 toll booths:** A Linux packet crawls through NIC RSS + DMA → RX Ring → MSI-X IRQ → NAPI → `sk_buff` → TCP/IP → Socket Buffer → `recv()`. Use **`SO_BUSY_POLL`** + IRQ/RSS pinning to cut wakeup jitter.
* **Kill the 40 ms cliff:** Always set **`TCP_NODELAY`** and batch small frames with `writev()`. Never trust **`TCP_QUICKACK`** to stay on—Linux quietly turns it off behind your back.
* **Catch silent UDP drops:** Watch **`RcvbufErrors`** in `/proc/net/snmp` (`netstat -su`), raise `net.core.rmem_max`, and **always verify `SO_RCVBUF` with `getsockopt()`** before Linux silently kneecaps you at 212 KB.
