import base64
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

os.environ["FAMILY_QUIET_LOGS"] = "1"

from server import create_server


# Minimal valid 1x1 PNG
TINY_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)


class FamilyAppTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmpdir.name) / "test.db"
        self.server = create_server(host="127.0.0.1", port=0, db_path=self.db_path)
        self.port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmpdir.cleanup()

    def req(self, method, path, body=None, token=None):
        headers = {}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if token:
            headers["X-Access-Token"] = token
        request = Request(f"{self.base_url}{path}", data=data, headers=headers, method=method)
        try:
            with urlopen(request) as resp:
                raw = resp.read()
                ctype = resp.headers.get("Content-Type", "")
                if "application/json" in ctype:
                    return resp.status, json.loads(raw.decode("utf-8"))
                return resp.status, raw.decode("utf-8")
        except HTTPError as e:
            raw = e.read().decode("utf-8")
            try:
                return e.code, json.loads(raw)
            except Exception:
                return e.code, raw

    def test_public_tree_and_auth_boundaries(self):
        status, tree = self.req("GET", "/api/tree")
        self.assertEqual(status, 200)
        self.assertGreaterEqual(len(tree["people"]), 10)
        self.assertGreaterEqual(len(tree["relationships"]), 10)

        # Public viewer cannot submit or access admin endpoints
        status, _ = self.req("POST", "/api/submissions", {"action": "add_person", "payload": {"full_name": "Anon"}})
        self.assertEqual(status, 401)
        status, _ = self.req("GET", "/api/admin/tokens")
        self.assertEqual(status, 401)

    def test_contributor_submission_and_admin_approval_flow(self):
        # Verify contributor token
        status, auth = self.req("POST", "/api/auth/verify", {"token": "FAMILY-EDIT-2026"})
        self.assertEqual(status, 200)
        self.assertEqual(auth["role"], "contributor")

        # Contributor cannot access admin endpoints
        status, _ = self.req("GET", "/api/admin/tokens", token="FAMILY-EDIT-2026")
        self.assertEqual(status, 403)

        # Contributor uploads a photo
        b64 = base64.b64encode(TINY_PNG).decode("ascii")
        status, up = self.req(
            "POST",
            "/api/upload",
            {"image_data": f"data:image/png;base64,{b64}"},
            token="FAMILY-EDIT-2026",
        )
        self.assertEqual(status, 201)
        self.assertTrue(up["photo_url"].startswith("/uploads/"))

        # Contributor submits a new member linked to person #1
        status, sub_resp = self.req(
            "POST",
            "/api/submissions",
            {
                "action": "add_person",
                "payload": {
                    "full_name": "Neha Sharma",
                    "gender": "female",
                    "birth_year": "1958",
                    "is_living": 1,
                    "birthplace": "Jaipur",
                    "photo_url": up["photo_url"],
                    "relation_type": "child_of",
                    "related_person_id": 1,
                },
            },
            token="FAMILY-EDIT-2026",
        )
        self.assertEqual(status, 201)
        sub_id = sub_resp["submission"]["id"]

        # Not in public tree yet
        _, tree_before = self.req("GET", "/api/tree")
        self.assertFalse(any(p["full_name"] == "Neha Sharma" for p in tree_before["people"]))

        # Admin approves submission
        status, approved = self.req(
            "POST",
            f"/api/admin/submissions/{sub_id}/approve",
            {"admin_note": "Verified with family records"},
            token="ADMIN-FAMILY-2026",
        )
        self.assertEqual(status, 200)
        self.assertEqual(approved["submission"]["status"], "approved")
        self.assertEqual(approved["person"]["full_name"], "Neha Sharma")

        # Now present in public tree with parent_child relationship
        _, tree_after = self.req("GET", "/api/tree")
        neha = next(p for p in tree_after["people"] if p["full_name"] == "Neha Sharma")
        self.assertTrue(
            any(
                r["type"] == "parent_child" and r["person1_id"] == 1 and r["person2_id"] == neha["id"]
                for r in tree_after["relationships"]
            )
        )

    def test_token_creation_revocation_and_gedcom_export(self):
        # Admin creates a new contributor token
        status, created = self.req(
            "POST",
            "/api/admin/tokens",
            {"label": "Cousin Priya", "role": "contributor"},
            token="ADMIN-FAMILY-2026",
        )
        self.assertEqual(status, 201)
        code = created["token"]["token_code"]
        tok_id = created["token"]["id"]

        # Token works
        status, _ = self.req("POST", "/api/auth/verify", {"token": code})
        self.assertEqual(status, 200)

        # Admin revokes token
        status, _ = self.req(
            "PATCH",
            f"/api/admin/tokens/{tok_id}",
            {"is_active": False},
            token="ADMIN-FAMILY-2026",
        )
        self.assertEqual(status, 200)

        # Revoked token fails
        status, _ = self.req("POST", "/api/auth/verify", {"token": code})
        self.assertEqual(status, 401)

        # GEDCOM export works
        status, ged = self.req("GET", "/api/admin/export/gedcom", token="ADMIN-FAMILY-2026")
        self.assertEqual(status, 200)
        self.assertIn("0 HEAD", ged)
        self.assertIn("Harishankar /Sharma/", ged)
        self.assertIn("0 TRLR", ged)


if __name__ == "__main__":
    unittest.main()
