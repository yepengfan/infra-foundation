mock_provider "google" {}

variables {
  billing_account_id = "000000-000000-000000"
}

run "monthly_account_budget" {
  command = apply

  override_data {
    target = data.google_billing_account.target
    values = {
      currency_code = "AUD"
    }
  }

  assert {
    condition = (
      google_billing_budget.account_monthly.billing_account == var.billing_account_id &&
      google_billing_budget.account_monthly.budget_filter[0].calendar_period == "MONTH" &&
      google_billing_budget.account_monthly.budget_filter[0].credit_types_treatment == "INCLUDE_ALL_CREDITS" &&
      length(coalesce(google_billing_budget.account_monthly.budget_filter[0].projects, [])) == 0 &&
      length(coalesce(google_billing_budget.account_monthly.budget_filter[0].services, [])) == 0 &&
      length(coalesce(google_billing_budget.account_monthly.budget_filter[0].subaccounts, [])) == 0 &&
      length(coalesce(google_billing_budget.account_monthly.budget_filter[0].resource_ancestors, [])) == 0 &&
      length(coalesce(google_billing_budget.account_monthly.budget_filter[0].labels, {})) == 0
    )
    error_message = "The monthly budget must cover the full account and include all credits."
  }

  assert {
    condition = (
      google_billing_budget.account_monthly.amount[0].specified_amount[0].currency_code == "AUD" &&
      google_billing_budget.account_monthly.amount[0].specified_amount[0].units == "1" &&
      coalesce(google_billing_budget.account_monthly.amount[0].specified_amount[0].nanos, 0) == 0
    )
    error_message = "The monthly budget must be exactly AUD 1.00."
  }

  assert {
    condition = (
      length(google_billing_budget.account_monthly.threshold_rules) == 1 &&
      google_billing_budget.account_monthly.threshold_rules[0].threshold_percent == 1 &&
      google_billing_budget.account_monthly.threshold_rules[0].spend_basis == "CURRENT_SPEND"
    )
    error_message = "The sole alert threshold must be 100% of actual spend."
  }

  assert {
    condition     = length(google_billing_budget.account_monthly.all_updates_rule) == 0
    error_message = "Email alerts must use the default notification rule for billing account IAM recipients."
  }
}

run "reject_non_aud_billing_account" {
  command = plan

  override_data {
    target = data.google_billing_account.target
    values = {
      currency_code = "USD"
    }
  }

  expect_failures = [google_billing_budget.account_monthly]
}
