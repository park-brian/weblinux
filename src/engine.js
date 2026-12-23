// The asynchronous run loop: the kernel's scheduler driven from an event
// loop, for the browser (where the engine must give the page back every few
// milliseconds) and for Node programs that feed input over time.
//
// The kernel runs task slices until `sliceMs` of real time have passed, then
// the engine yields to the event loop. When every task waits, it sleeps until
// the earliest deadline or until something changes, such as input pushed to
// a terminal or to standard input. Everything the guest does is still
// synchronous: a slice always returns to JavaScript, so this needs no stack
// suspension.
//
// With `realTime: false` the clock jumps over sleeps, exactly as the
// synchronous run does, so runs are reproducible.

// A yield to the event loop. Browsers stretch nested setTimeout(0) to 4 ms,
// half a slice, so they get a message instead. Node has setImmediate (an
// open MessageChannel there would keep the process alive).
let tick;
if (typeof setImmediate === 'function') tick = () => new Promise((resolve) => setImmediate(resolve));
else {
  const channel = new MessageChannel();
  const waiting = [];
  channel.port1.onmessage = () => waiting.shift()();
  tick = () => new Promise((resolve) => { waiting.push(resolve); channel.port2.postMessage(0); });
}

export class Engine {
  /**
   * @param {import('./linux/kernel.js').Kernel} kernel
   * @param {object} [opts]
   * @param {boolean} [opts.realTime] sleep in real time (default) or jump the clock
   * @param {number} [opts.sliceMs] run this long before yielding
   * @param {number} [opts.slice] instructions per task slice
   */
  constructor(kernel, { realTime = true, sliceMs = 8, slice = 50000 } = {}) {
    this.kernel = kernel;
    this.realTime = realTime;
    this.sliceMs = sliceMs;
    this.slice = slice;
    this.waker = null;
    this.stopped = false;
    /** Milliseconds spent running guest code, for instructions per second. */
    this.busyMs = 0;
    kernel.onChange = () => this.wake(); // input to a terminal or standard input
  }

  /** Something may have unblocked a task. The kernel calls this itself for input to its terminals and standard input. */
  wake() {
    const w = this.waker;
    this.waker = null;
    w?.();
  }

  /** Whether every task waits, as a shell at its prompt does. */
  get waiting() { return this.waker !== null; }

  /** End run() at its next yield. */
  stop() { this.stopped = true; this.wake(); }

  /** Whether the host can still unblock a task that waits forever: a terminal, an open standard input, or a fetch. */
  hostCanWake() {
    const k = this.kernel;
    return !!k.ttys?.some((t) => t && !t.master) || k.console[0].open || k.pending > 0 || k.host?.live > 0;
  }

  /**
   * Run until every task has ended, the budget is spent, stop() is called,
   * or (with nothing the host could still send) every task waits forever.
   * @param {object} [opts]
   * @param {number} [opts.maxInstructions]
   * @returns {Promise<{done?: boolean, timedOut?: boolean, deadlock?: boolean, stopped?: boolean}>}
   */
  async run({ maxInstructions = Infinity } = {}) {
    const k = this.kernel;
    this.stopped = false;
    for (;;) {
      if (this.stopped) return { stopped: true };
      const t0 = performance.now();
      const r = k.run({ maxInstructions, slice: this.slice, realTime: this.realTime, yieldAt: t0 + this.sliceMs });
      this.busyMs += performance.now() - t0;
      if (r.done) return { done: true };
      if (r.timedOut) return { timedOut: true };
      if (r.yielded) { await tick(); continue; }
      // Every task waits. Without real time, only a wait with no deadline
      // gets here; the host may still end it.
      if (r.deadline === Infinity && !this.hostCanWake()) return { deadlock: true };
      // Input the host pushes while this waits wakes it; input pushed before
      // needs no wake, since the kernel retries a blocked call whenever
      // anything has changed.
      let timer;
      await new Promise((resolve) => {
        this.waker = resolve;
        k.host?.listen(() => this.wake());
        if (r.deadline !== Infinity) timer = setTimeout(() => this.wake(), Math.max(0, r.deadline - k.now()));
      });
      clearTimeout(timer);
    }
  }
}
