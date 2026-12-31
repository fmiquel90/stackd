# aws-ec2-workers

Example OpenTofu/Terraform module: **permanent Stackd workers** on dedicated EC2 hosts. Each host runs
`workers_per_host` agents with the `docker` runner (SPECS §7.4): one fresh container per command. The
guide, with diagrams, is [Permanent workers on EC2](../../../docs/guide/ec2-workers.md);
[Choosing how workers run](../../../docs/guide/choosing-workers.md) compares it with
[aws-ondemand-workers](../aws-ondemand-workers/README.md).

> **Not yet run on a real AWS account.** The module is tested with a mocked provider, and its boot
> scripts against stand-ins.

```
Stackd ◀──https── agent ×N ──Docker socket──▶ one container per command     (each EC2 host)
```

## Usage

```hcl
module "stackd_workers" {
  source = "git::https://github.com/fmiquel90/stackd.git//deploy/terraform/aws-ec2-workers?ref=<tag>"

  stackd_api_url            = "https://stackd.example.com"
  pool_token_parameter_name = "/stackd/pool-token" # a SecureString you create
  subnet_ids                = ["subnet-0123456789abcdef0"]

  worker_image = "ghcr.io/fmiquel90/stackd/worker@sha256:<digest>"
  runner_images = {
    "opentofu:1.12.2"  = "ghcr.io/fmiquel90/stackd/opentofu@sha256:<digest>"
    "terraform:1.14.9" = "123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/terraform@sha256:<digest>"
  }
}
```

## Inputs

| Name | Default | Description |
|---|---|---|
| `stackd_api_url` | — | https URL of the API, as the hosts reach it |
| `pool_token_parameter_name` | — | SSM SecureString holding the pool token, created outside of the module |
| `subnet_ids` | — | subnets with egress to Stackd, the registries, AWS and whatever the jobs reach |
| `worker_image` | — | agent image, `<repository>@sha256:<digest>` |
| `runner_images` | — | image per tool version, by digest |
| `host_count` | `1` | EC2 hosts |
| `workers_per_host` | `2` | agents per host, one job at a time each |
| `instance_type` | `"t3.medium"` | its architecture picks the AMI, and must match the images |
| `ami_id` | latest Amazon Linux 2023 | pin it to choose when the hosts are replaced |
| `volume_size_gib` | `50` | images, provider cache and workspaces |
| `assign_public_ip` | `false` | for a public subnet without a NAT gateway |
| `security_group_ids` | `[]` | empty: one is created, all egress and no ingress |
| `worker_labels` | `{}` | labels the workers declare, under their pool's |
| `extra_environment` | `{}` | other [worker settings](../../../docs/guide/workers-and-scaling.md#worker-settings) |
| `stop_grace_seconds` | `1380` | time a worker gets to [drain](../../../docs/guide/workers-and-scaling.md#stopping-a-worker) |
| `pool_token_kms_key_arn` | `null` | the parameter's key, when it isn't `aws/ssm` |
| `log_retention_days` | `30` | the agents' log group |
| `name` | `"stackd-workers"` | the group's name, prefix of the rest |
| `tags` | `{}` | added to every resource |

## Outputs

`autoscaling_group_name`, `host_role_arn`, `log_group_name`, `security_group_ids`.

## Behaviour

- **A leaving host drains.** A lifecycle hook holds its termination (a refresh, a smaller
  `host_count`, a destroy) until `stackd-drain-watch` has stopped its workers, whose jobs finish.
- **A change replaces the hosts**, new ones first. Without `ami_id`, so does an apply after a new
  Amazon Linux release.
- **The token is never in the state nor in user data.** The host reads it into memory at each start of
  a worker.
- **Jobs can't use the host's role**: IMDSv2 with one hop. Their credentials come from Stackd's OIDC
  issuer.

## Tests

`tofu fmt -check -recursive`, `tofu init -backend=false`, `tofu validate`, `tofu test` — or the same
with `terraform`. The AWS provider is mocked: no account needed, AWS itself is not exercised.
