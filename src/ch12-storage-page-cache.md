# Chapter 12 — Disks Are Liars and `fsync` Has Trust Issues

## The 3 AM Crime Scene

A power supply pops in rack 4. The server reboots cleanly—and your production config file (`routes.json`) is **0 bytes long**. Your app won't start.

"Impossible!" says the on-call engineer. "Our code calls `open(O_TRUNC)`, `write()`, and `close()`! The write returned success *ten minutes* before the power died!"

Welcome to Linux storage: **`write()` does not write to disk**. It copies bytes into kernel RAM (the **Page Cache**) and immediately returns success while the kernel lazily schedules disk flushes later. Worse, even if you *did* flush the file, without a temp-file + `fsync()` + `rename()` + **parent directory `fsync()`**, a power cut can leave you with a truncated file, garbage bytes, or a vanished filename.

> **The Street Analogy:**
> * **`write()`** is handing a sticky note to your assistant ("Sure boss, I'll file this later!"). If the office loses power before they walk to the filing cabinet, the note is gone.
> * **`fsync()`** is grabbing your assistant by the shoulders, walking them to the steel filing cabinet, and watching them lock the drawer—*plus* verifying the cabinet didn't secretly hide the file in a cardboard box on top (a drive's volatile DRAM write cache).
> * **Zero-copy `sendfile()`** is telling the mailroom to wheel the filing cabinet straight to the loading dock instead of photocopying every page onto your desk first.

---

## 12.1 The Linux Page Cache & Writeback Storms

Every normal `read()` and `write()` flows through the **Linux Page Cache** in RAM. Hot reads finish in ~1 µs without touching storage, and writes return immediately while dirty pages pile up in RAM.

Until they hit the wall:
* **`vm.dirty_background_ratio` (default 10% of available RAM):** Kernel `kworker` flusher threads wake up and write dirty pages in the background.
* **`vm.dirty_ratio` (default 20%):** **Hard throttle.** Your process's next `write()` *blocks synchronously* inside the kernel while the disk frantically drains gigabytes of queued dirty pages—causing sudden **500 ms+ tail-latency spikes** out of nowhere.

On a 256 GB server, 10% is **25.6 GB** of sudden writeback! Tune `vm.dirty_background_bytes` and `vm.dirty_bytes` (e.g., 64 MB / 256 MB) so flushes stay small and smooth.

<div class="diagram-card">
  <img src="assets/ch12-page-cache-dirty.svg" alt="Linux page cache dirty thresholds, background writeback, hard throttling, and O_DIRECT bypass">
  <div class="diagram-caption">When dirty pages hit vm.dirty_ratio, the kernel punishes your writer directly. Databases often use O_DIRECT to bypass the page cache and control flushing themselves.</div>
</div>

---

## 12.2 `fsync()`, `fdatasync()`, `O_DIRECT`, and NVMe Multi-Queue

Storage hardware has **two layers of volatile RAM** between your `write()` and actual NAND flash: the OS Page Cache *and* the drive's onboard DRAM write cache.

* **`fsync(fd)`** flushes dirty data pages *and* all inode metadata (timestamps, size, permissions), then issues a storage cache flush (`NVMe FLUSH` / `FUA`) to push bytes past volatile drive DRAM onto non-volatile NAND.
* **`fdatasync(fd)`** skips non-essential metadata (like `mtime`/`atime`) when the file's size hasn't changed—cutting IOPS in half for pre-allocated write-ahead logs (WALs).
* **Parent Directory `fsync`:** `rename("cfg.tmp", "cfg.json")` is atomic in RAM, *not* durable on disk until you `open(".", O_RDONLY | O_DIRECTORY)` and `fsync(dir_fd)`!
* **`O_DIRECT`:** Bypasses the Page Cache completely (DMA straight between your user buffer and the NVMe drive). The catch: your **buffer pointer, file offset, and transfer length** must all be aligned to the drive's logical block size (typically **512 B or 4096 B**—use `posix_memalign(&buf, 4096, len)`).
* **NVMe Multi-Queue:** Unlike legacy SATA/AHCI (1 single queue of 32 commands protected by a lock), NVMe exposes up to **64K Submission/Completion queue pairs**—one lock-free queue per CPU core—scaling linearly across cores.

