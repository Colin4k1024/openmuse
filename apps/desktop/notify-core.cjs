// Core of the desktop notification poller (issue #33), electron-free so node
// tests can exercise it. The shell polls /api/agent/notifications and fires a
// native notification for each NEW unread task-linked record; click focuses
// the window and jumps to the task.
"use strict";

/**
 * Records worth a native notification: unread, task-linked, never fired.
 * `seen` tracks every id the poller has already observed (fired or not), so a
 * notification that stays unread across polls fires exactly once.
 */
function pickNewNotifications(notifications, seen) {
  return notifications.filter(
    (notification) => notification.taskId && !notification.read && !seen.has(notification.id),
  );
}

/** Marks every current record as seen without firing — used on the first poll. */
function markAllSeen(notifications, seen) {
  for (const notification of notifications) seen.add(notification.id);
}

module.exports = { pickNewNotifications, markAllSeen };
