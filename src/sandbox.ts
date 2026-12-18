import path from "node:path"
import fs from "node:fs/promises"
import { fileURLToPath } from "node:url"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
export const SANDBOX_ROOT = path.resolve(__dirname, "..", "sandboxdir")

export async function resolveInSandbox(userPath: string): Promise<string> {
    if(!userPath || userPath.includes("\0")){
        throw new Error("Invalid path: empty or contains null byte.")
    }
    const candidate = path.resolve(SANDBOX_ROOT, userPath) //till here, candidate becomes the sandbox root + the file the user requested, we do not know whether its inside the directory
    assertInside(candidate, SANDBOX_ROOT) //ensure that candidate is inside the sandbox directory lexically

    const realRoot = await fs.realpath(SANDBOX_ROOT) //resolves symlinks
    const realCandidate = await fs.realpath(candidate) //if candidate's canonical path is outside the sandbox's canonical path, it will be rejected by the next line.
    assertInside(realCandidate, realRoot)

    return realCandidate
}

function assertInside(targetPath: string, rootPath: string): void{
    const rel = path.relative(rootPath, targetPath)
    if(rel.startsWith("..") || path.isAbsolute(rel)){
        throw new Error(`Access denied: path escapes sandbox (${targetPath})`)
    }
}