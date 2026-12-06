import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import shutil
import subprocess
import tempfile
from threading import Thread
import unittest
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
KINDS = ("plans", "state")
BUCKET_PATHS = {f"/storage/v1/b/fixture-{kind}/iam" for kind in KINDS}
INITIAL_BINDING = {"role": "roles/storage.legacyBucketOwner", "members": ["projectOwner:fixture-project"]}
DEPLOYMENT_BINDING = {"role": "roles/storage.objectViewer",
                      "members": ["serviceAccount:planner@fixture-project.iam.gserviceaccount.com"]}


class BucketIamFixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, body, status=200):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path not in BUCKET_PATHS:
            self.send_error(404)
            return
        policy = self.server.policies[path]
        if not self.server.inherited_access and INITIAL_BINDING not in policy["bindings"]:
            self.respond({"error": {"code": 403, "message": "storage.buckets.getIamPolicy denied"}}, 403)
            return
        self.respond(policy)

    def do_PUT(self):
        path = urlsplit(self.path).path
        if path not in BUCKET_PATHS:
            self.send_error(404)
            return
        policy = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.policy_writes.append(path)
        self.server.policies[path] = {**policy, "etag": "Y3VycmVudA=="}
        self.respond(self.server.policies[path])


class BucketIamRecoveryTest(unittest.TestCase):
    def test_successful_policy_write_and_failed_readback_can_recover_without_a_rewrite(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        server = self.enterContext(ThreadingHTTPServer(("127.0.0.1", 0), BucketIamFixture))
        server.inherited_access = False
        server.policies = {
            path: {"bindings": [INITIAL_BINDING], "etag": "aW5pdGlhbA==", "version": 1}
            for path in BUCKET_PATHS
        }
        server.policy_writes = []
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

        shutil.copyfile(ROOT / ".terraform.lock.hcl", directory / ".terraform.lock.hcl")
        data = directory / ".terraform"
        data.mkdir()
        (data / "providers").symlink_to(ROOT / ".terraform/providers", target_is_directory=True)
        endpoint = f"http://127.0.0.1:{server.server_port}/storage/v1/"
        (directory / "main.tf").write_text(
            'provider "google" {\n'
            '  access_token = "fixture-token"\n'
            f'  storage_custom_endpoint = "{endpoint}"\n'
            '}\n'
            'resource "google_storage_bucket_iam_policy" "deployment" {\n'
            '  for_each = toset(["plans", "state"])\n'
            '  bucket = "fixture-${each.key}"\n'
            f'  policy_data = jsonencode({json.dumps({"bindings": [DEPLOYMENT_BINDING]})})\n'
            '}\n'
        )
        state_path = directory / "bootstrap.tfstate"
        state_flag = f"-state={state_path}"

        def terraform(*args, expected=0):
            result = subprocess.run(
                ["terraform", f"-chdir={directory}", *args], text=True, capture_output=True,
                env={**os.environ, "TF_DATA_DIR": str(data)}, timeout=30,
            )
            self.assertEqual(result.returncode, expected, result.stderr)
            return result

        error = terraform("apply", "-input=false", "-auto-approve", state_flag, expected=1).stderr
        self.assertEqual(error.count("storage.buckets.getIamPolicy denied"), 2)
        self.assertCountEqual(server.policy_writes, BUCKET_PATHS)
        self.assertTrue(all(policy["bindings"] == [DEPLOYMENT_BINDING] for policy in server.policies.values()))

        instances = json.loads(state_path.read_text())["resources"][0]["instances"]
        self.assertEqual({instance["index_key"]: instance["status"] for instance in instances},
                         {kind: "tainted" for kind in KINDS})

        server.inherited_access = True
        terraform("plan", "-input=false", "-detailed-exitcode", state_flag, "-out=tainted.tfplan", expected=2)
        plan = json.loads(terraform("show", "-json", "tainted.tfplan").stdout)
        self.assertEqual({change["index"]: change["change"]["actions"] for change in plan["resource_changes"]},
                         {kind: ["delete", "create"] for kind in KINDS})
        for kind in KINDS:
            terraform("untaint", state_flag, f'google_storage_bucket_iam_policy.deployment["{kind}"]')
        terraform("plan", "-input=false", "-detailed-exitcode", state_flag)
        self.assertCountEqual(server.policy_writes, BUCKET_PATHS)


if __name__ == "__main__":
    unittest.main()
