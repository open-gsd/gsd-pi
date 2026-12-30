// Project/App: gsd-pi
// File Purpose: Which interpreter paths GSD writes into Verify commands, and
// what the gate and the planning tools do with every other path.

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runPostUnitVerification } from "../auto-verification.ts";
import { closeDatabase, getTask, insertMilestone, insertSlice, insertTask, openDatabase, upsertTaskPlanning } from "../gsd-db.ts";
import { internalPlanningInvocation } from "../planning-invocation.ts";
import {
  assertPlannedInterpreterPaths,
  formatPythonInvocation,
  InterpreterPathError,
  interpreterInvocation,
  normalizePythonCommand,
  normalizeVerifyCommandForVenv,
} from "../python-resolver.ts";
import { executeGsdExec } from "../tools/exec-tool.ts";
import { handlePlanTask } from "../tools/plan-task.ts";
import { handleReplanTask } from "../tools/replan-task.ts";
import { runVerificationGate, runVerificationGateForTargets } from "../verification-gate.ts";
import { decideVerificationVerdict } from "../verification-verdict.ts";
import { approvedProject } from "./helpers/approved-project.ts";

type Shell = "posix" | "git-bash" | "cmd";

function accepts(command: string, shell: Shell): boolean {
  try {
    assertPlannedInterpreterPaths(command, () => shell);
    return true;
  } catch (error) {
    assert.ok(error instanceof InterpreterPathError, String(error));
    return false;
  }
}

