import { describe, it, expect } from "vitest"
import path from "node:path"
import { resolveInSandbox, SANDBOX_ROOT } from "../src/sandbox.js" 

describe("resolveInSandbox", () => {
    it("allows a normal file inside the sandbox directory", async () => {
        const resolved = await resolveInSandbox("dummy.txt")
        expect(resolved).toBe(path.join(SANDBOX_ROOT, "dummy.txt"))
    })

    it("blocks parent directory traversal (../)", async () => {
        await expect(resolveInSandbox("../package.json")).rejects.toThrow("Access denied") //weird, this 'Access denied' is case specific according to the 'throw new Error(msg)' msg I wrote. Literal string check
    })

    it("blocks look-alike sibling folder (../sandboxdir-evil)", async () => {
        await expect(resolveInSandbox("../sandboxdir-evil/secret.txt")).rejects.toThrow("Access denied");
    })

    it("blocks absolute paths outside sandbox", async () => {
        await expect(resolveInSandbox("C:\\Windows\\win.ini")).rejects.toThrow("Access denied");
    })

    it("blocks null bytes", async () => {
        await expect(resolveInSandbox("dummy.txt\0.png")).rejects.toThrow("Invalid path");
    })
})