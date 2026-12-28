"""Structured Sarvam calls, with JSON repair, retries and diagnostic logging."""

from __future__ import annotations

import json
import logging
import os
import re
from collections.abc import Callable

from ..sarvam import Sarvam

Think = Callable[[str], str]
_think: Think | None = None
log = logging.getLogger("drishya.study")


def set_think(think: Think | None) -> None:
    global _think
    _think = think


def has_model() -> bool:
    return _think is not None or bool(os.environ.get("SARVAM_API_KEY"))


def using_stub() -> bool:
    return _think is not None


def think_json(prompt: str, attempts: int = 3) -> dict:
    last_error: Exception | None = None
    last_reply = ""
    for attempt in range(1, attempts + 1):
        asked = prompt if attempt == 1 else (
            prompt + "\n\nYour previous reply was not usable JSON. Return one JSON object and nothing else."
        )
        try:
            last_reply = _call(asked)
            return extract_json(last_reply)
        except (ValueError, KeyError, RuntimeError, json.JSONDecodeError) as problem:
            last_error = problem
            log.warning(
                "Study model reply failed on attempt %s/%s: %s; reply starts %r",
                attempt,
                attempts,
                problem,
                last_reply[:240],
            )
    raise ValueError("The model did not give a usable reply") from last_error


def extract_json(text: str) -> dict:
    cleaned = (text or "").strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?", "", cleaned, flags=re.I).strip()
        cleaned = re.sub(r"```$", "", cleaned).strip()
    decoder = json.JSONDecoder(strict=False)
    for index, char in enumerate(cleaned):
        if char != "{":
            continue
        try:
            value, end = decoder.raw_decode(cleaned[index:])
        except json.JSONDecodeError:
            continue
        if isinstance(value, dict):
            if "label" in value and "id" in value and "nodes" not in value:
                nodes = [value]
                cursor = index + end
                while (start := cleaned.find("{", cursor)) >= 0:
                    try:
                        node, size = decoder.raw_decode(cleaned[start:])
                    except json.JSONDecodeError:
                        cursor = start + 1
                        continue
                    cursor = start + size
                    if isinstance(node, dict) and "label" in node and "id" in node:
                        nodes.append(node)
                if len(nodes) > 1:
                    return {"title": value.get("label") or "", "nodes": nodes}
            return value
    raise ValueError(f"The model did not return JSON: {cleaned[:200]!r}")


def _call(prompt: str) -> str:
    if _think:
        return _think(prompt)
    return Sarvam().think(prompt, structured=True)