describe("interpreter paths in a command", () => {
  test("a POSIX shell gets the unquoted path, or the quoted path when it has a space", () => {
    for (const [path, text] of [
      ["/home/u/proj/.venv/bin/python", "/home/u/proj/.venv/bin/python"],
      ["/home/u/my proj/.venv/bin/python3", '"/home/u/my proj/.venv/bin/python3"'],
      ["/srv/a.b_c-d+e@f~g/venv/bin/python", "/srv/a.b_c-d+e@f~g/venv/bin/python"],
      ["/srv/100%/a=b/c#/x!,y^z:1/.venv/bin/python", "/srv/100%/a=b/c#/x!,y^z:1/.venv/bin/python"],
      ["/home/Jörg/проект/プロジェクト/.venv/bin/python", "/home/Jörg/проект/プロジェクト/.venv/bin/python"],
      ["/srv/{{name}}/.venv/bin/python", "/srv/{{name}}/.venv/bin/python"],
      ["/srv/Copy (1)/.venv/bin/python", '"/srv/Copy (1)/.venv/bin/python"'],
      ["/srv/A&B Lab/.venv/bin/python", '"/srv/A&B Lab/.venv/bin/python"'],
      ["/srv/it's mine; or [not]/.venv/bin/python", '"/srv/it\'s mine; or [not]/.venv/bin/python"'],
      ['/srv/a "b" \\c/.venv/bin/python', '"/srv/a \\"b\\" \\\\c/.venv/bin/python"'],
      ["venv/bin/python", "venv/bin/python"],
    ] as const) {
      assert.equal(interpreterInvocation(path, () => "posix"), text, path);
      if (path.startsWith("/")) assert.equal(accepts(`cd sub && ${text} -m pytest`, "posix"), true, path);
    }
  });

  test("a POSIX shell gets a path with other special characters in quotes", () => {
    for (const name of ["reports[2026]", "Sample(1)", "it's", "a&b", "a;b", "a|b", "a<b", "a>b", "a*b", "a?b", "{a,b}", "{1..2}"]) {
      const path = `/srv/${name}/.venv/bin/python`;
      assert.equal(interpreterInvocation(path, () => "posix"), `"${path}"`, name);
      assert.equal(accepts(`"${path}" -m pytest`, "posix"), true, name);
      assert.equal(accepts(`${path} -m pytest`, "posix"), false, name);
    }
    assert.equal(interpreterInvocation("a=b/bin/python", () => "posix"), '"a=b/bin/python"');
  });

  test("a POSIX shell gets only a path that it reads as exactly this path", () => {
    for (const name of [
      "a`b`", "a$b", "$(b)", "a\\b", "$(b) c", "`b` c", "$b c", "a\nb", "a\tb", "a\u0001b", "a\u007fb",
    ]) {
      const path = `/srv/${name}/.venv/bin/python`;
      assert.equal(interpreterInvocation(path, () => "posix"), null, JSON.stringify(name));
      assert.equal(accepts(`${formatPythonInvocation(path)} -m pytest`, "posix"), false, JSON.stringify(name));
    }
  });

  test("special characters in a quoted path need a place outside other quotes", () => {
    const plain = '"/srv/my lab/.venv/bin/python"';
    const special = '"/srv/A&B Lab/.venv/bin/python"';
    for (const before of [
      "", "cd 'x y' && ", 'echo "$HOME" && ', "grep a\\.b c && ", "test $(ls) && ", "sh -c 'cd x && ",
      'cd "$(pwd)" && ', 'cd "$(dirname "$(pwd)")" && ', 'cd "${X:-"a b"}" && ', 'cd "`pwd`" && ', "echo $'a\\n' && ", 'echo "$(cd x; ', "echo `cd x; ",
      "make # it's\ncd x && ", "echo a#'b' && ", "cat <<EOF\nit's\nEOF\ncd x && ", "cat <<-'E F' && cd x\n\tit's\n\tE F\ncd x && ", "grep a <<< 'b' && ",
      'case x in x) echo "a";; esac; ', 'f() { echo "a)"; }; ',
    ]) {
      assert.equal(accepts(`${before}${special} -V`, "posix"), true, before);
    }
    for (const before of [
      'bash -c "cd x; ', "sh -c 'echo \"x; ", "echo $'a && ", "echo $'a\\' && ", 'echo "$(echo "x; ', 'echo `echo "x; ', "echo ${X:-a; ",
      "cat <<EOF\ncd x && ", "cat <<EOF\na\\\nEOF\ncd x && ", 'echo "$(case x in x) echo "; ', 'echo "${X:-it\'s}" \' ; ', "echo \\",
    ]) {
      assert.equal(accepts(`${before}${special} -V`, "posix"), false, before);
      assert.equal(accepts(`${before}${plain} -V`, "posix"), true, before);
    }
    // bash can expand a brace list in a substitution in double quotes.
    for (const before of ['echo "`cd x; ', 'echo "$(cd x; ', "echo \"$(sh -c 'cd x; "]) {
      assert.equal(accepts(`${before}"/srv/{a,b} c/.venv/bin/python" -V`, "posix"), false, before);
      assert.equal(accepts(`${before}"/srv/{{a}} (c)/.venv/bin/python" -V`, "posix"), true, before);
    }
  });

  test("Windows paths follow the shell that runs the command", () => {
    for (const [text, bash, cmd] of [
      ["D:\\proj\\.venv\\Scripts\\python.exe", false, true],
      ["C:\\Users\\RUNNER~1\\C#\\a+b\\Jörg\\.venv\\Scripts\\python.exe", false, true],
      ["D:/proj/.venv/Scripts/python.exe", true, true],
      ["D:\\a&b\\.venv\\Scripts\\python.exe", false, false],
      ["D:\\100%\\.venv\\Scripts\\python.exe", false, false],
      ["D:\\a^b\\.venv\\Scripts\\python.exe", false, false],
      ['"D:\\\\my proj (x86)\\\\.venv\\\\Scripts\\\\python.exe"', true, false],
      ['"D:\\my proj\\.venv\\Scripts\\python.exe"', true, false],
      ['"D:/A&B Lab/.venv/Scripts/python.exe"', true, false],
      ['"D:\\\\$(b) c\\\\.venv\\\\Scripts\\\\python.exe"', false, false],
    ] as const) {
      assert.equal(accepts(`${text} -m pytest`, "git-bash"), bash, `git-bash ${text}`);
      assert.equal(accepts(`${text} -m pytest`, "cmd"), cmd, `cmd ${text}`);
    }
    // A path that is not plain as it is goes in quotes to Git Bash. cmd gets no other form.
    const shellOf = (command: string) => /(?:^|\s)[A-Z]:\\/.test(command) ? "cmd" : "git-bash";
    assert.equal(interpreterInvocation("D:\\proj\\.venv\\Scripts\\python.exe", shellOf), "D:\\proj\\.venv\\Scripts\\python.exe");
    assert.equal(interpreterInvocation("D:\\a&b\\.venv\\Scripts\\python.exe", shellOf), '"D:\\\\a&b\\\\.venv\\\\Scripts\\\\python.exe"');
    assert.equal(interpreterInvocation("D:\\a&b\\.venv\\Scripts\\python.exe", () => "cmd"), null);
    assert.equal(interpreterInvocation("D:\\$(b)\\.venv\\Scripts\\python.exe", shellOf), null);
    // cmd keeps the quotes of a line that does not start with one.
    assert.equal(accepts('cd app && "D:\\\\A&B Lab\\\\.venv\\\\Scripts\\\\python.exe" -V', "cmd"), true);
    assert.equal(accepts('cd app && "D:\\\\50% off\\\\.venv\\\\Scripts\\\\python.exe" -V', "cmd"), false);
    assert.equal(accepts('echo "a && "D:\\\\A&B Lab\\\\.venv\\\\Scripts\\\\python.exe" -V', "cmd"), false);
  });

  test("cmd gets an unquoted path with characters that are plain for cmd", () => {
    for (const [name, quotedForBash] of [
      ["reports[2026]", true], ["it's", true], ["a[b", true], ["a]b", false], ["a'b", true], ["a{b", false], ["a}b", false], ["a{1..2}b", true],
    ] as const) {
      const path = `D:\\${name}\\.venv\\Scripts\\python.exe`;
      assert.equal(interpreterInvocation(path, () => "cmd"), path, name);
      for (const before of ["", "cd app && ", "cd app\n"]) assert.equal(accepts(`${before}${path} -m pytest`, "cmd"), true, before + name);
      // The same stored text is not plain for Git Bash, which gets forward slashes, in quotes where it needs them.
      assert.equal(accepts(`${path} -m pytest`, "git-bash"), false, name);
      const posixPath = path.replaceAll("\\", "/");
      assert.equal(interpreterInvocation(posixPath, () => "git-bash"), quotedForBash ? `"${posixPath}"` : posixPath, name);
    }
  });

  test("cmd does not get an unquoted path with other special characters", () => {
    for (const name of [
      "a)b", "a(b", "Sample(1)", "a%b", "a!b", "a^b", "a&b", "a`b", "a,b", "a;b", "a=b", "a{1,2}b", "%TEMP%", "!x!", "a^&b", "a^",
      "a&md,mark&b", "a & md mark & b", "a&mkdir mark&b", "$(mkdir mark) q", "`mkdir mark` q", "a;mkdir${IFS}mark;b", "a;{mkdir,mark};b", "p$(mkdir${IFS}mark)",
    ]) {
      const path = `D:\\${name}\\.venv\\Scripts\\python.exe`;
      assert.equal(interpreterInvocation(path, () => "cmd"), null, name);
      assert.equal(accepts(`${formatPythonInvocation(path)} -m pytest`, "cmd"), false, name);
      if (!name.includes(" ")) assert.equal(accepts(`cd app && ${path} -m pytest`, "cmd"), false, name);
    }
  });

  test("other text of a Verify command is not checked", () => {
    for (const command of [
      '"$HOME/a b/.venv/bin/python" -m pytest',
      "$HOME/.venv/bin/python -m pytest",
      ".venv/bin/python -m pytest",
      "'/srv/a$b/.venv/bin/python' -m pytest",
      "test -f a.txt && grep -q '$(x)' b.txt",
      "true;/srv/p/.venv/bin/python -V",
    ]) assert.equal(accepts(command, "posix"), true, command);
    assert.equal(accepts("true;/srv/a&b/.venv/bin/python -V", "posix"), false);
  });
});

