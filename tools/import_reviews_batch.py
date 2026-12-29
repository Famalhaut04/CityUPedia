#!/usr/bin/env python3
"""Import curated social-media course reviews into CityUPedia (sources, source-reviews, reviews)."""

import argparse
import json
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
VALID_LEVELS = {"unknown", "neutral", "good", "caution", "recommended", "strong", "research"}


def replace_json(path: Path, data) -> bool:
    content = (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    if path.exists() and path.read_bytes() == content:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        tmp.write_bytes(content)
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)
    return True


def import_reviews(input_path: Path) -> None:
    payload = json.loads(input_path.read_text(encoding="utf-8-sig"))
    sources_in = payload.get("sources", {})
    sr_in = payload.get("source_reviews", {})
    reviews_in = payload.get("reviews", {})

    idx = json.loads((ROOT / "data/courses/index.json").read_text(encoding="utf-8"))
    valid_codes = {c["code"] for c in idx["courses"]}

    # Validate entire payload before writing anything
    for sid, meta in sources_in.items():
        for k in ("title", "url", "platform", "note"):
            if not isinstance(meta.get(k), str) or not meta[k].strip():
                raise ValueError(f"source {sid}: missing/empty {k}")
        if sid not in sr_in or not sr_in[sid]:
            raise ValueError(f"source {sid}: missing course_reviews in source_reviews")

    for sid, cr_map in sr_in.items():
        if sid not in sources_in:
            raise ValueError(f"source_reviews {sid}: not registered in sources")
        for code, excerpt in cr_map.items():
            if code not in valid_codes:
                raise ValueError(f"source_reviews {sid}: unknown course code {code}")
            if not isinstance(excerpt, str) or len(excerpt.strip()) < 10:
                raise ValueError(f"source_reviews {sid}[{code}]: empty/short excerpt")

    for code, rev in reviews_in.items():
        if code not in valid_codes:
            raise ValueError(f"reviews: unknown course code {code}")
        if rev.get("course_code") != code:
            raise ValueError(f"reviews[{code}]: course_code mismatch")
        if rev.get("level") not in VALID_LEVELS or rev.get("level") == "unknown":
            raise ValueError(f"reviews[{code}]: invalid level {rev.get('level')!r}")
        if not rev.get("source_ids"):
            raise ValueError(f"reviews[{code}]: source_ids must be non-empty")
        for sid in rev["source_ids"]:
            if sid not in sources_in or code not in sr_in.get(sid, {}):
                raise ValueError(f"reviews[{code}]: source_id {sid} missing in sources/source_reviews")

    # 1) Merge data/sources.json
    sources_path = ROOT / "data/sources.json"
    existing_sources = json.loads(sources_path.read_text(encoding="utf-8"))
    sources_added = 0
    for sid, meta in sources_in.items():
        if sid not in existing_sources:
            sources_added += 1
        existing_sources[sid] = meta
    written = 0
    if replace_json(sources_path, existing_sources):
        written += 1

    # 2) Write/merge data/source-reviews/<sid>.json
    sr_written = 0
    for sid, cr_map in sr_in.items():
        sr_path = ROOT / "data/source-reviews" / f"{sid}.json"
        if sr_path.exists():
            obj = json.loads(sr_path.read_text(encoding="utf-8"))
            merged_cr = dict(obj.get("course_reviews", {}))
            merged_cr.update(cr_map)
        else:
            merged_cr = dict(cr_map)
        out_obj = {"source_id": sid, "course_reviews": dict(sorted(merged_cr.items()))}
        if replace_json(sr_path, out_obj):
            sr_written += 1
            written += 1

    # 3) Write/merge data/reviews/<CODE>.json
    upgraded_from_unknown = []
    enriched_existing = []
    for code, rev in sorted(reviews_in.items()):
        r_path = ROOT / "data/reviews" / f"{code}.json"
        prev = json.loads(r_path.read_text(encoding="utf-8")) if r_path.exists() else {}
        prev_level = prev.get("level", "unknown")
        prev_sids = prev.get("source_ids") or []
        merged_sids = list(dict.fromkeys([*prev_sids, *rev["source_ids"]]))

        if prev_level == "unknown":
            upgraded_from_unknown.append(code)
            out_rev = {
                "course_code": code,
                "level": rev["level"],
                "verdict": rev["verdict"],
                "summary": rev["summary"],
                "tags": rev["tags"],
                "source_ids": merged_sids,
                "last_updated": rev["last_updated"],
            }
        else:
            enriched_existing.append(code)
            # Preserve existing curated summary/verdict/level while appending new Xiaohongshu sources & tags
            merged_tags = list(dict.fromkeys([*(prev.get("tags") or []), *rev["tags"]]))[:8]
            out_rev = {
                "course_code": code,
                "level": prev["level"],
                "verdict": prev["verdict"],
                "summary": prev["summary"],
                "tags": merged_tags,
                "source_ids": merged_sids,
                "last_updated": rev["last_updated"],
            }
        if replace_json(r_path, out_rev):
            written += 1

    print(f"Sources added/updated: {len(sources_in)} (new: {sources_added}), source-review files written: {sr_written}")
    print(f"Reviews upgraded from unknown: {len(upgraded_from_unknown)} -> {', '.join(upgraded_from_unknown)}")
    print(f"Existing reviews enriched with new sources: {len(enriched_existing)} -> {', '.join(enriched_existing)}")
    print(f"Total JSON files written: {written}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    args = parser.parse_args()
    import_reviews(args.input)


if __name__ == "__main__":
    main()
