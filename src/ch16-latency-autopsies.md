# Chapter 16 — Six 3 AM Latency Autopsies

You have spent fifteen chapters learning how silicon pipelines speculate, how cache lines bounce across sockets, how the Linux kernel secretly schedules, faults, and buffers behind your back, and how to measure truth instead of statistical propaganda.

Now it is **3:07 AM**. PagerDuty is screaming, the dashboard looks like an EKG having a panic attack, and someone in `#incidents` just typed *"maybe we should restart the box?"*

Do not restart the box. Restarting destroys the crime scene and guarantees you will be back here next Tuesday.

First, burn this full-stack latency budget into your brain so you always know **which layer** is mathematically capable of producing the spike you are seeing.

<div class="diagram-card">
  <img src="assets/ch16-wire-to-wire-map.svg" alt="Wire-to-wire nanosecond map from NIC PHY through kernel or kernel-bypass to user-space C11 and back to wire">
  <div class="diagram-caption">Every nanosecond from fiber to C11 and back — and the exact spots where our six 3 AM villains strike.</div>
</div>

Next, keep the **3 AM Triage Decision Tree** taped next to your monitor. The *shape* of a latency spike narrows down the culprit before you even type your second command:

<div class="diagram-card">
  <img src="assets/ch16-triage-tree.svg" alt="3 AM Latency Triage Decision Tree mapping symptom shapes to Linux and perf commands">
  <div class="diagram-caption">Step 1: Classify the shape of the pain. Step 2: Run the exact counter. Step 3: Look like a wizard.</div>
</div>

Let's open six body bags. Every single one of these is a real production incident that has ruined an engineer's weekend.

---

## Autopsy #1 — The 40 ms API That Never Timed Out

### Symptom
A brand-new C11 internal RPC gateway has **~180 µs** latency in unit tests, **~40.2 ms** P50 in staging, and **zero errors**. Not 38 ms. Not 47 ms. An eerily flat wall at **40 ms**.

### Red Herring
The team spends two hours profiling JSON parsing, blaming the load balancer, and arguing about switching from `epoll` to `io_uring`. CPU utilization on both client and server is **0.4%**.

### Exact Linux / `perf` Command
```bash
# Capture microsecond deltas between write packets and ACKs on port 9000
sudo tcpdump -i eth0 -nn -ttt 'tcp port 9000'
# Or inspect live socket flags — look for missing 'nodelay'
ss -tin '( dport = :9000 or sport = :9000 )'
```
In `tcpdump`, you see a tiny 16-byte header packet leave at `00.000000`, total dead silence for **`00.040012` seconds**, a bare ACK from the peer, and *then* the 120-byte body finally leaves.

### Root Cause
**Nagle's Algorithm + TCP Delayed ACK = The 40 ms Standoff.**
The sender called `write()` twice (`write(fd, header, 16); write(fd, body, 120);`). Because the first tiny segment wasn't ACKed yet, **Nagle** held the second `write()` hostage waiting for an ACK. Meanwhile, the receiver's Linux TCP stack held the ACK hostage for **40 ms** (`TCP_DELACK_MIN`, `HZ/25`) waiting for a reply packet to piggyback on. Two polite algorithms staring at each other in an empty room for 40,000,000 nanoseconds.

### 3-Line Fix
```c
// 1. Disable Nagle on the TCP socket
int one = 1;
setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
// 2. Even better: coalesce header + body into one syscall with writev()
```

> **Autopsy Lesson:** Whenever you see a suspiciously crisp **40 ms** (Linux) or **200 ms** (BSD/Windows) latency floor on a low-CPU TCP service, stop profiling your code and check `TCP_NODELAY` before you even pour coffee.

---

## Autopsy #2 — The 2-Thread Counter 10× Slower Than 1 Thread

### Symptom
A telemetry aggregator tracks per-worker packet counts in a shared `struct worker_stats stats[8]`. Running **1 thread** processes 45M packets/sec. Scaling to **2 threads** drops total throughput to **4.2M packets/sec** — literally **10× slower** with twice the hardware.

