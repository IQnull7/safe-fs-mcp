import fs from "node:fs/promises"
import path from "node:path"
import { inputRequired, inputResponse, type McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"
import { resolveInSandbox, SANDBOX_ROOT } from "./sandbox.js"
import { createPatch, getPatch, deletePatch, createApprovalNonce, consumeApprovalNonce } from "./patches.js"
import { randomBytes } from "node:crypto"

const MAX_READ_BYTES = 1000_000 //1000 KB cap so we do not blow up the RAM/ context window
const MAX_SEARCH_RESULTS = 50
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist"])

const fileLocks = new Map<string, Promise<void>>()

function normalizeLockKey(canonicalPath: string): string {
    const resolved = path.resolve(canonicalPath)
    return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

async function withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = fileLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
        release = resolve
    })
    const tail = prev.then(() => current)
    fileLocks.set(key, tail)

    await prev
    try {
        return await fn()
    } finally {
        release()
        if (fileLocks.get(key) === tail) {
            fileLocks.delete(key)
        }
    }
}

async function readAndValidateTarget(
    safePath: string,
    relPath: string
): Promise<{ ok: true; content: string; mode: number } | { ok: false; message: string }> {
    const stat = await fs.stat(safePath)
    if (!stat.isFile()) {
        return { ok: false, message: `Not a file: ${relPath}` }
    }
    if (stat.size > MAX_READ_BYTES) {
        return {
            ok: false,
            message: `File too large: ${stat.size} bytes. Max allowed bytes is ${MAX_READ_BYTES}`,
        }
    }
    const buf = await fs.readFile(safePath)
    if (buf.includes(0)) {
        return { ok: false, message: `Binary file detected: ${relPath}` }
    }
    return { ok: true, content: buf.toString("utf8"), mode: stat.mode & 0o777 }
}

const ApprovalRequestSchema = z.object({
    approve: z.boolean().describe("Set to true only to approve applying this patch to disk."),
})
const ApprovalContentSchema = z.strictObject({
    approve: z.literal(true),
})

