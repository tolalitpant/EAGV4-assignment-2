import json
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any


def load_api_key(env_path: str = ".env") -> str:
    for line in Path(env_path).read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line.startswith("GEMINI_API_KEY="):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise RuntimeError("GEMINI_API_KEY not found in .env")


def ask_gemini(
    contents: str | list[dict[str, Any]],
    model: str = "gemini-3.5-flash-lite",
) -> str:
    api_key = load_api_key()
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse"

    if isinstance(contents, str):
        contents = [{"role": "user", "parts": [{"text": contents}]}]

    payload = {"contents": contents}

    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
        method="POST",
    )

    chunks: list[str] = []
    try:
        with urllib.request.urlopen(req) as resp:
            for raw_line in resp:
                line = raw_line.decode("utf-8").strip()
                if not line.startswith("data: "):
                    continue
                data = json.loads(line[6:])
                parts = (
                    data.get("candidates", [{}])[0]
                    .get("content", {})
                    .get("parts", [])
                )
                for part in parts:
                    text = part.get("text", "")
                    if text:
                        print(text, end="", flush=True)
                        chunks.append(text)
        print()
        return "".join(chunks)
    except urllib.error.HTTPError as e:
        error_msg = f"HTTP {e.code}: {e.read().decode('utf-8', errors='replace')}"
        print(error_msg)
        return error_msg


def _matches_type(value: Any, expected_type: str) -> bool:
    if expected_type == "string":
        return isinstance(value, str)
    if expected_type == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected_type == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if expected_type == "boolean":
        return isinstance(value, bool)
    if expected_type == "array":
        return isinstance(value, list)
    if expected_type == "object":
        return isinstance(value, dict)
    return True


def validate_against_schema(data: Any, schema: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    if not isinstance(data, dict):
        return [f"Expected a JSON object, got {type(data).__name__}."]

    properties: dict[str, Any] = schema.get("properties", {})
    required: list[str] = schema.get("required", [])

    for field in required:
        if field not in data:
            errors.append(f"Missing required field '{field}'.")

    if schema.get("additionalProperties") is False:
        for field in data:
            if field not in properties:
                errors.append(f"Unexpected field '{field}'.")

    for field, rules in properties.items():
        if field not in data:
            continue
        value = data[field]
        expected_type = rules.get("type")
        if expected_type and not _matches_type(value, expected_type):
            errors.append(
                f"Field '{field}' must be of type '{expected_type}', got {type(value).__name__}."
            )
            continue
        if expected_type == "string" and "minLength" in rules:
            if len(value.strip()) < rules["minLength"]:
                errors.append(
                    f"Field '{field}' must have length >= {rules['minLength']}."
                )
        if expected_type in ("integer", "number") and "minimum" in rules:
            if value < rules["minimum"]:
                errors.append(
                    f"Field '{field}' must be >= {rules['minimum']}, got {value}."
                )

    return errors


def ask_gemini_with_schema(
    prompt: str,
    schema: dict[str, Any],
    model: str = "gemini-3.5-flash-lite",
    max_attempts: int = 2,  # 1 initial try + exactly 1 retry
) -> dict[str, Any]:
    initial_message = (
        f"{prompt}\n\n"
        "Respond with ONLY valid raw JSON (no markdown fences, no extra text) "
        "matching this schema:\n"
        f"{json.dumps(schema, indent=2)}"
    )
    contents: list[dict[str, Any]] = [
        {"role": "user", "parts": [{"text": initial_message}]}
    ]

    print("\n--- Schema ---")
    print(json.dumps(schema, indent=2))

    last_errors: list[str] = []
    last_reply = ""

    for attempt in range(1, max_attempts + 1):
        print(f"\n--- Attempt {attempt}/{max_attempts} ---")
        last_reply = ask_gemini(contents, model=model)

        try:
            parsed = json.loads(last_reply.strip())
        except json.JSONDecodeError as e:
            last_errors = [f"Invalid JSON: {e}"]
        else:
            last_errors = validate_against_schema(parsed, schema)
            if not last_errors:
                print(f"\nValid JSON received on attempt {attempt}.")
                return {"status": "ok", "attempts": attempt, "data": parsed}

        error_text = "\n".join(f"- {err}" for err in last_errors)
        print(f"\nValidation failed:\n{error_text}")

        if attempt < max_attempts:
            contents.append({"role": "model", "parts": [{"text": last_reply}]})
            contents.append(
                {
                    "role": "user",
                    "parts": [
                        {
                            "text": (
                                "Your previous reply failed JSON/schema validation with these errors:\n"
                                f"{error_text}\n\n"
                                "Please fix the errors and return ONLY valid raw JSON matching the schema."
                            )
                        }
                    ],
                }
            )

    print(
        f"\n[HANDOFF TO HUMAN] Failed after {max_attempts} attempts. "
        "Escalating this case for manual review."
    )
    return {
        "status": "escalate_to_human",
        "attempts": max_attempts,
        "errors": last_errors,
        "last_reply": last_reply,
    }


def main() -> None:
    schema = {
        "type": "object",
        "properties": {
            "topic": {"type": "string", "minLength": 1},
            "line_1": {"type": "string", "minLength": 1},
            "line_2": {"type": "string", "minLength": 1},
            "line_count": {"type": "integer", "minimum": 2},
        },
        "required": ["topic", "line_1", "line_2", "line_count"],
        "additionalProperties": False,
    }

    result = ask_gemini_with_schema(
        prompt="Write 2 lines on the Milky Way.",
        schema=schema,
        max_attempts=2,
    )
    print("\nFinal result:", json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
