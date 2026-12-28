import assert from "node:assert/strict";
import { errorMonitor } from "node:events";
import test from "node:test";
import { ProcessTerminal, TUI } from "@gsd/pi-tui";

// Exercise the process terminal lifecycle without putting the test console in raw mode.
class TestTerminal extends ProcessTerminal {
  override readonly isTTY = true;
  override start() {}
  override stop() {}
  override write() {}
  override showCursor() {}
  override hideCursor() {}
}

for (const late of [false, true]) {
  test(`a closed stdout notifies the ${late ? "late" : "installed"} TUI shutdown handler once`, (t) => {
    const ui = new TUI(new TestTerminal());
    const previous = process.stdout.listenerCount(errorMonitor);
    const onClosed = t.mock.fn();
    t.after(() => {
      ui.stop();
      assert.equal(process.stdout.listenerCount(errorMonitor), previous);
    });
    ui.start();
    if (!late) ui.onOutputClosed = onClosed;
    process.stdout.emit(errorMonitor, Object.assign(new Error("read failed"), { code: "EIO", syscall: "read" }));
    assert.equal(onClosed.mock.callCount(), 0);
    const error = late
      ? Object.assign(new Error("write failed"), { code: "EIO", syscall: "write" })
      : Object.assign(new Error("broken pipe"), { code: "EPIPE" });
    process.stdout.emit(errorMonitor, error);
    if (late) ui.onOutputClosed = onClosed;
    process.stdout.emit(errorMonitor, error);
    assert.equal(onClosed.mock.callCount(), 1);
  });
}
