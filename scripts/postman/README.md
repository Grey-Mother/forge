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

`./loadEnv.sh local` also sets `PIPELINE_CONFIG_PATH` to `chart/forge/pipeline.yaml`: forge does not start without it. The migrations now start from one fresh `0000_init`, so a local database made by an earlier forge must be dropped first (for example `docker exec postgres psql -U postgres -c 'DROP DATABASE forge'` and `CREATE DATABASE forge`, then `pnpm devstack` again).

Run it with no forge controller listening on Kafka, or a real pod reports the runs too.

## Settings

| Variable                | Default                     | What it is                                                        |
| ----------------------- | --------------------------- | ----------------------------------------------------------------- |
| `base_url`              | `http://localhost:4500`     | Where forge listens                                               |
| `user_id`               | `postman`                   | `X-User-Id` of the person                                         |
| `risk`                  | `R2`                        | The ticket's risk, which chooses the path below                   |
| `repository`            | `Grey-Mother/forge-sandbox` | The ticket's repository and its fake pull request's               |
| `github_webhook_secret` | `local-webhook-secret`      | Signs the GitHub hook; must equal forge's `GITHUB_WEBHOOK_SECRET` |

The collection keeps `ticket_id`, `run_id` (the ticket's open run), `gate_id` (its open gate), `task_json` (the run's task), `artifact_id`, `pr_number` and `delivery_id` itself. **0. Setup → Pipeline: get** reads `GET /v1/pipeline` and keeps its `config` and `version` as `pipeline_config` and `pipeline_version`: every ticket read then checks the ticket's `pipeline` is `{ id, config, version }` with those values (and no `pipeline_id`, `config_version` or `pipeline_source`). After a run report, a gate decision or the GitHub hook it reads the ticket again, so the next request already has them.

## What the pod sends

The run folders send what the agent pod sends ([Grey-Mother/agent](https://github.com/Grey-Mother/agent), `src/engine/forge-api.ts`), in its order:

1. **prepare:** `GET /v1/tickets/{id}` as user `*`, for the ticket's artifacts.
2. **get prompt:** `GET .../runs/{run_id}/prompt`. The collection keeps its `task` for the report, and never sends the prompt's `instructions` back. Its tests check the run's compiled `instructions`: the run's station and a numeric `max_rounds`; a worker with its fields and a `system_prompt` holding its brief (`## Your place in this run`); no agent with `enabled`; no `{placeholder}` left in any system prompt (forge sends it finished); the worker's rework brief only when a check is on and `max_rounds` is over 1; each check saying its station runs N check(s); no empty `checks` or `advisors`. The console logs a summary such as `GM-12 plan run: planner + 1 check, 1 advisor, max_rounds 2`, and the response's **Visualize** tab shows each agent (worker, checks, advisors) with its title, name, model and skills, its system prompt, and the brief forge added, set apart.
3. **report running:** `PATCH .../runs/{run_id}` with `{"status": "running"}`.
4. **report the end:** `PATCH .../runs/{run_id}` with the whole output document (`version`, `run_id`, `ticket_id`, `agent_type`, `status`, `error`, `task`, `summary`, `result`, `usage`, `started_at`, `finished_at`), and each agent type's `result` as the agent's `docs/output.md` shows it. A succeeded plan also reports its plan as a Claude artifact in `result.artifacts` (`type: plan`, a `https://claude.ai/artifact/...` url); forge saves it and attaches it to the ticket.

Every request sends a new `X-Request-Id` (`{{$guid}}`), except the GitHub hook requests, whose request id is `X-GitHub-Delivery` as on GitHub. No body carries a `null`: a field with no value is left out.

## Ticket to done in one click

The first folder, **Ticket to done (run this folder)**, takes a new ticket all the way to done. Right-click it, choose **Run folder** and keep the order. Its first step reads the pipeline, as **0. Setup → Pipeline: get** does. It follows the environment's `risk` and skips the steps that risk does not take, so the same folder works for R0 to R3.

After each move a **Ticket: get** step reads the ticket by id, so you can open it at every stage, and checks where it is (`waiting at plan, gate plan_approval`, `in_progress at review`, …), so the run report reads as the ticket's journey. After the plan, **Plan artifact: get by id** reads the plan's Claude artifact, and the next ticket read checks the ticket shows that same artifact. After build, the ticket read checks it shows the pull request. The last step checks the ticket is done at deploy, with no gate, its pull request merged, every run succeeded and, except at R0, its plan attached as a Claude artifact.

The other folders are the same steps one by one, plus the moves off the happy path.

## Paths

| Risk    | Path                                                                                                                                                                              |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R0      | build → review → forge merges; no plan, no gates. Locally the pull request is fake, so the merge fails and a code_review gate opens; the GitHub merge request finishes the ticket |
| R1      | plan → build → review → code_review gate                                                                                                                                          |
| R2 / R3 | plan → plan_approval gate → build → review → code_review gate                                                                                                                     |

Happy path for R2: **1. Submit** → **2. Plan run** (prepare, prompt, running, succeeded) → **3. Plan gate: approve** → **4. Build run** (prepare, prompt, running, succeeded) → **5. Review run** (prepare, prompt, running, approve) → **7. GitHub: Pull request merged**. The ticket is done at deploy.

Other moves to try:

- **3. Plan gate: request changes** asks for plan again, with the comment in its task. **Reject** cancels the ticket.
- **Incomplete reports**, as the agents send them: a plan that changes no repository, a build run with unpublished commits, a review missing on GitHub. The first retries the station; the second leaves the ticket waiting with no gate.
- **Build: report failed after opening a pull request** carries the pull request, as a run that timed out does.
- **5. Review: report request_changes** leaves the ticket waiting with no gate.
- **6. Code gate: approve** makes forge merge on GitHub. The pull request is fake, so the merge fails and a new code_review gate opens. Use **7. GitHub** to finish the ticket instead. **Request changes** starts a fix build, with the comment in its task. **Reject** cancels it and closes the pull requests.
- **7. GitHub** also sends the events the agents' work causes: pull request opened, review submitted, synchronize (a fix pushed) and closed without merge. Forge answers 200 and changes nothing. **Pull request merged, redelivered** sends the merge's delivery again, which changes nothing either.
- **8. Failures** work on whatever run is open. The first failure retries the station. The second fails the ticket at plan, and leaves it waiting with no gate at build or review. A succeeded build or review run without output is recorded as failed (`invalid code output` / `invalid review output`). A result forge refuses is a 400; the pod then reports the run as failed without it.
- **1. Submit → Submit ticket to the backlog** sends `status: ready`, which saves the ticket ready at intake with no run. **10. Tickets → Start backlog ticket** starts it.
- **10. Tickets** also edits the ticket, lowers its risk with a reason, moves it to the top of its column (`rank`), lists tickets in board order (`sort=rank`) and cancels it: the open gate is rejected, the open run fails with reason `cancelled`, and forge closes the pull requests.
- **9. Artifacts** creates an artifact, attaches it to the ticket and detaches it, reads it by id, lists artifacts and deletes it. **10. Tickets** lists tickets and deletes the current one.
- **List artifacts** and **List tickets** send the swagger's defaults, `page=1&limit=25&sort=-created`. List tickets also filters on your `user_id`. The other filters (`type`; `status`, `station`, `risk`, `tag`, `project_id`) are in the Params tab, unticked: tick one to use it.

Each run of **1. Submit** starts a new ticket with a new random `pr_number`, so tickets do not hold each other's pull requests.
