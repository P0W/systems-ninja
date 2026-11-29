# Chapter 13 — Stop Calling Me, I'll Call You (`epoll` & `io_uring`)

## The 3 AM Crime Scene

A brand-new C chat gateway launches to 50,000 concurrent users. CPU immediately pins at **100% kernel time (`%sys`)**, even though only 400 people are typing. Worse, one unlucky edge-triggered worker stops replying to half its clients—their sockets are still open, bytes are sitting in the kernel receive buffer, and the server is peacefully asleep in `epoll_wait()`.

Two classic async-I/O disasters in one night:
1. A legacy service used `poll()`, forcing the kernel to scan **50,000 mostly-idle FDs** on every single wakeup.
2. The rewritten `EPOLLET` worker called `read()` **once** per wakeup instead of draining until `EAGAIN`, leaving unread bytes stranded forever because no new packet arrived to trigger a fresh edge.

> **The Street Analogy:**
> * **Blocking I/O (1 thread per socket):** Hiring 50,000 waiters to stand silently next to 50,000 tables staring at menus.
> * **`select()` / `poll()`:** One waiter walking past all 50,000 tables every 5 milliseconds yelling *"Ready yet?! Ready yet?!"*
> * **`epoll()` (Readiness):** Giving every table a call button. The waiter only walks to the 3 tables whose light turned on.
> * **`io_uring` (Completion):** Writing a batch of 64 kitchen tickets on a shared whiteboard (`SQ`) and picking up finished plates from the pass (`CQ`)—works for *both* the dining room (sockets) and the walk-in freezer (NVMe disks)!

---

## 13.1 Blocking vs. `O_NONBLOCK` and `select()` vs. `epoll()`

A default socket is **blocking**: if no bytes have arrived, `read()` puts your thread to sleep. Set **`O_NONBLOCK`** (via `fcntl` or `accept4(..., SOCK_NONBLOCK | SOCK_CLOEXEC)`), and a dry `read()` returns `-1` immediately with `errno == EAGAIN` (or `EWOULDBLOCK`) so your event loop can move on to the next client.

To wait on thousands of non-blocking FDs at once:
* **`select()` / `poll()`** are **O(N) per call**: you copy the entire FD array into the kernel, the kernel scans all N sockets, and you scan all N results back in user space (`select()` also blows up past `FD_SETSIZE = 1024`).
* **`epoll()`** stores your interest set **once** inside a kernel red-black tree (`epoll_ctl`). When a NIC interrupt delivers packets, the kernel callback appends only the active FD to an O(1) ready list (`rdllist`). `epoll_wait()` returns **only the K ready FDs**.

<div class="diagram-card">
  <img src="assets/ch13-select-vs-epoll.svg" alt="O(N) scanning in select and poll compared against O(1) kernel ready list in epoll">
  <div class="diagram-caption">epoll scales cleanly to hundreds of thousands of idle connections—but only for sockets/pipes/eventfds, NOT regular disk files!</div>
</div>

---

## 13.2 `epoll` Level-Triggered vs. Edge-Triggered & The Thundering Herd

`epoll` has two notification modes, and confusing them is a rite of passage:

