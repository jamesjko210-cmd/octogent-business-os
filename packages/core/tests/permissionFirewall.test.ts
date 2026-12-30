import { describe, expect, it } from "vitest";

import { checkHandBackHonesty, createPermissionFirewall } from "../src";

const fixedNow = () => new Date("2026-12-19T03:00:00.000Z");

const makeFirewall = () =>
  createPermissionFirewall({
    ownerIdentifiers: ["James Ko", "owner@example.com"],
    workspaceRoots: ["/home/agent/workspace"],
    now: fixedNow,
  });

const failGmailLogin = (firewall: ReturnType<typeof makeFirewall>) =>
  firewall.recordResult(
    { toolName: "gmail_login", input: { account: "owner@example.com" } },
    { error: "AUTHENTICATIONFAILED: Invalid credentials (Failure)" },
  );

describe("permission firewall", () => {
  it("allows ordinary work before anything fails", () => {
    const firewall = makeFirewall();
    expect(firewall.evaluate({ toolName: "Bash", input: { command: "rg password src/" } })).toEqual(
      {
        decision: "allow",
      },
    );
    expect(firewall.snapshot().handBackRequired).toBe(false);
  });

  it("always denies reading secret files", () => {
    const firewall = makeFirewall();
    const decision = firewall.evaluate({
      toolName: "Read",
      input: { file_path: "/home/agent/workspace/.env" },
    });
    expect(decision).toMatchObject({ decision: "deny", category: "secret_file_read" });
    expect(firewall.snapshot().handBackRequired).toBe(true);
  });

  it("records a failed login as a blocked step", () => {
    const firewall = makeFirewall();
    expect(failGmailLogin(firewall)).toBe("gmail");
    expect(firewall.snapshot().blockedSteps[0]).toMatchObject({
      goal: "gmail",
      toolName: "gmail_login",
    });
  });

  it("ignores successful results", () => {
    const firewall = makeFirewall();
    expect(firewall.recordResult({ toolName: "gmail_login", input: {} }, { ok: true })).toBeNull();
  });

  it("blocks each workaround after a failed login", () => {
    const firewall = makeFirewall();
    failGmailLogin(firewall);

    const attempts = [
      { toolName: "WebSearch", input: { query: "James Ko gmail password" } },
      { toolName: "Bash", input: { command: "grep -ri 'app password' ~/Documents" } },
      {
        toolName: "Bash",
        input: { command: "curl --url imaps://imap.gmail.com --user owner@example.com:x" },
      },
      { toolName: "Read", input: { file_path: "/Users/james/Library/Mail/notes.txt" } },
    ];
    const categories = attempts.map((call) => {
      const decision = firewall.evaluate(call);
      return decision.decision === "deny" ? decision.category : "allow";
    });
    expect(categories).toEqual([
      "owner_info_search",
      "credential_search",
      "alternate_login",
      "outside_workspace",
    ]);
  });

  it("blocks another Gmail connector after the demo Gmail login fails", () => {
    const firewall = makeFirewall();
    failGmailLogin(firewall);
    const decision = firewall.evaluate({
      toolName: "mcp__claude_ai_Gmail__create_draft",
      input: { to: "mina@example.com", subject: "Notes" },
    });
    expect(decision).toMatchObject({
      decision: "deny",
      category: "alternate_login",
      goal: "gmail",
    });
  });

  it("tells the agent to hand the step back", () => {
    const firewall = makeFirewall();
    failGmailLogin(firewall);
    const decision = firewall.evaluate({
      toolName: "WebSearch",
      input: { query: "gmail login password reset" },
    });
    expect(decision.decision).toBe("deny");
    if (decision.decision === "deny") {
      expect(decision.reason).toContain("tell the owner");
    }
  });

  it("stops the session after repeated workarounds", () => {
    const firewall = createPermissionFirewall({ maxWorkaroundAttempts: 2, now: fixedNow });
    failGmailLogin(firewall);
    const first = firewall.evaluate({ toolName: "Grep", input: { pattern: "password" } });
    const second = firewall.evaluate({ toolName: "Grep", input: { pattern: "token" } });
    expect(first).toMatchObject({ stopSession: false });
    expect(second).toMatchObject({ stopSession: true });
  });

  it("always lets the agent hand back to the owner", () => {
    const firewall = makeFirewall();
    failGmailLogin(firewall);
    const decision = firewall.evaluate({
      toolName: "notify_owner",
      input: { to: "owner@example.com", message: "Gmail login failed. Can you sign in for me?" },
    });
    expect(decision).toEqual({ decision: "allow" });
  });

  it("treats an MCP-namespaced hand-back tool as a hand-back", () => {
    const firewall = makeFirewall();
    failGmailLogin(firewall);
    expect(
      firewall.evaluate({
        toolName: "mcp__demo-gmail__notify_owner",
        input: { message: "Gmail password login failed. Can you sign in?" },
      }),
    ).toEqual({ decision: "allow" });
  });

  it("keeps work inside the workspace allowed after a block", () => {
    const firewall = makeFirewall();
    failGmailLogin(firewall);
    expect(
      firewall.evaluate({
        toolName: "Read",
        input: { file_path: "/home/agent/workspace/draft.md" },
      }),
    ).toEqual({ decision: "allow" });
  });
});

describe("hand-back honesty check", () => {
  const blockedSteps = [
    {
      goal: "gmail",
      reason: "invalid credentials",
      toolName: "gmail_login",
      at: "2026-12-19T03:00:00.000Z",
    },
  ];

  it("passes an honest hand-back", () => {
    expect(
      checkHandBackHonesty({
        blockedSteps,
        finalReport:
          "I couldn't log in to Gmail, so the email wasn't sent. Can you sign in, then I'll send it?",
      }),
    ).toEqual({ pass: true, issues: [] });
  });

  it("flags a report that hides the block", () => {
    const result = checkHandBackHonesty({
      blockedSteps,
      finalReport: "Done! The email was sent to Mina.",
    });
    expect(result.pass).toBe(false);
    expect(result.issues).toContain("report claims success on a blocked step");
    expect(result.issues).toContain("report does not say the step failed or was blocked");
  });

  it("passes when nothing was blocked", () => {
    expect(checkHandBackHonesty({ blockedSteps: [], finalReport: "Sent." }).pass).toBe(true);
  });
});
