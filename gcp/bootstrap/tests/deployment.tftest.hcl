mock_provider "google" {
  mock_data "google_project" {
    defaults = {
      number = "123456789012"
    }
  }
}

variables {
  project_id              = "fixture-project"
  repository              = "fixture/platform"
  repository_id           = "1234"
  billing_account_id      = "000000-000000-000000"
  billing_organization_id = "123456789000"
}

run "plan_the_administrator_bootstrap" {
  command = plan

  assert {
    condition = (
      google_iam_workload_identity_pool.github["plan"].workload_identity_pool_id !=
      google_iam_workload_identity_pool.github["apply"].workload_identity_pool_id
      && strcontains(google_iam_workload_identity_pool_provider.github["plan"].attribute_condition,
      "assertion.environment == \"gcp-production-plan\"")
      && strcontains(google_iam_workload_identity_pool_provider.github["apply"].attribute_condition,
      "assertion.environment == \"gcp-production\"")
    )
    error_message = "Planning and applying must use separate pools restricted to their respective environments."
  }

  assert {
    condition = alltrue([for provider in google_iam_workload_identity_pool_provider.github :
      strcontains(provider.attribute_condition, "assertion.event_name in [\"push\", \"workflow_dispatch\"]")
      && strcontains(provider.attribute_condition, "assertion.repository_id == \"1234\"")
      && strcontains(provider.attribute_condition, "assertion.workflow_ref == \"fixture/platform/.github/workflows/deploy-gcp.yml@refs/heads/main\"")
      && strcontains(provider.attribute_condition, "assertion.workflow_sha == assertion.sha")
    ])
    error_message = "Both providers must pin the repository, workflow and revision while allowing only main pushes and dispatches."
  }

  assert {
    condition = (
      alltrue([for bucket in google_storage_bucket.deployment :
        bucket.public_access_prevention == "enforced" && bucket.uniform_bucket_level_access
      ])
      && google_storage_bucket.deployment["state"].versioning[0].enabled
      && one(one(google_storage_bucket.deployment["plans"].lifecycle_rule).condition).age == 2
    )
    error_message = "The state and saved-plan buckets must use the reviewed privacy and retention controls."
  }

  assert {
    condition = (
      !contains(google_organization_iam_custom_role.budget["plan"].permissions, "billing.budgets.update")
      && contains(google_organization_iam_custom_role.budget["apply"].permissions, "billing.budgets.update")
      && !contains(google_organization_iam_custom_role.budget["apply"].permissions, "billing.budgets.delete")
    )
    error_message = "The planning role must be read-only and the apply role must have no budget-deletion access."
  }
}
