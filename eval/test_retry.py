"""Unit tests proving eval_models.run_task validates every reply and retries once with errors."""

from __future__ import annotations

import json
import unittest
from unittest.mock import patch

import eval_models as em


SAMPLE_TASK = {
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

VALID_PLAN = json.dumps({
    "groups": [{"name": "Dev", "color": "blue", "tabIds": [1, 2]}],
    "summary": "Grouped development tabs.",
})


def _mock_response(text: str) -> dict:
    return {
        "text": text,
        "latency_ms": 120.0,
        "ttft_ms": 60.0,
        "usage": {"prompt_tokens": 100, "completion_tokens": 30},
    }


class TestRetryWithErrorMessage(unittest.TestCase):
    def test_retries_once_on_invalid_json_then_succeeds(self) -> None:
        recorded_messages: list[list[dict[str, str]]] = []
        replies = [_mock_response("{not valid json"), _mock_response(VALID_PLAN)]

        def fake_stream(model: str, api_key: str, messages: list[dict[str, str]]) -> dict:
            recorded_messages.append([dict(m) for m in messages])
            return replies[len(recorded_messages) - 1]

        with patch.object(em, "stream_gemini", side_effect=fake_stream):
            result = em.run_task("gemini", "gemini-3.5-flash-lite", SAMPLE_TASK, "fake-key", "")

        self.assertEqual(len(recorded_messages), 2)
        self.assertEqual(result["attempts"], 2)
        self.assertFalse(result["valid_attempt_1"])
        self.assertTrue(result["valid_final"])
        self.assertTrue(result["success"])
        self.assertEqual(result["errors"], [])

        # Confirm the retry message includes the previous bad reply and validation error.
        retry_turn = recorded_messages[1]
        self.assertEqual(retry_turn[-2]["role"], "assistant")
        self.assertEqual(retry_turn[-2]["content"], "{not valid json")
        self.assertEqual(retry_turn[-1]["role"], "user")
        self.assertIn("Invalid JSON", retry_turn[-1]["content"])

    def test_retries_once_on_schema_violation_then_succeeds(self) -> None:
        recorded_messages: list[list[dict[str, str]]] = []
        bad_schema_reply = json.dumps({
            "groups": [{"name": "Dev", "color": "neon", "tabIds": [1, 999]}],
            "summary": "Bad color and unknown tab id.",
        })
        replies = [_mock_response(bad_schema_reply), _mock_response(VALID_PLAN)]

        def fake_stream(model: str, api_key: str, messages: list[dict[str, str]]) -> dict:
            recorded_messages.append([dict(m) for m in messages])
            return replies[len(recorded_messages) - 1]

        with patch.object(em, "stream_gemini", side_effect=fake_stream):
            result = em.run_task("gemini", "gemini-3.5-flash-lite", SAMPLE_TASK, "fake-key", "")

        self.assertEqual(len(recorded_messages), 2)
        self.assertEqual(result["attempts"], 2)
        self.assertFalse(result["valid_attempt_1"])
        self.assertTrue(result["valid_final"])
        self.assertTrue(result["success"])

        retry_prompt = recorded_messages[1][-1]["content"]
        self.assertIn("groups[0].color", retry_prompt)
        self.assertIn("999", retry_prompt)

    def test_stops_after_one_retry_when_still_invalid(self) -> None:
        call_count = 0

        def fake_stream(model: str, api_key: str, messages: list[dict[str, str]]) -> dict:
            nonlocal call_count
            call_count += 1
            return _mock_response("still not json")

        with patch.object(em, "stream_gemini", side_effect=fake_stream):
            result = em.run_task("gemini", "gemini-3.5-flash-lite", SAMPLE_TASK, "fake-key", "")

        self.assertEqual(call_count, 2)  # 1 initial + 1 retry
        self.assertEqual(result["attempts"], 2)
        self.assertFalse(result["valid_attempt_1"])
        self.assertFalse(result["valid_final"])
        self.assertFalse(result["success"])
        self.assertTrue(any("Invalid JSON" in err for err in result["errors"]))


class TestStricterAssertionsAndData(unittest.TestCase):
    def test_everything_in_one_group_no_longer_passes(self) -> None:
        task = {
            **SAMPLE_TASK,
            "tabs": SAMPLE_TASK["tabs"] + [{"id": 3, "title": "Amazon", "url": "https://www.amazon.com"}],
            "must_not_pair": [(1, 3)],
        }
        lazy_plan = json.dumps({
            "groups": [{"name": "Everything", "color": "blue", "tabIds": [1, 2, 3]}],
            "summary": "All in one.",
        })
        with patch.object(em, "stream_gemini", return_value=_mock_response(lazy_plan)):
            result = em.run_task("gemini", "gemini-3.5-flash-lite", task, "fake-key", "")
        self.assertTrue(result["valid_final"])
        self.assertFalse(result["success"])

    def test_null_reply_is_retried_with_an_error(self) -> None:
        seen: list[list[dict[str, str]]] = []
        replies = [_mock_response("null"), _mock_response(VALID_PLAN)]

        def fake_stream(model: str, api_key: str, messages: list[dict[str, str]]) -> dict:
            seen.append([dict(m) for m in messages])
            return replies[len(seen) - 1]

        with patch.object(em, "stream_gemini", side_effect=fake_stream):
            result = em.run_task("gemini", "gemini-3.5-flash-lite", SAMPLE_TASK, "fake-key", "")
        self.assertEqual(result["attempts"], 2)
        self.assertIn("Expected a JSON object", seen[1][-1]["content"])

    def test_baseline_tasks_are_self_consistent(self) -> None:
        for task in em.BASELINE_TASKS:
            ids = {t["id"] for t in task["tabs"]}
            pairs = {frozenset(p) for p in task.get("must_pair", [])}
            antipairs = {frozenset(p) for p in task.get("must_not_pair", [])}
            self.assertFalse(pairs & antipairs, task["id"])
            for p in pairs | antipairs:
                self.assertTrue(p <= ids, f"{task['id']}: unknown tab id in {set(p)}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
