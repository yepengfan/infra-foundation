from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from threading import Thread
import unittest
from urllib.parse import urlsplit

from test_deploy import deploy, ENV


ACCOUNT = ENV["TF_VAR_billing_account_id"]
ACCOUNT_PATH = f"/v1/billingAccounts/{ACCOUNT}"
BUDGET_PATH = f"{ACCOUNT_PATH}/budgets/fixture-budget"


class BillingFixtures(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def respond(self, body):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        route = urlsplit(self.path).path
        if route == ACCOUNT_PATH:
            self.respond({"name": f"billingAccounts/{ACCOUNT}", "currencyCode": "AUD", "open": True})
        elif route == BUDGET_PATH and self.server.budget is not None:
            self.respond(self.server.budget)
        else:
            self.send_error(404)

    def do_POST(self):
        if urlsplit(self.path).path != f"{ACCOUNT_PATH}/budgets":
            self.send_error(404)
            return
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.budget = {**payload, "name": BUDGET_PATH.removeprefix("/v1/")}
        self.respond(self.server.budget)


class BudgetPlanIntegrationTest(unittest.TestCase):
    def test_real_terraform_create_then_noop(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        server = self.enterContext(ThreadingHTTPServer(("127.0.0.1", 0), BillingFixtures))
        server.budget = None
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

        for name in ("budget.tf", ".terraform.lock.hcl"):
            shutil.copyfile(deploy.ROOT / name, directory / name)
        # Reuse only the installed provider. Test state lives entirely in the temporary directory.
        data = directory / ".terraform"
        data.mkdir()
        (data / "providers").symlink_to(deploy.ROOT / ".terraform/providers", target_is_directory=True)
        endpoint = f"http://127.0.0.1:{server.server_port}/v1/"
        (directory / "fixture-provider.tf").write_text(
            'provider "google" {\n'
            '  access_token = "fixture-token"\n'
            f'  billing_budgets_custom_endpoint = "{endpoint}"\n'
            f'  billing_custom_endpoint = "{endpoint}"\n'
            f'  cloud_billing_custom_endpoint = "{endpoint}"\n'
            '}\n'
        )

        def terraform(*args, expected=0):
            result = subprocess.run(["terraform", f"-chdir={directory}", *args], text=True, capture_output=True,
                                    env={**os.environ, "TF_DATA_DIR": str(data)}, timeout=30)
            self.assertEqual(result.returncode, expected, result.stderr)
            return result.stdout

        for action, code in (("create", 2), ("no-op", 0)):
            name = f"{action}.tfplan"
            terraform("plan", "-input=false", "-detailed-exitcode", "-out=" + name,
                      f"-var=billing_account_id={ACCOUNT}", expected=code)
            saved = json.loads(terraform("show", "-json", name))
            self.assertEqual(deploy.reviewed_budget_action(saved, ACCOUNT), action)
            if action == "create":
                terraform("apply", "-input=false", name)


if __name__ == "__main__":
    unittest.main()
