# Platform project

This administrator-only Terraform root creates the dedicated `InfraFoundation` project and links it to an existing open AUD Cloud Billing account. Its display name matches the AWS foundation stack. Google Cloud may provision its default network and services. The Terraform configuration leaves the default network alone because the Google provider would enable the Compute Engine API to remove it.

Use Terraform 1.14.3 and authorized Google credentials. Supply `project_id`, `organization_id` (explicitly null for a standalone project), and `billing_account_id` in a private variable file. Keep the local Terraform state, backups, and saved plan in administrator-only storage outside the checkout. Use the same state for every subsequent plan and apply. Before the first plan, confirm no existing project should be imported into this root.

```sh
terraform -chdir=gcp/project init -lockfile=readonly
terraform -chdir=gcp/project plan -input=false \
  -state="$PRIVATE_DIR/project.tfstate" \
  -var-file="$PRIVATE_DIR/project.tfvars.json" \
  -out="$PRIVATE_DIR/project.tfplan"
```

Keep plan output private. Review the proposed project and billing link and obtain owner approval before applying the saved plan. Google Cloud confirms global project ID availability when it creates the project.
