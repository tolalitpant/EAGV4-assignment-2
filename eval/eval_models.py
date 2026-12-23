"""Benchmark Smart Tab Manager AI tab-grouping across two models.

Uses the exact same JSON schema, streaming SSE/NDJSON parsers, validation rules,
and retry-once-with-errors loop as smart-tab-manager/ai.js.

Examples:
    python eval_models.py --models gemini:gemini-3.5-flash-lite gemini:gemini-3.5-flash
    python eval_models.py --models gemini:gemini-3.5-flash-lite ollama:llama3.2 --runs 3
"""

from __future__ import annotations

import argparse
import json
import re
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from unittest.mock import patch

COLORS = ["blue", "cyan", "green", "yellow", "orange", "red", "pink", "purple", "grey"]
TOPICS = ["Dev", "AI", "Docs", "Mail", "Social", "Video", "Shopping", "News"]

SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "groups": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string", "minLength": 1},
                    "color": {"type": "string", "enum": COLORS},
                    "tabIds": {"type": "array", "items": {"type": "integer"}, "minItems": 1},
                },
                "required": ["name", "tabIds"],
                "additionalProperties": False,
            },
        },
        "summary": {"type": "string", "minLength": 1},
    },
    "required": ["groups", "summary"],
    "additionalProperties": False,
}

# ASSUMED paid-tier USD per 1M tokens (input, output). Verify against Google's current pricing page,
# or override with --price-in/--price-out. Gemini free tier / Ollama local are $0.
PRICE_OVERRIDE: tuple[float, float] | None = None
PRICING_PER_1M: dict[str, tuple[float, float]] = {
    "gemini-2.5-flash-lite": (0.10, 0.40),
    "gemini-2.5-flash": (0.30, 2.50),
    "gemini-2.0-flash": (0.10, 0.40),
    "gemini-3.5-flash-lite": (0.10, 0.40),
}

