# Chapter 12 — Disks Are Liars and `fsync` Has Trust Issues

> *"Yes, `write()` returned `0` errors. No, I did not actually put your config file on the disk. Good luck with that power outage."*  
> — **The Linux Page Cache**

## The 3 AM Crime Scene

A power supply pops in rack 4. The server reboots cleanly—and your production routing config (`routes.json`) is now a pristine **0 bytes long**. Your app refuses to boot.

"Impossible!" insists the on-call engineer, waving the source code like a restraining order. "We call `open(O_TRUNC)`, `write()`, and `close()`! `write()` returned success *ten whole seconds* before the power died!"

Welcome to Linux storage, where **`write()` is a polite lie**. It does not write to disk; it drops your bytes into kernel RAM (the **Page Cache**) and immediately hands you a thumbs-up while the kernel procrastinates on actual disk I/O. Worse, even if you *had* flushed the file, skipping the temp-file + `fsync()` + `rename()` + **parent directory `fsync()`** ritual means a power cut can still reward you with a zero-byte file, half-written garbage, or a filename that vanished into the void.

> **The Street Analogy:**
> * **`write()`** is handing a sticky note to an intern who says, "Totally on it, boss!" and sets it on their desk. When the building loses power before they walk to the filing cabinet, your config file becomes folklore.
> * **`fsync()`** is grabbing the intern by the collar, marching them to the steel filing cabinet, and watching them lock the drawer—*plus* checking that the cabinet didn't sneakily stash the folder in a cardboard box on top (a drive's volatile DRAM write cache).
> * **Zero-copy `sendfile()`** is telling the mailroom to wheel the filing cabinet straight to the loading dock instead of photocopying every page onto your desk and then photocopying it *again* for the courier.

---

## 12.1 The Linux Page Cache & Writeback Storms

Every ordinary `read()` and `write()` detours through the **Linux Page Cache** in RAM. Hot reads finish in ~1 µs without ever waking the disk, and writes return instantly while dirty pages quietly accumulate like unwashed dishes in the sink.

Until the sink overflows and Linux loses its patience:
* **`vm.dirty_background_ratio` (default 10% of available RAM):** Kernel `kworker` flusher threads wake up and start draining dirty pages in the background.
* **`vm.dirty_ratio` (default 20%):** **Hard throttle.** Your process's next `write()` *blocks synchronously* inside the kernel while the drive gasps through gigabytes of backlog—gifting you sudden **500 ms+ tail-latency spikes** on a totally normal afternoon.

