"""Verify E0--E6 from stored images and browser evidence. Requires Node.js.
No page is launched. Original HTML is only read as text for E0.
"""
from pathlib import Path
import json
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
shots = sorted((ROOT / "results/main/shots").glob("*/render.json"))
if len(shots) != 300:
    raise SystemExit("Expected 300 browser records")
with tempfile.TemporaryDirectory() as tmp:
    dest = Path(tmp) / "recalculated.json"
    for i, render in enumerate(shots, start=1):
        folder = render.parent
        saved = json.loads((folder / "checks.json").read_text(encoding="utf-8"))
        task = folder.name.split("-")[0]
        subprocess.run(
            ["node", "harness/checks.mjs", "--render", str(render),
             "--html", "results/main/html/" + folder.name + ".html",
             "--prompts", "prompts/eval.jsonl", "--prompt-id", task,
             "--out", str(dest)],
            cwd=ROOT, check=True, stdout=subprocess.DEVNULL)
        actual = json.loads(dest.read_text(encoding="utf-8"))
        for key in ("E0", "E1", "E2", "E3", "E4", "E5", "E6"):
            if actual["checks"][key]["pass"] != saved["checks"][key]["pass"]:
                raise ValueError(f"{folder.name}: {key}")
        if i % 50 == 0:
            print(f"Verified {i} of {len(shots)} files", flush=True)
print("All 2,100 binary decisions match the archived records.")
