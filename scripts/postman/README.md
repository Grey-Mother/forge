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

`./loadEnv.sh local` also sets `PIPELINE_CONFIG_PATH` to `chart/forge/pipeline.yaml`: forge does not start without it. A local database older than forge 1.7.0 must be dropped first (for example `docker exec postgres psql -U postgres -c 'DROP DATABASE forge'` and `CREATE DATABASE forge`, then `pnpm devstack` again).

Run it with no forge controller listening on Kafka, or a real pod reports the runs too.

## Settings

| Variable                | Default                     | What it is                                                        |
| ----------------------- | --------------------------- | ----------------------------------------------------------------- |
| `base_url`              | `http://localhost:4500`     | Where forge listens                                               |
| `user_id`               | `postman`                   | `X-User-Id` of the person                                         |
| `risk`                  | `R2`                        | The ticket's risk, which chooses the path below                   |
| `repository`            | `Grey-Mother/forge-sandbox` | The ticket's repository and its fake pull request's               |
| `github_webhook_secret` | `local-webhook-secret`      | Signs the GitHub hook; must equal forge's `GITHUB_WEBHOOK_SECRET` |

The collection keeps `ticket_id`, `run_id` (the ticket's open run), `gate_id` (its open gate), `artifact_id`, `pr_number` and `delivery_id` itself. **0. Setup → Pipeline: get** reads `GET /v1/pipeline` and keeps its `config` and `version` as `pipeline_config` and `pipeline_version`: every ticket read then checks the ticket's `pipeline` is `{ id, config, version }` with those values (and no `pipeline_id`, `config_version` or `pipeline_source`). **0. Setup → Budget: get** reads `GET /v1/budget`, the month's spend as the runner controller reads it. After a run report, a gate decision or the GitHub hook it reads the ticket again, so the next request already has them.

## What the pod sends

The run folders send what the agent pod sends ([Grey-Mother/agent](https://github.com/Grey-Mother/agent), `src/engine/forge-api.ts`), in its order:

1. **check the open run:** `GET /v1/tickets/{id}`, to check the ticket has an open run of the station.
2. **get instructions:** `GET .../runs/{run_id}/instructions`. Its tests check the answer: a `context`, a `system_prompt` and a `task`, and a `model` only when the pipeline sets one; one `<worker>` block holding its brief (`## Your place in this run`); no placeholder of the run or of a block left in the system prompt (forge sends it finished). The console logs a summary such as `GM-12 plan run: worker + 1 check, 1 advisor, 0 skills`, and the response's **Visualize** tab shows the task and the system prompt. The context is checked per station: a plan run's is the ticket alone (`id`, `key`, ...); a build run's task carries the plan's content under `## Plan`, and its `context.ticket.artifacts` lists the plan by `id`, `type` and `name`, without content; a review run's `context.ticket.pull_requests` has the build's pull request, and its task has no plan.
3. **report running:** `PATCH .../runs/{run_id}` with `{"status": "running"}`.
   **2. Plan run → Plan: send events** then sends a batch of what the agent did (`POST .../runs/{run_id}/events`), as the pod does every few seconds; send it twice and nothing is added. **Plan: read events** reads them as the ticket page does.
4. **report the end:** `PATCH .../runs/{run_id}` with the contract only (`RunReport`): `status`, `error` when it did not succeed, `result` when forge reads it, and `usage`. `result` holds only what forge checks: a plan's `artifacts` (the id of the plan artifact it created with `POST /v1/artifacts`, which forge attaches to the ticket), a build's `pull_requests` (each with `repository`, `number` and `url`), a review's `reviews` (each with `repository`, `number` and `verdict`).

Every request sends a new `X-Request-Id` (`{{$guid}}`), except the GitHub hook requests, whose request id is `X-GitHub-Delivery` as on GitHub. No body carries a `null`: a field with no value is left out.

## Ticket to done in one click

The first folder, **Ticket to done (run this folder)**, takes a new ticket all the way to done. Right-click it, choose **Run folder** and keep the order. Its first step reads the pipeline, as **0. Setup → Pipeline: get** does. It follows the environment's `risk` and skips the steps that risk does not take, so the same folder works for R0 to R3.

After each move a **Ticket: get** step reads the ticket by id, so you can open it at every stage, and checks where it is (`waiting at plan, gate plan_approval`, `in_progress at review`, …), so the run report reads as the ticket's journey. After the plan, **Plan artifact: get by id** reads the plan artifact with its content, and the next ticket read checks the ticket shows that same artifact, without its content. After build, the ticket read checks it shows the pull request. The last step checks the ticket is done at deploy, with no gate, its pull request merged, every run succeeded and its plan artifact attached.

The other folders are the same steps one by one, plus the moves off the happy path.

## Paths

| Risk    | Path                                                                                                                                                                            |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R0      | plan → build → review → forge merges; no gates. Locally the pull request is fake, so the merge fails and a code_review gate opens; the GitHub merge request finishes the ticket |
| R1      | plan → build → review → code_review gate                                                                                                                                        |
| R2 / R3 | plan → plan_approval gate → build → review → code_review gate                                                                                                                   |

Happy path for R2: **1. Submit** → **2. Plan run** (check the open run, instructions, running, succeeded) → **3. Plan gate: approve** → **4. Build run** (check the open run, instructions, running, succeeded) → **5. Review run** (check the open run, instructions, running, approve) → **7. GitHub: Pull request merged**. The ticket is done at deploy.

Other moves to try:

- **3. Plan gate: request changes** asks for plan again, with the comment in its task. **Reject** cancels the ticket.
- **Incomplete reports**, as the agents send them: a plan that changes no repository, a build run with unpublished commits, a review missing on GitHub. The first retries the station; the second leaves the ticket waiting with no gate.
- **Build: report failed after opening a pull request** sends only its `error` and `usage`: forge reads no `result` of a run that did not succeed, so the pull request it opened is not recorded.
- **5. Review: report request_changes** leaves the ticket waiting with no gate.
- **6. Code gate: approve** makes forge merge on GitHub. The pull request is fake, so the merge fails and a new code_review gate opens. Use **7. GitHub** to finish the ticket instead. **Request changes** starts a fix build, with the comment in its task. **Reject** cancels it and closes the pull requests.
- **7. GitHub** also sends the events the agents' work causes: pull request opened, review submitted, synchronize (a fix pushed) and closed without merge. Forge answers 200 and changes nothing. **Pull request merged, redelivered** sends the merge's delivery again, which changes nothing either.
- **8. Failures** work on whatever run is open. The first failure retries the station. The second fails the ticket at plan, and leaves it waiting with no gate at build or review. A succeeded build or review run without output is recorded as failed (`invalid code output: no pull requests` / `invalid review output`). A result forge refuses is a 400; the pod then reports the run as failed without it.
- **1. Submit → Submit ticket to the backlog** sends `status: ready`, which saves the ticket ready at intake with no run. **10. Tickets → Start backlog ticket** starts it.
- **10. Tickets** also edits the ticket, lowers its risk with a reason, moves it to the top of its column (`rank`), lists tickets in board order (`sort=rank`) and cancels it: the open gate is rejected, the open run fails with reason `cancelled`, and forge closes the pull requests.
- **9. Artifacts** creates an artifact, attaches it to the ticket and detaches it, reads it by id, lists artifacts and deletes it. **10. Tickets** lists tickets and deletes the current one.
- **List artifacts** and **List tickets** send the swagger's defaults, `page=1&limit=25&sort=-created`. List tickets also filters on your `user_id`. The other filters (`type`; `status`, `station`, `risk`, `tag`, `project_id`) are in the Params tab, unticked: tick one to use it.

Each run of **1. Submit** starts a new ticket with a new random `pr_number`, so tickets do not hold each other's pull requests.
