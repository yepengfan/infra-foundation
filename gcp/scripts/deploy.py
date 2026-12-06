"""Plan and apply the reviewed platform Terraform root on GitHub-hosted runners."""

import hashlib
import json
import os
from contextlib import contextmanager
from pathlib import Path
import re
from string import Template
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.parse import quote, urlencode
from urllib.error import HTTPError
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
    sha = os.environ["SOURCE_SHA"]
    head = command(["git", "-C", str(ROOT.parent), "rev-parse", "HEAD"],
                   "Could not verify the checked-out GCP deployment revision.")
    require(head.stdout.decode().strip() == sha,
            "The checked-out commit differs from the validated revision.")
    source_check = ROOT.parent / ".github/scripts/deployment-source.sh"
    result = command(["bash", str(source_check), "current", "gcp"],
                     "Could not verify the GCP deployment source.", success=(0, 1))
    require(result.returncode == 0, result.stderr.decode().strip())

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


def google_request(token, url, message, body=None, as_json=True, *, method=None, optional_status=None):
    request = Request(url, data=body, headers={
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/octet-stream",
    }, method=method)
    try:
        with urlopen(request, timeout=45) as response:
            data = response.read()
    except HTTPError as error:
        if error.code == optional_status:
            return None
        raise DeploymentError(message) from None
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
        self.keep_deployment_lock = False
        self.token = command(
            ["gcloud", "auth", "print-access-token"],
            "Could not establish a keyless Google Cloud session. Check the deployment bootstrap.",
        ).stdout.decode().strip()
        require(self.token, "Could not establish a keyless Google Cloud session.")

    @contextmanager
    def deployment_lock(self, stage):
        name = f"{SPEC['state_prefix']}/deployment.lock"
        bucket = self.buckets["state"]
        query = urlencode({"uploadType": "media", "name": name, "ifGenerationMatch": "0"})
        upload = f"https://storage.googleapis.com/upload/storage/v1/b/{bucket}/o?{query}"
        deadline = time.monotonic() + 1200
        while True:
            result = google_request(self.token, upload, "Could not acquire the GCP deployment lock.",
                                    body=f"{stage} {self.run}/{self.attempt}\n".encode(), optional_status=412)
            if result is not None:
                break
            require(time.monotonic() < deadline,
                    "The GCP deployment lock is busy. Check the executing run before retrying.")
            time.sleep(5)
        generation = str(result.get("generation", ""))
        require(result.get("name") == name and re.fullmatch(r"[1-9][0-9]*", generation),
                "Could not verify the acquired GCP deployment lock.")
        try:
            yield
        finally:
            if self.keep_deployment_lock:
                summary("GCP deployment lock retained because the operation outcome is uncertain.")
            else:
                query = urlencode({"generation": generation, "ifGenerationMatch": generation})
                google_request(self.token, f"{STATE_API}/b/{bucket}/o/{quote(name, safe='')}?{query}",
                               "Could not release the GCP deployment lock. Check the completed run before recovery.",
                               as_json=False, method="DELETE")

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
                method="POST",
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

    def execution_generation(self):
        name = quote(f"{SPEC['state_prefix']}/execution-fence", safe="")
        result = google_request(self.token, f"{STATE_API}/b/{self.buckets['state']}/o/{name}?fields=generation",
                                "Could not read the GCP execution fence.", optional_status=404)
        if result is None:
            return "0"
        generation = str(result.get("generation", ""))
        require(re.fullmatch(r"[1-9][0-9]*", generation), "Invalid GCP execution fence generation.")
        return generation

    def advance_execution_generation(self, generation):
        name = f"{SPEC['state_prefix']}/execution-fence"
        query = urlencode({"uploadType": "media", "name": name, "ifGenerationMatch": generation})
        url = f"https://storage.googleapis.com/upload/storage/v1/b/{self.buckets['state']}/o?{query}"
        saved = google_request(self.token, url, "Could not advance the GCP execution fence.",
                               body=f"{self.run}/{self.attempt}\n".encode())
        current = str(saved.get("generation", ""))
        require(saved.get("name") == name and re.fullmatch(r"[1-9][0-9]*", current) and current != generation,
                "Could not verify the GCP execution fence update.")

    def digest(self, plan_bytes, state_generation, execution_generation):
        # Include the shared settings so a change between plan and approval invalidates the plan.
        context = json.dumps([self.project, self.number, self.billing_account, self.object_name,
                              state_generation, execution_generation])
        return hashlib.sha256(context.encode() + b"\0" + plan_bytes).hexdigest()

    def plan(self, path):
        state_generation = self.state_generation()
        execution_generation = self.execution_generation()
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
                   execution_generation=execution_generation, digest=self.digest(data, state_generation, execution_generation),
                   planned_at=str(int(time.time())))

        plan_summary = ("No Terraform changes. No approval or apply is required." if action == "no-op"
                        else "| Action | Resource |\n| --- | --- |\n"
                             f"| {action} | `google_billing_budget.account_monthly` |\n\n"
                             "Apply waits for `gcp-production` approval.")
        summary(f"### GCP platform plan\n\nCommit `{self.sha}`\n\n{plan_summary}\n\n"
                "Account-wide monthly spend, AUD 1.00, 100% actual spend after credits.")

    def apply(self, path):
        generation = os.environ["PLAN_GENERATION"]
        state_generation = os.environ["PLAN_STATE_GENERATION"]
        execution_generation = os.environ["PLAN_EXECUTION_GENERATION"]
        digest = os.environ["PLAN_DIGEST"]
        planned_at = os.environ["PLAN_TIMESTAMP"]
        require(all(re.fullmatch(r"[1-9][0-9]*", value) for value in (generation, state_generation, planned_at))
                and re.fullmatch(r"0|[1-9][0-9]*", execution_generation)
                and re.fullmatch(r"[a-f0-9]{64}", digest),
                "The approved plan metadata is missing or invalid.")
        require_fresh(planned_at)
        object_name = quote(self.object_name, safe="")
        query = urlencode({"alt": "media", "generation": generation, "ifGenerationMatch": generation})
        data = google_request(self.token, f"{STATE_API}/b/{self.buckets['plans']}/o/{object_name}?{query}",
                              "Could not read the plan from this run and attempt. Start a new deployment run.",
                              as_json=False)
        require(self.digest(data, state_generation, execution_generation) == digest,
                "The saved plan or deployment settings changed after planning.")
        path.write_bytes(data)
        self.init()
        github_gate()
        require(self.execution_generation() == execution_generation,
                "Another GCP apply started after planning. Start a new run for a fresh plan and approval.")
        require(self.state_generation() == state_generation,
                "The platform state changed after planning. Start a new run.")
        require_fresh(planned_at)
        self.advance_execution_generation(execution_generation)
        self.keep_deployment_lock = True
        tf("apply", "-input=false", "-no-color", "-lock-timeout=2m", str(path),
           message="The saved Terraform plan failed or became stale. Review state and start a new run.")
        self.keep_deployment_lock = False
        print("Applied the reviewed GCP Terraform plan.")
        summary("Applied the reviewed GCP Terraform plan.")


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


def summary(message):
    if path := os.getenv("GITHUB_STEP_SUMMARY"):
        with open(path, "a", encoding="utf-8") as stream:
            stream.write(message + "\n")


def main(stage):
    os.umask(0o077)
    github_gate()
    if stage == "source":
        summary(f"Validated GCP source `{os.environ['SOURCE_SHA']}` and checked deployment environment protections.")
        return
    deployment = Deployment()
    deployment.check_trust()
    if stage == "trust":
        summary("The deployed GCP identities and bucket policies match the reviewed bootstrap.")
        return
    require(stage in {"plan", "apply"}, "Unknown deployment stage.")
    with TemporaryDirectory(prefix="gcp-deploy-", dir=os.environ["RUNNER_TEMP"]) as temp:
        with deployment.deployment_lock(stage):
            github_gate()
            path = Path(temp) / "approved.tfplan"
            if stage == "plan":
                deployment.plan(path)
            else:
                deployment.apply(path)


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except DeploymentError as error:
        summary(f"### GCP deployment failed\n\n{error}")
        sys.exit(str(error))
    except (KeyError, TypeError, ValueError, OSError, IndexError):
        sys.exit("Could not verify or execute the GCP deployment. Check the private deployment configuration.")
