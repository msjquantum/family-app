import json
import os
import secrets
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
UPLOADS_DIR = BASE_DIR / "uploads"
DEFAULT_DB_PATH = DATA_DIR / "family_tree.db"


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def generate_token_code(label: str = "") -> str:
    """Generate a readable, WhatsApp-friendly access code like RAJESH-4829."""
    cleaned = "".join(ch for ch in label.upper() if ch.isalnum())[:8]
    prefix = cleaned if cleaned else "FAMILY"
    suffix = f"{secrets.randbelow(9000) + 1000}"
    return f"{prefix}-{suffix}"


class FamilyDB:
    def __init__(self, db_path: Optional[Path] = None):
        self.db_path = Path(db_path) if db_path else DEFAULT_DB_PATH
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
        self.init_db()

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def init_db(self) -> None:
        with self.connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS people (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    full_name TEXT NOT NULL,
                    maiden_name TEXT DEFAULT '',
                    gender TEXT DEFAULT '',
                    birth_year TEXT DEFAULT '',
                    death_year TEXT DEFAULT '',
                    marriage_date TEXT DEFAULT '',
                    is_living INTEGER DEFAULT 0,
                    birthplace TEXT DEFAULT '',
                    branch TEXT DEFAULT '',
                    bio TEXT DEFAULT '',
                    photo_url TEXT DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS relationships (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    type TEXT NOT NULL CHECK(type IN ('parent_child', 'spouse')),
                    person1_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
                    person2_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
                    UNIQUE(type, person1_id, person2_id)
                );

                CREATE TABLE IF NOT EXISTS tokens (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    token_code TEXT UNIQUE NOT NULL,
                    label TEXT NOT NULL,
                    role TEXT NOT NULL CHECK(role IN ('viewer', 'contributor', 'owner', 'admin')),
                    is_active INTEGER DEFAULT 1,
                    scope_person_id INTEGER DEFAULT NULL,
                    created_at TEXT NOT NULL,
                    last_used_at TEXT DEFAULT ''
                );

                CREATE TABLE IF NOT EXISTS submissions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    token_id INTEGER REFERENCES tokens(id) ON DELETE SET NULL,
                    submitter_label TEXT NOT NULL,
                    action TEXT NOT NULL CHECK(action IN ('add_person', 'edit_person')),
                    target_person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
                    payload_json TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
                    admin_note TEXT DEFAULT '',
                    created_at TEXT NOT NULL,
                    reviewed_at TEXT DEFAULT ''
                );
                """
            )

            # Ensure marriage_date exists on older local SQLite DBs
            cols = {r["name"] for r in conn.execute("PRAGMA table_info(people)").fetchall()}
            if "marriage_date" not in cols:
                conn.execute("ALTER TABLE people ADD COLUMN marriage_date TEXT DEFAULT ''")

            # Ensure scope_person_id exists on older local SQLite DBs
            tok_cols = {r["name"] for r in conn.execute("PRAGMA table_info(tokens)").fetchall()}
            if "scope_person_id" not in tok_cols:
                conn.execute("ALTER TABLE tokens ADD COLUMN scope_person_id INTEGER DEFAULT NULL")

            # Seed default settings
            defaults = {
                "site_title": "Our Family Archive",
                "site_subtitle": "A living chronicle of our family lineage, stories & photographs",
            }
            for k, v in defaults.items():
                conn.execute(
                    "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)", (k, v)
                )

            # Seed default tokens if none exist
            token_count = conn.execute("SELECT COUNT(*) FROM tokens").fetchone()[0]
            if token_count == 0:
                now = utc_now()
                admin_code = os.environ.get("FAMILY_ADMIN_TOKEN", "ADMIN-FAMILY-2026").strip()
                conn.execute(
                    "INSERT INTO tokens (token_code, label, role, is_active, created_at) VALUES (?, ?, 'admin', 1, ?)",
                    (admin_code, "Family Admin", now),
                )
                conn.execute(
                    "INSERT INTO tokens (token_code, label, role, is_active, created_at) VALUES (?, ?, 'contributor', 1, ?)",
                    ("FAMILY-EDIT-2026", "Sample Contributor (Uncle Rajesh)", now),
                )

            # Seed sample 4-generation tree if empty
            people_count = conn.execute("SELECT COUNT(*) FROM people").fetchone()[0]
            if people_count == 0:
                self._seed_sample_data(conn)

    def _seed_sample_data(self, conn: sqlite3.Connection) -> None:
        now = utc_now()
        sample_people = [
            ("Harishankar Sharma", "", "male", "1922", "1998", 0, "Jaipur", "Founding Generation",
             "School headmaster and avid letter writer whose notebooks preserved many early family dates."),
            ("Kamla Devi", "Verma", "female", "1926", "2006", 0, "Ajmer", "Founding Generation",
             "Known across the extended family for her warmth, hospitality, and heirloom recipes."),
            ("Devendra Sharma", "", "male", "1948", "2021", 0, "Jaipur", "Elder Branch",
             "Civil engineer who helped build bridges across Rajasthan and loved photography."),
            ("Sunita Sharma", "Joshi", "female", "1952", "", 1, "Udaipur", "Elder Branch",
             "Retired botanist and keeper of the family's vintage photo albums."),
            ("Meera Gupta", "Sharma", "female", "1954", "", 1, "Jaipur", "Maternal Branch",
             "Classical music teacher and family historian with vivid memories of the 1960s."),
            ("Ramesh Gupta", "", "male", "1951", "", 1, "Delhi", "Maternal Branch",
             "Architect and enthusiastic storyteller at every family reunion."),
            ("Rajesh Sharma", "", "male", "1976", "", 1, "Jaipur", "Elder Branch",
             "Software lead living in Pune; actively collecting stories from cousins."),
            ("Ananya Sharma", "Kulkarni", "female", "1979", "", 1, "Pune", "Elder Branch",
             "Pediatrician and amateur genealogist."),
            ("Vikram Gupta", "", "male", "1981", "", 1, "Delhi", "Maternal Branch",
             "Documentary filmmaker recording oral histories of the elders."),
            ("Aarav Sharma", "", "male", "2006", "", 1, "Pune", "Next Generation",
             "University student studying history and digitizing old prints."),
            ("Diya Sharma", "", "female", "2010", "", 1, "Pune", "Next Generation",
             "Loves sketching portraits of great-grandparents from old photographs."),
        ]

        ids: List[int] = []
        for p in sample_people:
            cur = conn.execute(
                """
                INSERT INTO people (
                    full_name, maiden_name, gender, birth_year, death_year,
                    is_living, birthplace, branch, bio, photo_url, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)
                """,
                (*p, now, now),
            )
            ids.append(cur.lastrowid)

        # Unpack IDs for clarity
        (harishankar, kamla, devendra, sunita, meera, ramesh,
         rajesh, ananya, vikram, aarav, diya) = ids

        rels = [
            # Spouses
            ("spouse", harishankar, kamla),
            ("spouse", devendra, sunita),
            ("spouse", meera, ramesh),
            ("spouse", rajesh, ananya),
            # Gen 1 -> Gen 2
            ("parent_child", harishankar, devendra),
            ("parent_child", kamla, devendra),
            ("parent_child", harishankar, meera),
            ("parent_child", kamla, meera),
            # Gen 2 -> Gen 3
            ("parent_child", devendra, rajesh),
            ("parent_child", sunita, rajesh),
            ("parent_child", meera, vikram),
            ("parent_child", ramesh, vikram),
            # Gen 3 -> Gen 4
            ("parent_child", rajesh, aarav),
            ("parent_child", ananya, aarav),
            ("parent_child", rajesh, diya),
            ("parent_child", ananya, diya),
        ]
        for rtype, p1, p2 in rels:
            if rtype == "spouse" and p1 > p2:
                p1, p2 = p2, p1
            conn.execute(
                "INSERT OR IGNORE INTO relationships (type, person1_id, person2_id) VALUES (?, ?, ?)",
                (rtype, p1, p2),
            )

        # Add one sample pending submission so the Admin Queue is immediately demonstrable
        contrib = conn.execute(
            "SELECT id, label FROM tokens WHERE role = 'contributor' LIMIT 1"
        ).fetchone()
        if contrib:
            sample_payload = {
                "full_name": "Kavita Sharma",
                "maiden_name": "",
                "gender": "female",
                "birth_year": "1980",
                "death_year": "",
                "is_living": 1,
                "birthplace": "Jaipur",
                "branch": "Elder Branch",
                "bio": "Younger sister of Rajesh; teaches literature in Bengaluru.",
                "photo_url": "",
                "relation_type": "child_of",
                "related_person_id": devendra,
                "second_parent_id": sunita,
            }
            conn.execute(
                """
                INSERT INTO submissions (
                    token_id, submitter_label, action, target_person_id,
                    payload_json, status, admin_note, created_at
                ) VALUES (?, ?, 'add_person', NULL, ?, 'pending', '', ?)
                """,
                (contrib["id"], contrib["label"], json.dumps(sample_payload), now),
            )

    # ------------------------------------------------------------------
    # Settings & Public Tree
    # ------------------------------------------------------------------
    def get_settings(self) -> Dict[str, str]:
        with self.connect() as conn:
            rows = conn.execute("SELECT key, value FROM settings").fetchall()
            return {r["key"]: r["value"] for r in rows}

    def update_settings(self, updates: Dict[str, str]) -> Dict[str, str]:
        allowed = {"site_title", "site_subtitle"}
        with self.connect() as conn:
            for k, v in updates.items():
                if k in allowed and isinstance(v, str):
                    conn.execute(
                        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (k, v.strip()),
                    )
        return self.get_settings()

    def get_tree_data(self) -> Dict[str, Any]:
        with self.connect() as conn:
            people = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM people ORDER BY CASE WHEN birth_year = '' THEN '9999' ELSE birth_year END, id"
                ).fetchall()
            ]
            relationships = [
                dict(r)
                for r in conn.execute("SELECT * FROM relationships ORDER BY id").fetchall()
            ]
            settings = {
                r["key"]: r["value"]
                for r in conn.execute("SELECT key, value FROM settings").fetchall()
            }
            return {
                "settings": settings,
                "people": people,
                "relationships": relationships,
            }

    @staticmethod
    def _mask_first_name(name: str) -> str:
        trimmed = str(name or "").strip()
        if not trimmed:
            return ""
        parts = trimmed.split()
        first = parts[0]
        if len(first) == 2 and first[0].isalpha() and first[1] == ".":
            masked_first = first
        else:
            masked_first = f"{first[0].upper()}."
        if len(parts) == 1:
            return masked_first
        return " ".join([masked_first, *parts[1:]])

    @staticmethod
    def compute_branch_scope(
        anchor_id: int, people: List[Dict[str, Any]], relationships: List[Dict[str, Any]]
    ) -> Tuple[set, set]:
        """Return (allowed_ids, descendants_and_self) for a branch anchored at anchor_id."""
        id_num = int(anchor_id)
        by_id = {int(p["id"]) for p in people}
        if not id_num or id_num not in by_id:
            return set(), set()

        parents_of: Dict[int, List[int]] = {pid: [] for pid in by_id}
        children_of: Dict[int, List[int]] = {pid: [] for pid in by_id}
        spouses_of: Dict[int, List[int]] = {pid: [] for pid in by_id}

        for r in relationships:
            p1, p2 = int(r["person1_id"]), int(r["person2_id"])
            if p1 not in by_id or p2 not in by_id:
                continue
            if r["type"] == "parent_child":
                parents_of[p2].append(p1)
                children_of[p1].append(p2)
            elif r["type"] == "spouse":
                spouses_of[p1].append(p2)
                spouses_of[p2].append(p1)

        # 1. Anchor + descendants below it + their direct spouses
        descendants_and_self = {id_num}
        down_q = [id_num]
        while down_q:
            cur = down_q.pop(0)
            for cid in children_of[cur]:
                if cid not in descendants_and_self:
                    descendants_and_self.add(cid)
                    down_q.append(cid)
        for pid in list(descendants_and_self):
            for sid in spouses_of[pid]:
                descendants_and_self.add(sid)

        # 2. Ancestors above anchor + their direct spouses (never walk down -> excludes parallel branches)
        ancestors: set = set()
        visited_up = {id_num}
        up_q = [id_num]
        while up_q:
            cur = up_q.pop(0)
            for pid in parents_of[cur]:
                if pid not in visited_up:
                    visited_up.add(pid)
                    ancestors.add(pid)
                    up_q.append(pid)
        for pid in list(ancestors):
            for sid in spouses_of[pid]:
                ancestors.add(sid)

        return descendants_and_self | ancestors, descendants_and_self

    def assert_in_branch_scope(
        self,
        token: Dict[str, Any],
        action_type: str,
        target_person_id: Optional[int] = None,
        data: Optional[Dict[str, Any]] = None,
    ) -> None:
        if token.get("role") == "admin":
            return
        scope_id = token.get("scope_person_id")
        if not scope_id:
            return
        scope_id = int(scope_id)
        tree = self.get_tree_data()
        allowed, desc = self.compute_branch_scope(
            scope_id, tree["people"], tree["relationships"]
        )

        if action_type in ("edit_person", "delete_person"):
            if not target_person_id or int(target_person_id) not in allowed:
                raise PermissionError("Outside your assigned branch scope")
            return

        if action_type == "delete_relationship":
            with self.connect() as conn:
                rel = conn.execute(
                    "SELECT person1_id, person2_id FROM relationships WHERE id = ?",
                    (target_person_id,),
                ).fetchone()
            if rel and (int(rel["person1_id"]) not in allowed or int(rel["person2_id"]) not in allowed):
                raise PermissionError("Outside your assigned branch scope")
            return

        if action_type == "add_person":
            payload = data or {}
            rel_type = str(payload.get("relation_type", "")).strip()
            rel_id = payload.get("related_person_id")
            try:
                rel_id_num = int(rel_id) if rel_id not in (None, "") else 0
            except (TypeError, ValueError):
                rel_id_num = 0
            if not rel_id_num or rel_id_num not in allowed:
                raise PermissionError("Must link new member to a relative inside your assigned branch")
            if rel_type in ("child_of", "son_of", "daughter_of") and rel_id_num not in desc:
                raise PermissionError("Cannot add a child under an ancestor above your branch anchor (parallel branch)")
            if rel_type in ("sibling_of", "brother_of", "sister_of") and (rel_id_num not in desc or rel_id_num == scope_id):
                raise PermissionError("Cannot add a sibling in a parallel branch")

    @classmethod
    def redact_public_tree(
        cls, tree_data: Dict[str, Any], allowed_ids: Optional[set] = None
    ) -> Dict[str, Any]:
        people = tree_data.get("people") or []
        relationships = tree_data.get("relationships") or []
        if not people:
            return tree_data

        ids = {p["id"] for p in people}
        gen = {p["id"]: 0 for p in people}

        for _ in range(len(people) + 2):
            changed = False
            for r in relationships:
                p1, p2 = r["person1_id"], r["person2_id"]
                if p1 not in ids or p2 not in ids:
                    continue
                if r["type"] == "parent_child":
                    if gen[p2] < gen[p1] + 1:
                        gen[p2] = gen[p1] + 1
                        changed = True
                elif r["type"] == "spouse":
                    m = max(gen[p1], gen[p2])
                    if gen[p1] != m:
                        gen[p1] = m
                        changed = True
                    if gen[p2] != m:
                        gen[p2] = m
                        changed = True
            if not changed:
                break

        max_gen = max(gen.values()) if gen else 0
        redacted_people = []
        for p in people:
            if allowed_ids is not None and int(p["id"]) in allowed_ids:
                redacted_people.append(dict(p))
                continue
            g = gen.get(p["id"], 0)
            copy = dict(p)
            if g >= max_gen - 3:
                copy["full_name"] = cls._mask_first_name(copy.get("full_name", ""))
                copy["birth_year"] = ""
            if g >= max_gen - 2:
                copy["photo_url"] = ""
            redacted_people.append(copy)

        return {
            "settings": tree_data.get("settings", {}),
            "people": redacted_people,
            "relationships": relationships,
        }

    # ------------------------------------------------------------------
    # Auth / Tokens
    # ------------------------------------------------------------------
    def verify_token(self, token_code: str, touch: bool = True) -> Optional[Dict[str, Any]]:
        if not token_code:
            return None
        code = token_code.strip()
        with self.connect() as conn:
            row = conn.execute(
                "SELECT * FROM tokens WHERE token_code = ? AND is_active = 1", (code,)
            ).fetchone()
            if not row:
                return None
            if touch:
                conn.execute(
                    "UPDATE tokens SET last_used_at = ? WHERE id = ?",
                    (utc_now(), row["id"]),
                )
            return dict(row)

    def list_tokens(self) -> List[Dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT * FROM tokens ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'owner' THEN 1 WHEN 'contributor' THEN 2 WHEN 'viewer' THEN 3 ELSE 4 END, id DESC"
            ).fetchall()
            return [dict(r) for r in rows]

    def create_token(
        self,
        label: str,
        role: str = "contributor",
        custom_code: str = "",
        scope_person_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        label = label.strip()
        if not label:
            raise ValueError("Token label is required")
        if role not in ("viewer", "contributor", "owner", "admin"):
            raise ValueError("Role must be 'viewer', 'contributor', 'owner', or 'admin'")

        clean_scope = int(scope_person_id) if (role != "admin" and scope_person_id) else None
        code = custom_code.strip().upper() if custom_code and custom_code.strip() else ""
        now = utc_now()
        with self.connect() as conn:
            if not code:
                for _ in range(10):
                    candidate = generate_token_code(label)
                    exists = conn.execute(
                        "SELECT 1 FROM tokens WHERE token_code = ?", (candidate,)
                    ).fetchone()
                    if not exists:
                        code = candidate
                        break
            cur = conn.execute(
                "INSERT INTO tokens (token_code, label, role, is_active, scope_person_id, created_at) VALUES (?, ?, ?, 1, ?, ?)",
                (code, label, role, clean_scope, now),
            )
            row = conn.execute(
                "SELECT * FROM tokens WHERE id = ?", (cur.lastrowid,)
            ).fetchone()
            return dict(row)

    def update_token(
        self,
        token_id: int,
        is_active: Optional[bool] = None,
        label: Optional[str] = None,
        role: Optional[str] = None,
        scope_person_id: Any = ...,
    ) -> Optional[Dict[str, Any]]:
        if role is not None and role not in ("viewer", "contributor", "owner", "admin"):
            raise ValueError("Role must be 'viewer', 'contributor', 'owner', or 'admin'")
        with self.connect() as conn:
            row = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
            if not row:
                return None
            new_active = row["is_active"] if is_active is None else (1 if is_active else 0)
            new_label = row["label"] if label is None else label.strip() or row["label"]
            new_role = row["role"] if role is None else role
            if scope_person_id is ...:
                new_scope = row["scope_person_id"]
            else:
                new_scope = int(scope_person_id) if scope_person_id else None
            if new_role == "admin":
                new_scope = None
            conn.execute(
                "UPDATE tokens SET is_active = ?, label = ?, role = ?, scope_person_id = ? WHERE id = ?",
                (new_active, new_label, new_role, new_scope, token_id),
            )
            updated = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
            return dict(updated)

    # ------------------------------------------------------------------
    # People & Relationships (Direct Admin Operations)
    # ------------------------------------------------------------------
    def _clean_person_fields(self, data: Dict[str, Any]) -> Dict[str, Any]:
        full_name = str(data.get("full_name", "")).strip()
        if not full_name:
            raise ValueError("Full name is required")
        gender = str(data.get("gender", "")).strip().lower()
        if gender not in ("male", "female", "other", ""):
            gender = ""
        is_living = 1 if data.get("is_living") in (1, True, "1", "true", "True") else 0
        death_year = str(data.get("death_year", "")).strip()
        if death_year:
            is_living = 0
        return {
            "full_name": full_name,
            "maiden_name": str(data.get("maiden_name", "")).strip(),
            "gender": gender,
            "birth_year": str(data.get("birth_year", "")).strip(),
            "death_year": death_year,
            "marriage_date": str(data.get("marriage_date", "")).strip(),
            "is_living": is_living,
            "birthplace": str(data.get("birthplace", "")).strip(),
            "branch": str(data.get("branch", "")).strip(),
            "bio": str(data.get("bio", "")).strip(),
            "photo_url": str(data.get("photo_url", "")).strip(),
        }

    def _apply_optional_link(
        self, conn: sqlite3.Connection, new_person_id: int, payload: Dict[str, Any]
    ) -> None:
        rel_type = str(payload.get("relation_type", "")).strip()
        related_id = payload.get("related_person_id")
        if not rel_type or not related_id:
            return
        try:
            related_id = int(related_id)
        except (TypeError, ValueError):
            return
        if related_id == new_person_id:
            return
        exists = conn.execute("SELECT 1 FROM people WHERE id = ?", (related_id,)).fetchone()
        if not exists:
            return

        if rel_type in ("child_of", "son_of", "daughter_of"):
            conn.execute(
                "INSERT OR IGNORE INTO relationships (type, person1_id, person2_id) VALUES ('parent_child', ?, ?)",
                (related_id, new_person_id),
            )
            second_parent = payload.get("second_parent_id")
            if second_parent:
                try:
                    sp_id = int(second_parent)
                    if sp_id != new_person_id and sp_id != related_id:
                        conn.execute(
                            "INSERT OR IGNORE INTO relationships (type, person1_id, person2_id) VALUES ('parent_child', ?, ?)",
                            (sp_id, new_person_id),
                        )
                except (TypeError, ValueError):
                    pass
        elif rel_type in ("parent_of", "father_of", "mother_of"):
            conn.execute(
                "INSERT OR IGNORE INTO relationships (type, person1_id, person2_id) VALUES ('parent_child', ?, ?)",
                (new_person_id, related_id),
            )
        elif rel_type in ("spouse_of", "wife_of", "husband_of"):
            p1, p2 = sorted((new_person_id, related_id))
            conn.execute(
                "INSERT OR IGNORE INTO relationships (type, person1_id, person2_id) VALUES ('spouse', ?, ?)",
                (p1, p2),
            )
        elif rel_type in ("sibling_of", "brother_of", "sister_of"):
            parent_rows = conn.execute(
                "SELECT person1_id FROM relationships WHERE type = 'parent_child' AND person2_id = ?",
                (related_id,),
            ).fetchall()
            for prow in parent_rows:
                conn.execute(
                    "INSERT OR IGNORE INTO relationships (type, person1_id, person2_id) VALUES ('parent_child', ?, ?)",
                    (prow["person1_id"], new_person_id),
                )

    def create_person(self, data: Dict[str, Any]) -> Dict[str, Any]:
        fields = self._clean_person_fields(data)
        now = utc_now()
        with self.connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO people (
                    full_name, maiden_name, gender, birth_year, death_year,
                    marriage_date, is_living, birthplace, branch, bio, photo_url, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    fields["full_name"],
                    fields["maiden_name"],
                    fields["gender"],
                    fields["birth_year"],
                    fields["death_year"],
                    fields["marriage_date"],
                    fields["is_living"],
                    fields["birthplace"],
                    fields["branch"],
                    fields["bio"],
                    fields["photo_url"],
                    now,
                    now,
                ),
            )
            person_id = cur.lastrowid
            self._apply_optional_link(conn, person_id, data)
            row = conn.execute("SELECT * FROM people WHERE id = ?", (person_id,)).fetchone()
            return dict(row)

    def update_person(self, person_id: int, data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        with self.connect() as conn:
            existing = conn.execute("SELECT * FROM people WHERE id = ?", (person_id,)).fetchone()
            if not existing:
                return None
            merged = dict(existing)
            for key in (
                "full_name",
                "maiden_name",
                "gender",
                "birth_year",
                "death_year",
                "marriage_date",
                "is_living",
                "birthplace",
                "branch",
                "bio",
                "photo_url",
            ):
                if key in data:
                    merged[key] = data[key]
            fields = self._clean_person_fields(merged)
            now = utc_now()
            conn.execute(
                """
                UPDATE people SET
                    full_name = ?, maiden_name = ?, gender = ?, birth_year = ?,
                    death_year = ?, marriage_date = ?, is_living = ?, birthplace = ?, branch = ?,
                    bio = ?, photo_url = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    fields["full_name"],
                    fields["maiden_name"],
                    fields["gender"],
                    fields["birth_year"],
                    fields["death_year"],
                    fields["marriage_date"],
                    fields["is_living"],
                    fields["birthplace"],
                    fields["branch"],
                    fields["bio"],
                    fields["photo_url"],
                    now,
                    person_id,
                ),
            )
            self._apply_optional_link(conn, person_id, data)
            row = conn.execute("SELECT * FROM people WHERE id = ?", (person_id,)).fetchone()
            return dict(row)

    def delete_person(self, person_id: int) -> bool:
        with self.connect() as conn:
            cur = conn.execute("DELETE FROM people WHERE id = ?", (person_id,))
            return cur.rowcount > 0

    def add_relationship(self, rel_type: str, person1_id: int, person2_id: int) -> Dict[str, Any]:
        if rel_type not in ("parent_child", "spouse"):
            raise ValueError("Invalid relationship type")
        if person1_id == person2_id:
            raise ValueError("Cannot link a person to themselves")
        if rel_type == "spouse" and person1_id > person2_id:
            person1_id, person2_id = person2_id, person1_id
        with self.connect() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO relationships (type, person1_id, person2_id) VALUES (?, ?, ?)",
                (rel_type, person1_id, person2_id),
            )
            row = conn.execute(
                "SELECT * FROM relationships WHERE type = ? AND person1_id = ? AND person2_id = ?",
                (rel_type, person1_id, person2_id),
            ).fetchone()
            return dict(row)

    def delete_relationship(self, rel_id: int) -> bool:
        with self.connect() as conn:
            cur = conn.execute("DELETE FROM relationships WHERE id = ?", (rel_id,))
            return cur.rowcount > 0

    # ------------------------------------------------------------------
    # Contributor Submissions & Moderation Queue
    # ------------------------------------------------------------------
    def create_submission(
        self,
        token: Dict[str, Any],
        action: str,
        payload: Dict[str, Any],
        target_person_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        if action not in ("add_person", "edit_person"):
            raise ValueError("Action must be 'add_person' or 'edit_person'")
        if action == "add_person":
            self._clean_person_fields(payload)
        elif action == "edit_person":
            if not target_person_id:
                raise ValueError("target_person_id is required for edit_person")
            if "full_name" in payload and not str(payload["full_name"]).strip():
                raise ValueError("Full name cannot be empty")

        now = utc_now()
        with self.connect() as conn:
            if target_person_id:
                exists = conn.execute(
                    "SELECT 1 FROM people WHERE id = ?", (target_person_id,)
                ).fetchone()
                if not exists:
                    raise ValueError("Target person not found")
            cur = conn.execute(
                """
                INSERT INTO submissions (
                    token_id, submitter_label, action, target_person_id,
                    payload_json, status, admin_note, created_at
                ) VALUES (?, ?, ?, ?, ?, 'pending', '', ?)
                """,
                (
                    token["id"],
                    token["label"],
                    action,
                    target_person_id,
                    json.dumps(payload),
                    now,
                ),
            )
            row = conn.execute(
                "SELECT * FROM submissions WHERE id = ?", (cur.lastrowid,)
            ).fetchone()
            return self._format_submission(row)

    def _format_submission(self, row: sqlite3.Row) -> Dict[str, Any]:
        d = dict(row)
        try:
            d["payload"] = json.loads(d.pop("payload_json"))
        except Exception:
            d["payload"] = {}
        return d

    def list_submissions(
        self,
        token_id: Optional[int] = None,
        status: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        query = "SELECT * FROM submissions WHERE 1=1"
        params: List[Any] = []
        if token_id is not None:
            query += " AND token_id = ?"
            params.append(token_id)
        if status and status in ("pending", "approved", "rejected"):
            query += " AND status = ?"
            params.append(status)
        query += " ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, id DESC"
        with self.connect() as conn:
            rows = conn.execute(query, params).fetchall()
            return [self._format_submission(r) for r in rows]

    def approve_submission(
        self,
        submission_id: int,
        override_payload: Optional[Dict[str, Any]] = None,
        admin_note: str = "",
    ) -> Tuple[Dict[str, Any], Optional[Dict[str, Any]]]:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT * FROM submissions WHERE id = ?", (submission_id,)
            ).fetchone()
            if not row:
                raise ValueError("Submission not found")
            if row["status"] != "pending":
                raise ValueError("Submission has already been reviewed")

            payload = override_payload if override_payload is not None else json.loads(row["payload_json"])
            action = row["action"]
            result_person: Optional[Dict[str, Any]] = None

            if action == "add_person":
                fields = self._clean_person_fields(payload)
                now = utc_now()
                cur = conn.execute(
                    """
                    INSERT INTO people (
                        full_name, maiden_name, gender, birth_year, death_year,
                        marriage_date, is_living, birthplace, branch, bio, photo_url, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        fields["full_name"],
                        fields["maiden_name"],
                        fields["gender"],
                        fields["birth_year"],
                        fields["death_year"],
                        fields["marriage_date"],
                        fields["is_living"],
                        fields["birthplace"],
                        fields["branch"],
                        fields["bio"],
                        fields["photo_url"],
                        now,
                        now,
                    ),
                )
                person_id = cur.lastrowid
                self._apply_optional_link(conn, person_id, payload)
                result_person = dict(
                    conn.execute("SELECT * FROM people WHERE id = ?", (person_id,)).fetchone()
                )
            elif action == "edit_person":
                target_id = row["target_person_id"]
                existing = conn.execute(
                    "SELECT * FROM people WHERE id = ?", (target_id,)
                ).fetchone()
                if not existing:
                    raise ValueError("Target person no longer exists")
                merged = dict(existing)
                for key in (
                    "full_name",
                    "maiden_name",
                    "gender",
                    "birth_year",
                    "death_year",
                    "marriage_date",
                    "is_living",
                    "birthplace",
                    "branch",
                    "bio",
                    "photo_url",
                ):
                    if key in payload and payload[key] is not None:
                        # Keep existing photo if edit didn't upload a new one unless explicitly removed
                        if key == "photo_url" and payload[key] == "" and existing["photo_url"] and not payload.get("remove_photo"):
                            continue
                        merged[key] = payload[key]
                fields = self._clean_person_fields(merged)
                now = utc_now()
                conn.execute(
                    """
                    UPDATE people SET
                        full_name = ?, maiden_name = ?, gender = ?, birth_year = ?,
                        death_year = ?, marriage_date = ?, is_living = ?, birthplace = ?, branch = ?,
                        bio = ?, photo_url = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        fields["full_name"],
                        fields["maiden_name"],
                        fields["gender"],
                        fields["birth_year"],
                        fields["death_year"],
                        fields["marriage_date"],
                        fields["is_living"],
                        fields["birthplace"],
                        fields["branch"],
                        fields["bio"],
                        fields["photo_url"],
                        now,
                        target_id,
                    ),
                )
                self._apply_optional_link(conn, target_id, payload)
                result_person = dict(
                    conn.execute("SELECT * FROM people WHERE id = ?", (target_id,)).fetchone()
                )

            conn.execute(
                """
                UPDATE submissions
                SET status = 'approved', payload_json = ?, admin_note = ?, reviewed_at = ?
                WHERE id = ?
                """,
                (json.dumps(payload), admin_note.strip(), utc_now(), submission_id),
            )
            updated_sub = conn.execute(
                "SELECT * FROM submissions WHERE id = ?", (submission_id,)
            ).fetchone()
            return self._format_submission(updated_sub), result_person

    def reject_submission(self, submission_id: int, admin_note: str = "") -> Dict[str, Any]:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT * FROM submissions WHERE id = ?", (submission_id,)
            ).fetchone()
            if not row:
                raise ValueError("Submission not found")
            if row["status"] != "pending":
                raise ValueError("Submission has already been reviewed")
            conn.execute(
                "UPDATE submissions SET status = 'rejected', admin_note = ?, reviewed_at = ? WHERE id = ?",
                (admin_note.strip(), utc_now(), submission_id),
            )
            updated = conn.execute(
                "SELECT * FROM submissions WHERE id = ?", (submission_id,)
            ).fetchone()
            return self._format_submission(updated)

    def reset_tree_data(self) -> None:
        """Clear all people, relationships, and submissions while keeping tokens & settings."""
        with self.connect() as conn:
            conn.execute("DELETE FROM submissions")
            conn.execute("DELETE FROM relationships")
            conn.execute("DELETE FROM people")
