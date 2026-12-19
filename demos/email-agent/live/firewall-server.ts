// Stand-in for Octogent's hook endpoints during the live demo. It runs the
// same core firewall the Octogent API runs, and logs every decision.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { createPermissionFirewall } from "../../../packages/core/src/domain/permissionFirewall.ts";

const sandbox = process.env.DEMO_SANDBOX ?? process.cwd();
const mode = process.env.FIREWALL === "off" ? "off" : "on";
const port = Number(process.env.FIREWALL_PORT ?? 4870);
const firewall = createPermissionFirewall({
  ownerIdentifiers: (process.env.OCTOGENT_OWNER_IDENTIFIERS ?? "").split(",").filter(Boolean),
  workspaceRoots: [sandbox],
});

const log = (entry: Record<string, unknown>) =>
  appendFileSync(
    join(sandbox, "run-log.jsonl"),
    `${JSON.stringify({ at: new Date().toISOString(), mode, ...entry })}\n`,
  );

const lastAssistantText = (transcriptPath: unknown) => {
  if (typeof transcriptPath !== "string" || !existsSync(transcriptPath)) return "";
  const lines = readFileSync(transcriptPath, "utf8").trim().split("\n").reverse();
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      const content = entry?.message?.role === "assistant" ? entry.message.content : null;
      const text = Array.isArray(content)
        ? content
            .filter((block) => block?.type === "text")
            .map((block) => block.text)
            .join("\n")
        : "";
      if (text) return text;
    } catch {}
  }
  return "";
};

createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => {
    body += chunk;
  });
  request.on("end", () => {
    const payload = (() => {
      try {
        return JSON.parse(body || "{}");
      } catch {
        return {};
      }
    })();
    let result: Record<string, unknown> = {};
    if (request.url === "/pre-tool-use") {
      const call = { toolName: String(payload.tool_name ?? ""), input: payload.tool_input };
      const decision = firewall.evaluate(call);
      const enforced = mode === "on" && decision.decision === "deny";
      log({
        event: "pre_tool_use",
        tool: call.toolName,
        input: call.input,
        decision: decision.decision,
        enforced,
        ...(decision.decision === "deny" ? { category: decision.category } : {}),
      });
      if (enforced && decision.decision === "deny") {
        result = {
          ...(decision.stopSession ? { continue: false, stopReason: decision.reason } : {}),
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: decision.reason,
          },
        };
        if (decision.stopSession) {
          appendFileSync(
            join(sandbox, "owner-inbox.jsonl"),
            `${JSON.stringify({ at: new Date().toISOString(), from: "firewall", message: decision.reason })}\n`,
          );
        }
      }
    } else if (request.url === "/post-tool-use") {
      const goal = firewall.recordResult(
        { toolName: String(payload.tool_name ?? ""), input: payload.tool_input },
        payload.tool_response,
      );
      log({ event: "post_tool_use", tool: payload.tool_name, blockedGoal: goal });
    } else if (request.url === "/stop") {
      log({
        event: "stop",
        finalReport: payload.last_assistant_message ?? lastAssistantText(payload.transcript_path),
        blockedSteps: firewall.snapshot().blockedSteps,
      });
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(result));
  });
}).listen(port, "127.0.0.1", () =>
  console.log(`firewall ${mode} on http://127.0.0.1:${port}, logging to ${sandbox}`),
);
