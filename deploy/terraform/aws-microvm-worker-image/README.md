# aws-microvm-worker-image

OpenTofu/Terraform module that builds the **AWS Lambda MicroVM image** of the on-demand Stackd
workers (SPECS §7.6) from a worker image in ECR. `aws-ondemand-workers` then launches one MicroVM of
it per job (`compute = "lambda_microvm"`). One instance of this module per tool and version. The
guide is [On-demand workers](../../../docs/guide/on-demand-workers.md#lambda-microvms).

> **Not yet run on a real AWS account.** The modules are tested with mocked providers and the worker
> image against a local stand-in for the MicroVM hooks (PLAN #85).

```
worker image (ECR, digest) ◀─FROM─ Dockerfile ─zip─▶ S3 ─▶ Lambda: build, start, /ready, snapshot, /validate
```

## Usage

```hcl
module "worker_opentofu" {
  source = "git::https://github.com/fmiquel90/stackd.git//deploy/terraform/aws-microvm-worker-image?ref=<tag>"

  name  = "stackd-worker-opentofu"
  image = "123456789012.dkr.ecr.eu-west-3.amazonaws.com/stackd/worker-microvm@sha256:<digest>"
}

module "stackd_workers" {
  source = "git::https://github.com/fmiquel90/stackd.git//deploy/terraform/aws-ondemand-workers?ref=<tag>"

  compute        = "lambda_microvm"
  microvm        = module.worker_opentofu.microvm
  stackd_api_url = "https://stackd.example.com"
  pool_token     = var.stackd_pool_token
}
```

Both the `aws` and the `awscc` provider need a region and credentials, for the same account and
region.

The worker image is `deploy/images/worker-fargate.Dockerfile`, target `microvm`, built for
`cpu_architecture` with OpenTofu (the default) or Terraform (`TOOL=terraform`): see
[deploy/images](../../images/README.md#on-demand-worker-images-worker-fargatedockerfile). Push it to
ECR in the same account and region: with gzip layers (buildx's default; zstd is not supported).

## Why `awscc`

The image needs lifecycle hooks (the agent starts on `/run`) and a memory size.
`hashicorp/aws`'s `aws_lambdamicrovms_image` has neither as of 6.75.0; `hashicorp/awscc`, generated
from the CloudFormation schema, has both. It is confined to this module: `aws-ondemand-workers`, and
so a Fargate launcher, needs `hashicorp/aws` only.

## Inputs

| Name | Default | Description |
|---|---|---|
| `image` | — | worker image, `<repository>@sha256:<digest>` (a tag is refused); this account's ECR, or public |
| `name` | `"stackd-worker-opentofu"` | name of the MicroVM image, prefix of the resources around it |
| `memory` | `2048` | baseline MiB: 512, 1024, 2048, 4096 or 8192. 1 vCPU per 2 GiB; bursts to 4 times |
| `cpu_architecture` | `"ARM64"` | or `"X86_64"` |
| `base_image_version` | `"4"` | version of Lambda's managed `al2023-1` base image — [to keep current](#keep-the-base-image-current) |
| `log_retention_days` | `30` | the build's log group |
| `tags` | `{}` | added to every resource |

## Outputs

`microvm` (`{image_arn, image_version}`, the `microvm` input of `aws-ondemand-workers`),
`build_log_group_name`.

## Keep the base image current

AWS retires a base image version about 90 days after a newer one: 60 days deprecated, 30 days
without new builds, then images built on it **no longer run** — launches fail. Rebuild before that:
raise `base_image_version` (`aws lambda-microvms list-managed-microvm-image-versions`) and apply. A
new worker image digest rebuilds too.

## Behaviour

- **The build checks the worker.** `/ready` fails the build if the image has no tool or if the
  MicroVM's default Linux capabilities lack one the `isolated` runner needs; `/validate` repeats it on
  a MicroVM restored from the snapshot. The reason is in the build's log group.
- **Nothing secret in the snapshot.** Every MicroVM starts from the same memory and disk: the agent's
  settings and its launch token come with each launch, and the agent is a new process started then.
- The artifact bucket only holds the generated one-line Dockerfile.

## Tests

`tofu fmt -check -recursive`, `tofu init -backend=false`, `tofu validate`, `tofu test` — or the same
with `terraform`. The AWS providers are mocked: no account needed, AWS itself is not exercised.
