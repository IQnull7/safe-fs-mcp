# safe-fs-mcp

A lightweight **Model Context Protocol (MCP)** server written in TypeScript that exposes sandboxed filesystem tools over **stdio**.

It restricts all file access to a dedicated `sandboxdir/` directory using both lexical and symlink-resolved path checks, and uses a two-phase patch workflow (`propose_patch` → review → `apply_patch`) with explicit user approval (single-use elicitation nonce), optimistic concurrency control, per-file locking, and atomic temp-file writes before modifying anything on disk.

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
  - Shared `readAndValidateTarget()` check during `apply_patch` also captures file permissions (`stat.mode & 0o777`) so the replacement file restores the original mode via `fh.chmod`.
- **Two-phase patch workflow & approval (`src/patches.ts`, `src/tools.ts`)**
  - `propose_patch` stages changes in memory and returns a diff without touching disk.
  - `apply_patch` enforces user-initiated approval via MCP `inputRequired` / `inputResponse` using single-use 256-bit random nonces (`approvalNonces`, 10-minute TTL with lazy expiry pruning on creation).
  - Patches are removed via `deletePatch()`, which also clears any approval nonces bound to that `patchId`.
  - Re-validates the path and file snapshot inside a per-file async lock and atomically swaps in a sibling temp file, discarding the patch on content conflict, decline, cancel, or negative/invalid form payloads.

## Patch Approval Flow (`apply_patch`)

`apply_patch` enforces user-initiated approval before touching disk and never relies on model-supplied authorization flags.

- **Minimal input schema:** `apply_patch` accepts only `{ patchId: string }` (non-empty). Extra arguments such as `approve` or `approved` are stripped by Zod before the handler runs.
- **Two-round elicitation (`inputRequired`):**
  1. **Round 1 (request approval):** When `ctx.mcpReq.requestState()`, `ctx.mcpReq.inputResponses`, and `ctx.mcpReq.droppedInputResponseKeys` are all empty, the server confirms `patchId` exists, mints a single-use 256-bit random nonce (`randomBytes(32).toString("hex")`, 10-minute TTL, lazy expiry pruning on creation) bound to `patchId` in memory, and returns `inputRequired` with `mode: "form"`, the file path, the diff, and `ApprovalRequestSchema` (`z.object({ approve: z.boolean() })`). No file lock is acquired while waiting on the user.
  2. **Round 2 (verify and discard/proceed):** On re-entry, the nonce is looked up and deleted immediately via `consumeApprovalNonce()` (single-use even if later checks fail), checked for expiry and exact `patchId` match, and rejected if the response key (`approve_${patchId}`) appears in `droppedInputResponseKeys`. `inputResponse(...)` must return `kind: "elicit"`:
     - `decline` or `cancel` calls `deletePatch(patchId)` (clearing any associated nonces) and returns an error.
     - Only `action: "accept"` with raw `content` strictly matching `ApprovalContentSchema` (`z.strictObject({ approve: z.literal(true) })`) proceeds to write. `approve: false`, non-booleans, missing `content`, or extra keys call `deletePatch(patchId)` and fail closed.
     - Earlier malformed-state guards (missing/non-string `requestState`, invalid/expired/reused/mismatched nonce, dropped response key, non-`elicit` response, or unexpected `action`) fail closed without writing (burning the nonce if one was consumed).
- **Protocol compatibility:** Uses `@modelcontextprotocol/server` `inputRequired`/`inputResponse` APIs (verified on `2.5.0`), supporting both native MCP `2026-07-28` `input_required` multi-round-trip retries (MRTR) and `2025-*` clients via `LegacyInputRequiredShim` (`elicitation/create`). Clients that do not declare elicitation capability fail closed in the SDK before Round 2.

## Concurrent Write Safety

After approval succeeds, `apply_patch` serializes writes and avoids direct in-place overwrites:

