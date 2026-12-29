import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendNotification, initNotificationStore, readNotifications, onNotificationStoreChange, _resetNotificationStore, type NotificationMeta } from "../notification-store.js";

for (const [label, meta] of [
  ["legacy prose", undefined],
  ["structured kind/scope", { kind: "required-action", scope: "M001/S01" }],
] as const satisfies readonly (readonly [string, NotificationMeta | undefined])[]) {
  test(`${label}: a failed append cannot suppress a later successful retry`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "gsd-notification-retry-"));
    const logPath = join(root, ".gsd", "notifications.jsonl");
    t.after(() => { _resetNotificationStore(); rmSync(root, { recursive: true, force: true }); });
    _resetNotificationStore();
    initNotificationStore(root);
    let now = 1000;
    t.mock.method(Date, "now", () => now);
    let changes = 0;
    const unsubscribe = onNotificationStoreChange(() => { changes++; });
    t.after(unsubscribe);
    mkdirSync(logPath, { recursive: true });
    appendNotification("required action", "warning", "notify", meta);
    assert.equal(readNotifications(root).length, 0);
    assert.equal(changes, 0, "failed append does not emit a change");
    rmSync(logPath, { recursive: true });
    now += 1;
    appendNotification("required action", "warning", "notify", meta);
    assert.equal(readNotifications(root).length, 1, "recoverable write must not drop the subsequent notification");
    assert.equal(changes, 1);
    now += 1;
    appendNotification("required action", "warning", "notify", meta);
    assert.equal(readNotifications(root).length, 1, "successful writes preserve existing dedup window");
    assert.equal(changes, 1);
    now += 30_001;
    appendNotification("required action", "warning", "notify", meta);
    assert.equal(readNotifications(root).length, 2, "a later real occurrence still reaches the store");
  });
}
