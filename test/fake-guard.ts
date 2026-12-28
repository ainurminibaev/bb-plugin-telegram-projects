import {chmodSync, mkdirSync, symlinkSync, writeFileSync} from "node:fs";
import {delimiter, join} from "node:path";

export const REFUSED = "This is a reading turn: it only looks.";
/** An account with the platform's guard, and a Codex that says of its hooks what the test wants; Codex is found by PATH. */
export function fakeGuard(dir: string) {
  const script = join(dir, "guest-thread-guard.py"), home = join(dir, "home"), bin = join(dir, "bin"), said = join(dir, "codex-says.json");
  const closes = (channelPrivateRoot: string) => writeFileSync(join(dir, "guest-thread-guard.json"), JSON.stringify({channelPrivateRoot}));
  mkdirSync(join(dir, "work"), {recursive: true}); closes(join(dir, "work"));
  const codexHome = join(home, ".codex"), claudeHome = join(home, ".claude");
  for (const d of [codexHome, claudeHome, bin]) mkdirSync(d, {recursive: true});
  let writes = 0;
  const hooks = (matcher = "*") => ({hooks: {PreToolUse: [{matcher, hooks: [{type: "command", command: "python3 " + script}]}]}, n: ++writes});
  const at = {
    closes, script, home, codexHome, claudeHome, codex: join(bin, "codex"),
    /** Knows other channels, or is from before them: then it says nothing to the question. */
    knows: (yes: boolean) => writeFileSync(script, yes ? "print('guest')\n" : ""),
    /** Refuses every tool of these threads, as the platform's one does while the bridge keeps them as reading turns. */
    refuses: (yes = true) => writeFileSync(script, ["import json, os, sys", 'if sys.argv[1:] == ["--channels"]: print("guest")',
      `elif ${yes ? "True" : "False"} and json.load(sys.stdin)["tool_name"] and os.environ["BB_THREAD_ID"]:`, `    print(${JSON.stringify(REFUSED)}, file=sys.stderr)`, "    sys.exit(2)", ""].join("\n")),
    /** Answers right, but late. */
    slow: (seconds: number) => writeFileSync(script, `import time\ntime.sleep(${seconds})\nprint('guest')\n`),
    codexFile: (value: object = hooks()) => writeFileSync(join(codexHome, "hooks.json"), JSON.stringify(value)),
    claudeFile: (value: object = hooks()) => writeFileSync(join(claudeHome, "settings.json"), JSON.stringify(value)),
    hooks,
    /** As Codex keeps it: allowing a hook changes config.toml too. */
    codexSays: (hook: object | null = {enabled: true, trustStatus: "trusted"}) => {
      writeFileSync(said, JSON.stringify(hook && [{command: "python3 " + script, ...hook}])); writeFileSync(join(codexHome, "config.toml"), "# " + ++writes);
    },
    codexSlow: (seconds: number) => writeFileSync(join(dir, "codex-slow"), String(seconds)),
    /** The owner's folder and a conversation's own one, as the bridge makes it: links and one setting. */
    folders: () => {
      const installation = join(dir, "work"), folder = join(dir, "talk");
      for (const d of [installation, folder]) for (const k of [".claude", ".codex"]) mkdirSync(join(d, k), {recursive: true});
      writeFileSync(join(installation, ".mcp.json"), "{}"); writeFileSync(join(installation, ".codex/config.toml"), "# owner's");
      for (const rel of [".mcp.json", ".codex/config.toml"]) symlinkSync(join(installation, rel), join(folder, rel));
      writeFileSync(join(folder, ".claude/settings.json"), '{"enableAllProjectMcpServers": true}');
      writeFileSync(join(folder, ".vallis-conversation.json"), JSON.stringify({installation}));
      return {installation, folder};
    },
  };
  writeFileSync(at.codex, `#!/usr/bin/env python3
import json, os, sys, time
def off(cwd):
    try: return "hooks=false" in open(os.path.join(cwd, ".codex/config.toml")).read()
    except OSError: return False
for line in sys.stdin:
    m = json.loads(line)
    if m.get("id") == 1: print(json.dumps({"id": 1, "result": {}}), flush=True)
    if m.get("id") == 2:
        hooks = json.load(open(${JSON.stringify(said)}))
        if hooks is None: sys.exit(1)
        slow = os.path.join(os.path.dirname(${JSON.stringify(said)}), "codex-slow")
        if os.path.exists(slow): time.sleep(float(open(slow).read()))
        print(json.dumps({"id": 2, "result": {"data": [{"cwd": c, "hooks": [] if off(c) else hooks} for c in m["params"]["cwds"]]}}), flush=True)
`);
  chmodSync(at.codex, 0o755);
  at.knows(true); at.codexFile(); at.claudeFile(); at.codexSays();
  return {...at, path: bin + delimiter + process.env.PATH};
}
