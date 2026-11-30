import assert from "node:assert/strict";
import test from "node:test";
import { chatGithubTools } from "../apps/server/src/engine/conversation.ts";
import type { GitHubAuth } from "../apps/server/src/github-auth.ts";

/** A stub GitHubAuth whose adapter records calls and returns fixtures. */
function fakeGitHub(behavior: "ok" | "denied") {
  const calls: string[] = [];
  const adapter = {
    listPullRequests: async (repo: string, options: unknown) => {
      calls.push(`listPullRequests:${repo}:${JSON.stringify(options)}`);
      if (behavior === "denied") throw new Error('Repository "evil/repo" is not allowlisted.');
      return [{ number: 30, title: "Merge queue", state: "open" }];
    },
    getPullRequest: async (_repo: string, number: number) => ({
      number,
      title: "A PR",
      body: "x".repeat(20000),
      state: "open",
    }),
    listIssues: async (_repo: string, _options: unknown) => [{ number: 47, title: "CI" }],
    searchCode: async (_repo: string, query: string) => {
      calls.push(`searchCode:${query}`);
      return [{ path: "src/index.ts" }];
    },
  };
  const github = {
    configured: () => true,
    adapterFor: async () => adapter,
  } as unknown as GitHubAuth;
  return { github, calls };
}

function toolNamed(tools: ReturnType<typeof chatGithubTools>, name: string) {
  const tool = tools.find((entry) => entry.name === name);
  assert.ok(tool?.execute, `tool ${name} missing`);
  return tool.execute;
}

test("chat github tools expose read-only PR/issue/code access", async () => {
  const { github, calls } = fakeGitHub("ok");
  const tools = chatGithubTools(github, "local-user");
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "github_list_issues",
    "github_list_prs",
    "github_read_pr",
    "github_search_code",
  ]);
  for (const tool of tools) assert.match(tool.description, /[Rr]ead-only/);

  const result = (await toolNamed(
    tools,
    "github_list_prs",
  )({
    repo: "colin4k1024/openmuse",
    state: "open",
    limit: 5,
  })) as { number: number }[];
  assert.equal(result[0].number, 30);
  assert.match(calls[0], /listPullRequests:colin4k1024\/openmuse/);

  // The PR body is bounded before it reaches the model.
  const detail = (await toolNamed(
    tools,
    "github_read_pr",
  )({
    repo: "colin4k1024/openmuse",
    number: 30,
  })) as {
    body: string;
  };
  assert.ok(detail.body.length <= 12000);
});

test("adapter failures (allowlist, auth) surface as tool errors, never throws", async () => {
  const { github } = fakeGitHub("denied");
  const tools = chatGithubTools(github, "local-user");
  const result = (await toolNamed(tools, "github_list_prs")({ repo: "evil/repo" })) as {
    error: string;
  };
  assert.match(result.error, /not allowlisted/);
});

test("an aborted signal stops the call before touching the adapter", async () => {
  const { github, calls } = fakeGitHub("ok");
  const tools = chatGithubTools(github, "local-user", AbortSignal.abort());
  await assert.rejects(toolNamed(tools, "github_search_code")({ repo: "a/b", query: "x" }));
  assert.equal(calls.length, 0);
});

test("workspace snapshot surfaces GitHub as a connector with real status", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createApp } = await import("../apps/server/src/app.ts");
  const { createStore } = await import("../apps/server/src/db.ts");
  const directory = await mkdtemp(join(tmpdir(), "openfuse-gh-conn-"));
  const db = await createStore({ dataDir: join(directory, "db") });
  // A GitHubAuth whose probe reports a connected account.
  const { github } = fakeGitHub("ok");
  const githubWithProbe = Object.assign(Object.create(Object.getPrototypeOf(github)), github, {
    probe: async () => ({
      state: "connected",
      connection: {
        id: "gh-cli",
        account: "octocat",
        scopes: [],
        mode: "gh-cli",
        host: "github.com",
      },
    }),
  });
  const server = await createApp(
    db,
    {
      mode: "sample",
      port: 8787,
      host: "127.0.0.1",
      publicUrl: "http://localhost:8787",
      dataDir: directory,
      agentBackend: "sample",
      googleRedirectUri: "http://localhost:8787/api/google/callback",
      allowedOrigins: [],
      githubEnabled: true,
      githubAllowedRepos: ["octocat/hello"],
    },
    { github: githubWithProbe },
  );
  try {
    const session = await server.app.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const token = (await session.json()).token;
    const workspace = await (
      await server.app.request("/api/workspace", {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    const githubConn = workspace.connections.find((c: { id: string }) => c.id === "github");
    assert.equal(githubConn.status, "connected");
    assert.equal(githubConn.account, "octocat");
    assert.ok(githubConn.capabilities.includes("Repositories (read)"));
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
