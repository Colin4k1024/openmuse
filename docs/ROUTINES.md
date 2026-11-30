# Routines — recurring natural-language tasks

A routine is work the assistant does on a schedule: "every morning at 08:00,
summarize my calendar and unread mail", "every Friday, remind me to file the
expense report". Each firing creates a regular task that the worker picks up;
its plan, evidence and result land in Activity and produce a notification like
any other task. A failed run surfaces as a failed task — nothing is dropped
silently.

## Creating routines

- **Chat**: ask for something recurring ("every morning at 8, …") and the
  assistant creates the routine with the `schedule_routine` tool.
- **Apps/Goals page**: the Routines section has a create form and per-routine
  pause / resume / delete.
- **API**: `POST /api/agent/routines` with
  `{ title, prompt, schedule: { kind: "daily" | "weekly", time: "HH:MM", weekday?: 0-6, timeZone?: string } }`.

## Schedule and timezone semantics

- `time` is a **wall-clock** time ("HH:MM", 24-hour) in the schedule's
  timezone, not a fixed UTC offset: an 08:30 routine in `America/New_York`
  fires at 08:30 local in both summer and winter (DST shifts follow the clock).
- `timeZone` is an IANA name (e.g. `Asia/Shanghai`). When omitted, the
  **server's local timezone** is used — for the desktop app that is the Mac it
  runs on. Invalid names are rejected with a 422 at creation.
- `weekly` requires `weekday` (0 = Sunday … 6 = Saturday).
- Pausing skips runs; resuming computes the next future slot — paused windows
  never backfire as catch-up bursts.

## Durability

Routines persist in the local store (`routines` kind). The server's
maintenance pass (at boot and every minute) materializes due runs as tasks
whose idempotency key is `routine:<id>:<scheduled instant>`, so:

- a restart never loses the schedule;
- a crash between task creation and schedule advancement retries the **same**
  task — never a duplicate;
- after a long outage, missed slots replay once each, in order.

Routines coexist with page monitors and GitHub digests; they share the task
worker lease/retry machinery and the notification path.
