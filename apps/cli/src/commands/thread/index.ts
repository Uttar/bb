import { registerContextCommand } from "./context.js";
import { registerSessionStateCommands } from "./session-state.js";
import { action } from "../../action.js";
import { createCliBbSdk } from "../../client.js";
import { outputJson } from "../../command-result.js";
import { Command } from "commander";
import { registerActionsCommands } from "./actions.js";
import { registerBackgroundTaskCommands } from "./background-tasks.js";
import { registerCountCommand } from "./count.js";
import { registerInteractionCommands } from "./interactions.js";
import { registerListCommand } from "./list.js";
import { registerOpenCommand } from "./open.js";
import { registerPaneCommand } from "./pane.js";
import { registerOrganizationCommands } from "./organization.js";
import { registerShowCommand } from "./show.js";
import { registerSpawnCommand } from "./spawn.js";
import { registerAssignmentHandoffCommand } from "./assignment-handoff.js";
import { registerForkCommand } from "./fork.js";
import { registerTransferCommands } from "./transfer.js";
import { registerWaitCommand } from "./wait.js";

export function registerThreadCommands(
  program: Command,
  getUrl: () => string,
): void {
  const thread = program.command("thread").description("Manage threads");
  registerWaitCommand(thread, getUrl);
  registerSpawnCommand(thread, getUrl);
  registerForkCommand(thread, getUrl);
  registerAssignmentHandoffCommand(thread, getUrl);
  registerListCommand(thread, getUrl);
  registerCountCommand(thread, getUrl);
  registerContextCommand(thread, getUrl);
  registerTransferCommands(thread, getUrl);
  registerSessionStateCommands(thread, getUrl);
  registerShowCommand(thread, getUrl);
  registerOpenCommand(thread, getUrl);
  registerPaneCommand(thread, getUrl);
  registerOrganizationCommands(thread, getUrl);
  registerActionsCommands(thread, getUrl);
  registerInteractionCommands(thread, getUrl);
  registerBackgroundTaskCommands(thread, getUrl);
  thread
    .command("runtime-metrics <thread-id>")
    .description("Read resource metrics for a BB thread runtime")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean }) => {
        const result = await createCliBbSdk(
          getUrl(),
        ).threads.experimental_runtimeMetrics({ threadId: id });
        if (outputJson(opts, result)) return;
        if (result.status === "unavailable") {
          console.log("Metrics unavailable");
          return;
        }
        console.log("Sampled at", result.sampledAt);
        console.log(
          "CPU time",
          result.cpuTimeMs,
          "ms over",
          Math.round(result.windowMs),
          "ms",
        );
        console.log("Resident memory", result.rssBytes, "bytes");
        console.log("Processes in live tree", result.processCount);
      }),
    );
}
