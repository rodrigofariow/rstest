// Like the setImmediate polyfill in exceljs's browser bundle: each evaluation posts to its own
// message listener.
if (!Reflect.has(window, 'setImmediate')) {
  const prefix = `setImmediate$${Math.random()}$`;
  const tasks = new Map<number, () => void>();
  let nextId = 0;
  window.addEventListener('message', (event) => {
    if (
      event.source === window &&
      typeof event.data === 'string' &&
      event.data.startsWith(prefix)
    ) {
      const id = Number(event.data.slice(prefix.length));
      const task = tasks.get(id);
      tasks.delete(id);
      task?.();
    }
  });
  Object.assign(window, {
    setImmediate: (task: () => void) => {
      const id = nextId++;
      tasks.set(id, task);
      window.postMessage(prefix + id, '*');
      return id;
    },
  });
}
