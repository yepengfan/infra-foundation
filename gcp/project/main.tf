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
  description = "Globally unique ID for the new platform project."
  type        = string
  nullable    = false
}

variable "organization_id" {
  description = "Numeric organization ID for a top-level organization project, or null for a standalone project."
  type        = string

  validation {
    condition     = var.organization_id == null ? true : can(regex("^[1-9][0-9]*$", var.organization_id))
    error_message = "Use a numeric organization ID or null for a standalone project."
  }
}

variable "billing_account_id" {
  description = "Open AUD Cloud Billing account to link to the project."
  type        = string
  nullable    = false
  sensitive   = true

  validation {
    condition     = can(regex("^[A-Z0-9]{6}(-[A-Z0-9]{6}){2}$", var.billing_account_id))
    error_message = "Use a billing account ID in the form XXXXXX-XXXXXX-XXXXXX."
  }
}

data "google_billing_account" "platform" {
  billing_account = var.billing_account_id
  open            = true
  lookup_projects = false

  lifecycle {
    postcondition {
      condition     = self.currency_code == "AUD"
      error_message = "The platform project must use an AUD Cloud Billing account."
    }
  }
}

resource "google_project" "platform" {
  name            = "Platform Infrastructure"
  project_id      = var.project_id
  org_id          = var.organization_id
  billing_account = data.google_billing_account.platform.id
  deletion_policy = "PREVENT"

  lifecycle {
    prevent_destroy = true
  }
}
