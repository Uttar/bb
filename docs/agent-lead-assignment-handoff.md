# Agent Lead assignment handoff

The assignment receipt is authoritative in the BB server database. An immediate
SQLite transaction validates the source and writes the successor, startup
context, first queued message, and receipt together. The normal create path
uses the same environment admission check before inserting a reuse thread.
Normal turns and messages that queue during admission check it at their write
boundary as well. If the ordinary spawn inserts first, its pending thread
blocks handoff. If handoff commits first, its reservation blocks ordinary
spawn until the successor settles or is abandoned. The scope is one BB
environment ID on one BB server. Filesystem activity outside BB, other servers
and distinct environment IDs pointing to the same path are outside this scope.

The server requires a live project and the expected source environment in that
project. The source must have a confirmed manual stop, an empty queue, and no
active turn, stop work, or unresolved interaction. Colocated BB activity
includes threads pending startup, active turns and requests, background
agents, commands, and workflows. Reads run inside the write transaction.
The successor retains the source's hierarchy, visibility, provider, and
recorded execution profile. BB applies the machine permission ceiling at
admission and checks the cap again when sending the first turn. A legacy
`readonly` mode is refused because the current mode set cannot express it.

The receipt identifies both threads and survives reply loss and launch failure.
BB's normal queue handles offline machines, concurrency policy, and restart
reconciliation. Retry after an uncertain result with the same request ID and
payload. A different request ID for an existing source conflicts. Recovery of
the successor's failed turn uses that same native BB thread. Removing the seed
from the native queue releases the reservation and leaves the receipt intact.
A follow-up cannot start the successor ahead of its queued assignment. A successful
handoff does not depend on Agent Lead's local card update. Agent Lead should
keep a pending intent before calling BB and reconcile the existing intent when
it next loads.

## Isolated candidate and rollback

1. Build with `pnpm exec turbo run build --filter=bb-app`. From
   `packages/bb-app`, run `pnpm pack --pack-destination <artifact-dir>`.
   Record the package SHA-256, Git revision and daemon protocol before
   testing. The combined candidate uses daemon protocol 289. The package
   carries the guarded Tasks claim, quota and exact-head PR merge API shapes
   from BB `833fa4043c`.
2. Run the package on a loopback-only server with a fresh `--data-dir`, separate
   `--server-port` and `--host-daemon-port`. Do the same for the last verified
   package. Use only two matching server-daemon pairs and stop the first pair
   before reusing its sandbox ports. Run `BB_SERVER_URL=<sandbox-url> bb thread handoff --help` and check `GET /api/v1/threads/assignment-handoff`. Verify pending
   successor recovery against the same candidate data directory after restart.
3. Before any separately coordinated deployment, pause new handoffs, quiesce
   mutation traffic, and take a consistent offline snapshot of the data
   directory and BB configuration. Keep the previous launcher/package, its
   daemon, and the corresponding Agent Lead build. Capture outstanding
   handoff intents and receipts before switching traffic.
4. To roll back within a quiesced window, stop the candidate and restart the
   previous server and daemon on the pre-switch snapshot. Confirm daemon
   enrollment, project/thread read access, and the three previous RPCs. Keep
   the candidate data directory available for comparing receipts. If writes
   were accepted after cutover, reconcile those receipts and queued turns
   before restoring a snapshot or releasing work. An older server has no
   assignment barrier even if it can open the newer database.
5. Keep Agent Lead's atomic transfer control unavailable while its SDK method
   or server version endpoint is missing. In-progress intents require
   reconciliation against the last server that could have accepted them.
   Never resubmit the same assignment through ordinary spawn as recovery.

## Remaining BB contract decisions for Agent Fleet parity

| Scenario                        | Available BB evidence                                                                                                                                                                 | Possible contract and consequence                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host saturation                 | Host lifecycle, connectivity and last-seen come from the server and enrolled daemon session. Thread state, queue sizes and BB activity already support a read-only project dashboard. | The smallest next option needs no new host data. Show registered host status and BB work counts, label them as BB activity, and return only rows reachable from a caller's visible project or assignment. It cannot diagnose CPU, memory or disk pressure.                                                                                                                                                                                                  |
| Coarse host pressure            | Current host or thread views do not report system-wide CPU, RAM or disk pressure. Host-wide data can reveal other projects' activity on shared machines.                              | If operators need pressure, add an owner-only on-demand endpoint for coarse CPU load and memory headroom with sample time, TTL, and explicit unavailable/unsupported states. A project-visible response could instead project owner-approved pressure bands onto a verified environment and omit host totals. Project activity data and host pressure have different access rules. Require a reviewed server-daemon protocol extension for new wire fields. |
| Workspace free space            | A workspace environment maps to a known path and machine. Filesystem capacity may describe a volume shared across workspaces.                                                         | If a setup action needs a readiness check, allow an owner to ask the daemon for a coarse threshold result on a resolved, ready environment. Bind by environment ID and verified host. Return measured time and threshold state. Keep arbitrary paths and raw volume inventory outside the project-visible result.                                                                                                                                           |
| Orphans and hung workers        | BB tracks provider sessions and can stop a BB thread. Low-level process ownership cannot be inferred safely from a PID alone.                                                         | A possible read-only contract could expose only BB-owned runtime identifiers with enrolment, generation and thread ownership. PID, argv, environment variables, per-process sampling and arbitrary process operations need their own requirements and access model.                                                                                                                                                                                         |
| Resource pools and capacity     | Agent Lead owns its key slots, while the BB concurrency policy owns per-machine and global thread admission.                                                                          | Use plugin-local pools for Lead-only policy. A shared bounded resource needs a server-side reservation with first-dispatch admission, ownership and release events, and must define what an ordinary BB thread consumes.                                                                                                                                                                                                                                    |
| Routing and quotas              | Provider quotas are available for an identified machine and known provider. Project defaults and provider model rules already resolve execution.                                      | A dry-run routing API would need to distinguish a proposed host from one reserved at launch. Rules, cost and ordering belong in Agent Lead. A separate version can express an explicit fallback profile if the operator confirms it and BB can preserve the permission boundary.                                                                                                                                                                            |
| Stop reasons and delivery       | Manual stop, queue delivery and lifecycle events exist. Queue delivery alone provides no model acknowledgment of reading a message.                                                   | A stable stop-reason code can project existing lifecycle events. Durable acknowledgments would need an explicit provider or client event and a defined retry policy.                                                                                                                                                                                                                                                                                        |
| Tracker claims and merge policy | BB Tasks supports an exclusive project claim. Guarded GitHub merge checks the current SHA; repo rules own required checks.                                                            | Moving an existing Tasks claim with an Agent Lead assignment requires an explicit cross-store contract. Global claims for an external issue and Fleet-specific merge policies require a chosen authority and separate requirements.                                                                                                                                                                                                                         |
| Cleanup and external adoption   | Native managed worktree lifecycle, setup/teardown hooks and session controls cover BB-managed resources.                                                                              | External adoption, garbage collection and integration with external tools require separately agreed identity, ownership and authority.                                                                                                                                                                                                                                                                                                                      |
