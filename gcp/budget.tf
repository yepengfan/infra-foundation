terraform {
  required_version = ">= 1.7.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12.0"
    }
  }
}

variable "billing_account_id" {
  description = "ID of the Google Cloud billing account, without the billingAccounts/ prefix."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[A-Z0-9]{6}(-[A-Z0-9]{6}){2}$", var.billing_account_id))
    error_message = "Use a billing account ID in the form XXXXXX-XXXXXX-XXXXXX."
  }
}

locals {
  budget_currency = "AUD"
}

data "google_billing_account" "target" {
  billing_account = var.billing_account_id
  lookup_projects = false
}

resource "google_billing_budget" "account_monthly" {
  billing_account = var.billing_account_id
  display_name    = "Account-wide monthly spend"

  budget_filter {
    calendar_period        = "MONTH"
    credit_types_treatment = "INCLUDE_ALL_CREDITS"
  }

  amount {
    specified_amount {
      currency_code = local.budget_currency
      units         = "1"
    }
  }

  threshold_rules {
    threshold_percent = 1.0
    spend_basis       = "CURRENT_SPEND"
  }

  # The default notification rule emails billing-account IAM recipients.
  # A custom rule would require a Monitoring channel or Pub/Sub topic.

  lifecycle {
    precondition {
      condition     = data.google_billing_account.target.currency_code == local.budget_currency
      error_message = "The billing account must use AUD for the AUD 1.00 monthly budget."
    }
  }
}
