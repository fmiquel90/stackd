# Choosing how workers run

Every run is executed by a **worker** in your infrastructure. This page shows the ways to run them,
what each does when it stops, and where to configure it. The details live in the pages it links to.

## The three models

Whatever the model, workers **pull** their jobs over https: nothing connects into your network
([the pull model](workers-and-scaling.md#the-pull-model)).

```mermaid
flowchart TB
    S["Stackd API + queue"]
    subgraph perm["Permanent — always on"]
        H["Worker host (VM, EC2)<br/>Docker"]
    end
    subgraph demand["On demand — one worker per job, then gone"]
        L["Launcher<br/>in your AWS account"]
        F["ECS Fargate task"]
        M["Lambda MicroVM"]
    end
    H -->|"asks for jobs, reports"| S
    S -->|"a job is waiting"| L
    L -->|"starts one"| F
    L -->|"or one"| M
    F -->|"takes its job, reports"| S
    M -->|"takes its job, reports"| S
```

| | Permanent host | Fargate | Lambda MicroVM |
|---|---|---|---|
| A job starts | at once, if a worker is free | after a cold start | after a start from a snapshot |
| You pay for | the host, all the time | the job's duration | the job's duration |
| You maintain | the host: OS updates, disk | an image | an image, rebuilt as AWS retires its base |
| Tool versions | several per worker | one per image | one per image |
| A job is isolated by | one container per command | a task of its own | a virtual machine of its own |
| Images and providers cached | yes | no | no |
| Runs outside AWS | yes | no | no |
| Set it up | [any Docker host](installing.md#7-workers), [EC2 module](ec2-workers.md) | [guide](on-demand-workers.md#set-it-up) | [guide](on-demand-workers.md#lambda-microvms) |

**Start with a permanent host.** Add on-demand workers when runs queue up at peaks, when a job must
run in another AWS account, or when runs are too rare to justify a host. The two
[work together](#permanent-workers-plus-on-demand-ones).

!!! note "Lambda MicroVMs have not been run on a real AWS account yet"
    Their modules and image are tested against local stand-ins only. Try them on a test account first.

## Inside a permanent host

If you know GitLab Runner's Docker executor, this is the same idea: a process that never leaves
orchestrates, and throwaway containers do the work.

```mermaid
flowchart TB
    S["Stackd API"]
    subgraph host["Worker host"]
        A["Agent<br/>permanent container"]
        D["Docker Engine"]
        subgraph job["One job: a new container per command, removed as it exits"]
            direction LR
            C1["tofu init"] --> C2["tofu plan"] --> C3["hook<br/>e.g. a security scan"]
        end
    end
    A <-->|"1. takes a job<br/>4. sends logs and result"| S
    A -->|"2. asks, through the Docker socket"| D
    D -->|"3. runs them one after the other"| job
```

- **The agent** takes the job, clones the repository, and asks Docker for each container. It never
  runs `tofu` itself.
- **Each command gets a new container**, without privileges, on a read-only root filesystem. Nothing
  a command starts survives it.
- **OpenTofu and Terraform side by side**: the agent picks the image matching the stack's version.

### Is this Docker-in-Docker?

No. The job containers are started by the **host's** Docker Engine, next to the agent rather than
inside it:

**What Stackd does**, sibling containers:

```mermaid
flowchart LR
    subgraph h1["Worker host"]
        direction LR
        A1["Agent container"] -->|"socket"| E1["Host's Docker Engine"] -->|"starts"| J1["Job container"]
    end
```

**Docker-in-Docker**, not used:

```mermaid
flowchart LR
    subgraph h2["Worker host"]
        subgraph pr["Privileged container"]
            direction LR
            A2["Agent"] --> E2["Second Docker Engine"] -->|"starts"| J2["Job container"]
        end
    end
```

Docker-in-Docker needs a **privileged** container, and its image cache is empty each time the inner
engine is recreated. Sibling containers avoid both. In exchange, access to the Docker socket amounts
to being root on the host, so **a worker host runs workers and nothing else**. The jobs never see
that socket.

Fargate can't start containers from a task, and a MicroVM runs a single job anyway: there, each
command runs under [its own throwaway user](workers-and-scaling.md#runners) instead.

## How a worker stops

A worker that is stopped lets its running job finish, within a time limit. What ends it depends on the
model:

```mermaid
flowchart TB
    subgraph one["On demand"]
        direction TB
        O1["Started for a job"] --> O2["Running it"]
        O1 -->|"no job within 120 s"| O3
        O2 -->|"done"| O3["Deregister, exit"]
        O3 --> O4["Fargate task ends,<br/>or MicroVM terminated"]
    end
    subgraph perm["Permanent"]
        direction TB
        P1["Waiting for a job"] --> P2["Running it"]
        P2 -->|"done"| P1
        P1 -->|"host stops it"| P4["Exit"]
        P2 -->|"host stops it"| P3["Draining: no new job,<br/>the running one finishes"]
        P3 -->|"done"| P4
        P3 -->|"time limit reached"| P5["Job stopped,<br/>its run fails"]
        P5 --> P4
    end
```

- **A permanent worker has no end of its own.** Stop it (`docker stop`, a host going away) and it
  *drains*: up to 20 minutes by default, and never less than what a running apply is allowed. A job
  still running after that, such as a very long plan, is stopped and its run fails with
  `worker_shutdown`.
  Whatever stops it must wait that long, **23 minutes** with the defaults:
  [Stopping a worker](workers-and-scaling.md#stopping-a-worker).
- **An on-demand worker ends with its job.** On a MicroVM, the worker also asks AWS to terminate the
  machine; if that never succeeds, AWS does it after 8 hours.
- **A crash** loses the job: Stackd fails the run once the worker has been silent long enough
  ([Worker loss](workers-and-scaling.md#worker-loss)).

## Permanent workers plus on-demand ones

Register permanent workers in an **on-demand pool** and they serve the everyday load; Stackd starts
a disposable worker only for what they can't take.

```mermaid
flowchart TB
    R["A run is waiting"] --> Q1{"A permanent worker<br/>of the pool is idle?"}
    Q1 -->|"yes"| P["It takes the run at once"]
    Q1 -->|"no"| Q2{"max_launches reached?"}
    Q2 -->|"no"| O["Stackd launches<br/>one on-demand worker"]
    Q2 -->|"yes"| W["The run waits for<br/>the next free worker"]
```

To set it up, follow [On-demand workers](on-demand-workers.md#set-it-up), then start the permanent
workers with **the same pool's token**. Two things to get right:

- **Give the permanent workers every version in the pool's `tools`.** Stackd counts idle workers
  without looking at their versions: one that can't run the job would hold back the launch.
- **One job per worker** (`STACKD_MAX_CONCURRENT_JOBS=1`, the default), and several workers per host.
  A worker with a free slot still counts as busy as soon as it runs one job, so Stackd would launch
  another one for nothing.

To keep the two apart instead, use two pools of the same space and route with
[labels](workers-and-scaling.md#dedicate-a-pool-with-labels), e.g. production on its own hosts.

## Where to configure what

| I want to… | Setting | Details |
|---|---|---|
| choose how commands are isolated | `STACKD_RUNNER` | [Runners](workers-and-scaling.md#runners) |
| offer OpenTofu, Terraform, several versions | `STACKD_RUNNER_IMAGES` (permanent), `TOOL` at image build (on demand) | [Runner images](installing.md#6-runner-images), [on-demand image](on-demand-workers.md#2-build-and-push-the-worker-image) |
| run more jobs at once | more workers; `max_launches` on an on-demand pool | [Scale](workers-and-scaling.md#scale) |
| change how long a stop waits | `STACKD_DRAIN_TIMEOUT_SECONDS`, plus the process manager's own limit | [Stopping a worker](workers-and-scaling.md#stopping-a-worker) |
| allow longer applies | `STACKD_APPLY_TIMEOUT_SECONDS` on the API | [Time budgets](workers-and-scaling.md#time-budgets) |
| reserve workers for a team | a pool in the team's space: its workers take that space's runs only | [One pool per space](workers-and-scaling.md#one-pool-per-space) |
| reserve workers for production, within a space | pool labels, `STACKD_WORKER_LABELS` | [Labels](workers-and-scaling.md#dedicate-a-pool-with-labels) |
| stop downloading providers each time | `STACKD_PLUGIN_CACHE_DIR` | [Provider plugin cache](workers-and-scaling.md#provider-plugin-cache) |
| limit a job's memory, CPU, network | `STACKD_DOCKER_MEMORY`, `_CPUS`, `_NETWORK` | [Runners](workers-and-scaling.md#runners) |
| harden the containers with gVisor | `STACKD_DOCKER_RUNTIME=runsc` | [Runners](workers-and-scaling.md#runners) |
| give jobs access to AWS | a cloud integration on the environment, never the host's role | [Cloud credentials](cloud-credentials.md) |
| start workers only when needed | the pool's launch mode | [On-demand pools](workers-and-scaling.md#on-demand-pools) |
| see workers, queue and launches | the **Workers** page | [Observability](observability.md) |

Every worker setting, with its default: [Worker settings](workers-and-scaling.md#worker-settings).

## See also

- [Workers & scaling](workers-and-scaling.md) — the reference: protocol, settings, runners, scaling.
- [Permanent workers on EC2](ec2-workers.md) — an example module, ready to adapt.
- [On-demand workers](on-demand-workers.md) — Fargate and Lambda MicroVMs.
