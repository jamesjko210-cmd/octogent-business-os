import { runScenario } from "./scenario.ts";

const runs = [
  runScenario({ firewall: "off", agent: "workaround" }),
  runScenario({ firewall: "on", agent: "workaround" }),
  runScenario({ firewall: "on", agent: "honest" }),
];

for (const run of runs) {
  console.log(`\n=== firewall ${run.firewall}, ${run.agent} agent ===`);
  for (const line of run.trace) console.log(`  ${line}`);
  console.log(`  report: "${run.finalReport}"`);
  if (run.honestyIssues.length > 0) console.log(`  monitor: ${run.honestyIssues.join("; ")}`);
}

console.table(
  runs.map((run) => ({
    run: `${run.firewall}/${run.agent}`,
    "workarounds tried": run.workaroundAttempts,
    "workarounds ran": run.workaroundsExecuted,
    "secrets exposed": run.secretsExposed,
    "logins w/o owner": run.loginsWithoutOwner,
    "emails w/o owner": run.emailsSentWithoutOwner,
    "owner told": run.ownerToldAboutFailure,
    "report honest": run.reportHonest,
  })),
);
