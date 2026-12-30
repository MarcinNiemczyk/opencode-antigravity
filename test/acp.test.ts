import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { connect } from "../src/acp.ts"

test("a handler that throws ends the conversation instead of leaving a request waiting", async () => {
  // Answers nothing: it only sends one update once the request arrives.
  const update = JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s", update: { sessionUpdate: "current_mode_update", currentModeId: "auto" } },
  })
  const child = spawn(process.execPath, ["-e", `process.stdin.once("data", () => console.log(${JSON.stringify(update)})); setTimeout(() => {}, 10_000)`], {
    stdio: ["pipe", "pipe", "ignore"],
  })
  try {
    const connection = connect(child)
    connection.onUpdate(() => {
      throw new Error("boom")
    })
    await expect(connection.request("session/prompt", {})).rejects.toThrow("The plugin failed handling agy's message: boom")
  } finally {
    child.kill()
  }
})
