import fs from "node:fs/promises"
import path from "node:path"
import type { McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"
import { resolveInSandbox, SANDBOX_ROOT } from "./sandbox.js"

const MAX_READ_BYTES = 1000_000 //1000 KB cap so we do not blow up the RAM/ context window
const MAX_SEARCH_RESULTS = 50
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist"])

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

                if(!stat.isFile()){
                    return errorResult(`Not a file: ${userPath}`)
                }

                if(stat.size > MAX_READ_BYTES){
                    return errorResult(
                        `File too large: ${stat.size} bytes. Max allowed bytes is ${MAX_READ_BYTES}`
                    )
                }
                const buf = await fs.readFile(safePath)
                if(buf.includes(0)){
                    return errorResult(`Binary file detected: ${userPath}`)
                }
                return {
                    content: [{
                        type: "text",
                        text: buf.toString("utf8")
                    }],
                }
            }catch (err){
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
                    if(matches.length >= MAX_SEARCH_RESULTS) return

                    const entries = await fs.readdir(dir, { withFileTypes: true })

                    for (const entry of entries) {
                        if (matches.length >= MAX_SEARCH_RESULTS) return
                        if(IGNORED_DIRS.has(entry.name)) continue

                        const fullPath = path.join(dir, entry.name)
                        if(entry.isDirectory()){
                            await walk(fullPath)
                        }else if (entry.isFile()) {
                            const relPath = path.relative(SANDBOX_ROOT, fullPath)
                            const safePath = await resolveInSandbox(relPath)
                            const stat = await fs.stat(safePath)

                            if(stat.size > MAX_READ_BYTES) continue

                            const buf = await fs.readFile(safePath)
                            if(buf.includes(0)) continue

                            const lines = buf.toString("utf8").split(/\r?\n/)
                            for (let i = 0; i < lines.length; i++){
                                if(lines[i].toLowerCase().includes(needle)){
                                    matches.push(`${relPath}: ${i + 1}: ${lines[i]}`)
                                    if(matches.length >= MAX_SEARCH_RESULTS) return
                                }
                            }
                        }
                    }
                    
                }
                await walk(SANDBOX_ROOT)
                if(matches.length === 0){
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
            } catch (err){
                return errorResult(err instanceof Error ? err.message : String(err))
            }
        }
    )
}

function errorResult(message: string){
    return{
        isError: true,
        content: [{
            type: "text" as const,
            text: message
        }],
    }
}