Do the math on a 256 GB server with mostly free/reclaimable RAM (that's what the ratios are a percentage *of*): up to **25.6 GB** of dirty data can pile up before background writeback even gets out of bed. That's a trigger, not one monster I/O, but your disk now has 25.6 GB of homework due. Replace the ratios with `vm.dirty_background_bytes` and `vm.dirty_bytes` (e.g., 64 MB / 256 MB) so flushes stay small, boring, and predictable.

<div class="diagram-card">
  <img src="assets/ch12-page-cache-dirty.svg" alt="Linux page cache dirty thresholds, background writeback, hard throttling, and O_DIRECT bypass">
  <div class="diagram-caption">Hit vm.dirty_ratio and the kernel stops being polite—it blocks your writer directly. That's why serious databases use O_DIRECT and fire the Page Cache altogether.</div>
</div>

---

## 12.2 Cracking Open a File Descriptor: `fd` → `struct file` → `inode` (and `dentry`)

Interviewers love asking *"What is a file descriptor, really—and why didn't `rm huge.log` free a single byte on my full disk?"* Most candidates blurt out *"it's a pointer to the file on disk!"* and immediately lose half their leverage in salary negotiations.

An `int fd` is **not** a file, and it is **not** an inode. It's a tiny array index into your process's private table, sitting at the front of Linux's **3-table VFS chain** (plus the `dentry` cache that actually remembers filenames):

<div class="diagram-card">
  <img src="assets/ch12-fd-file-inode.svg" alt="Linux 3-table VFS chain from per-process files_struct FD table to system-wide struct file open file descriptions, struct dentry filename cache, and struct inode with disk extents">
  <div class="diagram-caption">Three indirections, zero mystery: dup()/fork() share one struct file (and its f_pos cursor), a second open() creates a brand-new struct file with its own cursor, filenames live strictly in struct dentry, and disk blocks stay pinned until BOTH i_nlink and f_count hit zero.</div>
</div>

Crack open all four kernel structs and half of POSIX suddenly stops looking like black magic:

* **1. Per-Process FD Table (`struct files_struct`):** Lives inside your process (`task_struct->files`). Maps small integers (`0, 1, 2, 3, 4...`) to kernel `struct file *` pointers, and stores the **per-FD flag `FD_CLOEXEC`** (so `execve()` slams that specific descriptor shut without touching anyone else's).
* **2. System-Wide Open File Description (`struct file`):** Created fresh by every `open()` call. This is where **`f_pos` (the current read/write offset!)**, status flags (`O_RDONLY`, `O_NONBLOCK`, `O_APPEND`), and the reference count (`f_ref` on Linux 6.13+, formerly `f_count`) actually live.
  * Call **`dup()` / `dup2()`** or **`fork()`**? Both descriptors point to the **same `struct file`** (refcount ticks up). One process's `read()` or `lseek()` silently moves the other's cursor—which is why concurrent parent/child reads without `pread()`/`pwrite()` turn your log parser into modern art.
  * Call **`open()` a second time** on the same path? Linux mints a **second, independent `struct file`** with its own private `f_pos` and flags, pointing at the exact same underlying `inode`.
* **3. `struct inode` (VFS Metadata + Filesystem-Specific Extents):** The real identity of a file—`i_ino` (inode number), `i_mode` (permissions), `i_uid`/`i_gid`, `i_size`, `i_nlink` (hard link count), and timestamps; the enclosing filesystem-specific inode (e.g., `ext4_inode_info`) holds the **extent/block pointers** to actual disk sectors. Notice what is conspicuously absent: **there is NO filename inside `struct inode`!**
* **4. `struct dentry` (In-Memory Directory Entry Cache):** On disk, filenames live in the parent directory's data blocks; in RAM, `dentry` caches `"order.log" → struct inode *` (`d_inode`). Create a hard link (`link("order.log", "order_backup.log")`) and you've just added a second name pointing at the exact same inode `#4821` and bumped `i_nlink` from `1` to `2`.

> **The 3 AM Payoff (`rm` vs. `df`):**
> Your 80 GB `huge.log` fills `/var` to 100%, so you panic and run `unlink("huge.log")` (`rm`). The file disappears from `ls`, yet `df` still screams **100% FULL**. Why? `unlink()` only deletes the directory entry and decrements `i_nlink` (`1 → 0`). Linux refuses to reclaim the inode and its disk blocks until **both `i_nlink == 0` AND every live inode reference (`i_count`—including open `struct file`s and `mmap` mappings) drops to `0`**. As long as your logging daemon still holds `fd 3` open, those 80 GB stay pinned as an invisible ghost file (`lsof +L1` reveals it as `(deleted)`) until the daemon calls `close()`, restarts, or you truncate `/proc/<pid>/fd/3` in an emergency.

---

## 12.3 `fsync()`, `fdatasync()`, `O_DIRECT`, and NVMe Multi-Queue

Storage stacks hide **two separate layers of volatile RAM** between your `write()` and real NAND flash: the OS Page Cache *and* the drive's onboard DRAM write cache. Both suffer instant amnesia the moment the PSU dies.

* **`fsync(fd)`** flushes dirty data pages *and* all inode metadata (timestamps, size, permissions), then fires a storage cache flush (`NVMe FLUSH` / `FUA`) to shove those bytes past volatile drive DRAM onto non-volatile NAND.
* **`fdatasync(fd)`** skips non-essential metadata (like `mtime`/`atime`) when the file's size hasn't changed—so pre-allocated, pre-written write-ahead logs (WALs) can skip journaling a timestamp nobody asked for.
* **Parent Directory `fsync`:** `rename("cfg.tmp", "cfg.json")` is atomic in RAM, *not* durable on disk until you `open(".", O_RDONLY | O_DIRECTORY)` and `fsync(dir_fd)`! Skip this and the directory entry can evaporate on reboot.
* **`O_DIRECT`:** Bypasses the Page Cache completely (DMA straight between your user buffer and the NVMe drive). The catch: Linux has zero chill about alignment—your **buffer pointer, file offset, and transfer length** must all align to whatever your filesystem and drive demand (typically **512 B or 4096 B**—use `posix_memalign(&buf, 4096, len)`). Get it wrong and you win either `EINVAL` or, on some filesystems, a silent reunion with the Page Cache. Kernel 6.1+ will tell you the exact rules via `statx()` + `STATX_DIOALIGN`, where the filesystem supports it.
* **NVMe Multi-Queue:** Legacy SATA/AHCI jammed every core through 1 single queue of 32 commands behind a lock, like 64 engineers sharing one microwave. NVMe exposes up to **64K Submission/Completion queue pairs**—typically one queue per CPU core, so far fewer elbows at the microwave (not zero locks)—and storage throughput actually scales with your silicon.

<div class="diagram-card">
  <img src="assets/ch12-fsync-crash-safety.svg" alt="Four-step crash-safe file update protocol and volatile cache layers from RAM to NAND">
  <div class="diagram-caption">Durability is a 4-link chain: temp file → fsync(file) → rename() → fsync(parent_dir). Skip even one link and the next power cut wins by knockout.</div>
</div>

---

## 12.4 Zero-Copy I/O: `sendfile()` and `splice()`

Serving a 1 GB file over a socket with a textbook `read()`/`write()` loop commits **4 data copies** (Disk → Page Cache → User Buffer → Socket Buffer → NIC) and **4 user/kernel mode switches** (popularly miscalled "context switches") per chunk—trashing your CPU caches and memory bandwidth to babysit bytes your code never even looks at.

`sendfile(sock_fd, file_fd, &offset, count)` keeps the payload inside kernel space where it belongs. On NICs with **Scatter-Gather DMA (SG-DMA)**, the kernel doesn't even copy from the Page Cache to the socket buffer—it just hands the NIC page descriptors (`pointer + length`) and lets DMA pull straight out of the Page Cache! For arbitrary fd-to-fd zero-copy (like proxying socket ↔ socket), Linux hands you `splice()`, using an in-kernel pipe as the zero-copy conveyor belt.

<div class="diagram-card">
  <img src="assets/ch12-zero-copy-sendfile.svg" alt="Comparison of traditional read/write 4-copy path versus zero-copy sendfile with scatter-gather DMA">
  <div class="diagram-caption">sendfile() vaporizes both CPU memcpys and slashes mode switches in half. (User-space TLS still has to touch the bytes to encrypt them—unless you offload to kernel TLS / kTLS.)</div>
</div>

### The Proof: Crash-Safe Atomic File Save (C11 / POSIX)

```c
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>

// tmp and dst are bare filenames inside dir. O_EXCL bounces a second saver using the same tmp:
// two writers sharing one temp file = atomically published garbage. Use a fresh tmp name per save and sweep
// leftovers at startup: a power cut orphans the old one, and O_EXCL holds grudges (EEXIST forever).
int atomic_save(const char *dir, const char *tmp, const char *dst,
                const void *buf, size_t len) {
    int dfd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dfd < 0) return -1;
    int fd = openat(dfd, tmp, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0644);
    if (fd < 0) { close(dfd); return -1; }

    const char *p = (const char *)buf;
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, p + off, len - off);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        off += (size_t)n;
    }
    int ok = (off == len) && fsync(fd) == 0;             // 1. Data durable
    if (close(fd) < 0) ok = 0;                           // Always close! Never short-circuit!

    if (!ok || renameat(dfd, tmp, dfd, dst) < 0) {       // 2. Atomic swap (same dir, same FS!)
        unlinkat(dfd, tmp, 0);
        close(dfd);
        return -1;
    }
    int rc = fsync(dfd);                                 // 3. Dir entry durable, in the RIGHT dir
    close(dfd);
    return rc;
}
```

### `O_DIRECT` Alignment: Broken vs. Fixed

```c
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

// broken — stack buffer isn't 4096-byte aligned and 100 bytes isn't a sector
// multiple; expect EINVAL (or a sneaky fallback to buffered I/O)!
ssize_t bad_direct_write(int fd) {
    char buf[100] = "hello";
    return write(fd, buf, sizeof(buf));
}

// fixed — 4096-byte aligned buffer, size AND file offset (fd must not be O_APPEND)
ssize_t good_direct_write(int fd) {
    void *buf = NULL;
    if (posix_memalign(&buf, 4096, 4096) != 0) return -1;
    memset(buf, 0, 4096);      // don't ship yesterday's heap secrets to disk
    memcpy(buf, "hello", 5);
    ssize_t n = pwrite(fd, buf, 4096, 0);
    free(buf);
    return n;
}
```

---

## Chapter 12 Pocket Summary

* **An `fd` is just an index into the 3-table VFS chain (`files_struct` → `struct file` → `inode`, with names in `dentry`).** `dup()`/`fork()` share one `struct file` (and `f_pos` offset); separate `open()` calls get separate cursors; and `unlink()` never frees disk blocks until **both** `i_nlink == 0` and all open `struct file` refcounts drop to `0`.
* **`write()` only writes to RAM (the Page Cache) and smiles while lying to you.** Tune `vm.dirty_background_bytes` / `vm.dirty_bytes` so writeback storms don't kneecap your tail latency.
* **Crash-safe file replacement takes all 4 steps:** write temp file → `fsync(file)` → `rename()` → `fsync(parent_dir)`. Use `fdatasync()` for fixed-size WAL appends, and never short-circuit `close()` after `fsync()`.
* **`O_DIRECT` cuts out the Page Cache** for predictable database I/O, but demands sector-aligned buffers, offsets, and lengths (4096 bytes is the usual safe bet) or you get `EINVAL`—or a quiet demotion back to buffered I/O.
* **Use `sendfile()` / `splice()`** to fire bulk bytes between files and sockets without dragging them through user-space RAM for no reason.
