/**
 * Coordinates EVM writes with exclusive snapshots.
 * Writers may run concurrently; an exclusive checkpoint blocks new writers
 * and waits for all active writers to finish.
 */
export function createWriteGate() {
  let activeWriters = 0;
  let exclusive = false;
  let exclusivePending = false;
  let waiters = [];

  const notify = () => {
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) resolve();
  };
  const wait = () => new Promise(resolve => waiters.push(resolve));

  async function acquireWrite() {
    while (exclusive || exclusivePending) await wait();
    activeWriters += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeWriters -= 1;
      if (activeWriters === 0) notify();
    };
  }

  async function acquireExclusive() {
    while (exclusive || exclusivePending) await wait();
    exclusivePending = true;
    while (activeWriters > 0) await wait();
    exclusive = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      exclusive = false;
      exclusivePending = false;
      notify();
    };
  }

  function middleware() {
    return async (_req, res, next) => {
      let release;
      try {
        release = await acquireWrite();
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          release();
        };
        res.once("finish", finish);
        // A client may disconnect while the handler is still mutating Anvil.
        // Do not release its lease on an aborted response; fail closed instead.
        res.once("close", () => { if (res.writableFinished) finish(); });
        next();
      } catch (error) {
        if (release) release();
        next(error);
      }
    };
  }

  function exclusiveMiddleware() {
    return async (_req, res, next) => {
      let release;
      try {
        release = await acquireExclusive();
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          release();
        };
        res.once("finish", finish);
        res.once("close", finish);
        next();
      } catch (error) {
        if (release) release();
        next(error);
      }
    };
  }

  return {
    acquireWrite,
    acquireExclusive,
    middleware,
    exclusiveMiddleware,
    getStatus: () => ({ activeWriters, exclusive, exclusivePending })
  };
}