BASELINE_TASKS: list[dict[str, Any]] = [
    {
        "id": "mixed_work_personal",
        "description": "Mixed Dev, Docs, Video, Shopping, Mail tabs",
        "custom_rules": "",
        "instruction": "",
        "tabs": [
            {"id": 101, "title": "Pull Request #42 - smart-tab-manager", "url": "https://github.com/user/smart-tab-manager/pull/42"},
            {"id": 102, "title": "Chrome Extensions tabGroups API", "url": "https://developer.mozilla.org/en-US/docs/Web"},
            {"id": 103, "title": "Q4 Roadmap - Google Docs", "url": "https://docs.google.com/document/d/abc123"},
            {"id": 104, "title": "Inbox (12) - Gmail", "url": "https://mail.google.com/mail/u/0/#inbox"},
            {"id": 105, "title": "Lo-fi beats to code to", "url": "https://www.youtube.com/watch?v=jfKfPfyJRdk"},
            {"id": 106, "title": "Mechanical Keyboard - Amazon", "url": "https://www.amazon.com/dp/B0EXAMPLE"},
        ],
        "must_pair": [(101, 102)],
        "must_not_pair": [(101, 105), (101, 106), (104, 106)],
    },
    {
        "id": "ai_and_research",
        "description": "AI tools and documentation tabs",
        "custom_rules": "",
        "instruction": "",
        "tabs": [
            {"id": 201, "title": "Gemini API Docs", "url": "https://ai.google.dev/gemini-api/docs"},
            {"id": 202, "title": "Transformers - Hugging Face", "url": "https://huggingface.co/docs/transformers"},
            {"id": 203, "title": "ChatGPT", "url": "https://chatgpt.com/"},
            {"id": 204, "title": "Gemini", "url": "https://gemini.google.com/app"},
            {"id": 205, "title": "Attention Is All You Need - arXiv", "url": "https://arxiv.org/abs/1706.03762"},
        ],
        "must_pair": [(203, 204)],
    },
    {
        "id": "regional_shopping",
        "description": "Regional shopping sites (amazon.*, ebay.*)",
        "custom_rules": "",
        "instruction": "",
        "tabs": [
            {"id": 301, "title": "Sony WH-1000XM5 - Amazon.in", "url": "https://www.amazon.in/dp/B09XS7JWHH"},
            {"id": 302, "title": "Sony WH-1000XM5 - Amazon.co.uk", "url": "https://www.amazon.co.uk/dp/B09XS7JWHH"},
            {"id": 303, "title": "Headphones - eBay", "url": "https://www.ebay.com/sch/i.html?_nkw=xm5"},
            {"id": 304, "title": "Hacker News", "url": "https://news.ycombinator.com/"},
        ],
        "must_pair": [(301, 302), (301, 303)],
        "must_not_pair": [(301, 304), (303, 304)],
    },
    {
        "id": "custom_rule_priority",
        "description": "Custom project rule 'Atlas launch' overrides built-in topics",
        "custom_rules": "Atlas launch: atlas, jira.com/atlas",
        "instruction": "",
        "tabs": [
            {"id": 401, "title": "Atlas Launch Checklist - Jira", "url": "https://company.jira.com/atlas/board/1"},
            {"id": 402, "title": "Atlas Launch Notes - Google Docs", "url": "https://docs.google.com/document/d/atlas-notes"},
            {"id": 403, "title": "atlas-api repo", "url": "https://github.com/org/atlas-api"},
            {"id": 404, "title": "BBC News Home", "url": "https://www.bbc.co.uk/news"},
        ],
        "must_pair": [(401, 402), (401, 403)],
        "must_not_pair": [(401, 404), (403, 404)],
        "expected_group_name_contains": "atlas",
    },
    {
        "id": "small_window",
        "description": "Minimal 2-tab window edge case",
        "custom_rules": "",
        "instruction": "",
        "tabs": [
            {"id": 501, "title": "Stack Overflow - JS Promise", "url": "https://stackoverflow.com/questions/12345"},
            {"id": 502, "title": "MDN Promise Reference", "url": "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise"},
        ],
        "must_pair": [(501, 502)],
    },
    {
        "id": "news_and_social",
        "description": "News vs Social separation",
        "custom_rules": "",
        "instruction": "Separate news articles from social media feeds.",
        "tabs": [
            {"id": 601, "title": "The Guardian - Tech", "url": "https://www.theguardian.com/technology"},
            {"id": 602, "title": "NYTimes - World", "url": "https://www.nytimes.com/section/world"},
            {"id": 603, "title": "r/programming - Reddit", "url": "https://www.reddit.com/r/programming/"},
            {"id": 604, "title": "LinkedIn Feed", "url": "https://www.linkedin.com/feed/"},
            {"id": 605, "title": "X / Twitter Home", "url": "https://x.com/home"},
        ],
        "must_pair": [(601, 602), (604, 605)],
        "must_not_pair": [(601, 603), (602, 604), (601, 605)],
    },
]


def load_api_key(env_path: Path) -> str:
    if not env_path.exists():
        raise RuntimeError(f".env not found at {env_path}")
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line.startswith("GEMINI_API_KEY="):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise RuntimeError("GEMINI_API_KEY not found in .env")


def strip_fences(text: str) -> str:
    trimmed = text.strip()
    m = re.match(r"^```(?:json)?\s*([\s\S]*?)\s*```$", trimmed, re.IGNORECASE)
    return m.group(1).strip() if m else trimmed


