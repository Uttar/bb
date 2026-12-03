---
name: provider-usage
description: "Find provider usage limits, such as quota windows, percent used, and reset times, for agent accounts on a machine or in an Account Pooler pool, in the app or from the CLI."
---

# Provider usage

The Provider usage plugin (`bb--provider-usage`) is enabled by default. It shows
usage limits in two places:

- The Provider usage item (chart icon) in the sidebar footer opens a card.
  Right-click it and choose Hide to move it into More; Settings → Appearance →
  Sidebar footer controls every footer item.
- Settings → Installed plugins → Provider usage shows the same data full size.

Choose a machine or an Account Pooler pool from the menu at the top right of the
card; a pool is selected by default when one exists. Each account shows its plan
and, for each usage window, the percent used and the time until it resets.
Accounts that are signed out, plans without reported limits, and failed
refreshes say so; missing usage is never shown as 0%.

From the CLI:

```sh
bb settings usage [--machine <id-or-name>] [--refresh] --json
bb pool account list --json
```

`bb settings usage` reports only the provider accounts signed in on one machine.
`bb pool account list` reports each Account Pooler account with its quota
windows; it needs the Account Pooler plugin (see the `account-pool` skill).

Claude Code, Codex, ACP agents, and Account Pooler each publish their accounts
through the `provider-usage.v1` RPC contract, which the card reads. Find the
sources, list a source's accounts with input `{}`, then read one account with
input `{"resourceId": "<id>", "refresh": false}`:

```sh
bb plugin rpc list --method provider-usage.v1.listResources
bb plugin rpc call <plugin-id> provider-usage.v1.listResources --input-file <json-path> --json
bb plugin rpc call <plugin-id> provider-usage.v1.getResource --input-file <json-path> --json
```

For automation, `provider-usage.v1.getQuotas` on `bb--provider-usage` reads
quota percentages and reset times for visible sources. Pass `{ machineIds,
providerIds }` with one or more provider IDs. Use `machineIds: null` for all
visible machines and shared sources, or pass their IDs (shared sources use
`source:<plugin-id>`).

```sh
bb plugin rpc list --method provider-usage.v1.getQuotas
bb plugin rpc inspect bb--provider-usage
bb plugin rpc call bb--provider-usage provider-usage.v1.getQuotas --input-file <json-path> --json
```

Plugins can discover the method with `bb.sdk.plugins.experimental_discoverRpc`
and call it with `bb.sdk.plugins.callRpc`. The result contains `machines`
with `id`, connection `status`, and `providers`. Each provider row has
`providerId`, quota `status`, and `windows` with `usedPercent` and
`resetsAt` (UTC timestamp or null). Multiple accounts can have the same
provider ID. An absent row, an empty window list, or a status other than
`ok` provides no quota measurement. Measurements can be cached for up to
one minute. A failed refresh or disconnected resource has no windows. The
response excludes account addresses, resource IDs, and provider error text.
