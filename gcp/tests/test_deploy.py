import copy
import io
import json
import os
from pathlib import Path
from string import Template
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import deploy


ENV = {
    "GCP_PROJECT_ID": "fixture-project",
    "GCP_PROJECT_NUMBER": "123456789012",
    "GITHUB_REPOSITORY": "fixture/platform",
    "GITHUB_REPOSITORY_OWNER": "fixture",
    "GITHUB_REPOSITORY_ID": "1234",
    "GITHUB_EVENT_NAME": "workflow_dispatch",
    "GITHUB_REF": "refs/heads/main",
    "GITHUB_RUN_ID": "42",
    "GITHUB_RUN_ATTEMPT": "1",
    "SOURCE_SHA": "a" * 40,
    "TF_VAR_billing_account_id": "000000-000000-000000",
}
BUDGET = {
    "address": "google_billing_budget.account_monthly",
    "mode": "managed",
    "change": {
        "actions": ["create"],
        "after": {
            "billing_account": ENV["TF_VAR_billing_account_id"],
            "display_name": "Account-wide monthly spend",
            "budget_filter": [{"calendar_period": "MONTH", "credit_types_treatment": "INCLUDE_ALL_CREDITS"}],
            "amount": [{"specified_amount": [{"currency_code": "AUD", "units": "1"}]}],
            "threshold_rules": [{"threshold_percent": 1, "spend_basis": "CURRENT_SPEND"}],
        },
    },
}


def result(code=0, data=None):
    return subprocess.CompletedProcess([], code, json.dumps(data).encode(), b"private diagnostic")


class DeployTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {
            **ENV,
            "RUNNER_TEMP": directory,
            "GITHUB_OUTPUT": f"{directory}/outputs",
            "GITHUB_STEP_SUMMARY": f"{directory}/summary",
        }, clear=True))
        self.path = Path(directory) / "approved.tfplan"
        self.path.write_bytes(b"fixture binary plan")
        self.plan = {"complete": True, "resource_changes": [copy.deepcopy(BUDGET)]}
        with patch.object(deploy, "command", return_value=result(data="fixture token")):
            self.deployment = deploy.Deployment()
        self.state = self.enterContext(patch.object(deploy.Deployment, "state_generation", return_value="555"))
        self.execution = self.enterContext(patch.object(deploy.Deployment, "execution_generation", return_value="88"))
        self.advance_execution = self.enterContext(patch.object(deploy.Deployment, "advance_execution_generation"))

    def test_plan_and_apply_lock_only_while_executing_and_retry_busy_lock(self):
        saved = {"name": "platform/deployment.lock", "generation": "777"}
        with patch.object(deploy, "google_request", side_effect=[None, saved, b""]) as request, \
                patch.object(deploy.time, "sleep") as sleep:
            with self.deployment.deployment_lock("plan"):
                self.assertEqual(request.call_count, 2)
                sleep.assert_called_once_with(5)
            self.assertEqual(parse_qs(urlsplit(request.call_args.args[1]).query),
                             {"generation": ["777"], "ifGenerationMatch": ["777"]})
            self.assertEqual(request.call_args.kwargs["method"], "DELETE")
            self.assertEqual(parse_qs(urlsplit(request.call_args_list[0].args[1]).query)["ifGenerationMatch"], ["0"])

    def test_retains_lock_if_apply_outcome_is_uncertain(self):
        saved = {"name": "platform/deployment.lock", "generation": "777"}
        with patch.object(deploy, "google_request", return_value=saved) as request:
            with self.assertRaisesRegex(deploy.DeploymentError, "unknown outcome"):
                with self.deployment.deployment_lock("apply"):
                    self.deployment.keep_deployment_lock = True
                    raise deploy.DeploymentError("unknown outcome")
            request.assert_called_once()

    def test_stale_approval_releases_execution_lock_without_applying(self):
        saved = {"name": "platform/deployment.lock", "generation": "777"}
        with patch.object(deploy, "Deployment", return_value=self.deployment), \
                patch.object(self.deployment, "check_trust"), patch.object(self.deployment, "apply") as apply, \
                patch.object(deploy, "google_request", side_effect=[saved, b""]) as request, \
                patch.object(deploy, "github_gate", side_effect=[None, deploy.DeploymentError("superseded")]):
            with self.assertRaisesRegex(deploy.DeploymentError, "superseded"):
                deploy.main("apply")
            apply.assert_not_called()
            self.assertEqual(request.call_args.kwargs["method"], "DELETE")

    def test_pending_approval_does_not_share_new_runs_saved_plan_identity(self):
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "43"}), \
                patch.object(deploy, "command", return_value=result(data="fixture token")):
            newer = deploy.Deployment()
        self.assertEqual(self.deployment.object_name, f"plans/1234/{ENV['SOURCE_SHA']}/42/1.tfplan")
        self.assertEqual(newer.object_name, f"plans/1234/{ENV['SOURCE_SHA']}/43/1.tfplan")
        self.assertNotEqual(self.deployment.digest(b"plan", "555", "88"), newer.digest(b"plan", "555", "88"))

    def test_source_gate_checks_freshness(self):
        self.github_gate()
        with self.assertRaisesRegex(deploy.DeploymentError, "superseded"):
            self.github_gate(source_error="A newer platform deployment run superseded this one.")

    def test_source_gate_requires_current_main_and_protection_after_same_run_validation(self):
        with self.assertRaisesRegex(deploy.DeploymentError, "validated revision"):
            self.github_gate(head="b" * 40)
        with self.assertRaisesRegex(deploy.DeploymentError, "environment protections"):
            self.github_gate(bypass=True)
        with self.assertRaisesRegex(deploy.DeploymentError, "environment protections"):
            self.github_gate(rule_type="tag")

    def github_gate(self, *, head=ENV["SOURCE_SHA"], source_error="", bypass=False, rule_type="branch"):
        environment = {
            "deployment_branch_policy": {"custom_branch_policies": True},
            "can_admins_bypass": bypass,
            "protection_rules": [{"type": "required_reviewers",
                                  "reviewers": [{"type": "User", "reviewer": {"login": "fixture"}}]}],
        }
        policy = {"total_count": 1, "branch_policies": [{"name": "main", "type": rule_type}]}
        routes = {
            "/environments/gcp-production-plan": environment,
            "/environments/gcp-production-plan/deployment-branch-policies": policy,
            "/environments/gcp-production": environment,
            "/environments/gcp-production/deployment-branch-policies": policy,
        }

        def run(args, *_, **_kwargs):
            if args[0] == "git":
                return subprocess.CompletedProcess([], 0, head.encode(), b"")
            if args[0] == "bash":
                self.assertEqual(args[-2:], ["current", "gcp"])
                return subprocess.CompletedProcess([], int(bool(source_error)), b"", source_error.encode())
            endpoint = urlsplit(args[-1])
            self.assertEqual(args[:2], ["gh", "api"])
            return result(data=routes[endpoint.path.removeprefix("repos/fixture/platform")])

        with patch.object(deploy, "command", side_effect=run):
            deploy.github_gate()

    def test_reject_unreviewed_plan(self):
        for action in (["delete"], ["delete", "create"], ["forget"]):
            with self.subTest(action=action):
                self.plan["resource_changes"][0]["change"]["actions"] = action
                with self.assertRaisesRegex(deploy.DeploymentError, "in-place"):
                    deploy.reviewed_budget_action(self.plan, ENV["TF_VAR_billing_account_id"])
        self.plan["resource_changes"] = [copy.deepcopy(BUDGET), copy.deepcopy(BUDGET)]
        with self.assertRaisesRegex(deploy.DeploymentError, "only"):
            deploy.reviewed_budget_action(self.plan, ENV["TF_VAR_billing_account_id"])
        for field, value in (
            ("amount", [{"specified_amount": [{"currency_code": "USD", "units": "1"}]}]),
            ("budget_filter", [{"calendar_period": "MONTH", "credit_types_treatment": "INCLUDE_ALL_CREDITS",
                                "projects": ["projects/example"]}]),
            ("all_updates_rule", [{"disable_default_iam_recipients": True}]),
        ):
            with self.subTest(field=field):
                resource = copy.deepcopy(BUDGET)
                resource["change"]["after"][field] = value
                self.plan["resource_changes"] = [resource]
                with self.assertRaisesRegex(deploy.DeploymentError, "AUD 1.00"):
                    deploy.reviewed_budget_action(self.plan, ENV["TF_VAR_billing_account_id"])

    def test_noop_skips_upload_and_approval(self):
        self.plan["resource_changes"][0]["change"]["actions"] = ["no-op"]
        with patch.object(deploy, "tf", side_effect=[result(), result(0), result(data=self.plan)]):
            with patch.object(deploy, "google_request") as request:
                self.deployment.plan(self.path)
        request.assert_not_called()
        self.assertEqual(Path(os.environ["GITHUB_OUTPUT"]).read_text(), "has_changes=false\n")
        self.assertNotIn(ENV["TF_VAR_billing_account_id"], Path(os.environ["GITHUB_STEP_SUMMARY"]).read_text())

    def test_plan_and_apply_exact_generation(self):
        with patch.object(deploy, "tf", side_effect=[result(), result(2), result(data=self.plan)]):
            with patch.object(deploy, "github_gate"), patch.object(deploy, "google_request") as request:
                request.return_value = {"name": self.deployment.object_name, "generation": "777"}
                self.deployment.plan(self.path)
        url = urlsplit(request.call_args.args[1])
        self.assertEqual(parse_qs(url.query)["ifGenerationMatch"], ["0"])
        self.assertEqual(parse_qs(url.query)["name"], ["plans/1234/" + ENV["SOURCE_SHA"] + "/42/1.tfplan"])
        data = request.call_args.kwargs["body"]
        self.assertEqual(data, self.path.read_bytes())

        outputs = dict(line.split("=", 1) for line in Path(os.environ["GITHUB_OUTPUT"]).read_text().splitlines())
        os.environ.update(PLAN_GENERATION=outputs["generation"], PLAN_DIGEST=outputs["digest"],
                          PLAN_STATE_GENERATION=outputs["state_generation"],
                          PLAN_EXECUTION_GENERATION=outputs["execution_generation"],
                          PLAN_TIMESTAMP=outputs["planned_at"])
        with patch.object(deploy, "tf") as terraform, patch.object(deploy, "github_gate") as gate:
            with patch.object(deploy, "google_request", return_value=data) as request:
                self.deployment.apply(self.path)
        query = parse_qs(urlsplit(request.call_args.args[1]).query)
        self.assertEqual(query, {"alt": ["media"], "generation": ["777"], "ifGenerationMatch": ["777"]})
        gate.assert_called_once()
        self.advance_execution.assert_called_once_with("88")
        self.assertEqual(terraform.call_args.args,
                         ("apply", "-input=false", "-no-color", "-lock-timeout=2m", str(self.path)))

    def test_apply_rejects_expired_tampered_superseded_and_wrong_attempt(self):
        os.environ.update(PLAN_GENERATION="777", PLAN_STATE_GENERATION="555",
                          PLAN_EXECUTION_GENERATION="88", PLAN_DIGEST=self.deployment.digest(self.path.read_bytes(), "555", "88"),
                          PLAN_TIMESTAMP=str(int(time.time()) - deploy.MAX_PLAN_AGE - 1))
        with patch.object(deploy, "tf") as terraform, patch.object(deploy, "google_request") as request:
            with self.assertRaisesRegex(deploy.DeploymentError, "expired"):
                self.deployment.apply(self.path)
            request.assert_not_called()
            os.environ["PLAN_TIMESTAMP"] = str(int(time.time()))
            request.return_value = b"modified plan"
            with self.assertRaisesRegex(deploy.DeploymentError, "changed"):
                self.deployment.apply(self.path)
            request.return_value = self.path.read_bytes()
            with patch.dict(os.environ, {"GITHUB_RUN_ATTEMPT": "2"}):
                with patch.object(deploy, "command", return_value=result(data="fixture token")):
                    new_attempt = deploy.Deployment()
                with self.assertRaisesRegex(deploy.DeploymentError, "changed"):
                    new_attempt.apply(self.path)
            terraform.assert_not_called()
            with patch.object(deploy, "github_gate", side_effect=deploy.DeploymentError("superseded")):
                with self.assertRaisesRegex(deploy.DeploymentError, "superseded"):
                    self.deployment.apply(self.path)
            self.assertEqual([call.args[0] for call in terraform.call_args_list], ["init"])

    def test_reject_state_changed_during_plan_or_after_approval(self):
        self.state.side_effect = ["555", "556"]
        with patch.object(deploy, "tf", side_effect=[result(), result(2), result(data=self.plan)]):
            with patch.object(deploy, "google_request") as request:
                with self.assertRaisesRegex(deploy.DeploymentError, "state changed during planning"):
                    self.deployment.plan(self.path)
                request.assert_not_called()

        self.state.side_effect = None
        self.state.return_value = "556"
        os.environ.update(PLAN_GENERATION="777", PLAN_STATE_GENERATION="555",
                          PLAN_EXECUTION_GENERATION="88", PLAN_DIGEST=self.deployment.digest(self.path.read_bytes(), "555", "88"),
                          PLAN_TIMESTAMP=str(int(time.time())))
        with patch.object(deploy, "tf") as terraform, patch.object(deploy, "github_gate"):
            with patch.object(deploy, "google_request", return_value=self.path.read_bytes()):
                with self.assertRaisesRegex(deploy.DeploymentError, "state changed after planning"):
                    self.deployment.apply(self.path)
        self.assertEqual([call.args[0] for call in terraform.call_args_list], ["init"])

    def test_intervening_apply_invalidates_approved_plan_even_with_unchanged_state(self):
        data = self.path.read_bytes()
        os.environ.update(PLAN_GENERATION="777", PLAN_STATE_GENERATION="555", PLAN_EXECUTION_GENERATION="88",
                          PLAN_DIGEST=self.deployment.digest(data, "555", "88"), PLAN_TIMESTAMP=str(int(time.time())))
        self.execution.return_value = "89"
        with patch.object(deploy, "tf") as terraform, patch.object(deploy, "github_gate"), \
                patch.object(deploy, "google_request", return_value=data):
            with self.assertRaisesRegex(deploy.DeploymentError, "Another GCP apply started after planning"):
                self.deployment.apply(self.path)
        self.assertEqual([call.args[0] for call in terraform.call_args_list], ["init"])
        self.advance_execution.assert_not_called()

    def test_trust_drift_blocks_before_any_terraform(self):
        with patch.object(deploy, "github_gate"), patch.object(deploy, "command", return_value=result()):
            with patch.object(deploy, "tf") as terraform, patch.object(deploy, "google_request") as request:
                request.side_effect = [{"state": "ACTIVE"}, {"workloadIdentityPoolProviders": [{}, {}]}]
                with self.assertRaisesRegex(deploy.DeploymentError, "pool drifted"):
                    deploy.main("plan")
                terraform.assert_not_called()

    def test_widened_federation_fails_closed(self):
        deployment = self.deployment
        environment = deploy.SPEC["identities"]["plan"]
        pool = f"projects/{deployment.number}/locations/global/workloadIdentityPools/infra-gcp-plan"
        condition = Template((deploy.BOOTSTRAP / "github-condition.cel").read_text()).substitute(
            repository=deployment.repository, repository_id=deployment.repo_id,
            workflow=deploy.SPEC["workflow"], environment=environment,
        ).strip()
        fixture = {
            "name": f"{pool}/providers/github",
            "state": "ACTIVE",
            "attributeMapping": {"google.subject": "assertion.environment"},
            "attributeCondition": condition + " || true",
            "oidc": {"issuerUri": deploy.SPEC["issuer"]},
        }
        with patch.object(deploy, "google_request", side_effect=[
            {"state": "ACTIVE"}, {"workloadIdentityPoolProviders": [fixture]},
        ]):
            with self.assertRaisesRegex(deploy.DeploymentError, "federation drifted"):
                deployment.check_trust()

    def test_trust_reads_service_account_policies_with_empty_post(self):
        deployment = self.deployment
        routes = {}
        for stage, environment in deploy.SPEC["identities"].items():
            pool = f"projects/{deployment.number}/locations/global/workloadIdentityPools/infra-gcp-{stage}"
            pool_url = f"{deploy.IAM_API}/{pool}"
            condition = Template((deploy.BOOTSTRAP / "github-condition.cel").read_text()).substitute(
                repository=deployment.repository, repository_id=deployment.repo_id,
                workflow=deploy.SPEC["workflow"], environment=environment,
            ).strip()
            routes["GET", pool_url] = {"state": "ACTIVE"}
            routes["GET", f"{pool_url}/providers"] = {"workloadIdentityPoolProviders": [{
                "name": f"{pool}/providers/github",
                "state": "ACTIVE",
                "attributeMapping": {"google.subject": "assertion.environment"},
                "attributeCondition": condition,
                "oidc": {"issuerUri": deploy.SPEC["issuer"]},
            }]}
            account = deployment.accounts[stage].replace("@", "%40")
            policy_url = (
                f"{deploy.IAM_API}/projects/{deployment.project}/serviceAccounts/{account}:getIamPolicy"
                "?options.requestedPolicyVersion=3"
            )
            routes["POST", policy_url] = {"bindings": [{
                "role": "roles/iam.workloadIdentityUser",
                "members": [f"principal://iam.googleapis.com/{pool}/subject/{environment}"],
            }]}

        for kind, name in deployment.buckets.items():
            bucket_url = f"{deploy.STATE_API}/b/{name}"
            routes["GET", bucket_url] = {
                "projectNumber": deployment.number,
                "iamConfiguration": {"publicAccessPrevention": "enforced",
                                     "uniformBucketLevelAccess": {"enabled": True}},
                "versioning": {"enabled": kind == "state"},
                "lifecycle": {"rule": [{"action": {"type": "Delete"}, "condition": {"age": 2}}]},
            }
            routes["GET", f"{bucket_url}/iam?optionsRequestedPolicyVersion=3"] = {"bindings": [
                {"role": f"projects/{deployment.project}/roles/infraFoundation_{grant['role']}",
                 "members": [f"serviceAccount:{deployment.accounts[stage]}" for stage in grant["stages"]],
                 **deployment.object_condition(name, grant["object"])}
                for grant in deploy.SPEC["bucket_grants"][kind]
            ]}

        def open_request(request, *, timeout):
            self.assertIsNone(request.data)
            route = (request.get_method(), request.full_url)
            if route not in routes:
                raise OSError(f"Unexpected request method or URL: {route}")
            return io.BytesIO(json.dumps(routes.pop(route)).encode())

        with patch.object(deploy, "urlopen", side_effect=open_request):
            deployment.check_trust()
        self.assertEqual(routes, {})


if __name__ == "__main__":
    unittest.main()
