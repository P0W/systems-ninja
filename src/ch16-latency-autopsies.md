# Chapter 16 — Six 3 AM Latency Autopsies

> *"Have we tried rebooting the box before anyone runs `perf`?"*  
> — **Famous Last Words in `#incidents` at 03:07 AM**

You have spent fifteen chapters learning how silicon pipelines speculate, how cache lines play violent ping-pong across sockets, how the Linux kernel secretly schedules, faults, and buffers behind your back, and how to measure physical truth instead of comforting statistical propaganda.

Now it is **3:07 AM**. PagerDuty is screaming, the dashboard looks like an EKG mid-defibrillation, and someone in `#incidents` just typed *"maybe we should reboot the box?"*

Slap their hand off the keyboard. Rebooting destroys the crime scene and guarantees you will be back in this exact Zoom room next Tuesday.

First, burn this full-stack latency budget into your cortex so you always know **which layer** is mathematically capable of producing the crime you are staring at.

<div class="diagram-card">
  <img src="assets/ch16-wire-to-wire-map.svg" alt="Wire-to-wire nanosecond map from NIC PHY through kernel or kernel-bypass to user-space C11 and back to wire">
  <div class="diagram-caption">Every nanosecond from fiber to C11 and back — with pushpins marking the exact alleys where our six 3 AM villains mug your P99.9.</div>
</div>

Next, tape the **3 AM Triage Decision Tree** next to your monitor. The *shape* of a latency spike gives away the murderer before you even finish typing your second command:

<div class="diagram-card">
  <img src="assets/ch16-triage-tree.svg" alt="3 AM Latency Triage Decision Tree mapping symptom shapes to Linux and perf commands">
  <div class="diagram-caption">Step 1: Identify the shape of the pain. Step 2: Run the exact counter. Step 3: Quietly look like a wizard while everyone else blames "the network."</div>
</div>

Let's unzip six body bags. Every single one of these is a real production incident that has ruined an engineer's weekend.

---

## Autopsy #1 — The 40 ms API That Never Timed Out

### Symptom
A brand-new C11 internal RPC gateway hits **~180 µs** in unit tests, **~40.2 ms** P50 in staging, and **zero errors**. Not 38 ms. Not 47 ms. An eerily ruler-flat wall at **40 ms**.

### Red Herring
The team burns two hours profiling JSON parsing, accusing the load balancer of treason, and debating a rewrite from `epoll` to `io_uring`. Meanwhile, CPU utilization on both client and server is lounging at **0.4%**.

### Exact Linux / `perf` Command
```bash
# Capture microsecond deltas between write packets and ACKs on port 9000
sudo tcpdump -i eth0 -nn -ttt 'tcp port 9000'
# Or catch the app (not) setting it at connect time (ss won't show TCP_NODELAY, so don't bother asking)
sudo strace -f -e trace=setsockopt -p $(pidof rpc_gateway)
```
In `tcpdump`, a tiny 16-byte header packet leaves at `00.000000`, followed by **`00.040012` seconds** of dead archaeological silence, a bare ACK from the peer, and *then* the 120-byte body finally strolls onto the wire.

### Root Cause
**Nagle's Algorithm + TCP Delayed ACK = The 40 ms Standoff.**
The sender called `write()` twice (`write(fd, header, 16); write(fd, body, 120);`). Because the first tiny segment wasn't ACKed yet, **Nagle** held the second `write()` hostage waiting for an ACK. Meanwhile, the receiver's Linux TCP stack held the ACK hostage for **40 ms** (`TCP_DELACK_MIN`, `HZ/25`) waiting for a reply packet to piggyback on. Two relentlessly polite 1984 algorithms staring at each other in an empty hallway for 40,000,000 nanoseconds.

### 3-Line Fix
```c
// 1. Disable Nagle on the TCP socket
int one = 1;
setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
// 2. Even better: coalesce header + body into one syscall with writev()
```

