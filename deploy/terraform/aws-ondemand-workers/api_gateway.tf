# The wake-up endpoint Stackd calls (SPECS §7.6): POST /launches/{launch_id} starts the launch
# workflow, GET /probe answers without starting anything. Both require the API key; nothing secret
# travels in a wake-up.

resource "aws_api_gateway_rest_api" "wakeup" {
  name        = "${var.name}-wakeup"
  description = "Stackd on-demand worker wake-up"

  endpoint_configuration {
    types = ["REGIONAL"]
  }

  tags = var.tags
}

resource "aws_api_gateway_resource" "launches" {
  rest_api_id = aws_api_gateway_rest_api.wakeup.id
  parent_id   = aws_api_gateway_rest_api.wakeup.root_resource_id
  path_part   = "launches"
}

resource "aws_api_gateway_resource" "launch" {
  rest_api_id = aws_api_gateway_rest_api.wakeup.id
  parent_id   = aws_api_gateway_resource.launches.id
  path_part   = "{launch_id}"
}

resource "aws_api_gateway_resource" "probe" {
  rest_api_id = aws_api_gateway_rest_api.wakeup.id
  parent_id   = aws_api_gateway_rest_api.wakeup.root_resource_id
  path_part   = "probe"
}

resource "aws_api_gateway_request_validator" "params" {
  rest_api_id                 = aws_api_gateway_rest_api.wakeup.id
  name                        = "params"
  validate_request_parameters = true
  validate_request_body       = false
}

# --- POST /launches/{launch_id} -> states:StartExecution (no Lambda) ---

resource "aws_iam_role" "api_gateway" {
  name = "${var.name}-wakeup"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "apigateway.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = { "aws:SourceAccount" = local.account_id }
      }
    }]
  })

  tags = var.tags
}

resource "aws_iam_role_policy" "api_gateway" {
  name = "start-launch"
  role = aws_iam_role.api_gateway.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "states:StartExecution"
      Resource = local.state_machine_arn
    }]
  })
}

resource "aws_api_gateway_method" "start_launch" {
  rest_api_id          = aws_api_gateway_rest_api.wakeup.id
  resource_id          = aws_api_gateway_resource.launch.id
  http_method          = "POST"
  authorization        = "NONE"
  api_key_required     = true
  request_validator_id = aws_api_gateway_request_validator.params.id

  request_parameters = {
    "method.request.path.launch_id" = true
  }
}

resource "aws_api_gateway_integration" "start_launch" {
  rest_api_id             = aws_api_gateway_rest_api.wakeup.id
  resource_id             = aws_api_gateway_resource.launch.id
  http_method             = aws_api_gateway_method.start_launch.http_method
  type                    = "AWS"
  integration_http_method = "POST"
  uri                     = "arn:${local.partition}:apigateway:${local.region}:states:action/StartExecution"
  credentials             = aws_iam_role.api_gateway.arn
  # Never pass the caller's body through to StartExecution: only the template below is sent.
  passthrough_behavior = "NEVER"

  request_templates = {
    "application/json" = templatefile("${path.module}/templates/start_execution_request.vtl.tftpl", {
      state_machine_arn = local.state_machine_arn
    })
  }
}

resource "aws_api_gateway_method_response" "start_launch" {
  for_each = toset(["200", "400", "429", "500"])

  rest_api_id = aws_api_gateway_rest_api.wakeup.id
  resource_id = aws_api_gateway_resource.launch.id
  http_method = aws_api_gateway_method.start_launch.http_method
  status_code = each.key
}

resource "aws_api_gateway_integration_response" "start_launch_ok" {
  rest_api_id = aws_api_gateway_rest_api.wakeup.id
  resource_id = aws_api_gateway_resource.launch.id
  http_method = aws_api_gateway_method.start_launch.http_method
  status_code = aws_api_gateway_method_response.start_launch["200"].status_code

  response_templates = {
    "application/json" = jsonencode({ status = "started" })
  }

  depends_on = [aws_api_gateway_integration.start_launch]
}

resource "aws_api_gateway_integration_response" "start_launch_rejected" {
  rest_api_id       = aws_api_gateway_rest_api.wakeup.id
  resource_id       = aws_api_gateway_resource.launch.id
  http_method       = aws_api_gateway_method.start_launch.http_method
  status_code       = aws_api_gateway_method_response.start_launch["400"].status_code
  selection_pattern = "4\\d{2}"

  response_templates = {
    "application/json" = file("${path.module}/templates/start_execution_4xx.vtl")
  }

  depends_on = [aws_api_gateway_integration.start_launch]
}

