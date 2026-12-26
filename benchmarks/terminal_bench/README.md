# Terminal Bench (Harbor) with AgentChat

This repo now ships a headless runner for the AgentChat **local engine**
(`desktop-app/src-tauri/bench-cli`, binary `agentchat-bench`) and a Harbor
custom **installed** agent that uploads that binary into each task container
and runs it there.

## Build the runner

```bash
cargo build --release --manifest-path desktop-app/src-tauri/bench-cli/Cargo.toml
# binary: desktop-app/src-tauri/target/release/agentchat-bench
```

## Run Terminal-Bench 2.0

Harbor is the official Terminal-Bench 2.0 harness:

```bash
uv tool install harbor

export AGENTCHAT_API_KEY=<your model provider key>
export AGENTCHAT_BASE_URL=https://api.commandcode.ai/provider/v1   # OpenAI-compatible /chat/completions endpoint
# optional provider headers, e.g. CommandCode zero-data-retention:
export AGENTCHAT_EXTRA_HEADERS='{"x-cmd-zdr":"1"}'

export PYTHONPATH=$PWD   # so Harbor can import benchmarks.terminal_bench.agentchat_agent

harbor run --dataset terminal-bench@2.0 \
  --agent benchmarks.terminal_bench.agentchat_agent:AgentChatAgent \
  --model cmd:deepseek/deepseek-v4-flash \
  --ak binary_path=$PWD/desktop-app/src-tauri/target/release/agentchat-bench \
  --ak max_iterations=200 \
  --n-concurrent 4
```

or set `AGENTCHAT_BENCH_BINARY` to the absolute binary path and omit
`--ak binary_path=...`.

The adapter only supports OpenAI chat-completions endpoints. Model slugs from
Harbor are resolved through its normal auth resolution (`--model`,
`AGENTCHAT_*` / `OPENAI_*` env vars, `--base-url`).

## Mode choice

Use **Local engine** semantics for Terminal Bench (the runner above does
exactly that): the shell/file tools operate directly on the task container.
Mixed mode's `cloud_*` tools talk to the AgentChat server staging workspace and
cannot touch the task container, so they add latency/noise without helping the
benchmark.

## How the runner behaves

- Workspace root is `/` (the task container filesystem); shell commands may use
  absolute paths like `/app`, while file tools use paths relative to `/`
  (`app/foo.py` → `/app/foo.py`).
- Prompt = full uncensored local system prompt + a Terminal Benchmark section.
- Full access, approvals automatic, up to `max_iterations` model turns,
  subagents supported up to nesting depth 2.
- Progress/events go to stderr; the final answer is printed to stdout.
- Requires `AGENTCHAT_MODEL`, `AGENTCHAT_BASE_URL` and `AGENTCHAT_API_KEY`
  (the Harbor adapter supplies these from the model connection plus env).