describe("interpreter paths of real projects", { skip: process.platform === "win32" }, () => {
  // Names with characters that a shell reads as its own. No test may leave a file "ran".
  const SPECIAL = ["$(touch ran) q", "p$(touch${IFS}ran)", "p`touch ran` q", "a;touch${IFS}ran;b", "a$b", "a\\b", "a\nb"];
  // Plain only in quotes.
  const QUOTED = ["reports[2026]", "a;{touch,ran};b", "Sample(1)", "it's", "a&b"];
  const PLAIN = ["plain", "my proj", "Copy (1)", "A&B Lab", "it's mine", "Jörg", "a%b"];
  let root: string;
  let virtualEnv: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "gsd-interpreter-path-"));
    virtualEnv = process.env.VIRTUAL_ENV;
    delete process.env.VIRTUAL_ENV;
  });
  afterEach(() => {
    closeDatabase();
    if (virtualEnv === undefined) delete process.env.VIRTUAL_ENV;
    else process.env.VIRTUAL_ENV = virtualEnv;
    rmSync(root, { recursive: true, force: true });
  });

  function makeEnvironment(folder: string, label: string): string {
    mkdirSync(join(folder, "bin"), { recursive: true });
    const python = join(folder, "bin", "python");
    writeFileSync(python, `#!/bin/sh\necho ${label} "$@"\n`, { mode: 0o755 });
    return python;
  }

  function makeProject(name: string): { dir: string; python: string } {
    const dir = join(root, name);
    const python = makeEnvironment(join(dir, ".venv"), "project-python");
    mkdirSync(join(dir, "tests"));
    writeFileSync(join(dir, "tests", "test_a.py"), "def test_a(): pass\n");
    return { dir, python };
  }

  function commandRan(): boolean {
    return readdirSync(root, { recursive: true }).some((entry) => String(entry).split("/").at(-1) === "ran");
  }

  test("sh reads the written text as exactly the path", () => {
    for (const name of PLAIN) {
      const { python } = makeProject(name);
      const text = interpreterInvocation(python);
      assert.equal(text, formatPythonInvocation(python));
      assert.equal(execFileSync("sh", ["-c", `printf %s ${text}`], { encoding: "utf-8" }), python);
    }
  });

  test("the gate runs the project's Python for planned, found and configured commands", async () => {
    for (const name of PLAIN) {
      const { dir, python } = makeProject(name);
      for (const options of [
        { taskPlanVerify: "python3 -m pytest" },
        { taskPlanVerify: `${formatPythonInvocation(python)} -m pytest` },
        {},
        { preferenceCommands: ["cd tests && python -m pytest"] },
      ]) {
        const result = await runVerificationGate({ projectFolder: approvedProject(dir), cwd: dir, ...options });
        assert.equal(result.passed, true, `${name}: ${result.checks[0]?.stderr}`);
        assert.equal(result.checks[0]?.stdout, "project-python -m pytest\n", name);
      }
    }
  });

  test("the gate runs the project's Python by its quoted path when the unquoted path is not plain", async () => {
    for (const name of QUOTED) {
      const { dir, python } = makeProject(name);
      assert.equal(execFileSync("sh", ["-c", `printf %s ${interpreterInvocation(python)}`], { encoding: "utf-8" }), python);
      for (const options of [
        { taskPlanVerify: "python3 -m pytest" },
        { taskPlanVerify: `"${python}" -m pytest` },
        {},
        { preferenceCommands: ['cd "$(pwd)" && python -m pytest'] },
      ]) {
        const result = await runVerificationGate({ projectFolder: approvedProject(dir), cwd: dir, ...options });
        assert.equal(result.passed, true, `${name}: ${result.checks[0]?.stderr}`);
        assert.equal(result.checks[0]?.stdout, "project-python -m pytest\n", name);
      }
    }
    assert.equal(commandRan(), false);
  });

  test("the text for cmd is checked again for the shell that runs it", () => {
    for (const name of ["reports[2026]", "it's", "a{1..2}b"]) {
      const { dir, python } = makeProject(name);
      const planned = normalizeVerifyCommandForVenv("cd app && python3 -m pytest", dir, () => "cmd");
      assert.equal(planned, `cd app && ${python} -m pytest`);
      assert.throws(() => normalizeVerifyCommandForVenv(planned, dir, () => "git-bash"), InterpreterPathError);
      assert.equal(normalizeVerifyCommandForVenv("cd app && python3 -m pytest", dir, () => "git-bash"), `cd app && "${python}" -m pytest`);
    }
  });

  test("a completed substitution in a configured command does not stop the check", async () => {
    for (const name of PLAIN) {
      const { dir } = makeProject(name);
      const result = await runVerificationGate({ projectFolder: approvedProject(dir), cwd: dir, preferenceCommands: ['cd "$(pwd)" && python -m pytest'] });
      assert.equal(result.checks[0]?.stdout, "project-python -m pytest\n", `${name}: ${result.checks[0]?.stderr}`);
    }
  });

  test("the gate reports a path that is not plain text and does not run the command", async () => {
    for (const name of SPECIAL) {
      const { dir } = makeProject(name);
      for (const [options, command] of [
        [{ taskPlanVerify: "python3 -m pytest" }, "python3 -m pytest"],
        [{}, "python3 -m pytest"],
        [{ preferenceCommands: ["cd tests && python -m pytest"] }, "cd tests && python -m pytest"],
      ] as const) {
        const result = await runVerificationGate({ projectFolder: approvedProject(dir), cwd: dir, ...options, preferenceCommands: "preferenceCommands" in options ? [...options.preferenceCommands] : undefined });
        assert.equal(result.passed, false, name);
        assert.deepEqual(result.checks.map((check) => check.command), [command]);
        assert.equal(result.checks[0]?.failureClass, "interpreter-path");
        assert.match(result.checks[0]?.stderr ?? "", /has characters that GSD cannot put into this command\. Rename the folder/);
        assert.doesNotMatch(result.checks[0]?.stderr ?? "", /\n/);
      }
      assert.equal(commandRan(), false, name);
    }
  });

  test("commands without Python run in every folder", async () => {
    for (const name of SPECIAL) {
      const { dir } = makeProject(name);
      const result = await runVerificationGate({ projectFolder: approvedProject(dir), cwd: dir, taskPlanVerify: "test -d tests\npython3 -m pytest" });
      assert.deepEqual(result.checks.map((check) => check.exitCode), [0, 126], name);
      const verdict = decideVerificationVerdict(result, { hasQualifyingEvidence: true });
      assert.equal(verdict.reason, "execution-fault");
      assert.equal(verdict.retryable, false);
    }
  });

  test("an active VIRTUAL_ENV follows the same rule", async () => {
    const { dir } = makeProject("plain");
    process.env.VIRTUAL_ENV = join(root, "env one");
    makeEnvironment(process.env.VIRTUAL_ENV, "active-python");
    const accepted = await runVerificationGate({ projectFolder: approvedProject(dir), cwd: dir, taskPlanVerify: "python3 -V" });
    assert.equal(accepted.checks[0]?.stdout, "active-python -V\n");

    process.env.VIRTUAL_ENV = join(root, "env $(touch ran)");
    makeEnvironment(process.env.VIRTUAL_ENV, "active-python");
    const refused = await runVerificationGate({ projectFolder: approvedProject(dir), cwd: dir, taskPlanVerify: "python3 -V" });
    assert.equal(refused.checks[0]?.failureClass, "interpreter-path");
    assert.throws(() => normalizePythonCommand("python3 -V", dir), InterpreterPathError);
    assert.throws(() => normalizeVerifyCommandForVenv("pytest", dir), InterpreterPathError);
    assert.equal(commandRan(), false);
  });

  test("a stored path is checked whatever project it comes from", async () => {
    const { dir } = makeProject("plain");
    const older = makeProject("older one");
    const accepted = await runVerificationGate({ projectFolder: approvedProject(dir), cwd: dir, taskPlanVerify: `${formatPythonInvocation(older.python)} -V` });
    assert.equal(accepted.checks[0]?.stdout, "project-python -V\n");

    for (const name of [...SPECIAL, ...QUOTED]) {
      const stored = `${formatPythonInvocation(join(root, name, ".venv", "bin", "python"))} -m pytest`;
      for (const taskPlanVerify of [stored, `test -d tests\n${stored}`]) {
        const single = await runVerificationGate({ projectFolder: approvedProject(dir), cwd: dir, taskPlanVerify });
        const targets = await runVerificationGateForTargets({ projectFolder: approvedProject(dir), targets: [{ id: "project", cwd: dir }], taskPlanVerify });
        for (const result of [single, targets]) {
          assert.equal(result.passed, false, name);
          assert.deepEqual(result.checks.map((check) => check.failureClass), ["interpreter-path"], name);
          assert.match(result.checks[0]?.stderr ?? "", /Plan Verify again with bare python or pytest\.$/);
        }
      }
    }
    assert.equal(commandRan(), false);
  });

  function openProject(dir: string, verify: string): void {
    mkdirSync(join(dir, ".gsd", "phases", "01-test"), { recursive: true });
    openDatabase(join(dir, ".gsd", "gsd.db"));
    insertMilestone({ id: "M001", title: "Milestone", status: "active" });
    insertSlice({ id: "S01", milestoneId: "M001", title: "Slice", status: "active", demo: "Demo." });
    insertTask({ id: "T01", sliceId: "S01", milestoneId: "M001", title: "Task", status: "pending" });
    upsertTaskPlanning("M001", "S01", "T01", {
      description: "Task.", estimate: "30m", files: ["src/a.py"], verify, inputs: ["src/a.py"], expectedOutput: ["src/a.py"],
    });
  }

  function planParams(taskId: string, verify: string) {
    return {
      milestoneId: "M001", sliceId: "S01", taskId, title: "Task", description: "Task.", estimate: "30m",
      files: ["src/a.py"], verify, inputs: ["src/a.py"], expectedOutput: ["src/a.py"],
    };
  }

  test("the planning tools store the path of an ordinary project", async () => {
    for (const name of PLAIN) {
      const { dir, python } = makeProject(name);
      openProject(dir, "test -d tests");
      const expected = `${formatPythonInvocation(python)} -m pytest`;
      const planned = await handlePlanTask(planParams("T02", "pytest"), dir, internalPlanningInvocation());
      const replanned = await handleReplanTask({ ...planParams("T01", "python -m pytest"), requiredWorkflowTools: [] }, dir, internalPlanningInvocation());
      assert.ok(!("error" in planned), JSON.stringify(planned));
      assert.ok(!("error" in replanned), JSON.stringify(replanned));
      assert.equal(getTask("M001", "S01", "T02")?.verify, expected);
      assert.equal(getTask("M001", "S01", "T01")?.verify, expected);
      closeDatabase();
    }
  });

  test("the planning tools store the quoted path when the unquoted path is not plain, and the gate runs it", async () => {
    for (const name of QUOTED) {
      const { dir, python } = makeProject(name);
      openProject(dir, "test -d tests");
      const planned = await handlePlanTask(planParams("T02", "pytest"), dir, internalPlanningInvocation());
      const replanned = await handleReplanTask({ ...planParams("T01", "cd tests && python -m pytest"), requiredWorkflowTools: [] }, dir, internalPlanningInvocation());
      assert.ok(!("error" in planned), JSON.stringify(planned));
      assert.ok(!("error" in replanned), JSON.stringify(replanned));
      assert.equal(getTask("M001", "S01", "T02")?.verify, `"${python}" -m pytest`);
      assert.equal(getTask("M001", "S01", "T01")?.verify, `cd tests && "${python}" -m pytest`);
      for (const taskId of ["T01", "T02"]) {
        const result = await runVerificationGate({ projectFolder: approvedProject(dir), cwd: dir, taskPlanVerify: getTask("M001", "S01", taskId)?.verify });
        assert.equal(result.checks[0]?.stdout, "project-python -m pytest\n", `${name}: ${result.checks[0]?.stderr}`);
      }
      closeDatabase();
    }
    assert.equal(commandRan(), false);
  });

  test("the planning tools store nothing when the path is not plain text", async () => {
    for (const name of SPECIAL) {
      const { dir, python } = makeProject(name);
      openProject(dir, "test -d tests");
      for (const verify of ["pytest", "cd tests && python3 -m pytest", `cd tests && ${formatPythonInvocation(python)} -m pytest`]) {
        const planned = await handlePlanTask(planParams("T02", verify), dir, internalPlanningInvocation());
        const replanned = await handleReplanTask({ ...planParams("T01", verify), requiredWorkflowTools: [] }, dir, internalPlanningInvocation());
        for (const result of [planned, replanned]) {
          assert.ok("error" in result, `${name}: ${verify}`);
          assert.match(result.error, /^validation failed: /);
        }
      }
      assert.equal(getTask("M001", "S01", "T02"), null);
      assert.equal(getTask("M001", "S01", "T01")?.verify, "test -d tests");
      const other = await handlePlanTask(planParams("T02", "test -d tests"), dir, internalPlanningInvocation());
      assert.ok(!("error" in other), JSON.stringify(other));
      closeDatabase();
    }
  });

  test("auto mode pauses with the message, and a Verify run through gsd_exec gives it too", async () => {
    const { dir } = makeProject("$(touch ran) q");
    execFileSync("git", ["init", "-q"], { cwd: dir });
    openProject(dir, "python3 -m pytest");
    approvedProject(dir);
    const messages: string[] = [];
    let paused = false;
    const outcome = await runPostUnitVerification({
      s: {
        basePath: dir, canonicalProjectRoot: dir, originalBasePath: dir,
        currentUnit: { type: "execute-task", id: "M001/S01/T01" },
        lastTaskRecoveryAbortId: null, pendingVerificationRetry: null, unclaimedUnitBudgets: new Map<string, number>(),
      },
      ctx: { ui: { notify: (message: string) => { messages.push(message); } } },
      pi: {},
      taskAuthority: {
        readLatestTaskAttempt: () => ({ attemptId: "attempt-1", resultId: "result-1", state: "settled", outcome: "succeeded", nextStage: "verify" }),
        readTaskTechnicalVerdict: () => null,
      },
    } as never, async () => { paused = true; });
    assert.equal(outcome, "pause");
    assert.equal(paused, true);
    assert.equal(messages.filter((message) => message.includes("Rename the folder")).length, 1, messages.join("\n"));

    const exec = await runThroughExec(dir, "python3 -m pytest");
    assert.equal(exec.isError, true);
    assert.match(JSON.stringify(exec.content), /did not run this Verify command/);
    assert.equal(existsSync(join(dir, "ran")), false);
    assert.equal(commandRan(), false);
  });

  function runThroughExec(dir: string, script: string) {
    return executeGsdExec({ runtime: "bash", script }, {
      baseDir: dir,
      preferences: { verification_reuse_exec_evidence: true } as never,
      verificationRunContract: true,
      readVerificationTaskRef: () => ({ attemptId: "attempt-1", milestoneId: "M001", sliceId: "S01", taskId: "T01" }),
    });
  }

  test("gsd_exec stops only the Verify command itself", async () => {
    const { dir } = makeProject("plain");
    const stored = `${join(root, "a&b", ".venv", "bin", "python")} -m pytest`;
    openProject(dir, `pwd -P\n${stored}`);
    for (const script of ["pwd", "pwd -P"]) {
      const other = await runThroughExec(dir, script);
      assert.notEqual(other.isError, true, `${script}: ${JSON.stringify(other.content)}`);
    }
    const same = await runThroughExec(dir, stored);
    assert.equal(same.isError, true);
    assert.match(JSON.stringify(same.content), /Plan Verify again with bare python or pytest/);
  });
});