export function registerTools(server: McpServer): void {
    server.registerTool(
        "ping",
        {
            description: "Health check tool that replies with pong.",
        },
        async () => {
            return {
                content: [{ type: "text", text: "pong" }],
            }
        }
    )

    server.registerTool(
        "read_file",
        {
            description: "Read UTF-8 text file inside the sandbox directory.",
            inputSchema: z.object({
                path: z.string().min(1).describe("Relative path inside sandbox")
            }),
        },
        async ({ path: userPath }) => {
            try {
                const safePath = await resolveInSandbox(userPath)
                const stat = await fs.stat(safePath)

                if (!stat.isFile()) {
                    return errorResult(`Not a file: ${userPath}`)
                }

                if (stat.size > MAX_READ_BYTES) {
                    return errorResult(
                        `File too large: ${stat.size} bytes. Max allowed bytes is ${MAX_READ_BYTES}`
                    )
                }
                const buf = await fs.readFile(safePath)
                if (buf.includes(0)) {
                    return errorResult(`Binary file detected: ${userPath}`)
                }
                return {
                    content: [{
                        type: "text",
                        text: buf.toString("utf8")
                    }],
                }
            } catch (err) {
                return errorResult(err instanceof Error ? err.message : String(err))
            }
        }
    )

    server.registerTool(
        "search_files",
        {
            description: "Search for a text substring inside all text files in the sandbox directory.",
            inputSchema: z.object({
                query: z.string().min(1).describe("Text to search for (case-insensitive)"),
            }),
        },
        async ({ query }) => {
            try {
                const needle = query.toLowerCase()
                const matches: string[] = []

                async function walk(dir: string): Promise<void> {
                    if (matches.length >= MAX_SEARCH_RESULTS) return

                    const entries = await fs.readdir(dir, { withFileTypes: true })

                    for (const entry of entries) {
                        if (matches.length >= MAX_SEARCH_RESULTS) return
                        if (IGNORED_DIRS.has(entry.name)) continue

                        const fullPath = path.join(dir, entry.name)
                        if (entry.isDirectory()) {
                            await walk(fullPath)
                        } else if (entry.isFile()) {
                            const relPath = path.relative(SANDBOX_ROOT, fullPath)
                            const safePath = await resolveInSandbox(relPath)
                            const stat = await fs.stat(safePath)

                            if (stat.size > MAX_READ_BYTES) continue

                            const buf = await fs.readFile(safePath)
                            if (buf.includes(0)) continue

                            const lines = buf.toString("utf8").split(/\r?\n/)
                            for (let i = 0; i < lines.length; i++) {
                                if (lines[i].toLowerCase().includes(needle)) {
                                    matches.push(`${relPath}: ${i + 1}: ${lines[i]}`)
                                    if (matches.length >= MAX_SEARCH_RESULTS) return
                                }
                            }
                        }
                    }

                }
                await walk(SANDBOX_ROOT)
                if (matches.length === 0) {
                    return {
                        content: [{
                            type: "text",
                            text: `No matches found for "${query}".`
                        }]
                    }
                }
                return {
                    content: [{
                        type: "text",
                        text: matches.join("\n")
                    }]
                }
            } catch (err) {
                return errorResult(err instanceof Error ? err.message : String(err))
            }
        }
    )

    server.registerTool(
        "propose_patch",
        {
            description: "Propose the user what the new patch will look like and how it will affect the old file. It does not write to the disk.",
            inputSchema: z.object({
                path: z.string().min(1).describe("Relative path inside sandbox."),
                newContent: z.string().describe("The new content to be overwritten if the user agrees.")
            })
        },
        async ({ path: userPath, newContent }) => {
            try {
                const safePath = await resolveInSandbox(userPath)
                const stat = await fs.stat(safePath)
                if (!stat.isFile()) {
                    return errorResult(`Not a file: ${userPath}`)
                }

                if (stat.size > MAX_READ_BYTES) {
                    return errorResult(
                        `File too large: ${stat.size} bytes. Max allowed bytes is ${MAX_READ_BYTES}`
                    )
                }
                const incomingBytes = Buffer.byteLength(newContent, "utf8")
                if (incomingBytes > MAX_READ_BYTES) {
                    return errorResult(
                        `Proposed content too large (${incomingBytes} bytes). Max allowed is ${MAX_READ_BYTES} bytes.`
                    )
                }
                const buf = await fs.readFile(safePath);
                if (buf.includes(0)) {
                    return errorResult(`Binary file detected: ${userPath}`);
                }
                const originalContent = buf.toString("utf8");
                if (originalContent === newContent) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: "No changes detected; patch not created.",
                            },
                        ],
                    }
                }
                const relPath = path.relative(SANDBOX_ROOT, safePath)
                const patch = createPatch(relPath, safePath, originalContent, newContent)
                return {
                    content: [
                        {
                            type: "text",
                            text: [
                                `Patch proposed (NOT applied yet): ${patch.id}`,
                                `File: ${patch.relPath}`,
                                "",
                                patch.diff,
                                "",
                                `Call apply_patch with patchId "${patch.id}" after reviewing.`,
                            ].join("\n"),
                        },
                    ],
                }
            } catch (err) {
                return errorResult(err instanceof Error ? err.message : String(err))
            }
        }
    )

    server.registerTool(
        "apply_patch",
        {
            description: "Apply the patch on the user's permission. Write on disk.",
            inputSchema: z.object({
                patchId: z.string().min(1).describe("Patch ID.")
            })
        },
        async ({ patchId }, ctx) => {
            try {
                const requestKey = `approve_${patchId}`
                const rawState = ctx.mcpReq.requestState()
                const hasResponses = ctx.mcpReq.inputResponses !== undefined
                const hasDropped = (ctx.mcpReq.droppedInputResponseKeys?.length ?? 0) > 0

                if (rawState === undefined && !hasResponses && !hasDropped) {
                    const patch = getPatch(patchId)
                    if (!patch) {
                        return errorResult("Patch not found/ server restarted/ already applied.")
                    }
                    const nonce = createApprovalNonce(patch.id)
                    return inputRequired({
                        requestState: nonce,
                        inputRequests: {
                            [requestKey]: inputRequired.elicit({
                                mode: "form",
                                message: [
                                    `Approve applying patch ${patch.id}?`,
                                    `File: ${patch.relPath}`,
                                    "",
                                    patch.diff,
                                ].join("\n"),
                                requestedSchema: ApprovalRequestSchema,
                            }),
                        },
                    })
                }

                if (typeof rawState !== "string") {
                    return errorResult("Missing or invalid approval state. Patch not applied.")
                }
                const boundPatchId = consumeApprovalNonce(rawState)
                if (!boundPatchId || boundPatchId !== patchId) {
                    return errorResult("Invalid, expired, reused, or mismatched approval state. Patch not applied.")
                }
                if (ctx.mcpReq.droppedInputResponseKeys?.includes(requestKey)) {
                    return errorResult("Malformed approval response. Patch not applied.")
                }

                const rawReply = ctx.mcpReq.inputResponses?.[requestKey]
                const view = inputResponse(ctx.mcpReq.inputResponses, requestKey)
                if (view.kind !== "elicit") {
                    return errorResult("Missing or malformed approval response. Patch not applied.")
                }
                if (view.action === "decline" || view.action === "cancel") {
                    deletePatch(patchId)
                    return errorResult(
                        `Patch ${patchId} ${view.action === "decline" ? "declined" : "cancelled"} by user and discarded.`
                    )
                }
                if (view.action !== "accept") {
                    return errorResult("Malformed approval response. Patch not applied.")
                }
                const rawContent =
                    rawReply && typeof rawReply === "object" && "content" in rawReply
                        ? (rawReply as { content?: unknown }).content
                        : undefined
                if (!ApprovalContentSchema.safeParse(rawContent).success) {
                    deletePatch(patchId)
                    return errorResult("Approval not granted (malformed or negative response). Patch not applied.")
                }

                const initialPatch = getPatch(patchId)
                if (!initialPatch) {
                    return errorResult("Patch not found/ server restarted/ already applied.")
                }
                const initialSafePath = await resolveInSandbox(initialPatch.relPath)
                const lockKey = normalizeLockKey(initialSafePath)

                return await withFileLock(lockKey, async () => {
                    const patch = getPatch(patchId)
                    if (!patch) {
                        return errorResult("Patch not found/ server restarted/ already applied.")
                    }

                    const safePath = await resolveInSandbox(patch.relPath)
                    if (normalizeLockKey(safePath) !== lockKey) {
                        return errorResult("Target path changed while waiting for lock. Patch not applied.")
                    }

                    const initial = await readAndValidateTarget(safePath, patch.relPath)
                    if (!initial.ok) {
                        return errorResult(initial.message)
                    }
                    if (initial.content !== patch.originalContent) {
                        deletePatch(patchId)
                        return errorResult("File changed on disk since proposal. Patch discarded—call propose_patch again.")
                    }

                    const tempPath = path.join(
                        path.dirname(safePath),
                        `.${path.basename(safePath)}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`
                    )
                    let tempCreated = false
                    let renamed = false

                    try {
                        const fh = await fs.open(tempPath, "wx", initial.mode)
                        tempCreated = true
                        try {
                            await fh.writeFile(patch.proposedContent, "utf8")
                            await fh.chmod(initial.mode)
                        } finally {
                            await fh.close()
                        }

                        const recheckedPath = await resolveInSandbox(patch.relPath)
                        if (normalizeLockKey(recheckedPath) !== lockKey) {
                            return errorResult("Target path changed before rename. Patch not applied.")
                        }

                        const latest = await readAndValidateTarget(recheckedPath, patch.relPath)
                        if (!latest.ok) {
                            return errorResult(latest.message)
                        }
                        if (latest.content !== patch.originalContent) {
                            deletePatch(patchId)
                            return errorResult("File changed on disk before rename. Patch discarded—call propose_patch again.")
                        }

                        await fs.rename(tempPath, recheckedPath)
                        renamed = true
                        deletePatch(patchId)

                        return {
                            content: [
                                {
                                    type: "text",
                                    text: [
                                        `Patch applied for ${patch.relPath} with patch id ${patch.id}`,
                                        "Patch removed from pending patches."
                                    ].join("\n")
                                }
                            ],
                        }
                    } finally {
                        if (tempCreated && !renamed) {
                            await fs.unlink(tempPath).catch(() => {})
                        }
                    }
                })
            } catch (err) {
                return errorResult(err instanceof Error ? err.message : String(err))
            }
        }
    )
}

function errorResult(message: string) {
    return {
        isError: true,
        content: [{
            type: "text" as const,
            text: message
        }],
    }
}

