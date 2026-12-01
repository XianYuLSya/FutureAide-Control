# Legacy scoped calls

The v2.4 scoped aliases are still callable with their original receipt formats and role permissions.

| v2.5 | v2.4 scoped calls |
| --- | --- |
| `run` | `run_agent`, `create_agent`, `send_agent` |
| `wait` | `wait_agents` |
| `answer` | `answer_agent` |
| `list` | `list_agents` |
| `board` | `board_post`, `board_read` |
| `team` | `team`, `cli_proxy`, `feedback`, `cancel_agent`, `delete_agent` |
| `status` | `status` |
| `inspect` | `inspect_agent`, `agent_changes`, `read_report` |

The names above carry the `futureaide_` prefix. `ask_parent`, `report_parent`, and managed `feedback` keep their own names.

Legacy `send_agent` requires an existing member. Legacy `delete_agent` follows the original subtree and explicit discard rules. `wait_agents` and CLI `--keys` use fixed task receipts. Upgrade the service before using current urgent operations, follow-chain waits, or keyed merges through a new bridge. Old DSH and peers commands return retirement errors.
