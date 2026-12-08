# Repo rules
Source only. Never commit `.env*`, keys, `node_modules/`, `.codegraph/`, runtime databases, or `*.bak`.
After the first snapshot, change on a branch: `ih-repo start <topic>`. Do not commit on `main`.
Before editing, use CodeGraph (`codegraph_explore` / `codegraph_impact`, or `codegraph explore`). Impact is not proof — run tests.
