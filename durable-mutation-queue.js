export function createDurableMutationQueue() {
  let tail = Promise.resolve();
  let pending = 0;

  async function acquire() {
    const previous = tail;
    let release;
    tail = new Promise(resolve => { release = resolve; });
    pending += 1;
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      pending -= 1;
      release();
    };
  }

  async function run(operation) {
    if (typeof operation !== "function") throw new TypeError("operation must be a function");
    const release = await acquire();
    try {
      return await operation();
    } finally {
      release();
    }
  }

  return Object.freeze({
    acquire,
    run,
    get pending() { return pending; }
  });
}
