from collections import defaultdict
from typing import Any, Dict, List, Tuple


def _escape_gedcom(text: str) -> str:
    return (text or "").replace("\r\n", " ").replace("\n", " ").strip()


def _format_gedcom_name(full_name: str, maiden_name: str = "") -> str:
    parts = (full_name or "Unknown").strip().split()
    if len(parts) == 1:
        surname = maiden_name.strip() or parts[0]
        return f"{parts[0]} /{surname}/"
    given = " ".join(parts[:-1])
    surname = maiden_name.strip() or parts[-1]
    return f"{given} /{surname}/"


def export_gedcom(tree_data: Dict[str, Any]) -> str:
    """Convert family tree JSON into standard GEDCOM 5.5.1 format."""
    people: List[Dict[str, Any]] = tree_data.get("people", [])
    relationships: List[Dict[str, Any]] = tree_data.get("relationships", [])
    settings: Dict[str, str] = tree_data.get("settings", {})

    people_by_id = {p["id"]: p for p in people}

    # Group spouses and parent-child relationships into GEDCOM FAM units
    spouses_of: Dict[int, List[int]] = defaultdict(list)
    parents_of: Dict[int, List[int]] = defaultdict(list)

    for r in relationships:
        if r["type"] == "spouse":
            spouses_of[r["person1_id"]].append(r["person2_id"])
            spouses_of[r["person2_id"]].append(r["person1_id"])
        elif r["type"] == "parent_child":
            parents_of[r["person2_id"]].append(r["person1_id"])

    # Build canonical family keys: tuple of sorted parent IDs (1 or 2 parents)
    families: Dict[Tuple[int, ...], Dict[str, Any]] = {}

    # Ensure every spouse pair has a family record
    for r in relationships:
        if r["type"] == "spouse":
            key = tuple(sorted((r["person1_id"], r["person2_id"])))
            if key not in families:
                families[key] = {"parents": list(key), "children": []}

    # Assign children to their parent family record
    for child_id, p_ids in parents_of.items():
        unique_parents = tuple(sorted(set(p_ids)))
        if not unique_parents:
            continue
        if len(unique_parents) == 1:
            # Check if this single parent has exactly one spouse; keep single-parent family if not
            key = unique_parents
        else:
            key = unique_parents[:2]
        if key not in families:
            families[key] = {"parents": list(key), "children": []}
        if child_id not in families[key]["children"]:
            families[key]["children"].append(child_id)

    # Assign stable FAM IDs
    fam_id_map: Dict[Tuple[int, ...], str] = {}
    fams_for_person: Dict[int, List[str]] = defaultdict(list)
    famc_for_person: Dict[int, List[str]] = defaultdict(list)

    for idx, (key, fam) in enumerate(families.items(), start=1):
        fid = f"F{idx}"
        fam_id_map[key] = fid
        for pid in fam["parents"]:
            fams_for_person[pid].append(fid)
        for cid in fam["children"]:
            famc_for_person[cid].append(fid)

    lines: List[str] = [
        "0 HEAD",
        "1 SOUR FamilyArchivePWA",
        f"2 NAME {_escape_gedcom(settings.get('site_title', 'Our Family Archive'))}",
        "1 GEDC",
        "2 VERS 5.5.1",
        "2 FORM LINEAGE-LINKED",
        "1 CHAR UTF-8",
    ]

    for p in people:
        pid = p["id"]
        lines.append(f"0 @I{pid}@ INDI")
        lines.append(f"1 NAME {_format_gedcom_name(p.get('full_name', ''), p.get('maiden_name', ''))}")
        gender = (p.get("gender") or "").lower()
        if gender == "male":
            lines.append("1 SEX M")
        elif gender == "female":
            lines.append("1 SEX F")
        if p.get("birth_year") or p.get("birthplace"):
            lines.append("1 BIRT")
            if p.get("birth_year"):
                lines.append(f"2 DATE {_escape_gedcom(p['birth_year'])}")
            if p.get("birthplace"):
                lines.append(f"2 PLAC {_escape_gedcom(p['birthplace'])}")
        if p.get("death_year"):
            lines.append("1 DEAT")
            lines.append(f"2 DATE {_escape_gedcom(p['death_year'])}")
        notes = []
        if p.get("branch"):
            notes.append(f"Branch: {p['branch']}")
        if p.get("bio"):
            notes.append(p["bio"])
        if notes:
            lines.append(f"1 NOTE {_escape_gedcom(' | '.join(notes))}")
        for fid in fams_for_person.get(pid, []):
            lines.append(f"1 FAMS @{fid}@")
        for fid in famc_for_person.get(pid, []):
            lines.append(f"1 FAMC @{fid}@")

    for key, fam in families.items():
        fid = fam_id_map[key]
        lines.append(f"0 @{fid}@ FAM")
        parents = fam["parents"]
        husb = None
        wife = None
        others = []
        for pid in parents:
            g = (people_by_id.get(pid, {}).get("gender") or "").lower()
            if g == "male" and husb is None:
                husb = pid
            elif g == "female" and wife is None:
                wife = pid
            else:
                others.append(pid)
        for pid in others:
            if husb is None:
                husb = pid
            elif wife is None:
                wife = pid
        if husb is not None:
            lines.append(f"1 HUSB @I{husb}@")
        if wife is not None:
            lines.append(f"1 WIFE @I{wife}@")
        for cid in fam["children"]:
            lines.append(f"1 CHIL @I{cid}@")

    lines.append("0 TRLR")
    return "\n".join(lines) + "\n"