resource "aws_api_gateway_integration_response" "start_launch_error" {
  rest_api_id       = aws_api_gateway_rest_api.wakeup.id
  resource_id       = aws_api_gateway_resource.launch.id
  http_method       = aws_api_gateway_method.start_launch.http_method
  status_code       = aws_api_gateway_method_response.start_launch["500"].status_code
  selection_pattern = "5\\d{2}"

  response_templates = {
    "application/json" = jsonencode({ message = "launcher unavailable" })
  }

  depends_on = [aws_api_gateway_integration.start_launch]
}

# --- GET /probe -> MOCK 200: the key is valid, nothing is started ---

resource "aws_api_gateway_method" "probe" {
  rest_api_id      = aws_api_gateway_rest_api.wakeup.id
  resource_id      = aws_api_gateway_resource.probe.id
  http_method      = "GET"
  authorization    = "NONE"
  api_key_required = true
}

resource "aws_api_gateway_integration" "probe" {
  rest_api_id          = aws_api_gateway_rest_api.wakeup.id
  resource_id          = aws_api_gateway_resource.probe.id
  http_method          = aws_api_gateway_method.probe.http_method
  type                 = "MOCK"
  passthrough_behavior = "NEVER"

  request_templates = {
    "application/json" = jsonencode({ statusCode = 200 })
  }
}

resource "aws_api_gateway_method_response" "probe" {
  rest_api_id = aws_api_gateway_rest_api.wakeup.id
  resource_id = aws_api_gateway_resource.probe.id
  http_method = aws_api_gateway_method.probe.http_method
  status_code = "200"
}

resource "aws_api_gateway_integration_response" "probe" {
  rest_api_id = aws_api_gateway_rest_api.wakeup.id
  resource_id = aws_api_gateway_resource.probe.id
  http_method = aws_api_gateway_method.probe.http_method
  status_code = aws_api_gateway_method_response.probe.status_code

  response_templates = {
    "application/json" = jsonencode({ ok = true })
  }

  depends_on = [aws_api_gateway_integration.probe]
}

# --- deployment, stage, key ---

resource "aws_api_gateway_deployment" "wakeup" {
  rest_api_id = aws_api_gateway_rest_api.wakeup.id

  triggers = {
    redeployment = sha1(jsonencode([
      aws_api_gateway_resource.launch,
      aws_api_gateway_resource.probe,
      aws_api_gateway_method.start_launch,
      aws_api_gateway_method.probe,
      aws_api_gateway_integration.start_launch,
      aws_api_gateway_integration.probe,
      aws_api_gateway_integration_response.start_launch_ok,
      aws_api_gateway_integration_response.start_launch_rejected,
      aws_api_gateway_integration_response.start_launch_error,
      aws_api_gateway_integration_response.probe,
    ]))
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_api_gateway_stage" "wakeup" {
  rest_api_id   = aws_api_gateway_rest_api.wakeup.id
  deployment_id = aws_api_gateway_deployment.wakeup.id
  stage_name    = "v1"

  tags = var.tags
}

resource "aws_api_gateway_method_settings" "wakeup" {
  rest_api_id = aws_api_gateway_rest_api.wakeup.id
  stage_name  = aws_api_gateway_stage.wakeup.stage_name
  method_path = "*/*"

  settings {
    throttling_burst_limit = var.api_throttle_burst_limit
    throttling_rate_limit  = var.api_throttle_rate_limit
  }
}

resource "aws_api_gateway_api_key" "stackd" {
  name        = "${var.name}-stackd"
  description = "Wake-up key held by Stackd (the pool's wakeup_api_key)"

  tags = var.tags
}

resource "aws_api_gateway_usage_plan" "stackd" {
  name = "${var.name}-stackd"

  api_stages {
    api_id = aws_api_gateway_rest_api.wakeup.id
    stage  = aws_api_gateway_stage.wakeup.stage_name
  }

  throttle_settings {
    burst_limit = var.api_throttle_burst_limit
    rate_limit  = var.api_throttle_rate_limit
  }

  tags = var.tags
}

resource "aws_api_gateway_usage_plan_key" "stackd" {
  key_id        = aws_api_gateway_api_key.stackd.id
  key_type      = "API_KEY"
  usage_plan_id = aws_api_gateway_usage_plan.stackd.id
}