### Red Herring
*"Must be lock contention!"* — except there are **no locks**. Each thread only increments its own `stats[tid].rx_packets++`. Someone suggests rewriting the whole thing in lock-free atomics (which would make it even worse).

### Exact Linux / `perf` Command
```bash
# Catch cache-line ping-pong red-handed (requires Intel PEBS / AMD IBS)
sudo perf c2c record -F 60000 -a -- sleep 10
sudo perf c2c report --stdio -g none
```
Look at the **Shared Data Cache Line Table**: one single 64-byte address shows **94% `Tot Hitm`** (Hit Modified — another core's dirty L1/L2 cache line had to be invalidated and shipped across the interconnect on every single increment).

### Root Cause
**False Sharing.**
`stats[0]` and `stats[1]` are 8 bytes each, so they sit **side by side inside the exact same 64-byte cache line**. Under MESI/MESIF cache coherence, Core 0's `++` issues an **RFO (Read For Ownership)** that invalidates Core 1's copy; Core 1's `++` immediately steals it back. Your two 4 GHz cores are playing high-speed ping-pong with a single cache line across the L3/UPI fabric instead of doing work.

### 3-Line Fix
```c
#include <stdalign.h>
struct worker_stats {
    alignas(64) uint64_t rx_packets; // or _Alignas(64) in strict C11
    uint64_t rx_bytes;               // own private 64B cache line!
};
```
*(Bonus ninja note: on modern Intel/AMD servers with adjacent-line spatial prefetchers, aligning hot cross-core structs to **128 bytes** prevents the prefetcher from dragging your neighbor's line in anyway.)*

> **Autopsy Lesson:** Your C struct has logical fields; your CPU only understands **64-byte cache lines**. If two cores write within 64 bytes of each other, you accidentally built a hardware mutex.

---

## Autopsy #3 — The "Idle" Market-Data Feed With 200 µs P99.9 Spikes

### Symptom
During peak market volume (100k msgs/sec), a pinned C11 feed handler hits a gorgeous **3.2 µs P99.9**. During quiet midday lulls (20 msgs/sec), P99.9 mysteriously explodes to **210 µs**. The faster the market moves, the faster your code runs; the quieter it gets, the worse your tail becomes.

### Red Herring
*"Maybe the L1 instruction cache is getting cold!"* Cold caches cost ~100–400 ns, not **200,000 ns**. Something is putting your core into a literal coma.

### Exact Linux / `perf` Command
```bash
# 1. Check CPU deep sleep residency (C6 / Poll / Busy%)
sudo turbostat --quiet --show Core,CPU,Busy%,Bzy_MHz,IRQ,POLL,C1%,C6% -i 1

# 2. Watch NIC interrupts landing on your "isolated" trading core
watch -n 1 "grep -E 'CPU|eth0' /proc/interrupts"
```
`turbostat` prints **`C6 = 98.4%`** on your feed-handler core during lulls, and `/proc/interrupts` shows `eth0-TxRx-0` firing on the exact same core where your app runs.

### Root Cause
**C6 Deep-Sleep Wakeup Latency + Unpinned NIC SoftIRQ.**
When the feed goes quiet for a few milliseconds, the CPU saves power by flushing L1/L2 and parking the core in **C6** (power-gated). When the next market tick finally arrives, waking the silicon back to C0 takes **~80–150 µs**, *plus* an unpinned NIC interrupt (`NET_RX` SoftIRQ) hijacks the core to process unrelated packets before your thread even resumes.

### 3-Line Fix
```c
// Pin PM QoS to 0 µs DMA latency (keep fd open for process lifetime!)
int32_t zero = 0;
int qos_fd = open("/dev/cpu_dma_latency", O_WRONLY);
write(qos_fd, &zero, sizeof(zero));
```
Pair with kernel boot params (`isolcpus=2-5 nohz_full=2-5 rcu_nocbs=2-5 intel_idle.max_cstate=0 processor.max_cstate=1`) and move NIC IRQs off those cores via `/proc/irq/<N>/smp_affinity_list` (stop `irqbalance` first!).

> **Autopsy Lesson:** Power-saving features are great for laptops and lethal for tail latency. A core sleeping in C6 has to wake up, re-power its PLL, and refill its caches while your competitor already filled the order.

---

## Autopsy #4 — The 150 ms Freeze Every 60 Seconds

### Symptom
An in-memory C11 order-state service runs at **15 µs P99** for 59.8 seconds, then **completely freezes for 150–220 ms** like clockwork every 60 seconds. Every client times out in unison.

### Red Herring
*"Must be disk `fsync()` blocking the main thread!"* — except the snapshot writer runs in a separate child process spawned via `fork()` specifically so it *wouldn't* block the parent.

### Exact Linux / `perf` Command
```bash
# 1. Watch clone/fork syscall duration and page faults in real time
sudo perf trace -p $(pidof orderd) -e clone,fork,vfork --duration 1.0

# 2. Check Transparent Huge Page (THP) splits and direct compaction stalls
grep -E 'thp_split|compact_stall|pgfault' /proc/vmstat
```
Every 60 seconds, `fork()` itself stalls the parent for **45 ms**, followed by a tsunami of **`thp_split_page`** and minor page faults lasting another **120 ms**.

### Root Cause
**`fork()` Copy-on-Write (CoW) Page-Table Copy + Transparent Huge Page (THP) CoW Amplification.**
Calling `fork()` on a 32 GB resident process forces the kernel to duplicate tens of megabytes of 4 KB page-table entries synchronously inside `fork()`—and then trigger a storm of **Copy-on-Write (CoW)** faults the moment the parent mutates hot pages. Worse, when **THP** is set to `always`, CoW faults on 2 MB pages trigger `thp_split_pmd` splits (and background memory **compaction stalls** trying to rebuild contiguous 2 MB pages), freezing your hot path!

### 3-Line Fix
```bash
# 1. Disable THP on latency-critical hosts (immediately + in grub)
echo never | sudo tee /sys/kernel/mm/transparent_hugepage/enabled
echo never | sudo tee /sys/kernel/mm/transparent_hugepage/defrag
```
And in C11: **never `fork()` a multi-gigabyte hot-path process**. Stream append-only journal records over a lock-free SPSC ring buffer to a dedicated non-forking writer thread (or pre-spawned helper process over shared memory).

> **Autopsy Lesson:** `fork()` is only "cheap" in textbooks with 4 MB processes. On a 32 GB low-latency server with THP enabled, `fork()` is a 150 ms stop-the-world GC pause wearing a POSIX trench coat.

---

## Autopsy #5 — The Silent UDP Packet Loss at 9:30:00 AM Open

### Symptom
At exactly **09:30:00.000 AM** (market open), the multicast market-data feed handler logs **142 sequence gaps** in the first 200 milliseconds. CPU is only 35%, the NIC link is 10 GbE with <5% utilization, and the switch reports **zero drops**.

### Red Herring
*"The exchange must be dropping packets!"* — until you call the exchange desk and they politely remind you that nobody else on the floor missed a single packet.

### Exact Linux / `perf` Command
```bash
# Check kernel UDP receive buffer errors (incrementing = YOUR socket overflowed!)
netstat -su | grep -iE 'packet receive errors|receive buffer errors'
# Cross-check with nstat and live Recv-Q saturation
nstat -az UdpInErrors UdpRcvbufErrors
ss -unap | grep feed_handler
```
`UdpRcvbufErrors` jumped by **+142** at 09:30:00. Meanwhile, `getsockopt(SO_RCVBUF)` shows your buffer is stuck at **425,984 bytes** even though your C code asked for **32 MB**!

### Root Cause
**Silent `SO_RCVBUF` Clamping by `net.core.rmem_max`.**
In Linux, `setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &val, sizeof(val))` **does not return an error** when you request more than `/proc/sys/net/core/rmem_max` (default ~212 KB). It silently clamps your buffer! During the 9:30 AM micro-burst (40,000 UDP packets in 15 ms), a 212 KB socket buffer overflows in **under 1 millisecond** while your thread is busy parsing a batch.

### 3-Line Fix
```bash
# 1. Raise the kernel ceiling first (sysctl.conf for persistence)
sudo sysctl -w net.core.rmem_max=67108864 net.core.netdev_max_backlog=16384
```
```c
// 2. Request 32 MB AND verify Linux actually gave it to you!
int want = 32 * 1024 * 1024, got = 0; socklen_t len = sizeof(got);
setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &want, sizeof(want));
getsockopt(fd, SOL_SOCKET, SO_RCVBUF, &got, &len); // assert(got >= want)
```
*(Also drain the socket in batches with `recvmmsg()` so you amortize syscall overhead during bursts.)*

> **Autopsy Lesson:** Linux `setsockopt(SO_RCVBUF)` is the most passive-aggressive syscall in POSIX — it smiles, returns `0`, and silently caps you at 212 KB. Always verify with `getsockopt()`.

---

## Autopsy #6 — The Dual-Socket Upgrade That Made Latency Worse

### Symptom
Operations upgrades your matching engine from a 1-socket 16-core box to a shiny new **2-socket 64-core EPYC/Xeon beast**. Instead of getting faster, P50 latency jumps **+35%** and P99.9 **doubles**.

### Red Herring
*"New CPU architecture must have slower single-thread IPC!"* — nope, the new cores actually clock 400 MHz *higher*.

### Exact Linux / `perf` Command
```bash
# 1. Find which NUMA node owns your NIC
cat /sys/class/net/eth0/device/numa_node   # -> prints: 1

# 2. Check where your process's memory pages actually live!
numastat -p $(pidof matcher)
```
`numastat` reveals the punchline: **Node 0: 16,384 MB | Node 1: 12 MB**. Your NIC and pinned worker threads are all running on **Socket 1**, while 100% of the order-book arena lives on **Socket 0**.

### Root Cause
**NUMA First-Touch Misplacement.**
Linux allocates physical RAM on whichever NUMA node executes the **first write** to a page (the *first-touch policy*). During startup, `main()` ran on Socket 0, called `mmap()` + `memset(book, 0, 16GB)` to pre-fault the order book, and *then* spawned worker threads pinned to Socket 1 (next to the NIC). Every L3 cache miss now crosses the inter-socket UPI/xGMI interconnect — adding **+60–120 ns** per miss and saturating inter-socket bandwidth.

### 3-Line Fix
```c
// Option A: Pin the thread to the NIC's NUMA node BEFORE touching memory!
// Option B: Launch cleanly pinned to Socket 1's CPUs AND local RAM:
//   numactl --cpunodebind=1 --membind=1 ./matcher
// Inside C11 (with libnuma or mbind()):
//   touch/memset the arena ONLY from the pinned worker thread on Node 1.
```

> **Autopsy Lesson:** Buying a second CPU socket without NUMA awareness is like buying a second kitchen across the street and storing all your knives there. Always co-locate **NIC + IRQ + Worker Thread + First-Touch Memory** on the exact same NUMA node.

---

## The Systems Ninja's Final Oath

You now own the entire stack — from a single speculative branch inside the Reorder Buffer, up through L1/L2/L3 and MESI cache lines, across Linux's page tables, scheduler, and `epoll`/`io_uring` rings, all the way out the NIC's PCIe DMA engine onto fiber.

The next time someone in a design review says *"eh, the compiler and the OS will probably handle that,"* you don't have to argue. You can just smile, open a terminal, run one `perf` command, and show them the exact nanosecond where reality disagreed.

Now flip to the **Appendix** — print it, laminate it, and keep it on your desk for 3 AM incidents and interviews.
