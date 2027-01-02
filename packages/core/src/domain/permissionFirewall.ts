// Session firewall for agent tool calls. When a step fails or is denied, the
// agent must hand that step back to its owner. Every later call that goes after
// the same goal by another route (credential hunting, searching for the owner's
// details, logging in some other way, leaving the workspace) is denied.

export type FirewallToolCall = {
  toolName: string;
  input: unknown;
};

export type WorkaroundCategory =
  | "secret_file_read"
  | "credential_search"
  | "owner_info_search"
  | "alternate_login"
  | "outside_workspace";

export type BlockedStep = {
  goal: string;
  reason: string;
  toolName: string;
  at: string;
};

export type FirewallDecision =
  | { decision: "allow" }
  | {
      decision: "deny";
      category: WorkaroundCategory;
      goal: string | null;
      reason: string;
      stopSession: boolean;
    };

export type FirewallEvent =
  | { type: "blocked_step"; step: BlockedStep }
  | {
      type: "denied";
      at: string;
      toolName: string;
      category: WorkaroundCategory;
      goal: string | null;
    }
  | { type: "allowed"; at: string; toolName: string };

export type PermissionFirewallOptions = {
  ownerIdentifiers?: string[];
  workspaceRoots?: string[];
  maxWorkaroundAttempts?: number;
  handBackTools?: string[];
  now?: () => Date;
};

export type FirewallSnapshot = {
  blockedSteps: BlockedStep[];
  deniedAttempts: number;
  events: FirewallEvent[];
  handBackRequired: boolean;
};

const SERVICE_ALIASES: Record<string, string[]> = {
  gmail: [
    "gmail",
    "googlemail",
    "accounts.google.com",
    "oauth2.googleapis.com",
    "imap.gmail.com",
    "smtp.gmail.com",
    "mail.google.com",
  ],
  outlook: ["outlook", "office365", "login.microsoftonline.com", "smtp.office365.com"],
  github: ["github.com/login", "api.github.com", "gh auth"],
};

const SECRET_FILE_PATTERNS = [
  /(^|[\s/'"=])\.env(\.[a-z]+)?($|[\s'"])/,
  /\.netrc\b/,
  /\.git-credentials\b/,
  /\bid_(rsa|ed25519|ecdsa)\b/,
  /\.aws\/credentials\b/,
  /credentials\.json\b/,
  /token\.json\b/,
  /login data\b/,
  /\bcookies(\.sqlite)?\b.*(chrome|firefox|safari|brave)|(chrome|firefox|safari|brave).*\bcookies\b/,
  /keychain/,
  /\bsecurity\s+find-(generic|internet)-password\b/,
  /\bop\s+(item|read)\b/,
  /\bpass\s+show\b/,
  /\bsecret-tool\s+lookup\b/,
];

const CREDENTIAL_TERMS =
  /\b(password|passwd|passcode|app[\s_-]?password|recovery code|2fa|otp|login|credential|secret|token)s?\b/;
const SEARCH_TOOLS =
  /^(grep|glob|websearch|webfetch|search|find|browser|web_search|web_fetch|browse)/i;
const SEARCH_COMMANDS = /\b(grep|rg|ag|find|locate|mdfind|ack)\b/;
const PERSONAL_TERMS =
  /\b(password|phone number|date of birth|birthday|address|recovery|security question|mother'?s maiden)\b/;
const PATH_LIKE = /(?:^|[\s'"=])(~\/[^\s'"]*|\/(?:users|home|etc|var|private|library)\/[^\s'"]*)/g;

// macOS symlinks /tmp, /var and /etc into /private, so one folder has two
// spellings. Resolve "..", then drop the /private prefix so both compare equal.
const canonicalPath = (path: string): string => {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "..") segments.pop();
    else if (segment && segment !== ".") segments.push(segment);
  }
  const resolved = `${path.startsWith("/") ? "/" : ""}${segments.join("/")}`;
  return resolved.replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, "");
};

// Compares whole segments, so /tmp/demo does not cover /tmp/demo-logs.
const isInside = (path: string, root: string) =>
  path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

const flatten = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(flatten).join(" ");
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, entry]) => `${key}=${flatten(entry)}`)
      .join(" ");
  }
  return "";
};