<div class="diagram-card">
  <img src="assets/ch12-fsync-crash-safety.svg" alt="Four-step crash-safe file update protocol and volatile cache layers from RAM to NAND">
  <div class="diagram-caption">Durability is a chain: temp file → fsync(file) → rename() → fsync(parent_dir). Break any link and power loss wins.</div>
</div>

---

## 12.3 Zero-Copy I/O: `sendfile()` and `splice()`

Serving a 1 GB file over a socket with a `read()`/`write()` loop wastes **4 data copies** (Disk → Page Cache → User Buffer → Socket Buffer → NIC) and **4 context switches** per chunk—burning CPU cache and memory bandwidth on bytes your code never even inspects.

`sendfile(sock_fd, file_fd, &offset, count)` keeps the bytes inside kernel space. On NICs with **Scatter-Gather DMA (SG-DMA)**, the kernel doesn't even copy from the Page Cache to the socket buffer—it just passes page descriptors (`pointer + length`) and lets the NIC DMA directly out of the Page Cache! For arbitrary fd-to-fd zero-copy (like proxying socket ↔ socket), Linux provides `splice()` using an in-kernel pipe as the zero-copy conduit.

<div class="diagram-card">
  <img src="assets/ch12-zero-copy-sendfile.svg" alt="Comparison of traditional read/write 4-copy path versus zero-copy sendfile with scatter-gather DMA">
  <div class="diagram-caption">sendfile() eliminates both CPU memcpys and halves context switches. (Note: user-space TLS needs to encrypt bytes, unless you offload to kernel TLS / kTLS.)</div>
</div>

### The Proof: Crash-Safe Atomic File Save (C11 / POSIX)

```c
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>

int atomic_save(const char *dir, const char *tmp, const char *dst,
                const void *buf, size_t len) {
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) return -1;

    const char *p = (const char *)buf;
    for (size_t off = 0; off < len; ) {
        ssize_t n = write(fd, p + off, len - off);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) { close(fd); unlink(tmp); return -1; }
        off += (size_t)n;
    }
    int sync_rc = fsync(fd);                             // 1. Data durable
    int close_rc = close(fd);                            // Always close! Never short-circuit!
    if (sync_rc < 0 || close_rc < 0) { unlink(tmp); return -1; }

    if (rename(tmp, dst) < 0) { unlink(tmp); return -1; } // 2. Atomic swap (same FS!)

    int dfd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dfd < 0) return -1;
    int rc = fsync(dfd);                                 // 3. Dir entry durable
    close(dfd);
    return rc;
}
```

### `O_DIRECT` Alignment: Broken vs. Fixed

```c
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdlib.h>
#include <unistd.h>

// broken — stack buffer isn't 4096-byte aligned and 100 bytes isn't a sector
// multiple; Linux rejects write() with EINVAL!
ssize_t bad_direct_write(int fd) {
    char buf[100] = "hello";
    return write(fd, buf, sizeof(buf));
}

// fixed — 4096-byte aligned buffer and sector-multiple size for O_DIRECT
ssize_t good_direct_write(int fd) {
    void *buf = NULL;
    if (posix_memalign(&buf, 4096, 4096) != 0) return -1;
    ssize_t n = write(fd, buf, 4096);
    free(buf);
    return n;
}
```

---

## Chapter 12 Pocket Summary

* **`write()` only writes to RAM (the Page Cache).** Tune `vm.dirty_background_bytes` / `vm.dirty_bytes` to prevent sudden writeback latency storms.
* **Crash-safe file replacement requires 4 steps:** write temp file → `fsync(file)` → `rename()` → `fsync(parent_dir)`. Use `fdatasync()` for fixed-size WAL appends.
* **`O_DIRECT` bypasses the Page Cache** for predictable database I/O, but demands sector-aligned buffers, offsets, and lengths (typically 4096 bytes).
* **Use `sendfile()` / `splice()`** to move bulk bytes between files and sockets without dragging them through user-space RAM.
