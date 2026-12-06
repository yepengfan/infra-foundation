variable "billing_account_id" {
  description = "Target Cloud Billing account ID."
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^[A-Z0-9]{6}(-[A-Z0-9]{6}){2}$", var.billing_account_id))
    error_message = "Use a billing account ID in the form XXXXXX-XXXXXX-XXXXXX."
  }
}

variable "billing_organization_id" {
  description = "Organization owning the billing account. Leave null for a standalone account."
  type        = string
  default     = null
}

locals {
  billing_permissions = {
    plan  = ["billing.accounts.get", "billing.budgets.get"]
    apply = ["billing.accounts.get", "billing.budgets.get", "billing.budgets.create", "billing.budgets.update"]
  }
  standalone_billing_roles = {
    plan  = "roles/billing.viewer"
    apply = "roles/billing.costsManager"
  }
}

resource "google_organization_iam_custom_role" "budget" {
  for_each    = var.billing_organization_id == null ? {} : local.billing_permissions
  org_id      = var.billing_organization_id
  role_id     = "infraFoundation_budget_${each.key}"
  title       = "Platform billing budget ${each.key}"
  permissions = each.value
}

resource "google_billing_account_iam_member" "deploy" {
  for_each           = local.account
  billing_account_id = var.billing_account_id
  role = var.billing_organization_id == null ? local.standalone_billing_roles[each.key] : (
    google_organization_iam_custom_role.budget[each.key].name
  )
  member = each.value
}
