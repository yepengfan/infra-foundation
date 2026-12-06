"""Plan and apply the reviewed platform Terraform root on GitHub-hosted runners."""

import hashlib
import json
import os
from pathlib import Path
import re
from string import Template
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]
BOOTSTRAP = ROOT / "bootstrap"
SPEC = json.loads((BOOTSTRAP / "deployment.json").read_text())
STATE_API = "https://storage.googleapis.com/storage/v1"
IAM_API = "https://iam.googleapis.com/v1"
MAX_PLAN_AGE = 24 * 60 * 60


class DeploymentError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise DeploymentError(message)


def command(args, message, success=(0,)):
    result = subprocess.run(args, capture_output=True, check=False)
    require(result.returncode in success, message)
    return result


def tf(*args, message, success=(0,)):
    return command(["terraform", f"-chdir={ROOT}", *args], message, success)


def github_api(path, message, **params):
    endpoint = f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"
    if params:
        endpoint += "?" + urlencode(params)
    return json.loads(command(["gh", "api", endpoint], message).stdout)


def github_gate():
    require(os.environ["GITHUB_EVENT_NAME"] == "workflow_dispatch"
            and os.environ["GITHUB_REF"] == "refs/heads/main",
            "Dispatch the GCP deployment from main.")
    sha = os.environ["SOURCE_SHA"]
    head = command(["git", "-C", str(ROOT.parent), "rev-parse", "HEAD"],
                   "Could not verify the checked-out GCP deployment revision.")
    main_ref = github_api("git/ref/heads/main", "Could not verify the current main revision.")
    require(head.stdout.decode().strip() == sha == main_ref["object"]["sha"],
            "The validated GCP deployment commit must match the current main revision.")

    validation = github_api("actions/workflows/validate-gcp.yml/runs", "Could not read GCP validation.",
                            branch="main", event="push", head_sha=sha, per_page=1)["workflow_runs"]
    require(validation and validation[0]["head_sha"] == sha and validation[0]["conclusion"] == "success",
            "Wait for validate GCP platform to pass on the current main revision, then dispatch again.")

    for stage, environment in SPEC["identities"].items():
        failure = "Configure the GCP deployment environment protections in gcp/docs/deployment.md."
        endpoint = f"environments/{environment}"
        settings = github_api(endpoint, failure)
        policies = github_api(f"{endpoint}/deployment-branch-policies", failure, per_page=100)
        require(
            settings["deployment_branch_policy"]["custom_branch_policies"] is True
            and policies["total_count"] == 1
            and [(policy["name"], policy["type"]) for policy in policies["branch_policies"]] == [("main", "branch")],
            failure,
        )
        if stage == "apply":
            reviewers = [
                (reviewer["type"], reviewer["reviewer"]["login"])
                for rule in settings["protection_rules"] if rule["type"] == "required_reviewers"
                for reviewer in rule["reviewers"]
            ]
            require(settings["can_admins_bypass"] is False
                    and reviewers == [("User", os.environ["GITHUB_REPOSITORY_OWNER"])],
                    failure)

    workflow = Path(SPEC["workflow"]).name
    runs = github_api(f"actions/workflows/{workflow}/runs", "Could not verify the latest GCP deployment run.",
                      branch="main", event="workflow_dispatch", per_page=1)["workflow_runs"]
    require(runs and (
        str(runs[0]["id"]), str(runs[0]["run_attempt"]), runs[0]["head_sha"]
    ) == (os.environ["GITHUB_RUN_ID"], os.environ["GITHUB_RUN_ATTEMPT"], sha),
        "A newer GCP deployment run or attempt superseded this one. Start a new run from main.")


def google_request(token, url, message, body=None, as_json=True):
    request = Request(url, data=body, headers={
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/octet-stream",
    })
    try:
        with urlopen(request, timeout=45) as response:
            data = response.read()
    except OSError:
        raise DeploymentError(message) from None
    return json.loads(data) if as_json else data


def normalized_bindings(bindings):
    return sorted(
        (binding["role"], tuple(sorted(binding["members"])),
         (binding.get("condition") or {}).get("title", ""),
         (binding.get("condition") or {}).get("expression", ""))
        for binding in bindings
    )


