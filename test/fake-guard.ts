import {chmodSync, mkdirSync, writeFileSync} from "node:fs";
import {delimiter, join} from "node:path";

/** An account with the platform's guard, and a Codex that says of its hooks what the test wants; Codex is found by PATH. */
export function fakeGuard(dir: string) {
  const script = join(dir, "guest-thread-guard.py"), home = join(dir, "home"), bin = join(dir, "bin"), said = join(dir, "codex-says.json");
  const codexHome = join(home, ".codex"), claudeHome = join(home, ".claude");
  for (const d of [codexHome, claudeHome, bin]) mkdirSync(d, {recursive: true});
  let writes = 0;
  const hooks = (matcher = "*") => ({hooks: {PreToolUse: [{matcher, hooks: [{type: "command", command: "python3 " + script}]}]}, n: ++writes});
  const at = {
    script, home, codexHome, claudeHome, codex: join(bin, "codex"),
    /** Knows other channels, or is from before them: then it says nothing to the question. */
    knows: (yes: boolean) => writeFileSync(script, yes ? "print('guest')\n" : ""),
    codexFile: (value: object = hooks()) => writeFileSync(join(codexHome, "hooks.json"), JSON.stringify(value)),
    claudeFile: (value: object = hooks()) => writeFileSync(join(claudeHome, "settings.json"), JSON.stringify(value)),
    hooks,
    /** As Codex keeps it: allowing a hook changes config.toml too. */
    codexSays: (hook: object | null = {enabled: true, trustStatus: "trusted"}) => {
      writeFileSync(said, JSON.stringify(hook && [{command: "python3 " + script, ...hook}])); writeFileSync(join(codexHome, "config.toml"), "# " + ++writes);
    },
  };
  writeFileSync(at.codex, `#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if m.get("id") == 1: print(json.dumps({"id": 1, "result": {}}), flush=True)
    if m.get("id") == 2:
        hooks = json.load(open(${JSON.stringify(said)}))
        if hooks is None: sys.exit(1)
        print(json.dumps({"id": 2, "result": {"data": [{"hooks": hooks}]}}), flush=True)
`);
  chmodSync(at.codex, 0o755);
  at.knows(true); at.codexFile(); at.claudeFile(); at.codexSays();
  return {...at, path: bin + delimiter + process.env.PATH};
}
