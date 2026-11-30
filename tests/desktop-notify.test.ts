import assert from "node:assert/strict";
import test from "node:test";
import { markAllSeen, pickNewNotifications } from "../apps/desktop/notify-core.cjs";

const note = (id: string, options: { read?: boolean; taskId?: string } = {}) => ({
  id,
  title: `Title ${id}`,
  body: "body",
  createdAt: "2026-01-01T00:00:00Z",
  read: options.read ?? false,
  ...(options.taskId ? { taskId: options.taskId } : {}),
});

test("only unread, task-linked, never-fired records notify", () => {
  const seen = new Set(["old"]);
  const picked = pickNewNotifications(
    [
      note("old"), // seen already
      note("read-one", { taskId: "t1", read: true }), // read
      note("no-task"), // not linked to a task
      note("fresh", { taskId: "t2" }),
    ],
    seen,
  );
  assert.deepEqual(
    picked.map((n: { id: string }) => n.id),
    ["fresh"],
  );
});

test("a record that stays unread across polls fires exactly once (dedupe)", () => {
  const seen = new Set<string>();
  const notifications = [note("n1", { taskId: "t1" })];
  const first = pickNewNotifications(notifications, seen);
  assert.equal(first.length, 1);
  // The poller adds fired ids to the seen set.
  for (const n of first) seen.add(n.id);
  assert.equal(pickNewNotifications(notifications, seen).length, 0);
});

test("bootstrap marks the existing backlog seen without firing", () => {
  const seen = new Set<string>();
  markAllSeen([note("a", { taskId: "t1" }), note("b")], seen);
  assert.equal(pickNewNotifications([note("a", { taskId: "t1" })], seen).length, 0);
  // Records created AFTER the bootstrap still notify.
  assert.equal(
    pickNewNotifications([note("a", { taskId: "t1" }), note("c", { taskId: "t3" })], seen).length,
    1,
  );
});
