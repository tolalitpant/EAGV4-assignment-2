# Smart Tab Manager v1.2.1

## Load the extension
1. Unzip, open `chrome://extensions`, turn on Developer mode.
2. **Load unpacked** and choose the `extension/` folder (the one containing `manifest.json`).
3. For AI grouping open the popup > AI settings:
   - **Gemini:** paste your key and tick the consent box (tab titles and URLs are sent to Google).
   - **Ollama:** start it with `OLLAMA_ORIGINS="chrome-extension://*" ollama serve`, then pull the model (`ollama pull llama3.2`).
     Only `localhost:11434` and `127.0.0.1:11434` are pre-authorized in the manifest.

## Tests (no API keys needed, all calls are mocked)
    node --test tests/ai.test.js            # runs the real extension/ai.js
    cd eval && python3 -m unittest test_retry
    cd eval && python3 eval_models.py --test-retry

## Benchmark: produce the single final eval_results.json
Needs `GEMINI_API_KEY=...` in `eval/.env` and Ollama running (`ollama pull llama3.2`).

    cd eval
    python3 eval_models.py --runs 3 --note "MacBook M2 16GB, llama3.2 3B"

This runs both default models (gemini-3.5-flash-lite and ollama:llama3.2) and writes ONE file, `eval/eval_results.json`,
containing `meta` (date, runs, note, assumed prices), `summary` (the table) and every per-task row including the model's plan.
The file is saved after each task, so a crash or rate limit never loses finished work.

If you ran the models separately (each with its own `--out`), combine them into the single file with no API calls:

    python3 eval_models.py --merge gemini.json ollama.json --out eval_results.json --note "..."

Files from the older script version are rejected by `--merge` on purpose (they used the weaker success check).
Gemini prices in `PRICING_PER_1M` are assumed; check Google's pricing page or pass `--price-in/--price-out`.