def validate_group_plan(data: Any, valid_tab_ids: list[int]) -> list[str]:
    errors: list[str] = []
    if not isinstance(data, dict):
        return [f"Expected a JSON object, got {type(data).__name__}."]

    allowed_top = {"groups", "summary"}
    for key in data:
        if key not in allowed_top:
            errors.append(f"Unexpected field '{key}'.")
    if "groups" not in data:
        errors.append("Missing required field 'groups'.")
    if "summary" not in data:
        errors.append("Missing required field 'summary'.")

    if "summary" in data:
        if not isinstance(data["summary"], str) or not data["summary"].strip():
            errors.append("Field 'summary' must be a non-empty string.")

    if "groups" in data:
        groups = data["groups"]
        if not isinstance(groups, list):
            errors.append("Field 'groups' must be an array.")
            return errors
        valid_set = set(valid_tab_ids)
        seen_ids: set[int] = set()
        allowed_group = {"name", "color", "tabIds"}
        for idx, g in enumerate(groups):
            prefix = f"groups[{idx}]"
            if not isinstance(g, dict):
                errors.append(f"{prefix} must be an object.")
                continue
            for key in g:
                if key not in allowed_group:
                    errors.append(f"{prefix} has unexpected field '{key}'.")
            if not isinstance(g.get("name"), str) or not g["name"].strip():
                errors.append(f"{prefix}.name must be a non-empty string.")
            if "color" in g and g["color"] not in COLORS:
                errors.append(f"{prefix}.color must be one of: {', '.join(COLORS)}.")
            tab_ids = g.get("tabIds")
            if not isinstance(tab_ids, list) or len(tab_ids) < 1:
                errors.append(f"{prefix}.tabIds must be a non-empty array of integers.")
                continue
            for j, tid in enumerate(tab_ids):
                if not isinstance(tid, int) or isinstance(tid, bool):
                    errors.append(f"{prefix}.tabIds[{j}] must be an integer.")
                    continue
                if tid not in valid_set:
                    errors.append(f"{prefix}.tabIds[{j}] ({tid}) is not in the open tabs list.")
                if tid in seen_ids:
                    errors.append(f"Tab id {tid} is assigned to more than one group.")
                seen_ids.add(tid)
    return errors


def build_prompt(task: dict[str, Any]) -> str:
    parts = [
        "You are Smart Tab Manager, a Chrome extension assistant that organizes browser tabs into concise native tab groups.",
        f"Preferred built-in topic names (when they fit): {', '.join(TOPICS)}.",
        "Rules:\n"
        "- Only use tab IDs from the provided list.\n"
        "- Do not put the same tab ID in more than one group.\n"
        "- Skip tabs that do not clearly belong in a group with others or a clear topic.\n"
        "- Keep group names short (1-3 words).\n"
        f"- Choose color from: {', '.join(COLORS)}.",
    ]
    if task["custom_rules"]:
        parts.append(f"Custom project rules (higher priority than built-in topics):\n{task['custom_rules']}")
    if task["instruction"]:
        parts.append(f"User instruction: {task['instruction']}")
    parts.append("Open unpinned tabs:\n" + json.dumps(task["tabs"], indent=2))
    parts.append(
        "Respond with ONLY valid raw JSON (no markdown fences, no extra text) matching this schema:\n"
        + json.dumps(SCHEMA, indent=2)
    )
    return "\n\n".join(parts)


def stream_gemini(model: str, api_key: str, messages: list[dict[str, str]]) -> dict[str, Any]:
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse"  # key goes in a header, not the URL
    contents = [
        {"role": "model" if m["role"] == "assistant" else "user", "parts": [{"text": m["content"]}]}
        for m in messages
    ]
    payload = {
        "contents": contents,
        "generationConfig": {"temperature": 0.2, "responseMimeType": "application/json"},
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
        method="POST",
    )
    start = time.perf_counter()
    ttft_ms: float | None = None
    chunks: list[str] = []
    usage = {"prompt_tokens": 0, "completion_tokens": 0}
    with urllib.request.urlopen(req, timeout=60) as resp:
        for raw_line in resp:
            line = raw_line.decode("utf-8").strip()
            if not line.startswith("data: "):
                continue
            body = line[6:].strip()
            if not body or body == "[DONE]":
                continue
            data = json.loads(body)
            for part in data.get("candidates", [{}])[0].get("content", {}).get("parts", []):
                text = part.get("text", "")
                if text:
                    if ttft_ms is None:
                        ttft_ms = (time.perf_counter() - start) * 1000
                    chunks.append(text)
            if "usageMetadata" in data:
                um = data["usageMetadata"]
                usage["prompt_tokens"] = um.get("promptTokenCount", usage["prompt_tokens"])
                usage["completion_tokens"] = um.get("candidatesTokenCount", usage["completion_tokens"])
    total_ms = (time.perf_counter() - start) * 1000
    return {"text": "".join(chunks), "latency_ms": total_ms, "ttft_ms": ttft_ms or total_ms, "usage": usage}


