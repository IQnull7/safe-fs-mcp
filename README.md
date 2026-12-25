# safe-fs-mcp

A lightweight **Model Context Protocol (MCP)** server written in TypeScript that exposes sandboxed filesystem tools over **stdio**.

It restricts all file access to a dedicated `sandboxdir/` directory using both lexical and symlink-resolved path checks, and uses a two-phase patch workflow (`propose_patch` → review → `apply_patch`) with optimistic concurrency control before writing anything to disk.

## Features

- **Sandboxed path resolution (`src/sandbox.ts`)**
  - Rejects empty paths and null bytes (`\0`).
  - Validates lexical containment via `path.relative()` against `sandboxdir/` (blocking `../` traversal, sibling-prefix spoofs like `../sandboxdir-evil`, and out-of-sandbox absolute paths).
  - Resolves symlinks with `fs.realpath()` and re-validates containment so symlinks cannot escape the sandbox.
- **Read & write guardrails (`src/tools.ts`)**
  - Regular-file check (`stat.isFile()`).
  - 1 MB decimal size cap (`1,000,000` bytes) on file reads and proposed writes.
  - Binary-file rejection using null-byte detection (`buf.includes(0)`).
  - Search capped at `50` matching lines and ignores `node_modules`, `.git`, and `dist`.
- **Two-phase patch workflow (`src/patches.ts`)**
  - `propose_patch` stages changes in memory and returns a diff without touching disk.
  - `apply_patch` re-validates the path and checks that the file on disk still matches the proposed snapshot before overwriting, discarding the patch on conflict.
  - Patches are single-use and removed once applied or discarded.

## Tech Stack

- **Runtime:** Node.js (ESM, `"type": "module"`)
- **Language:** TypeScript (`strict: true`, `ES2023`, `NodeNext`, `noEmit: true`)
- **MCP SDK:** `@modelcontextprotocol/server` (`^2.0.0`) with stdio transport
- **Validation:** `zod` (`^4.0.0`)
- **Runner:** `tsx` (`^4.0.0`)
- **Testing:** `vitest` (`^3.0.0`)

## Project Structure

```text
safe-fs-mcp/
├── src/
│   ├── stdio.ts        # Stdio transport entrypoint
│   ├── server.ts       # McpServer factory & tool registration
│   ├── tools.ts        # MCP tools and shared safety guards
│   ├── sandbox.ts      # SANDBOX_ROOT and resolveInSandbox()
│   └── patches.ts      # In-memory pending patch store & diff builder
├── test/
│   └── sandbox.test.ts # Unit tests for resolveInSandbox()
├── sandboxdir/         # Runtime sandbox directory (gitignored)
├── package.json
├── tsconfig.json
└── .gitignore
```

## Getting Started

### Prerequisites

- Node.js (with ESM support; `@types/node` targets `^24.0.0`)
- npm

### Install

```bash
npm install
```

### Prepare the Sandbox Directory

`sandboxdir/` is gitignored. Create it in the project root and add any files you want the server to access:

```bash
mkdir sandboxdir
```

> The existing test suite expects `sandboxdir/dummy.txt` to exist.

### Run the Server (stdio)

```bash
npm run dev:stdio
```

Startup logs are written to `stderr` (`safe-fs-mcp running on stdio`) so `stdout` stays reserved for MCP JSON-RPC traffic.

### Run Tests

```bash
npm test
```

## MCP Client Configuration

Example stdio server entry for an MCP client:

```json
{
  "mcpServers": {
    "safe-fs-mcp": {
      "command": "npm",
      "args": ["run", "dev:stdio", "--silent"],
      "cwd": "/path/to/safe-fs-mcp"
    }
  }
}
```

## Available Tools

| Tool | Input Schema | Description |
| :--- | :--- | :--- |
| `ping` | *(none)* | Health check that returns `pong`. |
| `read_file` | `{ path: string }` | Reads a UTF-8 text file inside `sandboxdir/`. |
| `search_files` | `{ query: string }` | Case-insensitive substring search across text files in `sandboxdir/`. Returns up to 50 lines formatted as `<relPath>: <line>: <content>`. |
| `propose_patch` | `{ path: string, newContent: string }` | Stages a replacement in memory and returns a `patchId` and diff without modifying disk. Returns early if no changes are detected. |
| `apply_patch` | `{ patchId: string }` | Re-validates the target file, verifies content has not changed since proposal, writes the new content, and removes the pending patch. |

All tool errors are returned with `isError: true` and a plain-text message in `content`.

### Patch Workflow

1. Call `propose_patch` with the target relative `path` and full `newContent`.
2. Review the returned diff and `patchId`.
3. Call `apply_patch` with the `patchId` to write the file. If the file changed on disk in the meantime, the patch is discarded and you must call `propose_patch` again.

## Limitations & Notes

- **Existing files only:** `resolveInSandbox()` calls `fs.realpath()`, so `propose_patch` can only modify files that already exist in `sandboxdir/` (it cannot create new files).
- **In-memory patch storage:** Pending patches are stored in a `Map` with no persistence or TTL—restarting the server clears all pending patches.
- **Simple diff output:** `buildSimpleDiff()` compares lines index-by-index rather than computing an LCS/Myers diff, so inserting or removing a line shifts subsequent lines in the displayed diff.
- **Binary detection:** Files containing a null byte (`0x00`) are rejected, which also blocks UTF-16/UTF-32 text files.
- **No build step yet:** `tsconfig.json` uses `"noEmit": true`, and code runs directly via `tsx`.
- **Cross-platform note:** One test case in `test/sandbox.test.ts` checks a Windows absolute path (`C:\Windows\win.ini`).
- **Path-prefix quirk:** `assertInside()` checks `rel.startsWith("..")`, which rejects legitimate filenames directly inside `sandboxdir/` that start with `..` (e.g., `..notes.txt`).
- **Version metadata:** `package.json` is `0.1.0`, while `src/server.ts` advertises MCP server version `0.3.0`.
