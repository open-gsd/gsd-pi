import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { TestContext } from "node:test";

/** A local Git stand-in that records the remote check. */
export function gitRemote(t: TestContext, home: string, env: NodeJS.ProcessEnv) {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const path = env.PATH;
  const marker = join(bin, "checked");
  writeFileSync(join(bin, "git"), `#!/bin/sh
case "$*" in
  "remote get-url origin") test -f .git-origin && echo example ;;
  "ls-remote --exit-code origin HEAD") echo checked >> "$(dirname "$0")/checked"; echo HEAD ;;
  *) PATH="\${PATH#*:}" exec git "$@" ;;
esac
`, { mode: 0o755 });
  env.PATH = bin + delimiter + path;
  t.after(() => { env.PATH = path; });
  return () => existsSync(marker);
}
