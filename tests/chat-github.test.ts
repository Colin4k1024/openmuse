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
