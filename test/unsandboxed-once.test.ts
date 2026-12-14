// FORK(allow-once): tests for one-time grants and running one bash command outside the sandbox.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";

import extension from "../src/extension.ts";

type Handler = (event: any, ctx: ExtensionContext) => any;

const ALLOW_ONCE = "Allow once";
const ABORT = "Abort (keep blocked)";

const canSandbox =
  process.platform === "darwin" || (process.platform === "linux" && existsSync("/usr/bin/bwrap"));

/** An rpc-mode session whose select dialog answers with `answers` in order and records each title. */
async function session(
  t: TestContext,
  sandbox: (root: string) => Record<string, unknown>,
  { hasUI = true, answers = [] as (string | undefined)[] } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-unsandboxed-")));
  const work = join(root, "work");
  const agentDir = join(root, "agent");
  mkdirSync(work);
  mkdirSync(join(root, "protected"));
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "sandbox.json"), JSON.stringify(sandbox(root)));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const handlers = new Map<string, Handler>();
  let bash: Parameters<ExtensionAPI["registerTool"]>[0] | undefined;
  const titles: string[] = [];
  const api = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerTool: (tool: typeof bash) => {
      if (tool?.name === "bash") bash = tool;
    },
    registerFlag: () => {},
    registerShortcut: () => {},
    registerCommand: () => {},
    getFlag: () => false,
    events: { emit() {} },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: work,
    mode: "rpc",
    hasUI,
    sessionManager: SessionManager.inMemory(work),
    isProjectTrusted: () => true,
    ui: {
      notify: () => {},
      setStatus: () => {},
      theme: { fg: (_color: string, text: string) => text },
      select: async (title: string) => {
        titles.push(title);
        return answers.shift();
      },
    },
  } as unknown as ExtensionToolContext;
  extension(api);
  await handlers.get("session_start")!({ reason: "startup" }, ctx);
  t.after(async () => {
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    work,
    titles,
    async bash(command: string, dangerouslyDisableSandbox?: boolean) {
      const result = await bash!.execute(
        "test",
        { command, timeout: 5, dangerouslyDisableSandbox },
        undefined,
        undefined,
        ctx,
      );
      return result.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
    },
    toolCall: (input: Record<string, unknown>, toolName = "bash") =>
      handlers.get("tool_call")!({ type: "tool_call", toolName, input }, ctx),
  };
}

/** protected/ is read-only in the sandbox, so a write there shows whether the sandbox applied. */
function protectDirectory(root: string) {
  return {
    enabled: true,
    network: { disabled: true },
    filesystem: {
      allowRead: [root],
      denyRead: [],
      allowWrite: [root],
      denyWrite: [join(root, "protected")],
    },
  };
}

test(
  "an approved request runs one command outside the sandbox",
  { skip: !canSandbox, timeout: 15_000 },
  async (t) => {
    const current = await session(t, protectDirectory, { answers: [ALLOW_ONCE] });
    const outside = join(current.root, "protected", "outside.txt");

    assert.match(await current.bash(`printf x > ${JSON.stringify(outside)}`), /Read-only/);
    assert.equal(existsSync(outside), false, "the sandbox blocks the write");

    await current.bash(`printf x > ${JSON.stringify(outside)}`, true);
    assert.equal(existsSync(outside), true, "the approved command ran outside");
    assert.equal(current.titles.length, 1);
    assert.match(current.titles[0]!, /Run outside the sandbox\?/);
    assert.ok(current.titles[0]!.includes(outside), "the prompt shows the command");
  },
);

test(
  "a denied, dismissed or headless request never runs the command",
  { skip: !canSandbox, timeout: 15_000 },
  async (t) => {
    for (const { hasUI, answers } of [
      { hasUI: true, answers: [ABORT] },
      { hasUI: true, answers: [undefined] },
      { hasUI: false, answers: [] },
    ]) {
      const current = await session(t, protectDirectory, { hasUI, answers });
      const marker = join(current.work, "ran");

      await assert.rejects(
        current.bash(`printf x > ${JSON.stringify(marker)}`, true),
        /did not approve/,
      );
      assert.equal(existsSync(marker), false);
      assert.equal(current.titles.length, hasUI ? 1 : 0);
    }
  },
);

test("the flag is ignored while the sandbox is disabled", async (t) => {
  const current = await session(t, () => ({ enabled: false }));
  const marker = join(current.work, "ran");

  await current.bash(`printf x > ${JSON.stringify(marker)}`, true);
  assert.equal(existsSync(marker), true);
  assert.deepEqual(current.titles, []);
});

test(
  "an unsandboxed request skips the domain prompt",
  { skip: !canSandbox, timeout: 15_000 },
  async (t) => {
    const current = await session(
      t,
      () => ({ enabled: true, network: { allowedDomains: [], deniedDomains: [] } }),
      { hasUI: false },
    );
    const command = "curl https://example.com";

    assert.equal(await current.toolCall({ command, dangerouslyDisableSandbox: true }), undefined);
    const blocked = await current.toolCall({ command });
    assert.equal(blocked?.block, true, "without the flag the unknown domain is still blocked");
  },
);

test(
  "Allow once lets one read through and saves nothing",
  { skip: !canSandbox, timeout: 15_000 },
  async (t) => {
    const current = await session(
      t,
      (root) => ({
        enabled: true,
        network: { disabled: true },
        filesystem: {
          allowRead: [join(root, "work")],
          denyRead: [],
          allowWrite: [],
          denyWrite: [],
        },
      }),
      { answers: [ALLOW_ONCE, ABORT] },
    );
    const path = join(current.root, "protected", "note.txt");

    assert.equal(await current.toolCall({ path }, "read"), undefined, "the first read is allowed");
    const second = await current.toolCall({ path }, "read");
    assert.equal(second?.block, true, "the grant did not outlive the read");
    assert.equal(current.titles.length, 2);
  },
);