- **Per-file FIFO lock (`withFileLock`):** Acquires an in-process promise queue keyed by the canonical resolved path (lowercased on Windows for NTFS case-insensitivity) and removes the map entry in `finally` once the queue drains.
- **Re-verification inside the lock:** Re-checks `getPatch(patchId)` (prevents duplicate concurrent applies) and re-runs `resolveInSandbox(patch.relPath)` (aborts if the canonical target shifted while waiting for the lock).
- **Optimistic content check:** Reads and validates the target (`isFile()`, `<= 1,000,000` bytes, no `\0` byte, captures `stat.mode & 0o777`). If disk content no longer matches `patch.originalContent`, the patch is discarded before creating any temp file.
- **Atomic same-directory temp write:** Opens a unique sibling temp file (`.<basename>.<pid>.<24-hex>.tmp`) with flag `"wx"` (exclusive create; refuses pre-existing files or symlinks), writes `proposedContent`, restores `initial.mode` via `fh.chmod`, and closes the handle in `finally`.
- **Pre-rename re-read and cleanup:** Re-resolves and re-reads the target immediately before `fs.rename(tempPath, recheckedPath)` and discards the patch if the file changed mid-apply. `deletePatch(patchId)` runs only after `rename` succeeds (if `rename` throws, the pending patch stays in memory, though the single-use nonce is already burned). Any created, un-renamed temp file is unlinked in `finally`.

## Tech Stack

- **Runtime:** Node.js (ESM, `"type": "module"`)
- **Language:** TypeScript (`strict: true`, `ES2023`, `NodeNext`, `noEmit: true`)
- **MCP SDK:** `@modelcontextprotocol/server` (`^2.0.0`, tested with `2.5.0`) with stdio transport
- **Validation:** `zod` (`^4.0.0`, tested with `4.6.7`)
- **Runner:** `tsx` (`^4.0.0`)
- **Testing:** `vitest` (`^3.0.0`, tested with `3.2.7`)

## Project Structure

