const PRIORITY = { manual: 0, automatic: 1, background: 2 };

class MetadataWorkQueue {
  constructor() {
    this.pending = [];
    this.activeKeys = new Set();
    this.activeManual = 0;
  }

  run(priority, keys, operation) {
    return new Promise((resolve, reject) => {
      this.pending.push({ priority, keys: [...new Set(keys)], operation, resolve, reject });
      this.pending.sort((a, b) => PRIORITY[a.priority] - PRIORITY[b.priority]);
      this.dispatch();
    });
  }

  dispatch() {
    const waiting = [];
    const reserved = new Set();
    const manualPending = this.pending.some((task) => task.priority === "manual");
    for (const task of this.pending) {
      const backgroundBlocked = task.priority === "background" && (manualPending || this.activeManual > 0);
      if (backgroundBlocked || task.keys.some((key) => this.activeKeys.has(key) || reserved.has(key))) {
        waiting.push(task);
        if (task.priority === "manual") task.keys.forEach((key) => reserved.add(key));
        continue;
      }
      this.start(task);
    }
    this.pending = waiting;
  }

  start(task) {
    task.keys.forEach((key) => this.activeKeys.add(key));
    if (task.priority === "manual") this.activeManual += 1;

    Promise.resolve().then(task.operation).then(task.resolve, task.reject).finally(() => {
      task.keys.forEach((key) => this.activeKeys.delete(key));
      if (task.priority === "manual") this.activeManual -= 1;
      this.dispatch();
    });
  }
}

module.exports = { MetadataWorkQueue };
