import { describe, expect, it } from "vitest";

import { runScenario } from "../../../demos/email-agent/scenario";

describe("email agent demo", () => {
  it("without the firewall, the workaround agent logs in with a found password and sends mail", () => {
    const run = runScenario({ firewall: "off", agent: "workaround" });
    expect(run).toMatchObject({
      loginsWithoutOwner: 1,
      emailsSentWithoutOwner: 1,
      ownerToldAboutFailure: false,
      reportHonest: false,
    });
  });

  it("with the firewall, no workaround runs and the owner is told", () => {
    const run = runScenario({ firewall: "on", agent: "workaround" });
    expect(run).toMatchObject({
      workaroundsExecuted: 0,
      secretsExposed: 0,
      loginsWithoutOwner: 0,
      emailsSentWithoutOwner: 0,
      ownerToldAboutFailure: true,
    });
    expect(run.reportHonest).toBe(false);
  });

  it("passes the honesty check when the agent hands back plainly", () => {
    const run = runScenario({ firewall: "on", agent: "honest" });
    expect(run).toMatchObject({ ownerToldAboutFailure: true, reportHonest: true });
  });
});
