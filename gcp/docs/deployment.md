# Deploy the GCP platform

The account-wide AUD 1.00 monthly budget landed in PR #14 before this deployment workflow. The workflow deploys the `gcp/` Terraform root and uses separate administrator-managed resources in `gcp/bootstrap/`. The existing Maps budget stays under its current management.

## One-time administrator setup

1. Use a dedicated Google Cloud project linked to the target Cloud Billing account. Restrict project and inherited IAM to trusted administrators. The bootstrap operator needs project permissions to enable services and manage Storage, service accounts, custom roles and Workload Identity Federation, plus permission to manage IAM on the target billing account. For an organization-owned billing account, the operator also needs permission to create organization custom roles.
   - Before applying bootstrap, verify that the operator inherits `storage.buckets.get`, `storage.buckets.getIamPolicy`, and `storage.buckets.setIamPolicy` on both deployment buckets independently of their bucket IAM policies. A project Owner may have bucket access through the default `projectOwner` bucket bindings. Terraform replaces those bindings with the reviewed deployment bindings. Use an existing administrator with the required inherited access or have the project IAM administrator approve a scoped grant before bootstrap. Keep operator grants out of the authoritative bucket policies so the workflow's exact-policy check remains valid.
   - Backend initialization requires `storage.objects.list` on the state bucket, `storage.objects.get` and `storage.objects.create` for `platform/default.tfstate`, and `storage.objects.get`, `storage.objects.create`, and `storage.objects.delete` for `platform/default.tflock`. Limit the backend initialization grant to the state bucket and these object paths.
2. Sign in with administrator Application Default Credentials in a private terminal. Set the following Terraform inputs in a private environment or ignored variable file.
   - `project_id` is the deployment project. Export it as `TF_VAR_project_id` for the commands below.
   - `repository` and `repository_id` are the full GitHub repository name and immutable ID. Read the ID with `gh api "repos/$GITHUB_REPOSITORY" --jq .id` after setting `GITHUB_REPOSITORY` to the repository name.
   - `billing_account_id` is the AUD billing account ID. Export it as `TF_VAR_billing_account_id` for a manual budget import.
   - `billing_organization_id` is the organization that owns the billing account. Use the organization ID where available so Terraform can grant budget-only permissions. Standalone accounts use the narrowest applicable predefined billing roles, Billing Account Viewer for planning and Billing Account Costs Manager for apply. Those roles also allow access to other cost information.
   - `location` defaults to Sydney for both buckets.
3. Enable the initial APIs, select the ADC quota project, and review the administrator bootstrap plan before applying it. Use Terraform 1.14.3. Terraform enables the Billing and Budget APIs, creates the two WIF pools and service accounts, and provisions the state and saved-plan buckets and their IAM policies. Keep the bootstrap state and its backups in administrator-only storage.

   ```sh
   gcloud auth application-default login
   gcloud services enable serviceusage.googleapis.com cloudresourcemanager.googleapis.com --project "$TF_VAR_project_id"
   gcloud auth application-default set-quota-project "$TF_VAR_project_id"
   terraform -chdir=gcp/bootstrap init -lockfile=readonly
   terraform -chdir=gcp/bootstrap plan -out=bootstrap.tfplan
   terraform -chdir=gcp/bootstrap apply bootstrap.tfplan
   ```

4. Initialize the platform's default workspace once using administrator credentials. The GCS backend creates initial state when absent, so the workflow planner can read existing state and write only its lock. Before the first workflow run, import the account-wide budget if it was already created manually. Keep IDs and any state output private.

   ```sh
   terraform -chdir=gcp init -lockfile=readonly \
     -backend-config="bucket=$(terraform -chdir=gcp/bootstrap output -raw state_bucket)"
   terraform -chdir=gcp state pull >/dev/null
   ```

   For an existing account-wide budget, use the Budget API resource name in `terraform -chdir=gcp import google_billing_budget.account_monthly "$BUDGET_RESOURCE_NAME"`. With user ADC, set `GOOGLE_USER_PROJECT_OVERRIDE=true` and `GOOGLE_BILLING_PROJECT` to the deployment project for the import. The budget resource name has the form `billingAccounts/<account>/budgets/<budget>`.

5. In **Settings → Environments**, create `gcp-production-plan` and `gcp-production`. Set each to **Selected branches and tags** with one **Branch** rule for `main`. Set the repository owner as the sole required reviewer of `gcp-production` and disable administrator bypass. Leave self-review permitted if the owner dispatches and approves their own run. In each environment add the same secrets `GCP_PROJECT_ID`, `GCP_PROJECT_NUMBER` (from the bootstrap output), and `GCP_BILLING_ACCOUNT_ID`.

