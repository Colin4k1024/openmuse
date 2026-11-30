import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { nextRoutineRun } from "../apps/server/src/routines.ts";
import type { AgentTask, Routine } from "../packages/domain/src/agent.ts";

let db: Store, directory: string, token: string;
let server: Awaited<ReturnType<typeof createApp>>;
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openfuse-routines-"));
  db = await createStore({ dataDir: join(directory, "db") });
  const config: Config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: ["http://localhost:8081"],
  };
  server = await createApp(db, config);
  const session = await server.app.request("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  token = (await session.json()).token;
});
after(async () => {
  await db?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("nextRoutineRun computes wall-clock schedules across timezones", () => {
  // Daily 08:00 UTC: before the slot today, at the slot → tomorrow.
  assert.equal(
    nextRoutineRun(
      { kind: "daily", time: "08:00", timeZone: "UTC" },
      new Date("2026-01-01T07:00:00Z"),
    ),
    "2026-01-01T08:00:00.000Z",
  );
  assert.equal(
    nextRoutineRun(
      { kind: "daily", time: "08:00", timeZone: "UTC" },
      new Date("2026-01-01T08:00:00Z"),
    ),
    "2026-01-02T08:00:00.000Z",
  );
  // Asia/Shanghai is UTC+8: 08:00 local is 00:00 UTC.
  assert.equal(
    nextRoutineRun(
      { kind: "daily", time: "08:00", timeZone: "Asia/Shanghai" },
      new Date("2026-01-01T07:00:00Z"),
    ),
    "2026-01-02T00:00:00.000Z",
  );
  // Weekly Wednesday 09:00 UTC, asked on Monday → the coming Wednesday.
  // 2026-01-05 is a Monday.
  assert.equal(
    nextRoutineRun(
      { kind: "weekly", time: "09:00", weekday: 3, timeZone: "UTC" },
      new Date("2026-01-05T10:00:00Z"),
    ),
    "2026-01-07T09:00:00.000Z",
  );
  // Kiritimati (UTC+14) must not shift the weekday enumeration.
  // 2026-01-09 is a Friday.
  assert.equal(
    nextRoutineRun(
      { kind: "weekly", time: "09:00", weekday: 5, timeZone: "Pacific/Kiritimati" },
      new Date("2026-01-05T10:00:00Z"),
    ),
    "2026-01-08T19:00:00.000Z",
  );
  // The default "local" zone resolves against the server clock.
  const local = nextRoutineRun({ kind: "daily", time: "08:00" }, new Date());
  assert.ok(Date.parse(local) > Date.now());
  // DST: America/New_York 08:30 is 13:00Z in winter and 12:00Z in summer —
  // the wall clock, not the UTC offset, is what stays fixed.
  assert.equal(
    nextRoutineRun(
      { kind: "daily", time: "08:30", timeZone: "America/New_York" },
      new Date("2026-01-10T00:00:00Z"),
    ),
    "2026-01-10T13:30:00.000Z",
  );
  assert.equal(
    nextRoutineRun(
      { kind: "daily", time: "08:30", timeZone: "America/New_York" },
      new Date("2026-07-10T00:00:00Z"),
    ),
    "2026-07-10T12:30:00.000Z",
  );
  assert.throws(() => nextRoutineRun({ kind: "daily", time: "08:00", timeZone: "Mars/Olympus" }));
});

test("create, validate, pause, resume and delete routines over HTTP", async () => {
  const created = await server.app.request("/api/agent/routines", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      title: "Morning briefing",
      prompt: "Summarize today's calendar and unread mail",
      schedule: { kind: "daily", time: "08:00", timeZone: "UTC" },
    }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const routine = (await created.json()) as Routine;
  assert.ok(Date.parse(routine.nextRunAt) > Date.now());
  assert.equal(routine.status, "active");

  for (const bad of [
    { title: "x", prompt: "y", schedule: { kind: "daily", time: "8am" } },
    { title: "x", prompt: "y", schedule: { kind: "weekly", time: "08:00" } },
    { title: "x", prompt: "y", schedule: { kind: "daily", time: "08:00", timeZone: "Mars" } },
  ]) {
    const response = await server.app.request("/api/agent/routines", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(bad),
    });
    assert.equal(response.status, 422, JSON.stringify(bad));
  }

  const control = (action: string) =>
    server.app.request(`/api/agent/routines/${routine.id}/control`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ action }),
    });
  const paused = await (await control("pause")).json();
  assert.equal(paused.status, "paused");
  const resumed = await (await control("resume")).json();
  assert.equal(resumed.status, "active");
  assert.ok(Date.parse(resumed.nextRunAt) > Date.now());
  // The workspace snapshot lists routines for the Apps/Goals pages.
  const snapshot = await (await server.app.request("/api/agent", { headers: headers() })).json();
  assert.equal(snapshot.routines.length, 1);
  await control("delete");
  const afterDelete = await (await server.app.request("/api/agent", { headers: headers() })).json();
  assert.equal(afterDelete.routines.length, 0);
});

test("a due routine materializes one idempotent task per slot; paused routines skip", async () => {
  // A routine whose slot is already past (e.g. the server was down then).
  await db.put<Routine>("local-user", "routines", {
    id: "routine-due",
    title: "Standup reminder",
    prompt: "Remind me about the standup",
    schedule: { kind: "daily", time: "09:00", timeZone: "UTC" },
    status: "active",
    nextRunAt: new Date(Date.now() - 60000).toISOString(),
    createdAt: new Date().toISOString(),
  });
  await db.put<Routine>("local-user", "routines", {
    id: "routine-paused",
    title: "Paused one",
    prompt: "Never runs",
    schedule: { kind: "daily", time: "09:00", timeZone: "UTC" },
    status: "paused",
    nextRunAt: new Date(Date.now() - 60000).toISOString(),
    createdAt: new Date().toISOString(),
  });

  await server.agent.reconcileRoutines("local-user");
  const tasks = await db.list<AgentTask>("local-user", "tasks");
  const routineTasks = tasks.filter((task) => task.kind === "routine");
  assert.equal(routineTasks.length, 1);
  assert.equal(routineTasks[0].input.routineId, "routine-due");
  assert.equal(routineTasks[0].prompt, "Remind me about the standup");
  const advanced = await db.get<Routine>("local-user", "routines", "routine-due");
  assert.ok(Date.parse(advanced?.nextRunAt ?? "") > Date.now());
  assert.equal(advanced?.lastTaskId, routineTasks[0].id);

  // Reconciling again must not duplicate the run for the same slot.
  await server.agent.reconcileRoutines("local-user");
  const after = (await db.list<AgentTask>("local-user", "tasks")).filter(
    (task) => task.kind === "routine",
  );
  assert.equal(after.length, 1);

  // The paused routine never materialized a task.
  assert.ok(!after.some((task) => task.input.routineId === "routine-paused"));
});