* **Level-Triggered (LT, default):** "Nag mode." As long as unread bytes remain in the socket buffer, `epoll_wait()` keeps firing. Easy to get right—just remember to disarm `EPOLLOUT` when you have nothing left to write, or your loop spins at 100% CPU!
* **Edge-Triggered (`EPOLLET`):** "One-shot mode." Fires *only* when the socket state transitions (new data arrives). You **must** use `O_NONBLOCK` and **loop `read()`/`accept()` until `EAGAIN`** (while capping bytes per turn so one firehose client can't starve everyone else).
* **Thundering Herd:** If 16 worker threads share one listening socket in their `epoll` loops, a single incoming TCP connection can wake all 16 threads—1 succeeds in `accept()`, 15 hit `EAGAIN` and go back to sleep. Fix it with **`EPOLLEXCLUSIVE`** (wakes one waiter) or **`SO_REUSEPORT`** (each worker owns its own kernel accept queue).

<div class="diagram-card">
  <img src="assets/ch13-epoll-lt-vs-et.svg" alt="epoll Level-Triggered repeated readiness notifications versus Edge-Triggered drain-until-EAGAIN trap">
  <div class="diagram-caption">With EPOLLET, leaving even 1 unread byte behind means epoll_wait() won't wake up again until the peer sends more data.</div>
</div>

---

## 13.3 `io_uring`: True Async I/O for Both Disks and Sockets

Why does `epoll` fail for disk files? Because `epoll` is **readiness-based**, and the Linux kernel considers regular files *always ready*—so `read()` still blocks synchronously if the page isn't in the Page Cache!

**`io_uring`** (Linux 5.1+) flips the model to **completion-based** async I/O over two lock-free ring buffers `mmap`'d between user space and the kernel (the exact SPSC ring design from Chapter 11!):

1. **Submission Queue (SQ):** Your app pushes a batch of **SQEs** (`IORING_OP_READ`, `IORING_OP_WRITE`, `IORING_OP_RECV`, `IORING_OP_ACCEPT`, `IORING_OP_FSYNC`).
2. **One batched syscall (`io_uring_enter()`):** Submits 64 operations at once—or **zero syscalls** on the hot path with **`IORING_SETUP_SQPOLL`**, where a kernel thread polls your SQ ring directly.
3. **Registered Buffers & Fixed Files:** Pre-registering buffers (`io_uring_register_buffers`) and FDs (`io_uring_register_files`) skips per-I/O page pinning and FD-table atomic refcounting.
4. **Completion Queue (CQ):** The kernel drops **CQEs** with `user_data` + `res` (bytes transferred or `-errno`), and your app reaps them straight from shared RAM with **zero syscalls**.

<div class="diagram-card">
  <img src="assets/ch13-io-uring-rings.svg" alt="io_uring architecture showing shared mmap Submission Queue and Completion Queue rings between user space and kernel">
  <div class="diagram-caption">One unified ring-buffer API handles NVMe storage, TCP sockets, timers, and fsync—slashing syscall overhead under Spectre/Meltdown mitigations.</div>
</div>

### The Proof: Minimal `io_uring` Async Read (`liburing`, C11)

```c
#include <fcntl.h>
#include <liburing.h>
#include <stdio.h>
#include <unistd.h>

int uring_read_once(const char *path, char *buf, unsigned len) {
    struct io_uring ring;
    if (io_uring_queue_init(64, &ring, 0) < 0) return -1;

    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) { io_uring_queue_exit(&ring); return -1; }

    struct io_uring_sqe *sqe = io_uring_get_sqe(&ring);
    io_uring_prep_read(sqe, fd, buf, len, 0);          // Queue async disk read
    io_uring_sqe_set_data64(sqe, 0xCAFE);
    io_uring_submit(&ring);                            // 1 batched syscall

    struct io_uring_cqe *cqe = NULL;
    int rc = io_uring_wait_cqe(&ring, &cqe);
    int bytes = (rc == 0) ? cqe->res : rc;             // res >= 0 or -errno
    if (rc == 0) io_uring_cqe_seen(&ring, cqe);

    close(fd);
    io_uring_queue_exit(&ring);
    return bytes;
}
```

### `EPOLLET` Drain Trap: Broken vs. Fixed

```c
#include <errno.h>
#include <unistd.h>

// broken — single read() on an EPOLLET socket! If more than 1024 bytes arrived,
// the remaining bytes sit stranded in the kernel buffer and epoll never fires again.
void bad_et_read(int fd) {
    char buf[1024];
    ssize_t n = read(fd, buf, sizeof(buf));
    if (n > 0) { /* process(buf, n) */ }
}

// fixed — drain the O_NONBLOCK socket until EAGAIN!
// If you enforce a per-turn fairness cap, you MUST push `fd` onto a
// user-space "still readable" queue for the next loop tick (no new edge will fire!).
// Returns 1 if budget hit with data still unread, 0 if fully drained/closed.
int good_et_read(int fd) {
    char buf[4096];
    for (int rounds = 0; rounds < 16; ++rounds) {
        ssize_t n = read(fd, buf, sizeof(buf));
        if (n > 0) { /* process(buf, n) */ continue; }
        if (n == 0) { close(fd); return 0; }             // Peer closed (EOF)
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return 0; // Fully drained!
        close(fd); return 0;                             // Fatal socket error
    }
    return 1; // Budget hit: caller MUST re-enqueue `fd` for next tick!
}
```

---

## Chapter 13 Pocket Summary

* **`O_NONBLOCK` + `epoll`** replaces O(N) `select`/`poll` scanning with an O(1) kernel ready list—scaling to 100K+ idle sockets effortlessly.
* **`EPOLLET` demands draining until `EAGAIN`** (with a fairness budget). Use **`EPOLLEXCLUSIVE`** or **`SO_REUSEPORT`** to kill accept thundering herds.
* **`epoll` does NOT do async disk I/O** (regular files always report ready and still block).
* **`io_uring`** uses two `mmap`'d lock-free rings (`SQ` + `CQ`) to batch—or eliminate via `SQPOLL`—syscalls for **both** NVMe disks and sockets, with registered buffers/files cutting kernel overhead even further.