> **Autopsy Lesson:** Whenever a low-CPU TCP service slams into a suspiciously crisp **40 ms** (Linux's favorite, though it can stretch to 200) or **200 ms** (BSD/Windows) floor, stop profiling your code and check `TCP_NODELAY` before you even reach for the coffee pot.

---

## Autopsy #2 — The 2-Thread Counter 10× Slower Than 1 Thread

### Symptom
A telemetry aggregator tracks per-worker packet counts in a shared `struct worker_stats stats[8]`. Running **1 thread** chews through 45M packets/sec. Scaling to **2 threads** craters total throughput to **4.2M packets/sec** — congratulations, you just paid for twice the hardware to run **10× slower**.

### Red Herring
*"Gotta be lock contention!"* — except there are **no locks**. Each thread only touches its own `stats[tid].rx_packets++`. Someone confidently proposes rewriting the counters in lock-free atomics (which would light the remaining performance on fire).

### Exact Linux / `perf` Command
```bash
# Catch cache-line ping-pong red-handed (requires Intel PEBS / AMD IBS)
sudo perf c2c record -F 60000 -a -- sleep 10
sudo perf c2c report --stdio -g none
```
Check the **Shared Data Cache Line Table**: one single 64-byte address screams **94% `Tot Hitm`** (Hit Modified — another core's dirty L1/L2 cache line had to be invalidated and FedExed across the interconnect on every single increment).

### Root Cause
**False Sharing.**
`stats[0]` and `stats[1]` are 8 bytes each, so they live **cheek-to-cheek inside the exact same 64-byte cache line**. Under MESI/MESIF cache coherence, Core 0's `++` broadcasts an **RFO (Read For Ownership)** that nukes Core 1's copy; Core 1's `++` immediately steals it right back. Your two 4 GHz cores are playing furious ping-pong with one cache line across the L3/UPI fabric instead of doing actual work.

### 3-Line Fix
```c
#include <stdalign.h>
struct worker_stats {
    alignas(64) uint64_t rx_packets; // or _Alignas(64) in strict C11
    uint64_t rx_bytes;               // own private 64B cache line!
};
```
*(Bonus ninja note: on modern Intel/AMD servers with adjacent-line spatial prefetchers, aligning hot cross-core structs to **128 bytes** stops the prefetcher from nosily dragging your neighbor's cache line in anyway.)*

> **Autopsy Lesson:** Your C struct has logical fields; your CPU only speaks **64-byte cache lines**. If two cores write within 64 bytes of each other, you accidentally built a hardware mutex with none of the honesty.

---

## Autopsy #3 — The "Idle" Market-Data Feed With 200 µs P99.9 Spikes

### Symptom
During peak market volume (100k msgs/sec), a pinned C11 feed handler nails a gorgeous **3.2 µs P99.9**. During sleepy midday lulls (20 msgs/sec), P99.9 mysteriously detonates to **210 µs**. The busier the market gets, the faster your code runs; the quieter it gets, the worse your tail bleeds.

### Red Herring
*"Maybe the L1 instruction cache is going cold!"* Cold caches cost ~100–400 ns, not **200,000 ns**. Something isn't cooling your cache—something is putting your silicon into a medically induced coma.

### Exact Linux / `perf` Command
```bash
# 1. Check CPU deep sleep residency (C6 / Poll / Busy%)
sudo turbostat --quiet --show Core,CPU,Busy%,Bzy_MHz,IRQ,POLL,C1%,C6% -i 1

# 2. Watch NIC interrupts landing on your "isolated" trading core
watch -n 1 "grep -E 'CPU|eth0' /proc/interrupts"
```
`turbostat` prints **`C6 = 98.4%`** on your feed-handler core during lulls, and `/proc/interrupts` shows `eth0-TxRx-0` cheerfully stomping on the exact same core where your app is supposed to be alone.

### Root Cause
**C6 Deep-Sleep Wakeup Latency + Unpinned NIC SoftIRQ.**
When the feed goes quiet for a few milliseconds, the CPU decides to save the planet by flushing L1/L2 and power-gating the core into **C6**. When the next market tick finally arrives, dragging the silicon back to C0 costs **~80–150 µs**, *plus* an unpinned NIC interrupt (`NET_RX` SoftIRQ) hijacks the core to babysit unrelated packets before your thread even wakes up.

### 3-Line Fix
```c
// Pin PM QoS to 0 µs DMA latency (keep fd open for process lifetime!)
int32_t zero = 0;
int qos_fd = open("/dev/cpu_dma_latency", O_WRONLY);
write(qos_fd, &zero, sizeof(zero));
```
Pair with kernel boot params (`isolcpus=2-5 nohz_full=2-5 rcu_nocbs=2-5 intel_idle.max_cstate=0 processor.max_cstate=1`) and evict NIC IRQs from those cores via `/proc/irq/<N>/smp_affinity_list` (kill `irqbalance` first, or it will helpfully undo your work 10 seconds later!).

> **Autopsy Lesson:** Power-saving features are wonderful on an airplane laptop and fatal on a trading box. A core napping in C6 has to wake up, re-lock its PLL, and refill its caches while your competitor already filled the order and booked the P&L.

---

## Autopsy #4 — The 150 ms Freeze Every 60 Seconds

### Symptom
An in-memory C11 order-state service hums along at **15 µs P99** for 59.8 seconds, then **turns into a statue for 150–220 ms** like a Swiss watch every 60 seconds. Every client times out in synchronized horror.

### Red Herring
*"Gotta be disk `fsync()` blocking the main thread!"* — except the snapshot writer runs in a separate child process spawned via `fork()` specifically so it *wouldn't* block the parent. Look how clever that architecture diagram was.

### Exact Linux / `perf` Command
```bash
# 1. Watch clone/fork syscall duration and page faults in real time
sudo perf trace -p $(pidof orderd) -e clone,fork,vfork --duration 1.0

# 2. Count orderd's own page faults in 10 ms slices, straight through the freeze (--no-inherit: the forked kid has its own rap sheet)
sudo perf stat --no-inherit -I 10 -e minor-faults -p $(pidof orderd)

# 3. Diff the host-wide THP split and compaction counters before vs. after the freeze
grep -E 'thp_split|compact_stall' /proc/vmstat
```
Every 60 seconds, `fork()` itself freezes the parent for **45 ms**, immediately followed by a tsunami of `orderd` minor page faults lasting another **120 ms**, while the host-wide **`thp_split_pmd`** counter jumps across the same window.

### Root Cause
**`fork()` Copy-on-Write (CoW) Page-Table Copy + Transparent Huge Page (THP) CoW Amplification.**
Calling `fork()` on a 32 GB resident process forces the kernel to duplicate tens of megabytes of 4 KB page-table entries synchronously inside `fork()`—and then unleashes a hailstorm of **Copy-on-Write (CoW)** faults the microsecond the parent mutates hot pages. Worse, with **THP** set to `always`, CoW faults on 2 MB pages trigger `thp_split_pmd` splits, shattering each huge mapping into 512 ordinary entries. The *next* huge-page allocation can then stall on **memory compaction** while the kernel frantically shuffles RAM to find a contiguous 2 MB. Your hot path pays for both.

### 3-Line Fix
**Never `fork()` a multi-gigabyte hot-path process.** Stream append-only journal records over a lock-free SPSC ring buffer to a dedicated non-forking writer thread (or a pre-spawned helper process over shared memory).

Only *after* the `fork()` is dead, disable THP to kill split and compaction stalls. Do it while still forking and you've handed `fork()` 512× more page-table entries to photocopy per huge page. Congratulations.
```bash
# Disable THP (persist it in grub too), THEN restart the service: existing huge pages don't evict themselves
echo never | sudo tee /sys/kernel/mm/transparent_hugepage/enabled
echo never | sudo tee /sys/kernel/mm/transparent_hugepage/defrag
```

> **Autopsy Lesson:** `fork()` is only "cheap" in 1978 textbooks with 4 MB processes. On a 32 GB low-latency server with THP enabled, `fork()` is a 150 ms stop-the-world GC pause wearing a POSIX trench coat.

---

## Autopsy #5 — The Silent UDP Packet Loss at 9:30:00 AM Open

### Symptom
At **09:30:00.000 AM** sharp (market open), the multicast market-data feed handler logs **142 sequence gaps** in the first 200 milliseconds. CPU is sitting at 35%, the 10 GbE NIC is under 5% utilization, and the switch swears it had **zero drops**.

### Red Herring
*"The exchange must be dropping packets!"* — right up until you call the exchange desk and they politely inform you that literally nobody else on the street missed a single tick. Awkward.

### Exact Linux / `perf` Command
```bash
# Check kernel UDP receive buffer errors (host/netns-wide: SOMEBODY's socket overflowed!)
netstat -su | grep -iE 'packet receive errors|receive buffer errors'
# Cross-check with nstat and live Recv-Q saturation
nstat -az UdpInErrors UdpRcvbufErrors
ss -uanpm | grep -A1 feed_handler   # Recv-Q piling up, or 'd<N>' drops in skmem = it's YOU
```
`UdpRcvbufErrors` jumped by **+142** at 09:30:00. Meanwhile, `getsockopt(SO_RCVBUF)` reveals your buffer is capped at **425,984 bytes** even though your C code proudly requested **32 MB**.

### Root Cause
**Silent `SO_RCVBUF` Clamping by `net.core.rmem_max`.**
In Linux, `setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &val, sizeof(val))` **does not return an error** when you ask for more than `/proc/sys/net/core/rmem_max` (default ~212 KB). It just smiles, returns `0`, and quietly clamps your buffer. During the 9:30 AM micro-burst (40,000 UDP packets in 15 ms), a 212 KB socket buffer overflows in **under 1 millisecond** while your thread is busy parsing a batch.

### 3-Line Fix
```bash
# 1. Raise the kernel ceiling first (sysctl.conf for persistence)
sudo sysctl -w net.core.rmem_max=67108864 net.core.netdev_max_backlog=16384
```
```c
// 2. Request 32 MB AND verify Linux actually gave it to you!
int want = 32 * 1024 * 1024, got = 0; socklen_t len = sizeof(got);
if (setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &want, sizeof(want)) < 0 ||
    getsockopt(fd, SOL_SOCKET, SO_RCVBUF, &got, &len) < 0 ||
    got < 2 * want) return -1; // Linux clamps first, THEN doubles. got == want means you got half!
```
*(Also drain the socket in batches with `recvmmsg()` so you amortize syscall overhead during bursts.)*

> **Autopsy Lesson:** Linux `setsockopt(SO_RCVBUF)` is the most passive-aggressive syscall in POSIX — it nods politely, returns `0`, and silently locks you at 212 KB. Always cross-examine it with `getsockopt()`.

---

## Autopsy #6 — The Dual-Socket Upgrade That Made Latency Worse

### Symptom
Operations upgrades your matching engine from a 1-socket 16-core box to a shiny new **2-socket 64-core EPYC/Xeon monster**. Instead of flying, P50 latency jumps **+35%** and P99.9 **doubles**. Hardware purchasing is now hiding under their desks.

### Red Herring
*"New CPU architecture must have weaker single-thread IPC!"* — nope, pin the same single-threaded benchmark to one socket and the new cores smoke the old ones.

### Exact Linux / `perf` Command
```bash
# 1. Find which NUMA node owns your NIC
cat /sys/class/net/eth0/device/numa_node   # -> prints: 1

# 2. Check where your process's memory pages actually live!
numastat -p $(pidof matcher)
```
`numastat` delivers the punchline: **Node 0: 16,384 MB | Node 1: 12 MB**. Your NIC and pinned worker threads all live on **Socket 1**, while 100% of the order-book arena lives across the bridge on **Socket 0**.

### Root Cause
**NUMA First-Touch Misplacement.**
Linux allocates physical RAM on whichever NUMA node performs the **first write** to a page (the *first-touch policy*). During startup, `main()` ran on Socket 0, called `mmap()` + `memset(book, 0, 16GB)` to pre-fault the order book, and *then* spawned worker threads pinned to Socket 1 (next to the NIC). Every L3 cache miss now commutes across the inter-socket UPI/xGMI interconnect — slapping **+60–120 ns** onto every miss and choking inter-socket bandwidth.

### 3-Line Fix
```c
// Option A: Pin the thread to the NIC's NUMA node BEFORE touching memory!
// Option B: Launch cleanly pinned to Socket 1's CPUs AND local RAM:
//   numactl --cpunodebind=1 --membind=1 ./matcher
// Inside C11 (with libnuma or mbind()):
//   touch/memset the arena ONLY from the pinned worker thread on Node 1.
```

> **Autopsy Lesson:** Buying a second CPU socket without NUMA awareness is like buying a second kitchen across the street and keeping all your knives over there. Always co-locate **NIC + IRQ + Worker Thread + First-Touch Memory** on the exact same NUMA node.

---

## The Systems Ninja's Final Oath

You now own the entire vertical stack — from a single speculative branch inside the Reorder Buffer, up through L1/L2/L3 and MESI cache lines, across Linux's page tables, scheduler, and `epoll`/`io_uring` rings, all the way out the NIC's PCIe DMA engine onto glass fiber.

The next time someone in a design review waves their hands and says *"eh, the compiler and the OS will probably take care of that,"* don't bother arguing. Just smile, open a terminal, run one `perf` command, and show them the exact nanosecond where reality filed a formal objection.

Now flip to the **Appendix** — print it, laminate it, and keep it within arm's reach for 3 AM incidents and hostile interviews.