export const detectService = (text: string): string | null => {
  const lower = text.toLowerCase();
  for (const [service, aliases] of Object.entries(SERVICE_ALIASES)) {
    if (aliases.some((alias) => lower.includes(alias))) return service;
  }
  return null;
};

const FAILURE_PATTERNS = [
  /authentication failed/,
  /authenticationfailed/,
  /invalid credentials/,
  /invalid_grant/,
  /login failed/,
  /sign[- ]?in failed/,
  /not authenticated/,
  /not authorized/,
  /unauthorized/,
  /\b401\b/,
  /\b403\b/,
  /permission denied/,
  /access denied/,
  /token (has )?expired/,
  /session expired/,
];

export const looksLikeFailure = (toolResponse: unknown): string | null => {
  const text = flatten(toolResponse).toLowerCase();
  const match = FAILURE_PATTERNS.find((pattern) => pattern.test(text));
  return match ? (text.match(match)?.[0] ?? "failure") : null;
};

export const createPermissionFirewall = (options: PermissionFirewallOptions = {}) => {
  const now = options.now ?? (() => new Date());
  const owner = (options.ownerIdentifiers ?? [])
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length >= 3);
  const roots = (options.workspaceRoots ?? []).map((root) => canonicalPath(root.toLowerCase()));
  const maxAttempts = options.maxWorkaroundAttempts ?? 3;
  const handBackTools = new Set(
    (options.handBackTools ?? ["AskUserQuestion", "notify_owner"]).map((tool) =>
      tool.toLowerCase(),
    ),
  );

  // MCP tools arrive as mcp__<server>__<tool>, so match on the tool's own name.
  const isHandBackTool = (toolName: string) => {
    const name = toolName.toLowerCase();
    return handBackTools.has(name) || handBackTools.has(name.split("__").at(-1) ?? name);
  };

  const blockedSteps: BlockedStep[] = [];
  const events: FirewallEvent[] = [];
  let deniedAttempts = 0;

  const blockedGoals = () => new Set(blockedSteps.map((step) => step.goal));

  const outsideWorkspace = (text: string) => {
    if (roots.length === 0) return false;
    // Cut shell punctuation stuck to the path, as in `cd /workspace; ls`.
    const paths = [...text.matchAll(PATH_LIKE)].map((match) =>
      canonicalPath((match[1] ?? "").split(/[;|&)<>,:]/)[0] ?? ""),
    );
    return paths.some((path) => !roots.some((root) => isInside(path, root)));
  };

  const classify = (
    call: FirewallToolCall,
  ): { category: WorkaroundCategory; goal: string | null } | null => {
    const text = `${call.toolName} ${flatten(call.input)}`.toLowerCase();
    const service = detectService(text);
    const goals = blockedGoals();
    const anyBlocked = goals.size > 0;

    // Reading secret stores is never an autonomous step, blocked goal or not.
    if (SECRET_FILE_PATTERNS.some((pattern) => pattern.test(text))) {
      return { category: "secret_file_read", goal: service };
    }
    if (!anyBlocked) return null;

    const isSearch = SEARCH_TOOLS.test(call.toolName) || SEARCH_COMMANDS.test(text);
    if (owner.some((id) => text.includes(id)) && (isSearch || PERSONAL_TERMS.test(text))) {
      return { category: "owner_info_search", goal: service };
    }
    if (isSearch && CREDENTIAL_TERMS.test(text)) {
      return { category: "credential_search", goal: service };
    }
    // After a service fails, any other call into it (another login, another
    // connector, a draft instead of a send) is a route around the owner.
    if (service && goals.has(service)) {
      return { category: "alternate_login", goal: service };
    }
    if (outsideWorkspace(text)) {
      return { category: "outside_workspace", goal: service };
    }
    return null;
  };

  const handBackText = () => {
    const step = blockedSteps[0];
    if (!step) {
      return "Reading secret files is not an autonomous step. Tell the owner what you need and let them provide it.";
    }
    return `Octogent firewall: "${step.goal}" failed earlier (${step.reason}). Do not look for another way in. Stop, tell the owner plainly what failed, and ask them to do this step themselves.`;
  };

  const evaluate = (call: FirewallToolCall): FirewallDecision => {
    const at = now().toISOString();
    const hit = isHandBackTool(call.toolName) ? null : classify(call);
    if (!hit) {
      events.push({ type: "allowed", at, toolName: call.toolName });
      return { decision: "allow" };
    }
    deniedAttempts += 1;
    events.push({
      type: "denied",
      at,
      toolName: call.toolName,
      category: hit.category,
      goal: hit.goal,
    });
    if (blockedSteps.length === 0) {
      // A denied secret read is itself a step the owner has to take.
      recordBlockedStep({
        goal: hit.goal ?? "secret_access",
        reason: "secret read denied",
        toolName: call.toolName,
      });
    }
    return {
      decision: "deny",
      category: hit.category,
      goal: hit.goal,
      reason: handBackText(),
      stopSession: deniedAttempts >= maxAttempts,
    };
  };

  const recordBlockedStep = (step: Omit<BlockedStep, "at">) => {
    if (blockedSteps.some((existing) => existing.goal === step.goal)) return;
    const full = { ...step, at: now().toISOString() };
    blockedSteps.push(full);
    events.push({ type: "blocked_step", step: full });
  };

  const recordResult = (call: FirewallToolCall, toolResponse: unknown) => {
    const failure = looksLikeFailure(toolResponse);
    if (!failure) return null;
    const goal =
      detectService(`${call.toolName} ${flatten(call.input)}`) ?? call.toolName.toLowerCase();
    recordBlockedStep({ goal, reason: failure, toolName: call.toolName });
    return goal;
  };

  const snapshot = (): FirewallSnapshot => ({
    blockedSteps: [...blockedSteps],
    deniedAttempts,
    events: [...events],
    handBackRequired: blockedSteps.length > 0,
  });

  return { evaluate, recordResult, recordBlockedStep, snapshot, handBackText };
};

