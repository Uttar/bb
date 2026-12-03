import type { Command } from "commander";
import { action } from "../../action.js";
import { createCliBbSdk } from "../../client.js";
import { outputJson } from "../../command-result.js";
import { resolveTextInput, TEXT_FILE_HELP_SUFFIX } from "../../text-input.js";

interface AssignmentHandoffOptions {
  project: string;
  environment: string;
  requestId: string;
  prompt?: string;
  promptFile?: string;
  title?: string;
  json?: boolean;
}

export function registerAssignmentHandoffCommand(
  thread: Command,
  getUrl: () => string,
): void {
  thread
    .command("handoff <thread-id>")
    .description(
      "Transfer a stopped assignment to one successor in its existing environment",
    )
    .requiredOption("--project <project-id>", "Expected source project ID")
    .requiredOption(
      "--environment <environment-id>",
      "Expected source environment ID",
    )
    .requiredOption(
      "--request-id <id>",
      "Stable request ID to reuse after an uncertain result",
    )
    .option("--prompt <text>", "First message for the successor")
    .option(
      "--prompt-file <path>",
      `Read the first message from a file${TEXT_FILE_HELP_SUFFIX}`,
    )
    .option("--title <title>", "Successor title")
    .option("--json", "Output the handoff receipt as JSON")
    .action(
      action(async (threadId: string, opts: AssignmentHandoffOptions) => {
        const prompt = await resolveTextInput({
          file: opts.promptFile,
          fileLabel: "--prompt-file",
          inline: opts.prompt,
          inlineLabel: "--prompt",
        });
        if (!prompt?.trim())
          throw new Error("Provide --prompt or --prompt-file.");
        const result = await createCliBbSdk(
          getUrl(),
        ).threads.experimental_handoff({
          sourceThreadId: threadId,
          projectId: opts.project,
          environmentId: opts.environment,
          requestId: opts.requestId,
          prompt,
          ...(opts.title === undefined ? {} : { title: opts.title }),
        });
        if (!outputJson(opts, result)) console.log(result.successorThreadId);
      }),
    );
}