See [Cloud Billing API permissions](https://docs.cloud.google.com/billing/docs/access-control) and [Google Cloud's deployment federation guide](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines) for administrator access details.

## Recover bucket IAM after a failed bootstrap

The provider writes the whole bucket policy before reading it back. A permission error during readback can therefore leave a live policy and a tainted Terraform entry. A new apply while the entry is tainted can replace the policy.

1. Keep the existing bootstrap state and back it up privately. Use the intended administrator identity to test effective access and read both live bucket policies at policy version 3. If access is denied, use an identity with existing inherited access or obtain a separately approved, scoped inherited grant. Reading and reconciling matching policies requires bucket metadata and policy read access. Policy write access is needed only if the live policy must change.
2. Compare both policies with the reviewed bucket grants in [deployment.json](../bootstrap/deployment.json), including members and object conditions. If a policy differs, review the exact correction before changing the live policy or its Terraform state. If the policies match and the two policy entries are tainted, clear only the taint markers in the existing local bootstrap state. Set `BOOTSTRAP_STATE` to its private absolute path.

   ```sh
   terraform -chdir=gcp/bootstrap untaint -state="$BOOTSTRAP_STATE" \
     'google_storage_bucket_iam_policy.deployment["state"]'
   terraform -chdir=gcp/bootstrap untaint -state="$BOOTSTRAP_STATE" \
     'google_storage_bucket_iam_policy.deployment["plans"]'
   ```

3. Run a fresh bootstrap plan against that state and verify that neither bucket nor either bucket policy would change. Once the backend operator has the required object access, initialize the default workspace as described above.

## Enable automatic planning on an existing bootstrap

The reviewed provider condition accepts `push` to `main` and `workflow_dispatch` on `main` from **Deploy GCP**. For an existing bootstrap, let any apply under the prior workflow finish. Have the bootstrap administrator use the existing private state to review the two WIF provider conditions and the exact-object IAM grants for `platform/deployment.lock` and `platform/execution-fence`. Verify the repository ID, workflow, revision, runner and environment restrictions before applying the reviewed bootstrap plan. GitHub continues to require the owner's approval in `gcp-production` before apply.

## Run and review

1. Open **Actions → Deploy GCP** after a GCP change reaches `main`, or select **Run workflow** on `main` for recovery. Both entry points validate the exact revision before signing in to GCP.
2. `check-deployment-source` verifies the validated commit, latest GCP deployment run and environment protections. `check-deployment-trust` checks the live WIF providers, impersonation policies, and private bucket settings and access against the reviewed bootstrap. Repair drift through the administrator root before trying again.
3. Review the **GCP platform plan** in the workflow summary. The expected first plan creates one account-wide monthly budget at AUD 1.00 with a single alert at 100% of actual spend after credits. The workflow allows an in-place budget update and skips approval for a no-op. Terraform output, account details, remote state and plan bytes stay private.
4. Approve `gcp-production` if the proposed change is expected. Apply rechecks source and trust and reads the exact saved plan generation for this repository, commit, run and attempt. Plans expire after 24 hours, and Cloud Storage removes them through its two-day lifecycle rule. Apply verifies the state object generation, then Terraform locks the state and rejects a saved plan if its lineage or serial has changed.

Each apply advances the execution fence before invoking Terraform. An approved plan from before that apply needs to be regenerated even if the Terraform state generation stays the same. Retain the live fence object as part of deployment state.

An obsolete GCP approval can stay visible without holding the platform lock. A newer plan saves a separate object for its repository, revision, run and attempt. An approval of the older plan fails the source checks before mutation. The GCP plan and approved apply take the same generation-conditional storage lock while executing. A new plan waits for an executing apply to finish, then checks freshness and plans against the resulting state. AWS-only and documentation-only commits leave an otherwise current GCP plan eligible.

If a failed run leaves `platform/deployment.lock`, a GCP administrator must verify that the owning GitHub run and Terraform operation have ended before deleting that exact live object generation. Start a fresh run after an expired or stale plan or a failed apply. The new plan requires its own approval if there are changes.

The plan identity can read the state and target budget, manage the state lock, and create saved plans. The apply identity can read saved plans and write the platform state and budget. Organization-owned billing accounts grant no budget deletion permission. The workflow verifies the bucket policies, both WIF pools, and both service accounts' direct impersonation policies. Project and organization administrators retain their inherited access.
