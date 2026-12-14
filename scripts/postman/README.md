# Postman: forge's state machine

A collection that walks one ticket through forge's pipeline by hand: you play the agent pod and the person at the gates.

- `forge.postman_collection.json`: the requests, in the order a ticket goes through them.
- `forge.postman_environment.json`: the settings, matching `./loadEnv.sh local`.

## Import

1. In Postman, click **Import** and select both files.
2. Pick **Forge local** in the environment dropdown (top right).
3. Open the console (**View → Show Postman Console**): after each request it logs where the ticket is, e.g. `GM-12: waiting at plan, gate plan_approval open`.

## Run forge

```bash
./loadEnv.sh local
pnpm devstack
pnpm start
```

Run it with no forge controller listening on Kafka, or a real pod reports the runs too.

## Settings

| Variable                | Default                     | What it is                                                        |
| ----------------------- | --------------------------- | ----------------------------------------------------------------- |
| `base_url`              | `http://localhost:4500`     | Where forge listens                                               |
| `user_id`               | `postman`                   | `X-User-Id` of the person                                         |
| `risk`                  | `R2`                        | The ticket's risk, which chooses the path below                   |
| `repository`            | `Grey-Mother/forge-sandbox` | The ticket's repository and its fake pull request's               |
| `github_webhook_secret` | `local-webhook-secret`      | Signs the GitHub hook; must equal forge's `GITHUB_WEBHOOK_SECRET` |

The collection keeps `ticket_id`, `run_id` (the ticket's open run), `gate_id` (its open gate), `artifact_id` and `pr_number` itself. After a run report, a gate decision or the GitHub hook it reads the ticket again, so the next request already has them.

## Paths

| Risk    | Path                                                          |
| ------- | ------------------------------------------------------------- |
| R0      | build → review → forge merges; no plan, no gates              |
| R1      | plan → build → review → code_review gate                      |
| R2 / R3 | plan → plan_approval gate → build → review → code_review gate |

Happy path for R2: **1. Submit** → **2. Plan run** (input, running, succeeded) → **3. Plan gate: approve** → **4. Build run** (input, running, succeeded) → **5. Review: running, approve** → **7. GitHub: pull request merged**. The ticket is done at deploy.

Other moves to try:

- **3. Plan gate: request changes** asks for plan again, with the comment in its task. **Reject** cancels the ticket.
- **5. Review: report request_changes** leaves the ticket waiting with no gate.
- **6. Code gate: approve** makes forge merge on GitHub. The pull request is fake, so the merge fails and a new code_review gate opens. Use **7. GitHub** to finish the ticket instead. **Reject** cancels it and closes the pull requests.
- **8. Failures** work on whatever run is open. The first failure retries the station. The second fails the ticket at plan, and leaves it waiting with no gate at build or review. A succeeded build or review run without output is recorded as failed (`invalid code output` / `invalid review output`).
- **9. Artifacts** creates an artifact and attaches it to the ticket, then detaches and deletes it. **10. Tickets** lists your tickets and deletes the current one.

Each run of **1. Submit** starts a new ticket with a new random `pr_number`, so tickets do not hold each other's pull requests.
