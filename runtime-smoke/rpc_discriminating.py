#!/usr/bin/env python3
"""Discriminating, offline Pi v0.73.1 RPC lifecycle fixture.

Run against a publisher-hash-verified standalone binary, in a new writable
cloud output directory. Uses only synthetic local model metadata and a fixture
that handles the test input before any prompt/provider execution.
"""
import argparse
import json
import os
import pathlib
import select
import subprocess
import time

PARSER = argparse.ArgumentParser()
PARSER.add_argument("--pi-binary", required=True, type=pathlib.Path)
PARSER.add_argument("--base-index", required=True, type=pathlib.Path)
PARSER.add_argument("--candidate-index", required=True, type=pathlib.Path)
PARSER.add_argument("--out-dir", required=True, type=pathlib.Path)
ARGS = PARSER.parse_args()
OUT = ARGS.out_dir.resolve()
OUT.mkdir(parents=True, exist_ok=False)
BINARY = ARGS.pi_binary.resolve()
SOURCES = {"base": ARGS.base_index.resolve(), "candidate": ARGS.candidate_index.resolve()}
MODELS = [
    {"id": "claude-alpha", "contextWindow": 1_000_000, "maxTokens": 32_000},
    {"id": "other-beta", "contextWindow": 400_000, "maxTokens": 32_000},
    {"id": "constructor", "contextWindow": 400_000, "maxTokens": 32_000},
]
MARKER = "offline fixture handled input only"

def test_extension(scenario):
    # Both explicit -e paths are loaded in order; the fixture is passed last.
    # Startup reaches the original extension first, then this deliberately
    # uncaps one fixture model so the subsequent event must do real work.
    return """
export default function(pi) {
  const scenario = SCENARIO;
  pi.on("session_start", async (_event, ctx) => {
    if (scenario === "select") {
      const model = ctx.modelRegistry.find("fixture", "other-beta");
      if (!model) throw new Error("missing fixture other-beta");
      const before = model.contextWindow;
      model.contextWindow = 400000;
      ctx.ui.notify("fixture reset select:" + before + "->" + model.contextWindow, "info");
    } else if (scenario === "input") {
      const model = ctx.modelRegistry.find("fixture", "claude-alpha");
      if (!model || !ctx.model || ctx.model.id !== "claude-alpha") {
        throw new Error("missing fixture claude-alpha");
      }
      const before = ctx.model.contextWindow;
      model.contextWindow = 1000000;
      ctx.model.contextWindow = 1000000;
      ctx.ui.notify("fixture reset input:" + before + "->" + ctx.model.contextWindow, "info");
    } else {
      ctx.ui.notify("fixture diagnostics startup", "info");
    }
  });
  pi.on("input", async (event, ctx) => {
    // Never forward ANY input to a provider in this isolated test process.
    ctx.ui.notify("fixture handled input:" + ctx.model?.contextWindow + ":" + (event.text === MARKER), "info");
    return { action: "handled" };
  });
}
""".replace("SCENARIO", json.dumps(scenario), 1).replace("MARKER", json.dumps(MARKER), 1)

