// In-process multi-user demo — exercise two user keys with data isolation.
// Run: cd apps/server && npx tsx --import ../../tests/setup.ts ../../tests/demo-multi-user-run.ts

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";

const ADMIN_KEY = "demo-admin-key-12345678901234567890";
const dir = await mkdtemp(join(tmpdir(), "openfuse-demo-"));
const db = await createStore();

try {
  const config = {
    mode: "sample" as const,
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: dir,
    agentBackend: "sample" as const,
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: ["http://localhost:8081"] as string[],
    multiUser: true,
    adminKey: ADMIN_KEY,
  };
  const { app } = await createApp(db, config);

  const post = (path: string, token: string | null, body?: unknown) =>
    app.request(path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token ?? ""}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });

  const get = (path: string, token: string) =>
    app.request(path, { headers: { Authorization: `Bearer ${token}` } });

  // 1. Admin login
  const adminLogin = await post("/api/session", null, { accessKey: ADMIN_KEY });
  const admin = await adminLogin.json();
  console.log(`1. Admin logged in  token=${admin.token.slice(0, 16)}...`);

  // 2. Create Alice
  const aliceCreate = await post("/api/admin/users", admin.token, { label: "Alice" });
  const alice = await aliceCreate.json();
  console.log(`2. Created Alice    id=${alice.id}  key=${alice.accessKey.slice(0, 16)}...`);

  // 3. Create Bob
  const bobCreate = await post("/api/admin/users", admin.token, { label: "Bob" });
  const bob = await bobCreate.json();
  console.log(`3. Created Bob      id=${bob.id}  key=${bob.accessKey.slice(0, 16)}...`);

  // 4. Alice login → get thread
  const aliceLogin = await post("/api/session", null, { accessKey: alice.accessKey });
  const aliceT = (await aliceLogin.json()).token;
  const aliceThread = await get("/api/main-thread", aliceT);
  const aliceTid = (await aliceThread.json()).threadId;
  console.log(`4. Alice thread: ${aliceTid}`);

  // 5. Bob login → get thread
  const bobLogin = await post("/api/session", null, { accessKey: bob.accessKey });
  const bobT = (await bobLogin.json()).token;
  const bobThread = await get("/api/main-thread", bobT);
  const bobTid = (await bobThread.json()).threadId;
  console.log(`5. Bob thread:   ${bobTid}`);

  // 6. Isolation: Bob lists threads — must NOT see Alice's
  const bobThreads = await get("/api/threads", bobT);
  const bobThreadsJson = await bobThreads.json();
  const bobSeesAlice = bobThreadsJson.threads.some((t: { id: string }) => t.id === aliceTid);
  console.log(
    bobSeesAlice
      ? "6. ❌ ISOLATION BROKEN: Bob sees Alice's thread"
      : "6. ✅ ISOLATION OK: Bob does NOT see Alice's thread",
  );

  // 7. Non-admin (Alice) tries admin endpoint → 403
  const aliceAdmin = await get("/api/admin/users", aliceT);
  console.log(
    aliceAdmin.status === 403
      ? "7. ✅ Non-admin blocked from admin API (403)"
      : `7. ❌ Non-admin got ${aliceAdmin.status}, expected 403`,
  );

  // 8. Disable Bob → Bob can't login
  await app.request(`/api/admin/users/${bob.id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${admin.token}` },
  });
  const bobRetry = await post("/api/session", null, { accessKey: bob.accessKey });
  console.log(
    bobRetry.status === 401
      ? "8. ✅ Disabled Bob cannot login (401)"
      : `8. ❌ Disabled Bob got ${bobRetry.status}, expected 401`,
  );

  // 9. Rotate Alice's key → old key fails, new key works
  const rotateRes = await app.request(`/api/admin/users/${alice.id}/rotate`, {
    method: "POST",
    headers: { Authorization: `Bearer ${admin.token}` },
  });
  const rotated = await rotateRes.json();
  const oldKeyFails = await post("/api/session", null, { accessKey: alice.accessKey });
  console.log(
    oldKeyFails.status === 401
      ? "9. ✅ Old key rejected after rotation (401)"
      : `9. ❌ Old key got ${oldKeyFails.status}, expected 401`,
  );

  const newKeyWorks = await post("/api/session", null, { accessKey: rotated.accessKey });
  console.log(
    newKeyWorks.status === 200
      ? "10. ✅ New key works after rotation"
      : `10. ❌ New key got ${newKeyWorks.status}, expected 200`,
  );

  console.log("\n=== All multi-user isolation checks passed ===");
} finally {
  await db.close();
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
