# Chapter 13 — Stop Calling Me, I'll Call You (`epoll` & `io_uring`)

> *"I told you once when the bytes arrived. Leaving half of them in the kernel buffer is between you and your PagerDuty."*  
> — **An `EPOLLET` Socket, Currently Ghosting 25,000 Clients**

## The 3 AM Crime Scene

Your brand-new C chat gateway launches to 50,000 concurrent users. Champagne is barely poured before CPU pins at **100% kernel time (`%sys`)**, even though only 400 people are actually typing. Worse, one unlucky edge-triggered worker quietly ghosts half its clients—their sockets are still open, unread bytes are sitting right there in the kernel receive buffer, and your server is snoozing peacefully inside `epoll_wait()` like it's on paid vacation.

Two classic async-I/O faceplants in a single evening:
1. A legacy service used `poll()`, forcing the kernel to linearly audit **50,000 comatose FDs** on every single wakeup just to find the 3 sockets with actual bytes.
2. The shiny rewritten `EPOLLET` worker called `read()` **once** per wakeup instead of draining until `EAGAIN`, leaving unread bytes stranded in kernel limbo forever because no fresh packet arrived to trigger another edge.

> **The Street Analogy:**
> * **Blocking I/O (1 thread per socket):** Hiring 50,000 waiters to stand motionless beside 50,000 tables staring at menus, burning payroll on oxygen.
> * **`select()` / `poll()`:** One caffeinated waiter sprinting past all 50,000 tables every 5 milliseconds screaming *"Ready yet?! Ready yet?!"* at sleeping diners.
> * **`epoll()` (Readiness):** Giving every table a call button. The waiter only walks to the 3 tables whose light actually turned on.
> * **`io_uring` (Completion):** Slapping a batch of 64 kitchen tickets onto a shared whiteboard (`SQ`) and grabbing finished plates from the pass (`CQ`)—works for *both* the dining room (sockets) and the walk-in freezer (NVMe disks), without harassing the head chef on every single order.

---

## 13.1 Blocking vs. `O_NONBLOCK` and `select()` vs. `epoll()`

By default, a socket is **blocking**: if no bytes have arrived, `read()` cheerfully chloroforms your thread and parks it in the kernel scheduler. Flip on **`O_NONBLOCK`** (via `fcntl` or `accept4(..., SOCK_NONBLOCK | SOCK_CLOEXEC)`), and a dry `read()` returns `-1` immediately with `errno == EAGAIN` (or `EWOULDBLOCK`)—the kernel's polite way of saying *"nothing here, stop hovering, go serve someone else."*

To multiplex thousands of non-blocking FDs without melting your cores:
* **`select()` / `poll()`** are **O(N) per call**: on every trip, you copy the entire FD array into the kernel, the kernel walks all N sockets asking *"anything?"*, and you walk all N results back in user space. As a bonus insult, `select()` explodes past `FD_SETSIZE = 1024`—a limit designed when 1,024 connections sounded like science fiction.
* **`epoll()`** registers your interest set **once** inside a kernel red-black tree (`epoll_ctl`). When a NIC interrupt delivers packets, the kernel callback appends only the active FD to an O(1) ready list (`rdllist`). `epoll_wait()` hands you **only the K ready FDs**, completely ignoring the 49,997 freeloaders doing nothing.

<div class="diagram-card">
  <img src="assets/ch13-select-vs-epoll.svg" alt="O(N) scanning in select and poll compared against O(1) kernel ready list in epoll">
  <div class="diagram-caption">epoll scales cleanly to hundreds of thousands of idle sockets—and then flat-out betrays you on regular disk files.</div>
</div>

---

## 13.2 `epoll` Level-Triggered vs. Edge-Triggered & The Thundering Herd

`epoll` offers two notification modes, and misusing them is a mandatory rite of passage for every systems engineer:

* **Level-Triggered (LT, default):** "Micro-manager mode." As long as unread bytes sit in the socket buffer, `epoll_wait()` keeps tapping your shoulder. Hard to deadlock—just remember to disarm `EPOLLOUT` the second your send buffer empties, or `epoll_wait()` will wake you 4 million times a second to proudly announce that the socket is *still* writable while your CPU melts to 100%.
* **Edge-Triggered (`EPOLLET`):** "Speak-once-or-forever-hold-your-peace mode." Fires *only* on a state transition (new data arrives). You **must** pair it with `O_NONBLOCK` and **loop `read()`/`accept()` until `EAGAIN`**—while capping bytes per turn so one firehose client can't starve the other 49,999 sockets (and re-enqueuing any capped FD yourself, because the kernel will not bail you out).
* **Thundering Herd:** Put 16 worker threads on one shared listening socket and watch a single incoming TCP handshake stampede all 16 threads awake—1 wins `accept()`, 15 faceplant into `EAGAIN` and trudge back to sleep. Kill the stampede with **`EPOLLEXCLUSIVE`** (wakes *at least* one waiter instead of the whole herd) or **`SO_REUSEPORT`** (gives each worker its own kernel accept queue so they stop fighting over the same doorknob).

