#!/usr/bin/env python3
"""Import a parsed AIMS batch for Semester B 2026/27."""

import argparse
import json
import math
import re
from pathlib import Path
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[1]
TERM = "Semester B 2026/27"
SEMB_START = re.compile(r"^\d{2}/0[1-5]/2027\b")
SECTION_FIELDS = (
    "crn", "section", "credits", "web", "available", "capacity", "date",
    "day", "time", "building", "room", "instructor", "medium",
)


def is_semb(section):
    # Match the meeting start date, as the site does for its semester filters.
    return bool(SEMB_START.match((section.get("date") or "").strip()))


def normalize_section(row):
    section = {field: row[field] for field in SECTION_FIELDS}
    credits = float(section["credits"])
    if isinstance(section["credits"], bool) or not math.isfinite(credits) or credits < 0:
        raise ValueError("credits must be a finite non-negative number")
    section["credits"] = int(credits) if credits.is_integer() else credits
    for field in SECTION_FIELDS:
        if field != "credits" and not isinstance(section[field], str):
            raise ValueError(f"{field} must be a string")
    if not section["crn"].strip() or not is_semb(section):
        raise ValueError(f"expected a CRN and a January-May 2027 start date")
    notes = row.get("notes", [])
    if not isinstance(notes, list) or not all(isinstance(note, str) for note in notes):
        raise ValueError("notes must be an array of strings")
    section["notes"] = notes
    return section


def summarize(sections):
    primary = [row for row in sections if row["credits"] > 0]
    unique = {}
    for row in primary or sections:
        unique.setdefault(row["crn"], row)
    return {
        "web": "Y" if any(row["web"] == "Y" for row in sections) else "N",
        "available": str(sum(
            0 if row["available"].strip().casefold() == "full" else int(row["available"])
            for row in unique.values()
        )),
        "capacity": str(sum(int(row["capacity"]) for row in unique.values())),
        "medium": " & ".join(dict.fromkeys(row["medium"] for row in sections if row["medium"])),
    }


def render_json(data, original):
    indent = re.search(rb"\n( +)\S", original)
    content = json.dumps(data, ensure_ascii=False, indent=len(indent[1]) if indent else 1) + "\n"
    if b"\r\n" in original:
        content = content.replace("\n", "\r\n")
    return content.encode("utf-8")


def replace_file(path, content):
    temporary = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    output = temporary.open("xb")
    try:
        with output:
            output.write(content)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def import_batch(input_path, note):
    batch = json.loads(input_path.read_text(encoding="utf-8-sig"))
    offered = batch.get("offered")
    if batch.get("term") != TERM or not isinstance(offered, list) or not offered:
        raise ValueError(f"input must contain a non-empty offered list for {TERM}")
    if not note.strip():
        raise ValueError("--note must not be blank")

    index_path = ROOT / "data/courses/index.json"
    original_index = index_path.read_bytes()
    index = json.loads(original_index)
    courses = {course["code"]: course for course in index["courses"]}
    before_nonempty = sum(course["section_count"] > 0 for course in courses.values())
    changes = {}
    counts = {}

    # Validate and serialize the entire batch before writing any files.
    for entry in offered:
        code = entry["code"]
        if not re.fullmatch(r"[A-Z][A-Z0-9]*", code) or code not in courses or code in counts:
            raise ValueError(f"invalid, unknown, or duplicate course code: {code}")
        path = ROOT / "data/sections" / f"{code}.json"
        original = path.read_bytes() if path.exists() else b"[]"
        previous = json.loads(original)
        try:
            if not isinstance(entry["sections"], list) or not entry["sections"]:
                raise ValueError("an offered course must have at least one section")
            new = [normalize_section(row) for row in entry["sections"]]
            summary = summarize(new)
        except (KeyError, TypeError, ValueError) as error:
            raise ValueError(f"{code}: {error}") from error

        retained = [row for row in previous if not is_semb(row)]
        merged = retained + new
        courses[code]["section_count"] = len(merged)
        courses[code]["summary"] = summary
        counts[code] = (len(previous), len(merged), len(retained), len(new))
        if merged != previous:
            changes[path] = render_json(merged, original)

    if note not in index["notes"]:
        index["notes"].append(note)
    if index != json.loads(original_index):
        changes[index_path] = render_json(index, original_index)

    for path, content in changes.items():
        replace_file(path, content)

    print("Course       Before -> After   Retained  SemB")
    for code, (before, after, retained, imported) in sorted(counts.items()):
        print(f"{code:<12} {before:>6} -> {after:<5} {retained:>8} {imported:>5}")
    before, after, retained, imported = map(sum, zip(*counts.values()))
    print(f"{len(counts)} courses: {before} -> {after} rows ({retained} retained, {imported} imported).")
    after_nonempty = sum(course["section_count"] > 0 for course in courses.values())
    print(f"Catalogue courses with sections: {before_nonempty} -> {after_nonempty}.")
    print(f"JSON files written: {len(changes)}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Parsed AIMS batch JSON")
    parser.add_argument("--note", required=True, help="Snapshot note to append to the course index")
    args = parser.parse_args()
    try:
        import_batch(args.input, args.note)
    except (KeyError, OSError, TypeError, ValueError) as error:
        parser.exit(1, f"Import failed: {error}\n")


if __name__ == "__main__":
    main()