```text
safe-fs-mcp/
├── src/
│   ├── stdio.ts              # Stdio transport entrypoint
│   ├── server.ts             # McpServer factory & tool registration
│   ├── tools.ts              # MCP tools, approval gate, file lock & atomic writes
│   ├── sandbox.ts            # SANDBOX_ROOT and resolveInSandbox()
│   └── patches.ts            # Pending patch store, approval nonces & diff builder
├── test/
│   ├── sandbox.test.ts       # Unit tests for resolveInSandbox() (5 tests)
│   └── apply_patch.test.ts   # Approval & concurrency/write-safety tests (13 tests)
├── sandboxdir/               # Runtime sandbox directory (gitignored)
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

### Run Tests & Typecheck

```bash
npx tsc --noEmit
npm test
```

You can also run Vitest directly with `npx vitest run`.

The automated suite covers **18 tests** across two files:

- **`test/sandbox.test.ts` (5 tests):** Sandbox containment checks.
- **`test/apply_patch.test.ts` (13 tests):** Drives `registerTools(server)` over `InMemoryTransport.createLinkedPair()` using the `2025-11-25` handshake (`LegacyInputRequiredShim` → `elicitation/create`), covering:
  - Two distinct patches on the same file via `Promise.all` (exactly 1 succeeds, 1 write)
  - Same `patchId` applied twice concurrently (1 write)
  - `approve`: prompts with relative path and diff, writes only after approval
  - `decline`: fails closed, leaves file unchanged, and discards patch (no second prompt on retry)
  - `cancel`: fails closed and leaves file unchanged
  - Malformed/negative elicitation responses (non-boolean `approve`, `approve: false`, missing `content`, unexpected extra key): all fail closed
  - Client without elicitation support: fails closed
  - Model-supplied `approve` argument: cannot bypass elicitation
  - File edited after proposal (before `apply_patch`): rejected
  - File edited mid-apply (before rename/write): rejected with no leftover `.tmp` file

### Manual Testing with MCP Inspector

Create a scratch file inside `sandboxdir/`, then launch Inspector from the repo root (avoid plain `npm run dev:stdio`, since npm prints a banner to stdout that breaks JSON-RPC):

```powershell
npx @modelcontextprotocol/inspector npx tsx src/stdio.ts
```

If Windows fails to spawn `npx` directly, launch `npx @modelcontextprotocol/inspector` and connect over **STDIO** with command `node` and arguments `--import tsx src/stdio.ts` (or `npm` with `run -s dev:stdio`).

In the UI, verify `apply_patch` exposes only `patchId`, run `propose_patch` → `apply_patch`, and test:

- **Accept (`{"approve": true}`):** updates the file and removes `patchId`.
- **Negative accept (`{"approve": false}`):** returns `Approval not granted...`, leaves the file unchanged, and discards `patchId`.
- **Decline / Cancel:** fails closed and leaves the file unchanged.
- **Malformed JSON values** (e.g., `{"approve": "yes"}` or `{"approve": true, "extra": 1}`): rejected and discarded.

If using the **Edit as JSON** toggle in Inspector, property names must be double-quoted.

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
| `apply_patch` | `{ patchId: string }` | Requests user approval via `inputRequired` (single-use nonce, strict `{ approve: true }` check), acquires a per-file lock, re-validates path and content before and after writing a sibling `"wx"` temp file, atomically renames into place, and deletes the pending patch. |

All tool errors are returned with `isError: true` and a plain-text message in `content`.

### Patch Workflow

1. Call `propose_patch` with the target relative `path` and full `newContent`.
2. Review the returned diff and `patchId`.
3. Call `apply_patch` with the `patchId`. Round 1 returns an approval prompt showing the file path and diff without locking or writing.
4. Approve with `{ approve: true }`. Round 2 consumes the single-use nonce, locks the canonical file path, verifies disk content matches the proposal both before and after writing the temp file, and atomically swaps the file in place. Declining, cancelling, sending `approve: false`, or providing a malformed payload discards the patch without writing.

## Limitations & Notes

- **Existing files only:** `resolveInSandbox()` calls `fs.realpath()`, so `propose_patch` can only modify files that already exist in `sandboxdir/` (it cannot create new files).
- **In-memory patch storage:** Pending patches (`mpp`) are stored in a `Map` with no persistence, entry cap, or TTL—restarting the server clears all pending patches. (Approval nonces in `approvalNonces` expire after 10 minutes with lazy pruning on creation, though they are also in-memory only.)
- **Simple diff output:** `buildSimpleDiff()` compares lines index-by-index rather than computing an LCS/Myers diff, so inserting or removing a line shifts subsequent lines in the displayed diff.
- **Binary detection:** Files containing a null byte (`0x00`) are rejected, which also blocks UTF-16/UTF-32 text files.
- **External edits at rename boundary:** Another process can still modify the target in the narrow window between the pre-rename re-read and `fs.rename`.
- **Parent directory symlink/junction swaps:** Node's path-based `fs` calls do not pin open directory file descriptors, so a parent directory symlink/junction can still be repointed between resolution, temp-file creation, re-read, and rename.
- **Single-process locking & Windows sharing locks:** `fileLocks` only coordinates calls within one Node.js process. On Windows, `fs.rename` may fail with `EPERM`/`EBUSY` if an editor or antivirus locks the file (it fails closed and removes the temp file), and POSIX permission bits restored via `fh.chmod` largely do not apply on NTFS.
- **Silent client-side MRTR cancels:** On `2026-07-28` MRTR clients, if the client handles Decline/Cancel locally without sending Round 2, the server never receives it; the patch remains in `mpp` and the unused nonce expires after 10 minutes.
- **Automated coverage gaps:** `test/apply_patch.test.ts` currently exercises the `2025-11-25` shim path only (no automated `2026-07-28` MRTR test, spawned `stdio` integration test, or CI workflow yet), and malformed-response tests only assert on the first call rather than verifying retry rejection.
- **Pending hardening items:** Bounded `mpp` cache with TTL/entry caps, Myers/LCS unified diff with `@@` hunk headers, stripping host absolute paths from error messages, fatal UTF-8 decoding (`TextDecoder`), `\0` checks on `newContent`, and applying the ignored/secret directory denylist consistently outside `search_files`.
- **No build step yet:** `tsconfig.json` uses `"noEmit": true`, and code runs directly via `tsx`.
- **Cross-platform note:** One test case in `test/sandbox.test.ts` checks a Windows absolute path (`C:\Windows\win.ini`).
- **Path-prefix quirk:** `assertInside()` checks `rel.startsWith("..")`, which rejects legitimate filenames directly inside `sandboxdir/` that start with `..` (e.g., `..notes.txt`).
- **Version metadata:** `package.json` is `0.1.0`, while `src/server.ts` advertises MCP server version `0.3.0`.