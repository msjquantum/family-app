#!/usr/bin/env python3
import base64
import json
import mimetypes
import os
import re
import sys
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Optional, Tuple
from urllib.parse import parse_qs, urlparse

from db import BASE_DIR, UPLOADS_DIR, FamilyDB
from gedcom import export_gedcom

PUBLIC_DIR = BASE_DIR / "public"
MAX_UPLOAD_BYTES = 2 * 1024 * 1024  # 2 MB

ALLOWED_IMAGE_TYPES = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
}

DATA_URL_RE = re.compile(r"^data:(image/[a-zA-Z0-9.+-]+);base64,(.+)$", re.DOTALL)


def detect_image_ext(raw: bytes, declared_mime: str) -> Optional[str]:
    if raw.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if raw.startswith(b"RIFF") and raw[8:12] == b"WEBP":
        return ".webp"
    return None


class FamilyHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True

    def __init__(self, server_address: Tuple[str, int], handler_cls, db: FamilyDB):
        self.db = db
        super().__init__(server_address, handler_cls)


class FamilyRequestHandler(BaseHTTPRequestHandler):
    server: FamilyHTTPServer

    def log_message(self, format: str, *args: Any) -> None:
        if os.environ.get("FAMILY_QUIET_LOGS") == "1":
            return
        sys.stderr.write(f"[family-app] {self.address_string()} - {format % args}\n")

    # ------------------------------------------------------------------
    # Response helpers
    # ------------------------------------------------------------------
    def _send_json(self, data: Any, status: int = HTTPStatus.OK) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_error_json(self, message: str, status: int = HTTPStatus.BAD_REQUEST) -> None:
        self._send_json({"error": message}, status=status)

    def _send_bytes(
        self,
        body: bytes,
        content_type: str,
        status: int = HTTPStatus.OK,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self, max_bytes: int = 8 * 1024 * 1024) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        if length > max_bytes:
            raise ValueError("Request payload too large")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    # ------------------------------------------------------------------
    # Auth helpers
    # ------------------------------------------------------------------
    def _get_token_header(self, query: Dict[str, Any]) -> str:
        token = self.headers.get("X-Access-Token", "").strip()
        if not token and "token" in query and query["token"]:
            token = str(query["token"][0]).strip()
        return token

    def _require_auth(
        self, query: Dict[str, Any], require_admin: bool = False, min_role: Optional[str] = None
    ) -> Optional[Dict[str, Any]]:
        code = self._get_token_header(query)
        token = self.server.db.verify_token(code, touch=False)
        if not token:
            self._send_error_json("Valid access token required", HTTPStatus.UNAUTHORIZED)
            return None
        levels = {"viewer": 0, "contributor": 1, "owner": 2, "admin": 3}
        req_role = min_role or ("admin" if require_admin else "contributor")
        if levels.get(token["role"], 0) < levels.get(req_role, 1):
            self._send_error_json(f"{req_role.capitalize()} privileges required", HTTPStatus.FORBIDDEN)
            return None
        return token

    # ------------------------------------------------------------------
    # Static file serving
    # ------------------------------------------------------------------
    def _serve_file(self, root: Path, rel_path: str, cache_control: str = "no-cache") -> None:
        clean = rel_path.lstrip("/")
        if not clean:
            clean = "index.html"
        target = (root / clean).resolve()
        try:
            target.relative_to(root.resolve())
        except ValueError:
            self._send_error_json("Forbidden", HTTPStatus.FORBIDDEN)
            return
        if not target.is_file():
            self._send_error_json("Not found", HTTPStatus.NOT_FOUND)
            return
        mime, _ = mimetypes.guess_type(str(target))
        if not mime:
            mime = "application/octet-stream"
        if mime.startswith("text/") or mime in ("application/javascript", "application/json"):
            mime = f"{mime}; charset=utf-8"
        data = target.read_bytes()
        self._send_bytes(data, mime, extra_headers={"Cache-Control": cache_control})

    # ------------------------------------------------------------------
    # HTTP Methods
    # ------------------------------------------------------------------
    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        if path == "/api/tree":
            code = self._get_token_header(query)
            token = self.server.db.verify_token(code, touch=False)
            tree = self.server.db.get_tree_data()
            if not token:
                tree = self.server.db.redact_public_tree(tree)
            elif token["role"] != "admin" and token.get("scope_person_id"):
                allowed, _ = self.server.db.compute_branch_scope(
                    int(token["scope_person_id"]), tree["people"], tree["relationships"]
                )
                tree = self.server.db.redact_public_tree(tree, allowed_ids=allowed)
            self._send_json(tree)
            return

        if path == "/api/session":
            code = self._get_token_header(query)
            token = self.server.db.verify_token(code, touch=False)
            if not token:
                self._send_json({"authenticated": False, "role": "viewer", "label": "Guest", "scope_person_id": None})
            else:
                self._send_json(
                    {
                        "authenticated": True,
                        "role": token["role"],
                        "label": token["label"],
                        "token_id": token["id"],
                        "scope_person_id": token.get("scope_person_id"),
                    }
                )
            return

        if path == "/api/submissions":
            token = self._require_auth(query, require_admin=False)
            if not token:
                return
            status_filter = query.get("status", [None])[0]
            if token["role"] == "admin":
                subs = self.server.db.list_submissions(status=status_filter)
            else:
                subs = self.server.db.list_submissions(token_id=token["id"], status=status_filter)
            self._send_json({"submissions": subs})
            return

        if path == "/api/admin/tokens":
            token = self._require_auth(query, require_admin=True)
            if not token:
                return
            self._send_json({"tokens": self.server.db.list_tokens()})
            return

        if path == "/api/admin/export/json":
            token = self._require_auth(query, require_admin=True)
            if not token:
                return
            tree = self.server.db.get_tree_data()
            body = json.dumps(tree, indent=2, ensure_ascii=False).encode("utf-8")
            self._send_bytes(
                body,
                "application/json; charset=utf-8",
                extra_headers={
                    "Content-Disposition": 'attachment; filename="family-tree-backup.json"'
                },
            )
            return

        if path == "/api/admin/export/gedcom":
            token = self._require_auth(query, require_admin=True)
            if not token:
                return
            tree = self.server.db.get_tree_data()
            ged = export_gedcom(tree).encode("utf-8")
            self._send_bytes(
                ged,
                "text/plain; charset=utf-8",
                extra_headers={
                    "Content-Disposition": 'attachment; filename="family-tree.ged"'
                },
            )
            return

        if path.startswith("/uploads/"):
            rel = path[len("/uploads/") :]
            self._serve_file(UPLOADS_DIR, rel, cache_control="public, max-age=86400")
            return

        if path.startswith("/api/"):
            self._send_error_json("Endpoint not found", HTTPStatus.NOT_FOUND)
            return

        # Serve PWA static files
        self._serve_file(PUBLIC_DIR, path)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        try:
            body = self._read_json_body()
        except ValueError as e:
            self._send_error_json(str(e), HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
            return
        except Exception:
            self._send_error_json("Invalid JSON body", HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/auth/verify":
            code = str(body.get("token", "")).strip()
            token = self.server.db.verify_token(code, touch=True)
            if not token:
                self._send_error_json(
                    "Invalid or revoked access token", HTTPStatus.UNAUTHORIZED
                )
                return
            self._send_json(
                {
                    "authenticated": True,
                    "role": token["role"],
                    "label": token["label"],
                    "token_id": token["id"],
                    "scope_person_id": token.get("scope_person_id"),
                }
            )
            return

        if path == "/api/upload":
            token = self._require_auth(query, require_admin=False)
            if not token:
                return
            data_url = str(body.get("image_data", "")).strip()
            m = DATA_URL_RE.match(data_url)
            if not m:
                self._send_error_json("Invalid image data URL", HTTPStatus.BAD_REQUEST)
                return
            mime = m.group(1).lower()
            if mime not in ALLOWED_IMAGE_TYPES:
                self._send_error_json(
                    "Only JPEG, PNG, and WebP images are allowed", HTTPStatus.BAD_REQUEST
                )
                return
            try:
                raw = base64.b64decode(m.group(2), validate=True)
            except Exception:
                self._send_error_json("Corrupted base64 image data", HTTPStatus.BAD_REQUEST)
                return
            if len(raw) > MAX_UPLOAD_BYTES:
                self._send_error_json("Image exceeds 5 MB limit", HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                return
            ext = detect_image_ext(raw, mime)
            if not ext:
                self._send_error_json("Unsupported or invalid image format", HTTPStatus.BAD_REQUEST)
                return
            filename = f"{uuid.uuid4().hex}{ext}"
            out_path = UPLOADS_DIR / filename
            out_path.write_bytes(raw)
            self._send_json({"photo_url": f"/uploads/{filename}"}, HTTPStatus.CREATED)
            return

        if path == "/api/submissions":
            token = self._require_auth(query, require_admin=False)
            if not token:
                return
            action = str(body.get("action", "add_person")).strip()
            payload = body.get("payload", {})
            target_id = body.get("target_person_id")
            if target_id is not None and target_id != "":
                try:
                    target_id = int(target_id)
                except (TypeError, ValueError):
                    self._send_error_json("Invalid target_person_id", HTTPStatus.BAD_REQUEST)
                    return
            else:
                target_id = None
            try:
                self.server.db.assert_in_branch_scope(token, action, target_id, payload)
                sub = self.server.db.create_submission(token, action, payload, target_id)
                self._send_json({"submission": sub}, HTTPStatus.CREATED)
            except PermissionError as e:
                self._send_error_json(str(e), HTTPStatus.FORBIDDEN)
            except ValueError as e:
                self._send_error_json(str(e), HTTPStatus.BAD_REQUEST)
            return

        # Admin submission approve/reject
        m_sub = re.match(r"^/api/admin/submissions/(\d+)/(approve|reject)$", path)
        if m_sub:
            token = self._require_auth(query, require_admin=True)
            if not token:
                return
            sub_id = int(m_sub.group(1))
            decision = m_sub.group(2)
            admin_note = str(body.get("admin_note", ""))
            try:
                if decision == "approve":
                    override = body.get("payload")
                    sub, person = self.server.db.approve_submission(
                        sub_id, override_payload=override, admin_note=admin_note
                    )
                    self._send_json({"submission": sub, "person": person})
                else:
                    sub = self.server.db.reject_submission(sub_id, admin_note=admin_note)
                    self._send_json({"submission": sub})
            except ValueError as e:
                self._send_error_json(str(e), HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/admin/people":
            token = self._require_auth(query, min_role="owner")
            if not token:
                return
            try:
                self.server.db.assert_in_branch_scope(token, "add_person", None, body)
                person = self.server.db.create_person(body)
                self._send_json({"person": person}, HTTPStatus.CREATED)
            except PermissionError as e:
                self._send_error_json(str(e), HTTPStatus.FORBIDDEN)
            except ValueError as e:
                self._send_error_json(str(e), HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/admin/relationships":
            token = self._require_auth(query, require_admin=True)
            if not token:
                return
            try:
                rel = self.server.db.add_relationship(
                    str(body.get("type", "")),
                    int(body.get("person1_id")),
                    int(body.get("person2_id")),
                )
                self._send_json({"relationship": rel}, HTTPStatus.CREATED)
            except (TypeError, ValueError) as e:
                self._send_error_json(str(e), HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/admin/tokens":
            token = self._require_auth(query, require_admin=True)
            if not token:
                return
            try:
                created = self.server.db.create_token(
                    label=str(body.get("label", "")),
                    role=str(body.get("role", "contributor")),
                    custom_code=str(body.get("token_code", "")),
                    scope_person_id=body.get("scope_person_id"),
                )
                self._send_json({"token": created}, HTTPStatus.CREATED)
            except Exception as e:
                self._send_error_json(str(e), HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/admin/reset":
            token = self._require_auth(query, require_admin=True)
            if not token:
                return
            self.server.db.reset_tree_data()
            self._send_json({"ok": True})
            return

        self._send_error_json("Endpoint not found", HTTPStatus.NOT_FOUND)

    def do_PUT(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        try:
            body = self._read_json_body()
        except Exception:
            self._send_error_json("Invalid JSON body", HTTPStatus.BAD_REQUEST)
            return

        m_person = re.match(r"^/api/admin/people/(\d+)$", path)
        if m_person:
            token = self._require_auth(query, min_role="owner")
            if not token:
                return
            person_id = int(m_person.group(1))
            try:
                self.server.db.assert_in_branch_scope(token, "edit_person", person_id, body)
                updated = self.server.db.update_person(person_id, body)
                if not updated:
                    self._send_error_json("Person not found", HTTPStatus.NOT_FOUND)
                    return
                self._send_json({"person": updated})
            except PermissionError as e:
                self._send_error_json(str(e), HTTPStatus.FORBIDDEN)
            except ValueError as e:
                self._send_error_json(str(e), HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/admin/settings":
            token = self._require_auth(query, require_admin=True)
            if not token:
                return
            settings = self.server.db.update_settings(body)
            self._send_json({"settings": settings})
            return

        self._send_error_json("Endpoint not found", HTTPStatus.NOT_FOUND)

    def do_PATCH(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        try:
            body = self._read_json_body()
        except Exception:
            self._send_error_json("Invalid JSON body", HTTPStatus.BAD_REQUEST)
            return

        m_tok = re.match(r"^/api/admin/tokens/(\d+)$", path)
        if m_tok:
            token = self._require_auth(query, require_admin=True)
            if not token:
                return
            tok_id = int(m_tok.group(1))
            is_active = body.get("is_active") if "is_active" in body else None
            label = body.get("label") if "label" in body else None
            role = body.get("role") if "role" in body else None
            scope_arg = body.get("scope_person_id") if "scope_person_id" in body else ...
            try:
                updated = self.server.db.update_token(
                    tok_id, is_active=is_active, label=label, role=role, scope_person_id=scope_arg
                )
            except ValueError as e:
                self._send_error_json(str(e), HTTPStatus.BAD_REQUEST)
                return
            if not updated:
                self._send_error_json("Token not found", HTTPStatus.NOT_FOUND)
                return
            self._send_json({"token": updated})
            return

        self._send_error_json("Endpoint not found", HTTPStatus.NOT_FOUND)

    def do_DELETE(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        m_person = re.match(r"^/api/admin/people/(\d+)$", path)
        if m_person:
            token = self._require_auth(query, min_role="owner")
            if not token:
                return
            pid = int(m_person.group(1))
            try:
                self.server.db.assert_in_branch_scope(token, "delete_person", pid)
            except PermissionError as e:
                self._send_error_json(str(e), HTTPStatus.FORBIDDEN)
                return
            deleted = self.server.db.delete_person(pid)
            if not deleted:
                self._send_error_json("Person not found", HTTPStatus.NOT_FOUND)
                return
            self._send_json({"ok": True})
            return

        m_rel = re.match(r"^/api/admin/relationships/(\d+)$", path)
        if m_rel:
            token = self._require_auth(query, min_role="owner")
            if not token:
                return
            rid = int(m_rel.group(1))
            try:
                self.server.db.assert_in_branch_scope(token, "delete_relationship", rid)
            except PermissionError as e:
                self._send_error_json(str(e), HTTPStatus.FORBIDDEN)
                return
            deleted = self.server.db.delete_relationship(rid)
            if not deleted:
                self._send_error_json("Relationship not found", HTTPStatus.NOT_FOUND)
                return
            self._send_json({"ok": True})
            return

        self._send_error_json("Endpoint not found", HTTPStatus.NOT_FOUND)


def create_server(host: str = "127.0.0.1", port: int = 8080, db_path: Optional[Path] = None) -> FamilyHTTPServer:
    db = FamilyDB(db_path=db_path)
    return FamilyHTTPServer((host, port), FamilyRequestHandler, db)


def main() -> None:
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8080"))
    server = create_server(host=host, port=port)
    tokens = server.db.list_tokens()
    print(f"Family Archive PWA running at http://{host}:{port}")
    for t in tokens:
        if t["is_active"]:
            print(f"  [{t['role'].upper()}] {t['label']}: {t['token_code']}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
        server.server_close()


if __name__ == "__main__":
    main()