def run(kind, scenario):
    root = OUT / f"{kind}-{scenario}"
    agent, project = root / "agent", root / "project"
    for d in (agent / "extensions", project / ".pi/extensions", root / "home", root / "sessions"):
        d.mkdir(parents=True)
    (agent / "models.json").write_text(json.dumps({
        "providers": {"fixture": {"baseUrl": "http://127.0.0.1:1/v1",
            "api": "openai-completions", "apiKey": "synthetic-no-network", "models": MODELS}}
    }))
    (agent / "extensions/context-cap.json").write_text(json.dumps({
        "matchPatterns": ["*"], "cap": 200_000, "appliesOver": 0,
    }))
    if scenario == "diagnostics":
        # Main accepts null silently, candidate warns and retains global cap.
        (project / ".pi/extensions/context-cap.json").write_text('{"cap":null}')
    fixture = root / "fixture.ts"
    fixture.write_text(test_extension(scenario))
    cmd = [str(BINARY), "--offline", "--mode", "rpc", "--no-extensions",
           "--no-session", "--session-dir", str(root / "sessions"),
           "--provider", "fixture", "--model", "claude-alpha",
           "-e", str(SOURCES[kind]), "-e", str(fixture)]
    env = {"PATH": os.environ["PATH"], "HOME": str(root / "home"),
           "PI_CODING_AGENT_DIR": str(agent), "PI_OFFLINE": "1"}
    stderr_path = root / "stderr.log"
    records, results = [], {}
    buffer = b""
    request_index = 0
    with stderr_path.open("w") as err:
        proc = subprocess.Popen(cmd, cwd=project, env=env, stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=err)
        def next_line(deadline):
            nonlocal buffer
            while b"\n" not in buffer:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("RPC response timed out")
                if select.select([proc.stdout], [], [], remaining)[0]:
                    data = os.read(proc.stdout.fileno(), 65536)
                    if not data:
                        raise RuntimeError(f"Pi exited ({proc.poll()})")
                    buffer += data
            line, buffer = buffer.split(b"\n", 1)
            return line
        def req(typ, **kwargs):
            nonlocal request_index
            request_index += 1
            reqid = f"req-{request_index}-{typ}"
            proc.stdin.write((json.dumps({"id": reqid, "type": typ, **kwargs}) + "\n").encode())
            proc.stdin.flush()
            deadline = time.monotonic() + 15
            while True:
                line = next_line(deadline)
                if not line.strip(): continue
                try: event = json.loads(line)
                except json.JSONDecodeError:
                    records.append({"non_json_stdout": line.decode("utf-8", "replace")})
                    continue
                records.append(event)
                if event.get("type") == "response" and event.get("id") == reqid:
                    assert event.get("success") is True, event
                    return event.get("data")
        def notifications():
            return [r for r in records if r.get("type") == "extension_ui_request"
                    and r.get("method") == "notify"]
        def notified(message):
            return any(r.get("message") == message for r in notifications())
        def available():
            data = req("get_available_models")
            return {m["id"]: m["contextWindow"] for m in data["models"]
                    if m["provider"] == "fixture"}
        try:
            initial = req("get_state")
            windows = available()
            expected_constructor = 200_000 if kind == "candidate" else 400_000
            assert windows["constructor"] == expected_constructor, windows
            assert any(r.get("message", "").startswith("context-cap: capped") for r in notifications()), notifications()
            if scenario == "select":
                assert notified("fixture reset select:200000->400000"), notifications()
                assert windows["other-beta"] == 400_000, windows
                switched = req("set_model", provider="fixture", modelId="other-beta")
                expected = 200_000 if kind == "candidate" else 400_000
                assert switched["contextWindow"] == expected, switched
                final = req("get_state")
                assert final["model"]["id"] == "other-beta", final
                assert final["model"]["contextWindow"] == expected, final
                assert available()["other-beta"] == expected
                results = {"uncapped_before": windows["other-beta"], "after_select": expected}
            elif scenario == "input":
                # Require the exact startup marker proving the fixture loaded,
                # and confirm the pre-input window, before any prompt command.
                assert notified("fixture reset input:200000->1000000"), notifications()
                assert initial["model"]["contextWindow"] == 1_000_000, initial
                req("prompt", message=MARKER)
                final = req("get_state")
                expected = 200_000 if kind == "candidate" else 1_000_000
                assert notified(f"fixture handled input:{expected}:true"), notifications()
                assert final["model"]["contextWindow"] == expected, final
                assert available()["claude-alpha"] == expected
                assert final["messageCount"] == initial["messageCount"], final
                assert final["isStreaming"] is False, final
                assert not any(r.get("type") in {"agent_start", "turn_start", "message_start"}
                               for r in records), records
                results = {"uncapped_before": initial["model"]["contextWindow"],
                           "after_handled_input": expected, "messages": final["messageCount"]}
            else:
                assert notified("fixture diagnostics startup")
                warnings = [r for r in notifications()
                            if r.get("notifyType") == "warning"
                            and "ignoring invalid cap" in r.get("message", "")]
                assert len(warnings) == (1 if kind == "candidate" else 0), notifications()
                assert initial["model"]["contextWindow"] == 200_000, initial
                results = {"warning_count": len(warnings),
                           "window": initial["model"]["contextWindow"]}
            result = {"kind": kind, "scenario": scenario, "requests": request_index,
                      "constructor": expected_constructor, **results,
                      "notifications": notifications()}
            (root / "result.json").write_text(json.dumps(result, indent=2) + "\n")
            return result
        finally:
            proc.terminate()
            try: proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
            (root / "rpc-events.json").write_text(json.dumps(records, indent=2) + "\n")

for name in ("base", "candidate"):
    for case in ("select", "input", "diagnostics"):
        print(json.dumps(run(name, case)), flush=True)
