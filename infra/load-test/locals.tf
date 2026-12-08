locals {
  name = var.project_name
  azs  = slice(data.aws_availability_zones.available.names, 0, 2)

  common_tags = {
    Project       = "fast_pass"
    Environment   = "load-test"
    EnvironmentId = var.environment_id
    ManagedBy     = "terraform"
    Disposable    = "true"
    Production    = "false"
    CostProfile   = "paid-load-test"
  }

  database_name    = "fast_pass_k6_${replace(var.environment_id, "-", "_")}"
  redis_prefix     = "k6:${var.environment_id}:"
  image_uri        = var.app_image_digest == null ? null : "${aws_ecr_repository.app.repository_url}@${var.app_image_digest}"
  runner_image_uri = var.runner_image_digest == null ? null : "${aws_ecr_repository.runner.repository_url}@${var.runner_image_digest}"
  runner_build_sha = coalesce(var.runner_build_sha, var.app_build_sha)

  # Keep the original Seoul layout (generator in the secondary subnet) and fall
  # back to the primary subnet when only that AZ offers the generator type.
  load_generator_offered_azs = toset(data.aws_ec2_instance_type_offerings.load_generator.locations)
  load_generator_subnet_id = (
    contains(local.load_generator_offered_azs, local.azs[1]) ? aws_subnet.public_secondary.id :
    contains(local.load_generator_offered_azs, local.azs[0]) ? aws_subnet.public.id : null
  )
}