def stream_ollama(model: str, base_url: str, messages: list[dict[str, str]]) -> dict[str, Any]:
    url = f"{base_url.rstrip('/')}/api/chat"
    payload = {
        "model": model,
        "messages": messages,
        "stream": True,
        "format": "json",
        "options": {"temperature": 0.2},
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    start = time.perf_counter()
    ttft_ms: float | None = None
    chunks: list[str] = []
    usage = {"prompt_tokens": 0, "completion_tokens": 0}
    with urllib.request.urlopen(req, timeout=120) as resp:
        for raw_line in resp:
            line = raw_line.decode("utf-8").strip()
            if not line:
                continue
            data = json.loads(line)
            chunk = data.get("message", {}).get("content", "")
            if chunk:
                if ttft_ms is None:
                    ttft_ms = (time.perf_counter() - start) * 1000
                chunks.append(chunk)
            if data.get("done"):
                usage["prompt_tokens"] = data.get("prompt_eval_count", 0)
                usage["completion_tokens"] = data.get("eval_count", 0)
    total_ms = (time.perf_counter() - start) * 1000
    return {"text": "".join(chunks), "latency_ms": total_ms, "ttft_ms": ttft_ms or total_ms, "usage": usage}


def task_assertion_passed(plan: dict[str, Any], task: dict[str, Any]) -> bool:
    tab_to_group: dict[int, str] = {}
    for g in plan["groups"]:
        for tid in g["tabIds"]:
            tab_to_group[tid] = g["name"].lower()
    for a, b in task.get("must_pair", []):
        if a not in tab_to_group or b not in tab_to_group or tab_to_group[a] != tab_to_group[b]:
            return False
    for a, b in task.get("must_not_pair", []):
        if a in tab_to_group and b in tab_to_group and tab_to_group[a] == tab_to_group[b]:
            return False
    expected = task.get("expected_group_name_contains")
    if expected:
        if not any(expected.lower() in g["name"].lower() for g in plan["groups"]):
            return False
    return True


def estimate_cost_usd(provider: str, model: str, prompt_tok: int, comp_tok: int) -> float:
    if provider == "ollama":
        return 0.0
    in_price, out_price = PRICE_OVERRIDE or PRICING_PER_1M.get(model, (0.0, 0.0))
    return (prompt_tok / 1_000_000) * in_price + (comp_tok / 1_000_000) * out_price


def run_task(provider: str, model: str, task: dict[str, Any], api_key: str, ollama_url: str, max_attempts: int = 2) -> dict[str, Any]:
    valid_ids = [t["id"] for t in task["tabs"]]
    messages = [{"role": "user", "content": build_prompt(task)}]
    total_latency_ms = 0.0
    first_ttft_ms = 0.0
    first_attempt_ms = 0.0
    total_prompt = 0
    total_comp = 0
    valid_attempt_1 = False
    valid_final = False
    last_errors: list[str] = []
    parsed_plan: dict[str, Any] | None = None
    attempts_used = 0

    for attempt in range(1, max_attempts + 1):
        attempts_used = attempt
        try:
            res = stream_ollama(model, ollama_url, messages) if provider == "ollama" else stream_gemini(model, api_key, messages)
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", errors="replace").strip()
            return {
                "task_id": task["id"],
                "error": f"HTTP {e.code}: {body[:200]}",
                "valid_attempt_1": False,
                "valid_final": False,
                "success": False,
                "attempts": attempt,
                "latency_ms": total_latency_ms,
                "ttft_ms": first_ttft_ms,
                "first_attempt_ms": first_attempt_ms,
                "prompt_tokens": total_prompt,
                "completion_tokens": total_comp,
                "cost_usd": 0.0,
            }
        except (urllib.error.URLError, TimeoutError) as e:
            return {
                "task_id": task["id"],
                "error": str(e),
                "valid_attempt_1": False,
                "valid_final": False,
                "success": False,
                "attempts": attempt,
                "latency_ms": total_latency_ms,
                "ttft_ms": first_ttft_ms,
                "first_attempt_ms": first_attempt_ms,
                "prompt_tokens": total_prompt,
                "completion_tokens": total_comp,
                "cost_usd": 0.0,
            }

        total_latency_ms += res["latency_ms"]
        if attempt == 1:
            first_ttft_ms = res["ttft_ms"]
            first_attempt_ms = res["latency_ms"]
        total_prompt += res["usage"]["prompt_tokens"]
        total_comp += res["usage"]["completion_tokens"]

        try:
            parsed = json.loads(strip_fences(res["text"]))
        except json.JSONDecodeError as e:
            last_errors = [f"Invalid JSON: {e}"]
            parsed = None
        else:
            last_errors = validate_group_plan(parsed, valid_ids)
            if not last_errors:
                if attempt == 1:
                    valid_attempt_1 = True
                valid_final = True
                parsed_plan = parsed
                break

        if attempt < max_attempts:
            messages.append({"role": "assistant", "content": res["text"]})
            messages.append({
                "role": "user",
                "content": (
                    "Your previous reply failed JSON/schema validation with these errors:\n"
                    + "\n".join(f"- {err}" for err in last_errors)
                    + "\n\nFix all errors and return ONLY valid raw JSON matching the schema."
                ),
            })

    success = bool(valid_final and parsed_plan and task_assertion_passed(parsed_plan, task))
    return {
        "task_id": task["id"],
        "valid_attempt_1": valid_attempt_1,
        "valid_final": valid_final,
        "success": success,
        "attempts": attempts_used,
        "latency_ms": round(total_latency_ms, 1),
        "ttft_ms": round(first_ttft_ms, 1),
        "first_attempt_ms": round(first_attempt_ms, 1),
        "prompt_tokens": total_prompt,
        "completion_tokens": total_comp,
        "cost_usd": estimate_cost_usd(provider, model, total_prompt, total_comp),
        "errors": [] if valid_final else last_errors,
        "plan": parsed_plan,
    }


def list_gemini_models(api_key: str) -> None:
    req = urllib.request.Request(
        "https://generativelanguage.googleapis.com/v1beta/models",
        headers={"x-goog-api-key": api_key},
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    for m in data.get("models", []):
        methods = m.get("supportedGenerationMethods", [])
        if "generateContent" in methods:
            print(m.get("name", "").removeprefix("models/"))


def run_retry_self_test() -> None:
    """Verify run_task validates every reply and retries once with error feedback for both Gemini and Ollama."""
    sample_task = {
        "id": "mock_retry_task",
        "description": "Mock task for retry verification",
        "custom_rules": "",
        "instruction": "",
        "tabs": [
            {"id": 1, "title": "GitHub", "url": "https://github.com/user/repo"},
            {"id": 2, "title": "MDN", "url": "https://developer.mozilla.org/en-US/"},
        ],
        "must_pair": [(1, 2)],
    }
    valid_plan = json.dumps({
        "groups": [{"name": "Dev", "color": "blue", "tabIds": [1, 2]}],
        "summary": "Grouped development tabs.",
    })

    def mock_resp(text: str, latency_ms: float = 120.0, ttft_ms: float = 60.0) -> dict[str, Any]:
        return {
            "text": text,
            "latency_ms": latency_ms,
            "ttft_ms": ttft_ms,
            "usage": {"prompt_tokens": 100, "completion_tokens": 30},
        }

    targets = [
        ("gemini", "gemini-3.5-flash-lite", "stream_gemini", 120.0, 60.0),
        ("ollama", "llama3.2", "stream_ollama", 120.0, 60.0),
    ]

    summary_rows: list[dict[str, str]] = []
    for provider, model, patch_target, lat, ttft in targets:
        print(f"\n=== Retry self-test: {provider}:{model} ===")
        case_results: list[dict[str, Any]] = []

        # 1. Invalid JSON on attempt 1 -> valid JSON on attempt 2
        seen: list[list[dict[str, str]]] = []
        replies = [mock_resp("{not valid json", lat, ttft), mock_resp(valid_plan, lat, ttft)]

        def fake_seq(_m: str, _arg: str, msgs: list[dict[str, str]]) -> dict[str, Any]:
            seen.append([dict(m) for m in msgs])
            return replies[len(seen) - 1]

        with patch(f"{__name__}.{patch_target}", side_effect=fake_seq):
            r1 = run_task(provider, model, sample_task, "fake-key", "http://localhost:11434")
        assert len(seen) == 2 and r1["attempts"] == 2
        assert not r1["valid_attempt_1"] and r1["valid_final"] and r1["success"]
        assert "Invalid JSON" in seen[1][-1]["content"]
        print("  [PASS] Invalid JSON -> retries once with error -> succeeds")
        case_results.append(r1)

        # 2. Schema violation on attempt 1 -> valid JSON on attempt 2
        seen.clear()
        bad_schema = json.dumps({
            "groups": [{"name": "Dev", "color": "neon", "tabIds": [1, 999]}],
            "summary": "Bad color and unknown tab id.",
        })
        replies = [mock_resp(bad_schema, lat, ttft), mock_resp(valid_plan, lat, ttft)]
        with patch(f"{__name__}.{patch_target}", side_effect=fake_seq):
            r2 = run_task(provider, model, sample_task, "fake-key", "http://localhost:11434")
        assert len(seen) == 2 and r2["attempts"] == 2
        assert not r2["valid_attempt_1"] and r2["valid_final"] and r2["success"]
        assert "groups[0].color" in seen[1][-1]["content"] and "999" in seen[1][-1]["content"]
        print("  [PASS] Schema violation -> retries once with error -> succeeds")
        case_results.append(r2)

        # 3. Still invalid on attempt 2 -> stops after 1 retry
        calls = 0

        def fake_always_bad(_m: str, _arg: str, _msgs: list[dict[str, str]]) -> dict[str, Any]:
            nonlocal calls
            calls += 1
            return mock_resp("still not json", lat, ttft)

        with patch(f"{__name__}.{patch_target}", side_effect=fake_always_bad):
            r3 = run_task(provider, model, sample_task, "fake-key", "http://localhost:11434")
        assert calls == 2 and r3["attempts"] == 2
        assert not r3["valid_attempt_1"] and not r3["valid_final"] and not r3["success"]
        print("  [PASS] Persistent invalid JSON -> stops after exactly 1 retry")
        case_results.append(r3)

        n = len(case_results)
        avg_lat = sum(r["latency_ms"] for r in case_results) / n
        total_cost = sum(r["cost_usd"] for r in case_results)
        summary_rows.append({
            "model": f"{provider}:{model}",
            "success": f"{sum(r['success'] for r in case_results)}/{n} ({sum(r['success'] for r in case_results)/n*100:.0f}%)",
            "valid_json_1": f"{sum(r['valid_attempt_1'] for r in case_results)}/{n} ({sum(r['valid_attempt_1'] for r in case_results)/n*100:.0f}%)",
            "valid_json_final": f"{sum(r['valid_final'] for r in case_results)}/{n} ({sum(r['valid_final'] for r in case_results)/n*100:.0f}%)",
            "avg_latency": f"{avg_lat:.0f} ms (mock)",
            "cost": "$0 (local)" if provider == "ollama" else f"${total_cost:.5f} (mock est. paid; $0 free tier)",
        })

    print("\n| Model | Success | Valid JSON (1st try) | Valid JSON (after retry) | Avg Latency | Cost (3 mock tests) |")
    print("|---|---|---|---|---|---|")
    for s in summary_rows:
        print(
            f"| `{s['model']}` | {s['success']} | {s['valid_json_1']} | {s['valid_json_final']} "
            f"| {s['avg_latency']} | {s['cost']} |"
        )


SCHEMA_VERSION = 2


def summarize(spec: str, rows: list[dict[str, Any]]) -> dict[str, Any]:
    provider = spec.split(":", 1)[0]
    n = len(rows)
    ok_rows = [r for r in rows if "error" not in r] or rows  # API/network errors would skew latency
    api_errors = n - len([r for r in rows if "error" not in r])
    cnt = lambda key: sum(bool(r[key]) for r in rows)  # noqa: E731
    pct = lambda c: f"{c}/{n} ({c / n * 100:.0f}%)"  # noqa: E731
    avg = lambda key: sum(r[key] for r in ok_rows) / len(ok_rows)  # noqa: E731
    total_cost = sum(r["cost_usd"] for r in rows)
    return {
        "model": spec,
        "runs_total": n,
        "success": pct(cnt("success")),
        "valid_json_1": pct(cnt("valid_attempt_1")),
        "valid_json_final": pct(cnt("valid_final")),
        "avg_latency_ms": f"{avg('latency_ms'):.0f} ms",
        "avg_ttft_ms": f"{avg('ttft_ms'):.0f} ms",
        "avg_first_attempt_ms": f"{avg('first_attempt_ms'):.0f} ms",
        "api_errors": api_errors,
        "cost": "$0 (local)" if provider == "ollama" else f"${total_cost:.5f} (est. paid; $0 free tier)",
    }


def print_table(summary_rows: list[dict[str, Any]]) -> None:
    print("\n| Model | Success | Valid JSON (1st try) | Valid JSON (after retry) | Avg latency (incl. retry) | Avg 1st-attempt latency | Avg TTFT | Cost (all runs) | API errors |")
    print("|---|---|---|---|---|---|---|---|---|")
    for s in summary_rows:
        print(
            f"| `{s['model']}` | {s['success']} | {s['valid_json_1']} | {s['valid_json_final']} "
            f"| {s['avg_latency_ms']} | {s['avg_first_attempt_ms']} | {s['avg_ttft_ms']} | {s['cost']} | {s['api_errors']} |"
        )
    print("\nNote: Gemini prices are assumed (see PRICING_PER_1M). Ollama latency depends on your hardware; state your machine and model size.")


def write_final(out: Path, all_results: dict[str, list[dict[str, Any]]], meta: dict[str, Any]) -> list[dict[str, Any]]:
    """Write ONE results file holding every model: summary, per-task rows and run metadata."""
    summary_rows = [summarize(spec, rows) for spec, rows in all_results.items()]
    meta = {
        **meta,
        "schema_version": SCHEMA_VERSION,
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "tasks": [t["id"] for t in BASELINE_TASKS],
        "pricing_per_1M_assumed": {k: list(v) for k, v in PRICING_PER_1M.items()},
        "price_override": list(PRICE_OVERRIDE) if PRICE_OVERRIDE else None,
    }
    out.write_text(json.dumps({"meta": meta, "summary": summary_rows, "tasks": all_results}, indent=2), encoding="utf-8")
    return summary_rows


def merge_files(paths: list[str]) -> dict[str, list[dict[str, Any]]]:
    """Combine result files made by separate runs (for example one per model) into one dict."""
    merged: dict[str, list[dict[str, Any]]] = {}
    for p in paths:
        data = json.loads(Path(p).read_text(encoding="utf-8"))
        if data.get("meta", {}).get("schema_version") != SCHEMA_VERSION:
            raise SystemExit(f"{p}: made by an older eval_models.py (stricter checks and per-attempt latency are missing). Re-run it.")
        for spec, rows in data["tasks"].items():
            merged.setdefault(spec, []).extend(rows)  # same model in two files = extra runs
    return merged


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--models",
        nargs="+",
        default=["gemini:gemini-3.5-flash-lite", "ollama:llama3.2"],
        help="List of provider:model specs (provider is gemini or ollama).",
    )
    parser.add_argument("--list-models", action="store_true", help="List available Gemini models for your API key and exit.")
    parser.add_argument("--test-retry", action="store_true", help="Run mock self-test verifying 1-retry-with-error-message behavior.")
    parser.add_argument("--merge", nargs="+", metavar="FILE", help="Combine earlier result files into the single --out file (no API calls).")
    parser.add_argument("--note", default="", help="Free text stored in the results, e.g. your machine and Ollama model size.")
    parser.add_argument("--runs", type=int, default=1, help="Repeat every task this many times per model.")
    parser.add_argument("--price-in", type=float, help="Override Gemini input $/1M tokens.")
    parser.add_argument("--price-out", type=float, help="Override Gemini output $/1M tokens.")
    parser.add_argument("--ollama-url", default="http://localhost:11434")
    parser.add_argument("--env", default=str(Path(__file__).with_name(".env")))
    parser.add_argument("--out", default=str(Path(__file__).with_name("eval_results.json")))
    args = parser.parse_args()

    if args.test_retry:
        run_retry_self_test()
        return

    if args.list_models:
        list_gemini_models(load_api_key(Path(args.env)))
        return

    global PRICE_OVERRIDE
    if args.price_in is not None and args.price_out is not None:
        PRICE_OVERRIDE = (args.price_in, args.price_out)

    out = Path(args.out)

    if args.merge:
        summary_rows = write_final(out, merge_files(args.merge), {"runs_per_task": None, "note": args.note, "merged_from": args.merge})
        print_table(summary_rows)
        print(f"\nMerged {len(args.merge)} files into {out}")
        return

    needs_gemini = any(m.startswith("gemini:") for m in args.models)
    api_key = load_api_key(Path(args.env)) if needs_gemini else ""

    all_results: dict[str, list[dict[str, Any]]] = {}
    for spec in args.models:
        provider, model = spec.split(":", 1)
        print(f"\n=== Evaluating {provider}:{model} ({len(BASELINE_TASKS)} tasks x {args.runs} runs) ===")
        rows = []
        for task, run in ((t, i) for i in range(1, args.runs + 1) for t in BASELINE_TASKS):
            r = run_task(provider, model, task, api_key, args.ollama_url)
            r["run"] = run
            status = "PASS" if r["success"] else ("SCHEMA_OK" if r["valid_final"] else "FAIL")
            err = f" ({r['error']})" if "error" in r else ""
            print(f"  - {task['id']:<22} {status:<9} attempt={r['attempts']} latency={r['latency_ms']}ms ttft={r['ttft_ms']}ms{err}")
            rows.append(r)
            all_results[spec] = rows
            # save after every task so a crash or rate limit never loses finished work
            write_final(out, all_results, {"runs_per_task": args.runs, "note": args.note, "partial": True})

    summary_rows = write_final(out, all_results, {"runs_per_task": args.runs, "note": args.note})
    print_table(summary_rows)
    print(f"\nSaved the single final results file to {out}")


if __name__ == "__main__":
    main()
