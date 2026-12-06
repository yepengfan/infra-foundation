terraform {
  required_version = "~> 1.14.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12.0"
    }
  }
}

variable "project_id" {
  description = "Dedicated deployment project ID."
  type        = string
}

variable "repository" {
  description = "GitHub repository as OWNER/REPOSITORY."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.repository))
    error_message = "Use OWNER/REPOSITORY."
  }
}

variable "repository_id" {
  description = "Immutable numeric ID of the GitHub repository."
  type        = string

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.repository_id))
    error_message = "Use the numeric GitHub repository ID."
  }
}

variable "location" {
  description = "Cloud Storage location for the deployment buckets."
  type        = string
  default     = "AUSTRALIA-SOUTHEAST1"
}

provider "google" {
  project               = var.project_id
  billing_project       = var.project_id
  user_project_override = true
}

data "google_project" "deployment" {
  project_id = var.project_id
}

locals {
  deployment = jsondecode(file("${path.module}/deployment.json"))
  project    = data.google_project.deployment.number
  prefix     = "infra-foundation"
  buckets    = toset(["state", "plans"])
  account    = { for stage, sa in google_service_account.deploy : stage => "serviceAccount:${sa.email}" }
}

resource "google_project_service" "deployment" {
  for_each = toset([
    "billingbudgets.googleapis.com",
    "cloudbilling.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "storage.googleapis.com",
    "sts.googleapis.com",
  ])
  service            = each.key
  disable_on_destroy = false
}

resource "google_service_account" "deploy" {
  for_each     = local.deployment.identities
  account_id   = "infra-gcp-${each.key}"
  display_name = "Platform deployment (${each.key})"
  depends_on   = [google_project_service.deployment]
}

# Using separate pools prevents a provider for the planning environment from
# impersonating the apply account through a matching subject in a shared pool.
resource "google_iam_workload_identity_pool" "github" {
  for_each                  = local.deployment.identities
  workload_identity_pool_id = "infra-gcp-${each.key}"
  display_name              = "GitHub platform ${each.key}"
  depends_on                = [google_project_service.deployment]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  for_each                           = local.deployment.identities
  workload_identity_pool_id          = google_iam_workload_identity_pool.github[each.key].workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  attribute_mapping                  = { "google.subject" = "assertion.environment" }
  attribute_condition = trimspace(templatefile("${path.module}/github-condition.cel", {
    repository    = var.repository
    repository_id = var.repository_id
    workflow      = local.deployment.workflow
    environment   = each.value
  }))

  oidc {
    issuer_uri = local.deployment.issuer
  }
}

data "google_iam_policy" "federation" {
  for_each = local.deployment.identities

  binding {
    role    = "roles/iam.workloadIdentityUser"
    members = ["principal://iam.googleapis.com/${google_iam_workload_identity_pool.github[each.key].name}/subject/${each.value}"]
  }
}

resource "google_service_account_iam_policy" "federation" {
  for_each           = local.deployment.identities
  service_account_id = google_service_account.deploy[each.key].name
  policy_data        = data.google_iam_policy.federation[each.key].policy_data
}

resource "google_project_iam_custom_role" "deployment" {
  for_each    = local.deployment.roles
  role_id     = "infraFoundation_${each.key}"
  title       = "Platform deployment ${each.key}"
  permissions = each.value
  depends_on  = [google_project_service.deployment]
}

resource "google_project_iam_member" "trust_reader" {
  for_each = local.account
  project  = var.project_id
  role     = google_project_iam_custom_role.deployment["trustReader"].name
  member   = each.value
}

resource "google_storage_bucket" "deployment" {
  for_each                    = local.buckets
  name                        = "${local.prefix}-gcp-${local.project}-${each.key}"
  location                    = var.location
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false

  versioning {
    enabled = each.key == "state"
  }

  dynamic "lifecycle_rule" {
    for_each = each.key == "plans" ? [1] : []
    content {
      action {
        type = "Delete"
      }
      condition {
        age = 2
      }
    }
  }

  dynamic "soft_delete_policy" {
    for_each = each.key == "plans" ? [1] : []
    content {
      retention_duration_seconds = 0
    }
  }

  lifecycle {
    prevent_destroy = true
  }

  depends_on = [google_project_service.deployment]
}

data "google_iam_policy" "buckets" {
  for_each = local.deployment.bucket_grants

  dynamic "binding" {
    for_each = { for grant in each.value : "$${grant.role}/$${grant.object}" => grant }
    content {
      role    = google_project_iam_custom_role.deployment[binding.value.role].name
      members = [for stage in binding.value.stages : local.account[stage]]

      dynamic "condition" {
        for_each = binding.value.object == "" ? [] : [binding.value.object]
        content {
          title = replace(replace(condition.value, "/", "_"), ".", "_")
          expression = endswith(condition.value, "/") ? (
            "resource.name.startsWith('projects/_/buckets/${google_storage_bucket.deployment[each.key].name}/objects/${condition.value}')"
            ) : (
            "resource.name == 'projects/_/buckets/${google_storage_bucket.deployment[each.key].name}/objects/${condition.value}'"
          )
        }
      }
    }
  }
}

resource "google_storage_bucket_iam_policy" "deployment" {
  for_each    = local.buckets
  bucket      = google_storage_bucket.deployment[each.key].name
  policy_data = data.google_iam_policy.buckets[each.key].policy_data
}

output "state_bucket" {
  value = google_storage_bucket.deployment["state"].name
}

output "project_number" {
  value = local.project
}
