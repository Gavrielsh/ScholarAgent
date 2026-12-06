# Agent operational dashboard

Version 1. In-process series only. This document does not add an HTTP metrics route, a scrape port, or an exporter. `buildOperationalSnapshot` in `lib/domain/agent/observability.ts` is the read-only view of `MemoryAgentTelemetry`.

The collector keeps only the most recent 100 spans (`TELEMETRY_SPAN_LIMIT`), so the snapshot describes recent activity, not process lifetime. Durable signals are the error log events `crisis_store_failed`, `crisis_no_responders`, and `crisis_alert_failed`.

## Series

| Series | Kind | When it increments |
|---|---|---|
| `scholaragent.agent.tool.calls` | counter | one tool `invoke` |
| `scholaragent.agent.tool.latency_ms` | histogram | that invoke, when latency is finite and `>= 0` |
| `scholaragent.agent.approval.transitions` | counter | pending, decide, consume, expiry, or approval error |
| `scholaragent.agent.crisis.transitions` | counter | open, acknowledge, resolve, manager alert outcome, or crisis fault |

## Attributes

Every label is one of these keys. Values outside the closed set are stored as `unknown` or `none`. A policy id is stored as `unknown` when it is empty, longer than 64 characters, outside `[a-z0-9_.]`, or contains eight or more digits in a row.

| Attribute | Values |
|---|---|
| `agent.tool` | `search_knowledge`, `get_staff_summary`, `get_user_history`, `ingest_document`, `manage_user`, `escalate_crisis`, `unknown` |
| `agent.permission_level` | `0`, `1`, `2`, `3`, `none` |
| `agent.outcome` | `ok`, a tool error code, or a lifecycle token: `required`, `approved`, `denied`, `consumed`, `expired`, `error`, `open`, `acknowledged`, `resolved`, `alerted`, `alert_failed`, `no_responders`, `fault` |
| `agent.policy_id` | a safe policy id, or `unknown` |
| `agent.policy_decision` | `allow`, `deny`, `require_approval`, `none` |
| `agent.reason_code` | a policy reason code, or `unknown` |
| `agent.fault` | `store_fault`, `notifier_fault`, `policy_fault` |

Spans do not carry `requestId`, `userId`, `approvalId`, `escalationId`, raw arguments, or an error message.

`errorRate` is `errors / calls` for a series, and `0` when `calls` is `0`. A call is an error when `agent.outcome` is not `ok`. Policy denies are tool spans whose `agent.policy_decision` is `deny`. Percentiles are nearest rank: sort a copy of the finite non-negative samples and take index `ceil(p/100*n) - 1`. An empty sample list is `0`, not `NaN`.

## Alerts

These thresholds apply to the agent series above. They are not the 90-second chat-job deadline.

| Alert | Condition | Window |
|---|---|---|
| Distress alert not delivered | `scholaragent.agent.crisis.transitions{agent.outcome=~"alert_failed|no_responders"}` increases by 1 or more, or the log event `crisis_alert_failed` / `crisis_no_responders` appears | immediate |
| Crisis receipt not stored | log event `crisis_store_failed` appears | immediate |
| Policy errors | share of tool calls with `agent.outcome="POLICY_ERROR"` or `agent.reason_code="policy_fault"` is above 5% | 15 minutes |
| Tool latency | `p95` of `scholaragent.agent.tool.latency_ms` is above 500 | 5 minutes |
| Approval store errors | `scholaragent.agent.approval.transitions{agent.outcome="error"}` is above 0 | immediate |
