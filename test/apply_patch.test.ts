import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { SANDBOX_ROOT } from "../src/sandbox.js";
import { registerTools } from "../src/tools.js";

const fsHooks = vi.hoisted(() => ({
  onReadFile: null as null | ((filePath: string | null) => Promise<void> | void),
  onWriteFile: null as null | ((filePath: string | null) => Promise<void> | void),
  onRename: null as null | ((oldPath: string | null, newPath: string | null) => Promise<void> | void),
}));

function asPathString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value instanceof URL) return value.pathname;
  return null;
}

vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

  const wrappedReadFile = (async (...args: unknown[]) => {
    const result = await (actual.readFile as (...a: unknown[]) => Promise<unknown>)(...args);
    if (fsHooks.onReadFile) {
      await fsHooks.onReadFile(asPathString(args[0]));
    }
    return result;
  }) as typeof actual.readFile;

  const wrappedWriteFile = (async (...args: unknown[]) => {
    await (actual.writeFile as (...a: unknown[]) => Promise<void>)(...args);
    if (fsHooks.onWriteFile) {
      await fsHooks.onWriteFile(asPathString(args[0]));
    }
  }) as typeof actual.writeFile;

  const wrappedRename: typeof actual.rename = async (oldPath, newPath) => {
    await actual.rename(oldPath, newPath);
    if (fsHooks.onRename) {
      await fsHooks.onRename(asPathString(oldPath), asPathString(newPath));
    }
  };

  const wrapped = {
    ...actual,
    readFile: wrappedReadFile,
    writeFile: wrappedWriteFile,
    rename: wrappedRename,
  };

  return {
    ...wrapped,
    default: wrapped,
  };
});

type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

type ToolCallOutcome = {
  isError: boolean;
  text: string;
};