class Deployment:
    def __init__(self):
        self.project = os.environ["GCP_PROJECT_ID"]
        self.number = os.environ["GCP_PROJECT_NUMBER"]
        self.repository = os.environ["GITHUB_REPOSITORY"]
        self.repo_id = os.environ["GITHUB_REPOSITORY_ID"]
        self.sha = os.environ["SOURCE_SHA"]
        self.run = os.environ["GITHUB_RUN_ID"]
        self.attempt = os.environ["GITHUB_RUN_ATTEMPT"]
        self.billing_account = os.environ["TF_VAR_billing_account_id"]

        require(
            re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", self.project)
            and re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", self.repository)
            and all(re.fullmatch(r"[1-9][0-9]*", value)
                    for value in (self.number, self.repo_id, self.run, self.attempt))
            and re.fullmatch(r"[a-f0-9]{40}", self.sha)
            and re.fullmatch(r"[A-Z0-9]{6}(-[A-Z0-9]{6}){2}", self.billing_account),
            "Deployment settings are missing or invalid.",
        )

        self.buckets = {kind: f"infra-foundation-gcp-{self.number}-{kind}"
                        for kind in SPEC["bucket_grants"]}
        self.accounts = {stage: f"infra-gcp-{stage}@{self.project}.iam.gserviceaccount.com"
                         for stage in SPEC["identities"]}
        self.object_name = f"{SPEC['plan_prefix']}/{self.repo_id}/{self.sha}/{self.run}/{self.attempt}.tfplan"
        self.token = command(
            ["gcloud", "auth", "print-access-token"],
            "Could not establish a keyless Google Cloud session. Check the deployment bootstrap.",
        ).stdout.decode().strip()
        require(self.token, "Could not establish a keyless Google Cloud session.")

    def check_trust(self):
        for stage, environment in SPEC["identities"].items():
            pool = f"projects/{self.number}/locations/global/workloadIdentityPools/infra-gcp-{stage}"
            identity = google_request(self.token, f"{IAM_API}/{pool}",
                                      "Could not read a deployment identity pool.")
            providers = google_request(self.token, f"{IAM_API}/{pool}/providers",
                                       "Could not list the deployment identity providers.")
            provider_list = providers.get("workloadIdentityPoolProviders", [])
            require(identity.get("state") == "ACTIVE" and not identity.get("disabled")
                    and not providers.get("nextPageToken") and len(provider_list) == 1,
                    "Deployment identity pool drifted from the reviewed configuration.")
            provider = provider_list[0]
            condition = Template((BOOTSTRAP / "github-condition.cel").read_text()).substitute(
                repository=self.repository, repository_id=self.repo_id,
                workflow=SPEC["workflow"], environment=environment,
            ).strip()
            issuer = provider.get("oidc", {})
            require(
                provider.get("name") == f"{pool}/providers/github"
                and provider.get("state") == "ACTIVE" and not provider.get("disabled")
                and provider.get("attributeCondition") == condition
                and provider.get("attributeMapping") == {"google.subject": "assertion.environment"}
                and issuer.get("issuerUri") == SPEC["issuer"]
                and not issuer.get("allowedAudiences") and not issuer.get("jwksJson"),
                "Deployment federation drifted from the reviewed configuration.",
            )
            account = quote(self.accounts[stage], safe="")
            policy = google_request(
                self.token,
                f"{IAM_API}/projects/{self.project}/serviceAccounts/{account}:getIamPolicy"
                "?options.requestedPolicyVersion=3",
                "Could not read a deployment service account policy.",
            )
            expected = [{"role": "roles/iam.workloadIdentityUser",
                         "members": [f"principal://iam.googleapis.com/{pool}/subject/{environment}"]}]
            require(normalized_bindings(policy.get("bindings", [])) == normalized_bindings(expected),
                    "Deployment service account trust drifted from the reviewed configuration.")

        for kind, name in self.buckets.items():
            bucket_url = f"{STATE_API}/b/{name}"
            bucket = google_request(self.token, bucket_url, "Could not read a deployment bucket.")
            config = bucket.get("iamConfiguration", {})
            require(
                str(bucket.get("projectNumber")) == self.number
                and config.get("publicAccessPrevention") == "enforced"
                and config.get("uniformBucketLevelAccess", {}).get("enabled") is True
                and bucket.get("versioning", {}).get("enabled", False) == (kind == "state"),
                "Deployment bucket settings drifted from the reviewed configuration.",
            )
            if kind == "plans":
                require(bucket.get("lifecycle", {}).get("rule") ==
                        [{"action": {"type": "Delete"}, "condition": {"age": 2}}]
                        and not int(bucket.get("softDeletePolicy", {}).get("retentionDurationSeconds", 0)),
                        "Saved plan retention drifted from the reviewed configuration.")

            policy = google_request(self.token, f"{bucket_url}/iam?optionsRequestedPolicyVersion=3",
                                    "Could not read a deployment bucket policy.")
            expected = [
                {"role": f"projects/{self.project}/roles/infraFoundation_{grant['role']}",
                 "members": [f"serviceAccount:{self.accounts[stage]}" for stage in grant["stages"]],
                 **self.object_condition(name, grant["object"])}
                for grant in SPEC["bucket_grants"][kind]
            ]
            require(normalized_bindings(policy.get("bindings", [])) == normalized_bindings(expected),
                    "Deployment bucket access drifted from the reviewed configuration.")

    @staticmethod
    def object_condition(bucket, object_name):
        if not object_name:
            return {}
        resource = f"projects/_/buckets/{bucket}/objects/{object_name}"
        expression = (f"resource.name.startsWith('{resource}')" if object_name.endswith("/")
                      else f"resource.name == '{resource}'")
        return {"condition": {"title": object_name.replace("/", "_").replace(".", "_"),
                              "expression": expression}}

    def init(self):
        tf("init", "-input=false", "-no-color", "-lockfile=readonly",
           f"-backend-config=bucket={self.buckets['state']}",
           f"-backend-config=prefix={SPEC['state_prefix']}",
           message="Could not initialize Terraform. Check the private state and bootstrap access.")

    def state_generation(self):
        key = quote(f"{SPEC['state_prefix']}/default.tfstate", safe="")
        state = google_request(self.token, f"{STATE_API}/b/{self.buckets['state']}/o/{key}?fields=generation",
                               "Could not read the initial state. Check the administrator bootstrap.")
        generation = str(state.get("generation", ""))
        require(re.fullmatch(r"[1-9][0-9]*", generation), "Could not identify the platform state generation.")
        return generation

    def digest(self, plan_bytes, state_generation):
        # Include the shared settings so a change between plan and approval invalidates the plan.
        context = json.dumps([self.project, self.number, self.billing_account, self.object_name, state_generation])
        return hashlib.sha256(context.encode() + b"\0" + plan_bytes).hexdigest()

    def plan(self, path):
        state_generation = self.state_generation()
        self.init()
        result = tf("plan", "-input=false", "-no-color", "-lock-timeout=2m",
                    "-detailed-exitcode", f"-out={path}", success=(0, 2),
                    message="Terraform plan failed. Check state access, Budget API and billing permissions.")
        rendered = tf("show", "-json", str(path), message="Could not inspect the saved Terraform plan.")
        action = reviewed_budget_action(json.loads(rendered.stdout), self.billing_account)
        require(self.state_generation() == state_generation,
                "The platform state changed during planning. Start a new run.")
        require((result.returncode == 0) == (action == "no-op"),
                "Terraform exit status does not match the reviewed budget change.")
        if action == "no-op":
            output(has_changes="false")
        else:
            github_gate()
            data = path.read_bytes()
            query = urlencode({"uploadType": "media", "name": self.object_name, "ifGenerationMatch": "0"})
            storage_url = f"https://storage.googleapis.com/upload/storage/v1/b/{self.buckets['plans']}/o"
            saved = google_request(
                self.token, f"{storage_url}?{query}",
                "Could not save a new private plan. Start a new deployment run.", body=data,
            )
            generation = str(saved.get("generation", ""))
            require(saved.get("name") == self.object_name and re.fullmatch(r"[1-9][0-9]*", generation),
                    "Could not bind the plan to the stored Cloud Storage generation.")
            output(has_changes="true", generation=generation, state_generation=state_generation,
                   digest=self.digest(data, state_generation),
                   planned_at=str(int(time.time())))

        summary = ("No Terraform changes. No approval or apply is required." if action == "no-op"
                   else f"Terraform will {action} the monthly billing budget. Apply requires approval.")
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as stream:
            stream.write(f"### GCP platform plan\n\n{summary}\n\n"
                         "Account-wide monthly spend, AUD 1.00, 100% actual spend after credits.\n")

    def apply(self, path):
        generation = os.environ["PLAN_GENERATION"]
        state_generation = os.environ["PLAN_STATE_GENERATION"]
        digest = os.environ["PLAN_DIGEST"]
        planned_at = os.environ["PLAN_TIMESTAMP"]
        require(all(re.fullmatch(r"[1-9][0-9]*", value) for value in (generation, state_generation, planned_at))
                and re.fullmatch(r"[a-f0-9]{64}", digest),
                "The approved plan metadata is missing or invalid.")
        require_fresh(planned_at)
        object_name = quote(self.object_name, safe="")
        query = urlencode({"alt": "media", "generation": generation, "ifGenerationMatch": generation})
        data = google_request(self.token, f"{STATE_API}/b/{self.buckets['plans']}/o/{object_name}?{query}",
                              "Could not read the plan from this run and attempt. Start a new deployment run.",
                              as_json=False)
        require(self.digest(data, state_generation) == digest,
                "The saved plan or deployment settings changed after planning.")
        path.write_bytes(data)
        self.init()
        github_gate()
        require(self.state_generation() == state_generation,
                "The platform state changed after planning. Start a new run.")
        require_fresh(planned_at)
        tf("apply", "-input=false", "-no-color", "-lock-timeout=2m", str(path),
           message="The saved Terraform plan failed or became stale. Review state and start a new run.")
        print("Applied the reviewed GCP Terraform plan.")


