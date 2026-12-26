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

        # Now present in full tree with parent_child relationship
        _, tree_after = self.req("GET", "/api/tree", token="ADMIN-FAMILY-2026")
        neha = next(p for p in tree_after["people"] if p["full_name"] == "Neha Sharma")
        self.assertTrue(
            any(
                r["type"] == "parent_child" and r["person1_id"] == 1 and r["person2_id"] == neha["id"]
                for r in tree_after["relationships"]
            )
        )

    def test_viewer_token_and_public_privacy_redaction(self):
        # Add a 5th generation child (so gen 0 is 5th from bottom -> fully visible publicly)
        _, g5_resp = self.req(
            "POST",
            "/api/admin/people",
            {
                "full_name": "Kabir Sharma",
                "gender": "male",
                "birth_year": "2024",
                "is_living": 1,
                "photo_url": "/uploads/gen5.jpg",
                "relation_type": "son_of",
                "related_person_id": 10,  # Aarav Sharma (gen 3 -> now 4th gen from bottom? let's verify)
            },
            token="ADMIN-FAMILY-2026",
        )
        # Also give gen 0 (Harishankar), gen 1 (Devendra), gen 2 (Rajesh), gen 3 (Aarav) photos
        for pid in (1, 3, 7, 10):
            self.req(
                "PUT",
                f"/api/admin/people/{pid}",
                {"photo_url": f"/uploads/p{pid}.jpg"},
                token="ADMIN-FAMILY-2026",
            )

        # Public view (no token): maxGen = 4 (gens 0,1,2,3,4)
        # Bottom-most 4 gens (gen >= 1): first word masked to initial, birth_year cleared
        # Bottom-most 3 gens (gen >= 2): photo_url cleared
        status, pub = self.req("GET", "/api/tree")
        self.assertEqual(status, 200)
        by_id = {p["id"]: p for p in pub["people"]}

        # Gen 0 (5th from bottom): fully visible
        self.assertEqual(by_id[1]["full_name"], "Harishankar Sharma")
        self.assertEqual(by_id[1]["birth_year"], "1922")
        self.assertEqual(by_id[1]["photo_url"], "/uploads/p1.jpg")

        # Gen 1 (4th from bottom): name masked & DOB hidden, photo STILL visible
        self.assertEqual(by_id[3]["full_name"], "D. Sharma")
        self.assertEqual(by_id[3]["birth_year"], "")
        self.assertEqual(by_id[3]["photo_url"], "/uploads/p3.jpg")

        # Gen 2 (3rd from bottom): name masked, DOB hidden, photo hidden
        self.assertEqual(by_id[7]["full_name"], "R. Sharma")
        self.assertEqual(by_id[7]["birth_year"], "")
        self.assertEqual(by_id[7]["photo_url"], "")

        # Gen 3 & Gen 4: name masked, DOB hidden, photo hidden
        self.assertEqual(by_id[10]["full_name"], "A. Sharma")
        self.assertEqual(by_id[10]["birth_year"], "")
        self.assertEqual(by_id[10]["photo_url"], "")
        g5_id = g5_resp["person"]["id"]
        self.assertEqual(by_id[g5_id]["full_name"], "K. Sharma")
        self.assertEqual(by_id[g5_id]["birth_year"], "")
        self.assertEqual(by_id[g5_id]["photo_url"], "")

        # Create a read-only viewer token
        status, v_tok = self.req(
            "POST",
            "/api/admin/tokens",
            {"label": "Uncle Viewer", "role": "viewer"},
            token="ADMIN-FAMILY-2026",
        )
        self.assertEqual(status, 201)
        viewer_code = v_tok["token"]["token_code"]

        # Viewer token sees all full details across all generations
        status, full = self.req("GET", "/api/tree", token=viewer_code)
        self.assertEqual(status, 200)
        full_by_id = {p["id"]: p for p in full["people"]}
        self.assertEqual(full_by_id[3]["full_name"], "Devendra Sharma")
        self.assertEqual(full_by_id[3]["birth_year"], "1948")
        self.assertEqual(full_by_id[7]["photo_url"], "/uploads/p7.jpg")
        self.assertEqual(full_by_id[g5_id]["full_name"], "Kabir Sharma")
        self.assertEqual(full_by_id[g5_id]["birth_year"], "2024")
        self.assertEqual(full_by_id[g5_id]["photo_url"], "/uploads/gen5.jpg")

        # Viewer token is read-only: cannot submit, upload, or list submissions
        status, _ = self.req(
            "POST",
            "/api/submissions",
            {"action": "add_person", "payload": {"full_name": "Blocked"}},
            token=viewer_code,
        )
        self.assertEqual(status, 403)
        status, _ = self.req("GET", "/api/submissions", token=viewer_code)
        self.assertEqual(status, 403)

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

    def test_branchwise_owner_token_visibility_and_write_scope(self):
        # Seed photos across branches so redaction is clearly observable
        for pid in (1, 3, 4, 5, 7, 9, 10, 11):
            self.req(
                "PUT",
                f"/api/admin/people/{pid}",
                {"photo_url": f"/uploads/p{pid}.jpg"},
                token="ADMIN-FAMILY-2026",
            )

        # Create branchwise OWNER token anchored at Devendra Sharma (id 3)
        status, tok_resp = self.req(
            "POST",
            "/api/admin/tokens",
            {"label": "Rajesh Branch Owner", "role": "owner", "scope_person_id": 3},
            token="ADMIN-FAMILY-2026",
        )
        self.assertEqual(status, 201)
        branch_code = tok_resp["token"]["token_code"]
        tok_id = tok_resp["token"]["id"]
        self.assertEqual(tok_resp["token"]["scope_person_id"], 3)

        # Visibility: full details for anchor (3), spouse (4), above (1), below (7,10,11)
        # Parallel branch (Meera id 5, Vikram id 9) MUST be redacted (4-gen sample tree -> all 4 gens masked for public)
        status, scoped_tree = self.req("GET", "/api/tree", token=branch_code)
        self.assertEqual(status, 200)
        by_id = {p["id"]: p for p in scoped_tree["people"]}

        # Above, anchor, spouse, below: unredacted
        self.assertEqual(by_id[1]["full_name"], "Harishankar Sharma")
        self.assertEqual(by_id[1]["birth_year"], "1922")
        self.assertEqual(by_id[1]["photo_url"], "/uploads/p1.jpg")
        self.assertEqual(by_id[3]["full_name"], "Devendra Sharma")
        self.assertEqual(by_id[3]["birth_year"], "1948")
        self.assertEqual(by_id[4]["full_name"], "Sunita Sharma")
        self.assertEqual(by_id[7]["full_name"], "Rajesh Sharma")
        self.assertEqual(by_id[7]["photo_url"], "/uploads/p7.jpg")
        self.assertEqual(by_id[10]["full_name"], "Aarav Sharma")
        self.assertEqual(by_id[10]["photo_url"], "/uploads/p10.jpg")

        # Parallel branch (Meera gen 1 -> 3rd from bottom, Vikram gen 2 -> 2nd from bottom): redacted
        self.assertEqual(by_id[5]["full_name"], "M. Gupta")
        self.assertEqual(by_id[5]["birth_year"], "")
        self.assertEqual(by_id[5]["photo_url"], "")
        self.assertEqual(by_id[9]["full_name"], "V. Gupta")
        self.assertEqual(by_id[9]["birth_year"], "")
        self.assertEqual(by_id[9]["photo_url"], "")

        # Write permissions: editing Rajesh (below) & Harishankar (above) succeeds
        status, _ = self.req("PUT", "/api/admin/people/7", {"branch": "Elder Branch Updated"}, token=branch_code)
        self.assertEqual(status, 200)
        status, _ = self.req("PUT", "/api/admin/people/1", {"bio": "Updated bio"}, token=branch_code)
        self.assertEqual(status, 200)

        # Write permissions: editing Meera or deleting Vikram (parallel) returns 403
        status, _ = self.req("PUT", "/api/admin/people/5", {"bio": "Blocked"}, token=branch_code)
        self.assertEqual(status, 403)
        status, _ = self.req("DELETE", "/api/admin/people/9", token=branch_code)
        self.assertEqual(status, 403)

        # Adding a child under Devendra (anchor) succeeds
        status, added = self.req(
            "POST",
            "/api/admin/people",
            {
                "full_name": "Kavita Sharma",
                "gender": "female",
                "relation_type": "daughter_of",
                "related_person_id": 3,
            },
            token=branch_code,
        )
        self.assertEqual(status, 201)

        # Adding a child under Meera (parallel) or Harishankar (ancestor -> parallel branch) returns 403
        status, _ = self.req(
            "POST",
            "/api/admin/people",
            {
                "full_name": "Parallel Child",
                "gender": "male",
                "relation_type": "son_of",
                "related_person_id": 5,
            },
            token=branch_code,
        )
        self.assertEqual(status, 403)
        status, _ = self.req(
            "POST",
            "/api/admin/people",
            {
                "full_name": "Parallel Uncle",
                "gender": "male",
                "relation_type": "son_of",
                "related_person_id": 1,
            },
            token=branch_code,
        )
        self.assertEqual(status, 403)

        # Adding a sibling of anchor (Devendra) returns 403 (parallel branch)
        status, _ = self.req(
            "POST",
            "/api/admin/people",
            {
                "full_name": "Parallel Sibling",
                "gender": "male",
                "relation_type": "brother_of",
                "related_person_id": 3,
            },
            token=branch_code,
        )
        self.assertEqual(status, 403)

        # Updating token scope back to None (Entire Tree) grants full access
        status, patched = self.req(
            "PATCH",
            f"/api/admin/tokens/{tok_id}",
            {"scope_person_id": None},
            token="ADMIN-FAMILY-2026",
        )
        self.assertEqual(status, 200)
        self.assertIsNone(patched["token"]["scope_person_id"])

        status, full_tree = self.req("GET", "/api/tree", token=branch_code)
        self.assertEqual(status, 200)
        full_by_id = {p["id"]: p for p in full_tree["people"]}
        self.assertEqual(full_by_id[5]["full_name"], "Meera Gupta")
        self.assertEqual(full_by_id[9]["photo_url"], "/uploads/p9.jpg")


if __name__ == "__main__":
    unittest.main()