type ElicitReply = Record<string, unknown>;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function samePath(a: string | null, b: string): boolean {
  if (!a) return false;
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return process.platform === "win32"
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface TestPeer {
  elicitRequests: Array<Record<string, unknown>>;
  setElicitHandler: (fn: (params: Record<string, unknown>) => ElicitReply | Promise<ElicitReply>) => void;
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolCallOutcome>;
  close: () => Promise<void>;
}

const openPeers: TestPeer[] = [];

async function createPeer(options?: { supportsElicitation?: boolean }): Promise<TestPeer> {
  const supportsElicitation = options?.supportsElicitation ?? true;
  const server = new McpServer({ name: "safe-fs-test", version: "0.0.0" });
  registerTools(server);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, { resolve: (msg: JsonRpcMessage) => void; reject: (err: Error) => void }>();
  const elicitRequests: Array<Record<string, unknown>> = [];
  let nextId = 1;

  let elicitHandler: (params: Record<string, unknown>) => ElicitReply | Promise<ElicitReply> = () => ({
    action: "accept",
    content: { approve: true },
  });

  const sendRaw = (msg: JsonRpcMessage) =>
    clientTransport.send(msg as unknown as Parameters<InMemoryTransport["send"]>[0]);

  clientTransport.onmessage = (raw) => {
    const msg = raw as unknown as JsonRpcMessage;

    if (typeof msg.method === "string" && msg.id !== undefined) {
      if (msg.method === "elicitation/create") {
        const params = msg.params ?? {};
        elicitRequests.push(params);
        void Promise.resolve(elicitHandler(params)).then(
          (result) => sendRaw({ jsonrpc: "2.0", id: msg.id, result }),
          (err) =>
            sendRaw({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
            }),
        );
      } else {
        void sendRaw({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported method: ${msg.method}` },
        });
      }
      return;
    }

    if (typeof msg.id === "number") {
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter.resolve(msg);
      }
    }
  };

  async function request(method: string, params: Record<string, unknown>): Promise<JsonRpcMessage> {
    const id = nextId++;
    const responsePromise = new Promise<JsonRpcMessage>((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    await sendRaw({ jsonrpc: "2.0", id, method, params });
    return responsePromise;
  }

  await server.connect(serverTransport);
  await clientTransport.start();

  const initRes = await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: supportsElicitation ? { elicitation: { form: {} } } : {},
    clientInfo: { name: "vitest-peer", version: "1.0.0" },
  });
  if (initRes.error) {
    throw new Error(`initialize failed: ${initRes.error.message}`);
  }
  await sendRaw({ jsonrpc: "2.0", method: "notifications/initialized" });

  const peer: TestPeer = {
    elicitRequests,
    setElicitHandler: (fn) => {
      elicitHandler = fn;
    },
    callTool: async (name, args) => {
      const msg = await request("tools/call", { name, arguments: args });
      if (msg.error) {
        return { isError: true, text: msg.error.message };
      }
      const resObj = (msg.result ?? {}) as {
        isError?: boolean;
        content?: Array<{ type?: string; text?: string }>;
      };
      const text = (resObj.content ?? [])
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text ?? "")
        .join("\n");
      return { isError: Boolean(resObj.isError), text };
    },
    close: async () => {
      await clientTransport.close();
      await server.close();
    },
  };

  openPeers.push(peer);
  return peer;
}

function extractPatchId(text: string): string {
  const match = /Patch proposed \(NOT applied yet\): (patch_[a-zA-Z0-9_-]+)/.exec(text);
  if (!match?.[1]) {
    throw new Error(`Could not extract patchId from: ${text}`);
  }
  return match[1];
}

let actualFs: typeof import("node:fs/promises");
let testDir = "";
let absFile = "";
let relFile = "";
let targetWrites = 0;

beforeAll(async () => {
  actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
});

beforeEach(async () => {
  await actualFs.mkdir(SANDBOX_ROOT, { recursive: true });
  testDir = await actualFs.mkdtemp(path.join(SANDBOX_ROOT, "__test-apply-patch-"));
  absFile = path.join(testDir, "notes.txt");
  relFile = path.relative(SANDBOX_ROOT, absFile);
  targetWrites = 0;

  fsHooks.onReadFile = null;
  fsHooks.onWriteFile = (filePath) => {
    if (samePath(filePath, absFile)) targetWrites += 1;
  };
  fsHooks.onRename = (_oldPath, newPath) => {
    if (samePath(newPath, absFile)) targetWrites += 1;
  };
});

afterEach(async () => {
  fsHooks.onReadFile = null;
  fsHooks.onWriteFile = null;
  fsHooks.onRename = null;

  while (openPeers.length > 0) {
    const peer = openPeers.pop();
    if (peer) {
      await peer.close().catch(() => {});
    }
  }

  if (testDir) {
    await actualFs.rm(testDir, { recursive: true, force: true });
  }
});

describe("apply_patch", () => {
  it("two distinct patches on one file via Promise.all: exactly one succeeds", async () => {
    await actualFs.writeFile(absFile, "line 1\nline 2\n", "utf8");
    const peer = await createPeer();

    const patchA = extractPatchId(
      (await peer.callTool("propose_patch", { path: relFile, newContent: "line 1\nA\n" })).text,
    );
    const patchB = extractPatchId(
      (await peer.callTool("propose_patch", { path: relFile, newContent: "line 1\nB\n" })).text,
    );

    const firstReadEntered = deferred();
    const secondReadEntered = deferred();
    const releaseFirstRead = deferred();
    let reads = 0;

    fsHooks.onReadFile = async (filePath) => {
      if (!samePath(filePath, absFile)) return;
      reads += 1;
      if (reads === 1) {
        firstReadEntered.resolve();
        await releaseFirstRead.promise;
      } else if (reads === 2) {
        secondReadEntered.resolve();
        releaseFirstRead.resolve();
      }
    };

    const p1 = peer.callTool("apply_patch", { patchId: patchA });
    await firstReadEntered.promise;
    const p2 = peer.callTool("apply_patch", { patchId: patchB });

    // On unlocked code, Call 2 hits readFile immediately and releases Call 1.
    // The timeout only prevents deadlock once Problem 2's per-file lock blocks Call 2.
    await Promise.race([secondReadEntered.promise, sleep(150)]);
    releaseFirstRead.resolve();

    const [r1, r2] = await Promise.all([p1, p2]);
    const successes = [r1, r2].filter((r) => !r.isError).length;
    const failures = [r1, r2].filter((r) => r.isError).length;

    expect(successes).toBe(1);
    expect(failures).toBe(1);
    expect(targetWrites).toBe(1);
    expect(await actualFs.readFile(absFile, "utf8")).toBe(
      !r1.isError ? "line 1\nA\n" : "line 1\nB\n",
    );
  });

  it("same patchId applied twice concurrently: one write", async () => {
    await actualFs.writeFile(absFile, "v0\n", "utf8");
    const peer = await createPeer();

    const patchId = extractPatchId(
      (await peer.callTool("propose_patch", { path: relFile, newContent: "v1\n" })).text,
    );

    const firstReadEntered = deferred();
    const secondReadEntered = deferred();
    const releaseFirstRead = deferred();
    let reads = 0;

    fsHooks.onReadFile = async (filePath) => {
      if (!samePath(filePath, absFile)) return;
      reads += 1;
      if (reads === 1) {
        firstReadEntered.resolve();
        await releaseFirstRead.promise;
      } else if (reads === 2) {
        secondReadEntered.resolve();
        releaseFirstRead.resolve();
      }
    };

    const p1 = peer.callTool("apply_patch", { patchId });
    await firstReadEntered.promise;
    const p2 = peer.callTool("apply_patch", { patchId });

    await Promise.race([secondReadEntered.promise, sleep(150)]);
    releaseFirstRead.resolve();

    const [r1, r2] = await Promise.all([p1, p2]);
    const successes = [r1, r2].filter((r) => !r.isError).length;

    expect(successes).toBe(1);
    expect(targetWrites).toBe(1);
    expect(await actualFs.readFile(absFile, "utf8")).toBe("v1\n");
  });

  it("approve: prompts with file path and diff, writes only after approval", async () => {
    await actualFs.writeFile(absFile, "old\n", "utf8");
    const peer = await createPeer();

    const patchId = extractPatchId(
      (await peer.callTool("propose_patch", { path: relFile, newContent: "new\n" })).text,
    );

    let diskDuringPrompt = "";
    peer.setElicitHandler(async () => {
      diskDuringPrompt = await actualFs.readFile(absFile, "utf8");
      return { action: "accept", content: { approve: true } };
    });

    const res = await peer.callTool("apply_patch", { patchId });

    expect(peer.elicitRequests).toHaveLength(1);
    const message = String(peer.elicitRequests[0]?.message ?? "");
    expect(message).toContain(relFile);
    expect(message).toContain("- old");
    expect(message).toContain("+ new");
    expect(diskDuringPrompt).toBe("old\n");
    expect(res.isError).toBe(false);
    expect(targetWrites).toBe(1);
    expect(await actualFs.readFile(absFile, "utf8")).toBe("new\n");
  });

  it("decline: fails closed, leaves file unchanged, and discards patch", async () => {
    await actualFs.writeFile(absFile, "old\n", "utf8");
    const peer = await createPeer();

    const patchId = extractPatchId(
      (await peer.callTool("propose_patch", { path: relFile, newContent: "new\n" })).text,
    );
    peer.setElicitHandler(() => ({ action: "decline" }));

    const first = await peer.callTool("apply_patch", { patchId });
    expect(peer.elicitRequests).toHaveLength(1);
    expect(first.isError).toBe(true);
    expect(targetWrites).toBe(0);
    expect(await actualFs.readFile(absFile, "utf8")).toBe("old\n");

    // Patch must already be deleted after decline (no second prompt).
    peer.setElicitHandler(() => ({ action: "accept", content: { approve: true } }));
    const retry = await peer.callTool("apply_patch", { patchId });
    expect(peer.elicitRequests).toHaveLength(1);
    expect(retry.isError).toBe(true);
    expect(targetWrites).toBe(0);
  });

  it("cancel: fails closed and leaves file unchanged", async () => {
    await actualFs.writeFile(absFile, "old\n", "utf8");
    const peer = await createPeer();

    const patchId = extractPatchId(
      (await peer.callTool("propose_patch", { path: relFile, newContent: "new\n" })).text,
    );
    peer.setElicitHandler(() => ({ action: "cancel" }));

    const res = await peer.callTool("apply_patch", { patchId });
    expect(peer.elicitRequests).toHaveLength(1);
    expect(res.isError).toBe(true);
    expect(targetWrites).toBe(0);
    expect(await actualFs.readFile(absFile, "utf8")).toBe("old\n");
  });

  it.each<[string, ElicitReply]>([
    ["non-boolean approve", { action: "accept", content: { approve: "yes" } }],
    ["approve is false", { action: "accept", content: { approve: false } }],
    ["missing content", { action: "accept" }],
    ["unexpected extra key", { action: "accept", content: { approve: true, extra: "x" } }],
  ])("malformed elicitation response (%s): fails closed", async (_label, reply) => {
    await actualFs.writeFile(absFile, "old\n", "utf8");
    const peer = await createPeer();

    const patchId = extractPatchId(
      (await peer.callTool("propose_patch", { path: relFile, newContent: "new\n" })).text,
    );
    peer.setElicitHandler(() => reply);

    const res = await peer.callTool("apply_patch", { patchId });
    expect(peer.elicitRequests).toHaveLength(1);
    expect(res.isError).toBe(true);
    expect(targetWrites).toBe(0);
    expect(await actualFs.readFile(absFile, "utf8")).toBe("old\n");
  });

  it("client without elicitation support: fails closed", async () => {
    await actualFs.writeFile(absFile, "old\n", "utf8");
    const peer = await createPeer({ supportsElicitation: false });

    const patchId = extractPatchId(
      (await peer.callTool("propose_patch", { path: relFile, newContent: "new\n" })).text,
    );

    const res = await peer.callTool("apply_patch", { patchId });
    expect(res.isError).toBe(true);
    expect(targetWrites).toBe(0);
    expect(await actualFs.readFile(absFile, "utf8")).toBe("old\n");
  });

  it("model-supplied approve argument cannot bypass elicitation", async () => {
    await actualFs.writeFile(absFile, "old\n", "utf8");
    const peer = await createPeer();

    const patchId = extractPatchId(
      (await peer.callTool("propose_patch", { path: relFile, newContent: "new\n" })).text,
    );
    peer.setElicitHandler(() => ({ action: "decline" }));

    const res = await peer.callTool("apply_patch", { patchId, approve: true, approved: true });
    expect(peer.elicitRequests).toHaveLength(1);
    expect(res.isError).toBe(true);
    expect(targetWrites).toBe(0);
    expect(await actualFs.readFile(absFile, "utf8")).toBe("old\n");
  });

  it("file edited after proposal (before apply_patch): rejected", async () => {
    await actualFs.writeFile(absFile, "old\n", "utf8");
    const peer = await createPeer();

    const patchId = extractPatchId(
      (await peer.callTool("propose_patch", { path: relFile, newContent: "new\n" })).text,
    );
    await actualFs.writeFile(absFile, "manual edit\n", "utf8");

    const res = await peer.callTool("apply_patch", { patchId });
    expect(res.isError).toBe(true);
    expect(targetWrites).toBe(0);
    expect(await actualFs.readFile(absFile, "utf8")).toBe("manual edit\n");
  });

  it("file edited mid-apply (before rename/write): rejected with no leftover temp file", async () => {
    await actualFs.writeFile(absFile, "old\n", "utf8");
    const peer = await createPeer();

    const patchId = extractPatchId(
      (await peer.callTool("propose_patch", { path: relFile, newContent: "new\n" })).text,
    );

    let edited = false;
    fsHooks.onReadFile = async (filePath) => {
      if (!edited && samePath(filePath, absFile)) {
        edited = true;
        await actualFs.writeFile(absFile, "mid-apply edit\n", "utf8");
      }
    };

    const res = await peer.callTool("apply_patch", { patchId });
    expect(res.isError).toBe(true);
    expect(targetWrites).toBe(0);
    expect(await actualFs.readFile(absFile, "utf8")).toBe("mid-apply edit\n");
    expect(await actualFs.readdir(testDir)).toEqual(["notes.txt"]);
  });
});