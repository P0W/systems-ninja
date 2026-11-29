# Systems Ninja

> From Silicon to Fiber Cable — a visual, sarcastic, hardware-truth field manual for modern CPUs, Linux internals, OS mechanics, and low-latency networking. Pure C11/POSIX. Zero hand-waving.

<p align="center">
  <img src="src/assets/cover.svg" alt="Systems Ninja cover" width="320">
</p>

## What this is

The companion to **[Concurrency Ninja](https://p0w.github.io/concurrency-ninja/)**. Sixteen bite-sized, visual-first chapters built around one rule: **every abstraction is a polite lie until 3 AM in production.**

Each chapter follows the same five-beat rhythm:
1. **The 3 AM Crime Scene** — a real production failure that explains *why* you need this.
2. **The Street Analogy** — kills the jargon before naming a single scary term.
3. **Custom SVG Diagrams** — watch the actual pipelines, cache lines, page tables, and NIC rings move.
4. **The 15-Line Proof** — surgical C11 / `perf` / `strace` snippets (no giant coding projects).
5. **`// broken` vs `// fixed`** — inline, right where the scar tissue forms.

## Roadmap (5 Parts, 16 Chapters + Print Appendix)

- **Part I — Stop Guessing:** Tail latency & `perf`, C11 UB/allocators/memory model
- **Part II — The Silicon Behind Your Back:** OoO pipelines, branch prediction & SIMD, caches & latency tables, MESI coherence & NUMA
- **Part III — The Illusionist:** Virtual memory & Huge Pages, syscalls/vDSO/interrupts, processes/`fork` CoW/scheduling, hunting jitter
- **Part IV — Talking to the Outside World:** `futex` & shared-memory IPC, page cache & `fsync` lies, `epoll` & `io_uring`, kernel networking, kernel bypass
- **Part V — The Forensics Lab:** Six 3 AM latency autopsies + laminated cheat sheet appendix

## Build locally

```bash
mdbook serve --open
```
