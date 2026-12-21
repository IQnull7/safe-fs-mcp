import crypto from "node:crypto"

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
    return mpp.delete(id)
}