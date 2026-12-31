# Permanent workers on EC2

`deploy/terraform/aws-ec2-workers` is an example OpenTofu/Terraform module: EC2 hosts dedicated to
Stackd, each running a few permanent workers. To compare with the other ways to run workers, see
[Choosing how workers run](choosing-workers.md).

!!! note "Not yet run on a real AWS account"
    The module is tested with a mocked provider, and its boot scripts against stand-ins. Try it on a
    test account first.

## What it creates

```mermaid
flowchart TB
    S["Stackd API"]
    subgraph h["EC2 host: one of host_count, in an Auto Scaling group, no open port"]
        B["systemd<br/>starts the workers"]
        W["Workers<br/>workers_per_host agents"]
        D["Docker Engine"]
        J["Job containers"]
    end
    P["SSM Parameter Store<br/>pool token"]
    R["Image registries<br/>ghcr.io, ECR"]
    L["CloudWatch Logs"]
    W -->|"take jobs, report"| S
    B --> W
    W -->|"Docker socket"| D
    D --> J
    B -->|"reads"| P
    B -->|"pulls"| R
    W -->|"agent logs"| L
```

The job containers reach Stackd too: `tofu` reads and writes its state through the API.

- **The Auto Scaling group doesn't scale.** It replaces a dead host
  ([with a possible delay](#replacing-a-host-without-cutting-a-job)), and holds a leaving one until
  its workers are done.
- **Each worker** is the published agent image under systemd, with the
  [`docker` runner](workers-and-scaling.md#runners). It runs one job at a time.
- **No SSH**: open a shell with `aws ssm start-session --target <instance id>`.

## Set it up

### 1. Create the pool and store its token

Create a pool ([UI](installing.md#create-a-pool) or [API](workers-and-scaling.md#create-a-pool)) in the
space whose runs these hosts will take: they take
[no others](workers-and-scaling.md#one-pool-per-space). Then put its token in an SSM parameter
yourself, so that it is in no Terraform state:

```bash
read -rs POOL_TOKEN   # paste the token: it stays out of the shell's history
aws ssm put-parameter --name /stackd/pool-token --type SecureString --value "$POOL_TOKEN"
```

### 2. Choose the images

| Image | Where to get it |
|---|---|
| the agent (`worker_image`) | published with each release; its digest is in the release notes |
| OpenTofu (`runner_images`) | published too, for the release's pinned version |
| Terraform 1.14.9 (`runner_images`) | **build it yourself**, its licence (BUSL) keeps Stackd from publishing it |

```bash
docker buildx build -f deploy/images/terraform.Dockerfile \
  --build-arg TERRAFORM_VERSION=1.14.9 --platform linux/amd64 \
  -t 123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/terraform:1.14.9 --push .
docker buildx imagetools inspect 123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/terraform:1.14.9
```

No release to take the first two from yet? Build them from the repository too:
[Get the images](installing.md#1-get-the-images).

Build for the instance's architecture: `linux/arm64` for a Graviton type such as `t4g.medium`. More
in [Runner images](installing.md#6-runner-images).

### 3. Apply the module

```hcl
module "stackd_workers" {
  source = "git::https://github.com/fmiquel90/stackd.git//deploy/terraform/aws-ec2-workers?ref=<tag>"

  stackd_api_url            = "https://stackd.example.com"
  pool_token_parameter_name = "/stackd/pool-token"
  subnet_ids                = ["subnet-0123456789abcdef0"] # with egress, e.g. behind a NAT gateway

  instance_type    = "t3.medium"
  host_count       = 1
  workers_per_host = 2

  worker_image = "ghcr.io/fmiquel90/stackd/worker@sha256:<digest>"
  runner_images = {
    "opentofu:1.12.2"  = "ghcr.io/fmiquel90/stackd/opentofu@sha256:<digest>"
    "terraform:1.14.9" = "123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/terraform@sha256:<digest>"
  }
}
```

Every input is in the [module's README](https://github.com/fmiquel90/stackd/blob/main/deploy/terraform/aws-ec2-workers/README.md).

### 4. Check

The workers appear on the **Workers** page, named after their host (`ip-10-0-1-23-1`,
`ip-10-0-1-23-2`), with both tools. If they don't, see [Troubleshooting](#troubleshooting).

### 5. Give the jobs their cloud access

Jobs can't use the host's role, by design. Attach a cloud integration to each environment:
[Cloud credentials](cloud-credentials.md).

## Replacing a host without cutting a job

Changing an image, a setting or the instance type replaces the hosts. So does an apply after Amazon
Linux releases a new AMI, unless you pin `ami_id`. New hosts come up first, and an old one leaves
only when its workers are done:

```mermaid
sequenceDiagram
    participant T as tofu apply
    participant G as Auto Scaling group
    participant N as New host
    participant O as Old host
    T->>G: new launch template version
    G->>N: start
    N->>N: pull images, workers register
    G->>O: you are leaving (termination held)
    O->>O: workers take no new job
    Note over O: the running job finishes
    O->>G: drained, go ahead
    G->>O: terminate
```

- **Check the Workers page after a change.** The group gives a new host 3 minutes, but doesn't know
  whether its workers registered: with a wrong image digest, it would still replace a working host.
- The apply returns as soon as the replacement has started; follow it under **Instance refresh** in
  the EC2 console.
- A host gets `stop_grace_seconds` (1380) to drain. Raise it with the API's apply budget:
  [Stopping a worker](workers-and-scaling.md#stopping-a-worker) has the formula.
- `tofu destroy` drains the hosts too, network included until they are done, so it can take that long.
- A host that AWS loses or that crashes can't drain: its runs fail as
  [`worker_lost`](workers-and-scaling.md#worker-loss). It can't answer that it drained either, so AWS
  may hold its termination for up to 2 hours. Whether its replacement waits too is to be observed on a
  first real test.

## Adapt it

| I want to… | Input | Details |
|---|---|---|
| run more jobs at once | `workers_per_host` with a bigger `instance_type`, or `host_count` | [Scale](workers-and-scaling.md#scale) |
| survive the loss of a zone | `host_count = 2`, subnets in two zones | — |
| serve several spaces | one module per space, each with its own `name` and `pool_token_parameter_name` | [One pool per space](workers-and-scaling.md#one-pool-per-space) |
| add a tool version | `runner_images` | [Runner images](installing.md#6-runner-images) |
| reserve the hosts for production | labels on the pool (`worker_labels` only adds to them) | [Labels](workers-and-scaling.md#dedicate-a-pool-with-labels) |
| cap a job's memory | `extra_environment = { STACKD_DOCKER_MEMORY = "2g" }` | [Runners](workers-and-scaling.md#runners) |
| absorb peaks | make the pool on-demand, keep these workers in it | [Permanent plus on-demand](choosing-workers.md#permanent-workers-plus-on-demand-ones) |

## Rotate the pool token

Rotate it in Stackd, update the SSM parameter (`put-parameter --overwrite`), then run
`sudo /usr/local/sbin/stackd-prepare` on each host. The workers pick it up without restarting; until
then, running ones keep working on their own token
([Create a pool](workers-and-scaling.md#create-a-pool)).

## Security

- **The Docker socket makes the agent root on its host.** The host holds nothing else, and its role
  can only read the pool token, pull its images, write its logs, report that it drained, and be
  managed by Session Manager.
- **Jobs can't take that role**: the metadata service answers the host only (IMDSv2, one hop). This
  is why the module refuses `STACKD_DOCKER_NETWORK=host`.
- **Jobs share the host's network position.** They reach whatever the subnet reaches. Use a dedicated
  subnet, or pass your own `security_group_ids` to narrow egress.

## Troubleshooting

On the host (`aws ssm start-session`):

| Look at | For |
|---|---|
| `sudo cloud-init status --long`, `/var/log/cloud-init-output.log` | the first boot: no egress, Docker not installed |
| `sudo journalctl -u stackd-worker@1` | a token that can't be read, an image that can't be pulled (often the wrong architecture) |
| `sudo journalctl -u stackd-drain-watch` | a host that doesn't leave |
| the module's CloudWatch log group | the agent itself: registration, jobs |

## See also

- [Choosing how workers run](choosing-workers.md) — the models side by side.
- [Workers & scaling](workers-and-scaling.md) — every worker setting.
- [Installing in production](installing.md#what-the-docker-runner-needs) — the same worker on any
  Docker host, with Compose.
