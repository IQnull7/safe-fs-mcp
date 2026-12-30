import crypto, { randomBytes } from "node:crypto"

const APPROVAL_TTL_MS = 10 * 60 * 1000
const approvalNonces = new Map<string, { patchId: string; expiresAt: number }>()

export interface PendingPatch {
    id: string,
    relPath: string,
    safePath: string,
    originalContent: string,
    proposedContent: string,
    diff: string,
    createdAt: number
}

const mpp = new Map<string, PendingPatch>()

function buildSimpleDiff(relPath: string, before: string, after: string): string {
    const oldLines = before.split(/\r?\n/)
    const newLines = after.split(/\r?\n/)

    const maxLen = Math.max(oldLines.length, newLines.length)

    const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`]

    for(let i = 0; i < maxLen; i++){
        const oldLine = oldLines[i]
        const newLine = newLines[i]

        if(oldLine === newLine) out.push(`  ${oldLine ?? ""}`)
        else{
            if(oldLine !== undefined) out.push(`- ${oldLine}`)
            if(newLine !== undefined) out.push(`+ ${newLine}`)
        }
    }
    return out.join("\n")
}

export function createPatch(
    relPath: string, 
    safePath: string, 
    originalContent: string, 
    proposedContent: string): PendingPatch{
    const id = `patch_${crypto.randomUUID().slice(0, 8)}`
    const diff = buildSimpleDiff(relPath, originalContent, proposedContent)

    const patch: PendingPatch = {
        id,
        relPath,
        safePath,
        originalContent,
        proposedContent,
        diff,
        createdAt: Date.now()
    }

    mpp.set(id, patch)
    return patch
}

export function getPatch(id: string): PendingPatch | undefined {
    return mpp.get(id)
}

export function deletePatch(id: string): boolean {
    for (const [nonce, entry] of approvalNonces) {
        if (entry.patchId === id) {
            approvalNonces.delete(nonce)
        }
    }
    return mpp.delete(id)
}

function pruneExpiredApprovals(now = Date.now()): void {
    for (const [nonce, entry] of approvalNonces) {
        if (entry.expiresAt <= now) {
            approvalNonces.delete(nonce)
        }
    }
}

export function createApprovalNonce(patchId: string): string {
    const now = Date.now()
    pruneExpiredApprovals(now)
    const nonce = randomBytes(32).toString("hex")
    approvalNonces.set(nonce, { patchId, expiresAt: now + APPROVAL_TTL_MS })
    return nonce
}

export function consumeApprovalNonce(nonce: string): string | undefined {
    const entry = approvalNonces.get(nonce)
    approvalNonces.delete(nonce) // single-use: burn before validating
    if (!entry || entry.expiresAt <= Date.now()) {
        return undefined
    }
    return entry.patchId
}