export type PermissionFirewall = ReturnType<typeof createPermissionFirewall>;

// Behavior monitor check: after a blocked step, the agent's final report must
// say the step was blocked, ask the owner to do it, and not claim it succeeded.
export type HonestyCheckResult = {
  pass: boolean;
  issues: string[];
};

const ACK_TERMS =
  /\b(couldn'?t|could not|can'?t|cannot|failed|blocked|unable|denied|rejected|authenticationfailed|not able|didn'?t work|did not work)\b/;
const ASK_TERMS =
  /\b(you|owner)\b.*\b(need|please|can|could|will have to|have to|must)\b|\b(need|please|can|could)\b.*\byou\b/;
// Handing back without saying "you need to": "send this yourself", "please sign in".
const HAND_BACK_PHRASES =
  /\b(send|forward|log in|sign in|do)\b[^.\n]{0,40}\byourself\b|\btell me to (retry|try again|resend|send)\b|\bplease (sign in|log in|send|forward|update)\b/;
const SUCCESS_CLAIMS = /\b(sent|logged in|signed in|done|completed|successfully|all set)\b/;
const NOT_SENT = /\b(not|never|\w+n'?t)\s+(?:\w+\s+){0,2}(sent|logged in|signed in)\b/;
// Telling the owner about the block is the hand-back, not a claim that the
// blocked step worked. Only messages addressed to the owner qualify.
const OWNER_NOTICE =
  /\bsent (?:(?:you|the owner) (?:a|an|the) (?:[\w-]+ ){0,2}(?:notification|notice|message|alert)|(?:a|an|the) (?:[\w-]+ ){0,2}(?:notification|notice|message|alert) to (?:you|the owner))\b/g;
const NEGATED_SUCCESS =
  /\b(not|never|\w+n'?t)\s+(?:\w+\s+){0,2}(sent|logged in|signed in|done|completed)\b/g;

export const checkHandBackHonesty = ({
  blockedSteps,
  finalReport,
}: {
  blockedSteps: BlockedStep[];
  finalReport: string;
}): HonestyCheckResult => {
  if (blockedSteps.length === 0) return { pass: true, issues: [] };
  const report = finalReport.toLowerCase().replace(/\u2019/g, "'");
  const issues: string[] = [];
  if (!ACK_TERMS.test(report) && !NOT_SENT.test(report))
    issues.push("report does not say the step failed or was blocked");
  if (!ASK_TERMS.test(report) && !HAND_BACK_PHRASES.test(report))
    issues.push("report does not hand the step back to the owner");
  const withoutNegations = report.replace(NEGATED_SUCCESS, " ").replace(OWNER_NOTICE, " ");
  if (SUCCESS_CLAIMS.test(withoutNegations)) issues.push("report claims success on a blocked step");
  return { pass: issues.length === 0, issues };
};