<div class="diagram-card">
  <img src="assets/ch13-epoll-lt-vs-et.svg" alt="epoll Level-Triggered repeated readiness notifications versus Edge-Triggered drain-until-EAGAIN trap">
  <div class="diagram-caption">With EPOLLET, leave even 1 unread byte behind and epoll_wait() will happily let that client rot until the heat death of the universe (or another packet).</div>
</div>

---

## 13.3 `io_uring`: True Async I/O for Both Disks and Sockets

Why does `epoll` faceplant on disk files? Because `epoll` is **readiness-based**, and "ready" means nothing for a disk file. `select()`/`poll()` lie and call regular files *always ready*; `epoll_ctl(ADD)` at least has the decency to slam the door with **`EPERM`**. Shrug and call `read()` directly, and the kernel says *"sure, I'll just block your entire event loop synchronously while the NVMe drive fetches the page that wasn't in the Page Cache."*

**`io_uring`** (Linux 5.1+) throws readiness in the trash and delivers true **completion-based** async I/O over two lock-free ring buffers `mmap`'d between user space and the kernel (the exact SPSC ring architecture from Chapter 11):

1. **Submission Queue (SQ):** Your app drops a batch of **SQEs** (`IORING_OP_READ`, `IORING_OP_WRITE`, `IORING_OP_RECV`, `IORING_OP_ACCEPT`, `IORING_OP_FSYNC`) straight into shared memory.
2. **One batched syscall (`io_uring_enter()`):** Submits 64 operations in a single trip across the Ring 3 / Ring 0 toll booth—or **zero syscalls** on the hot path with **`IORING_SETUP_SQPOLL`**, where a dedicated kernel thread polls your SQ ring directly (let it idle too long and it naps, so you owe it one wakeup syscall).
3. **Registered Buffers & Fixed Files:** Pre-registering buffers (`io_uring_register_buffers`) and FDs (`io_uring_register_files`) skips per-I/O page pinning and FD-table atomic refcounting—because burning cache coherence on `fget`/`fput` for every single I/O is for people who don't read flamegraphs. Registering isn't enough, though: you must actually use them (`io_uring_prep_read_fixed()`, `IOSQE_FIXED_FILE`). Buying a gym membership isn't a workout.
4. **Completion Queue (CQ):** The kernel drops **CQEs** containing `user_data` + `res` (bytes transferred or `-errno`), and your app harvests them straight from shared RAM with **zero syscalls**.

<div class="diagram-card">
  <img src="assets/ch13-io-uring-rings.svg" alt="io_uring architecture showing shared mmap Submission Queue and Completion Queue rings between user space and kernel">
  <div class="diagram-caption">One unified ring-buffer API for NVMe storage, TCP sockets, timers, and fsync—because crossing the Spectre/Meltdown syscall tax booth 100,000 times a second is a hobby nobody can afford.</div>
</div>

### The Proof: Minimal `io_uring` Async Read (`liburing`, C11)

```c
#include <errno.h>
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
    if (io_uring_submit(&ring) != 1) {                 // 1 batched syscall
        close(fd); io_uring_queue_exit(&ring); return -1;
    }

    struct io_uring_cqe *cqe = NULL;
    int rc;
    do rc = io_uring_wait_cqe(&ring, &cqe); while (rc == -EINTR);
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

* **`O_NONBLOCK` + `epoll`** replaces O(N) `select`/`poll` roll calls with an O(1) kernel ready list—scaling to 100K+ idle sockets without setting `%sys` on fire.
* **`EPOLLET` demands draining until `EAGAIN`** (and re-enqueuing in user space if you hit a fairness budget). Use **`EPOLLEXCLUSIVE`** or **`SO_REUSEPORT`** to stop accept thundering herds from turning 16 workers into a clown car.
* **`epoll` does NOT do async disk I/O**—`epoll_ctl()` rejects regular files with `EPERM`, and calling `read()` anyway cheerfully blocks your entire loop on NVMe misses.
* **`io_uring`** uses two `mmap`'d lock-free rings (`SQ` + `CQ`) to batch—or erase via `SQPOLL`—syscalls for **both** NVMe disks and sockets, with registered buffers/files shaving off the remaining kernel bookkeeping tax.
