import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Store } from "./db.ts";

export interface UserRecord {
  /** Owner ID — used for data isolation in Store and session attribution. */
  id: string;
  /** Human-readable display name. */
  label: string;
  /** SHA-256 hash of the user's access key. Never store plaintext. */
  accessKey: string;
  role: "admin" | "user";
  createdAt: string;
  status: "active" | "disabled";
}

/** Service for managing users (multi-user mode, arch-design-v2 §8). */
export class UserService {
  constructor(private readonly db: Store) {}

  /** Look up a user by their plaintext access key. Scans all users (fine for <10). */
  async getByAccessKey(accessKey: string): Promise<UserRecord | null> {
    const hash = createHash("sha256").update(accessKey).digest("hex");
    const users = await this.db.list<UserRecord>("system", "users");
    return users.find((u) => u.accessKey === hash && u.status === "active") ?? null;
  }

  /** Look up a user by their owner ID (primary key). */
  async getByOwnerId(ownerId: string): Promise<UserRecord | null> {
    return this.db.get<UserRecord>("system", "users", ownerId);
  }

  /** List all users (metadata only — access key hash is never exposed). */
  async listUsers(): Promise<UserRecord[]> {
    return this.db.list<UserRecord>("system", "users");
  }

  /** Create a user with a random access key. Returns the plaintext key once — it is never stored. */
  async createUser(
    label: string,
    role: "admin" | "user" = "user",
  ): Promise<{ user: UserRecord; plainKey: string }> {
    const plainKey = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(plainKey).digest("hex");
    const user: UserRecord = {
      id: randomUUID(),
      label,
      accessKey: hash,
      role,
      createdAt: new Date().toISOString(),
      status: "active",
    };
    await this.db.put("system", "users", user);
    return { user, plainKey };
  }

  /**
   * Bootstrap the initial admin user on first startup.
   * ADMIN_KEY is the admin's access key. Only called when no admin exists yet.
   */
  async bootstrapAdmin(adminKey: string): Promise<UserRecord> {
    const existing = await this.db.list<UserRecord>("system", "users");
    const admin = existing.find((u) => u.role === "admin" && u.status === "active");
    if (admin) return admin;

    const hash = createHash("sha256").update(adminKey).digest("hex");
    const user: UserRecord = {
      id: "admin",
      label: "Admin",
      accessKey: hash,
      role: "admin",
      createdAt: new Date().toISOString(),
      status: "active",
    };
    await this.db.put("system", "users", user);
    return user;
  }

  /** Disable a user by owner ID. Returns false if the user was not found. */
  async disableUser(ownerId: string): Promise<boolean> {
    const user = await this.db.get<UserRecord>("system", "users", ownerId);
    if (!user) return false;
    user.status = "disabled";
    await this.db.put("system", "users", user);
    return true;
  }

  /** Rotate a user's access key. Returns the new plaintext key once. */
  async rotateKey(ownerId: string): Promise<{ plainKey: string } | null> {
    const user = await this.db.get<UserRecord>("system", "users", ownerId);
    if (!user) return null;
    const plainKey = randomBytes(32).toString("base64url");
    user.accessKey = createHash("sha256").update(plainKey).digest("hex");
    await this.db.put("system", "users", user);
    return { plainKey };
  }
}