def reviewed_budget_action(plan, billing_account):
    changes = [change for change in plan.get("resource_changes", []) if change["mode"] == "managed"]
    require(not plan.get("errored") and plan.get("complete") is True and len(changes) == 1,
            "The plan must contain only the account-wide monthly budget.")
    resource = changes[0]
    change = resource["change"]
    allowed = [["create"], ["update"], ["no-op"]]
    require(resource["address"] == "google_billing_budget.account_monthly"
            and resource.get("previous_address") is None and change.get("importing") is None
            and change["actions"] in allowed,
            "Only creates and in-place updates to the account-wide monthly budget can deploy.")
    after = change["after"]
    filters, amounts, alerts = after["budget_filter"], after["amount"], after["threshold_rules"]
    require(len(filters) == len(amounts) == len(alerts) == 1
            and len(amounts[0]["specified_amount"]) == 1,
            "The budget amount, filters or thresholds differ from the reviewed configuration.")
    budget_filter, amount, alert = filters[0], amounts[0]["specified_amount"][0], alerts[0]
    require(
        after["billing_account"] == billing_account
        and after["display_name"] == "Account-wide monthly spend"
        # The provider suppresses the API's default monthly period in real plans.
        and budget_filter.get("calendar_period") in (None, "", "MONTH")
        and budget_filter["credit_types_treatment"] == "INCLUDE_ALL_CREDITS"
        and all(not budget_filter.get(key) for key in (
            "projects", "services", "subaccounts", "resource_ancestors", "labels", "custom_period", "credit_types"
        ))
        and amount["currency_code"] == "AUD" and amount["units"] in ("1", 1)
        and amount.get("nanos") in (None, 0)
        and not amounts[0].get("last_period_amount")
        and alert["threshold_percent"] == 1 and alert["spend_basis"] == "CURRENT_SPEND"
        and not after.get("all_updates_rule"),
        "The budget must cover the account at AUD 1.00 with the default 100% actual-spend email alert.",
    )
    return change["actions"][0]


def require_fresh(timestamp):
    age = int(time.time()) - int(timestamp)
    require(0 <= age <= MAX_PLAN_AGE, "The approved plan expired. Start a new deployment run.")


def output(**values):
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as stream:
        for name, value in values.items():
            stream.write(f"{name}={value}\n")


def main(stage):
    os.umask(0o077)
    github_gate()
    if stage == "source":
        return
    deployment = Deployment()
    deployment.check_trust()
    with TemporaryDirectory(prefix="gcp-deploy-", dir=os.environ["RUNNER_TEMP"]) as temp:
        if stage == "plan":
            deployment.plan(Path(temp) / "approved.tfplan")
        elif stage == "apply":
            deployment.apply(Path(temp) / "approved.tfplan")
        else:
            require(stage == "trust", "Unknown deployment stage.")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except DeploymentError as error:
        sys.exit(str(error))
    except (KeyError, TypeError, ValueError, OSError, IndexError):
        sys.exit("Could not verify or execute the GCP deployment. Check the private deployment configuration.")
