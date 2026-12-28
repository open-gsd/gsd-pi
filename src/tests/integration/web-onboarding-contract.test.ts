import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import lockfile from "proper-lockfile";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";

const repoRoot = process.cwd();
const bridge = await import("../../web/bridge-service.ts");
const onboarding = await import("../../web/onboarding-service.ts");
const bootRoute = await import("../../../web/app/api/boot/route.ts");
const onboardingRoute = await import("../../../web/app/api/onboarding/route.ts");
const commandRoute = await import("../../../web/app/api/session/command/route.ts");
const { AuthStorage } = await import("@gsd/pi-coding-agent");

const ONBOARDING_ENV_KEYS = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "COPILOT_GITHUB_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GROQ_API_KEY",
  "CEREBRAS_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "AI_GATEWAY_API_KEY",
  "ZAI_API_KEY",
  "MISTRAL_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "HF_TOKEN",
  "OPENCODE_API_KEY",
  "KIMI_API_KEY",
  "ALIBABA_API_KEY",
  "AWS_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
] as const;

const ORIGINAL_ONBOARDING_ENV = Object.fromEntries(
  ONBOARDING_ENV_KEYS.map((key) => [key, process.env[key]]),
) as Record<(typeof ONBOARDING_ENV_KEYS)[number], string | undefined>;

function clearOnboardingEnv(): void {
  for (const key of ONBOARDING_ENV_KEYS) {
    delete process.env[key];
  }
}

function restoreOnboardingEnv(): void {
  for (const key of ONBOARDING_ENV_KEYS) {
    const value = ORIGINAL_ONBOARDING_ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

class FakeRpcChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode === null) {
      this.exitCode = 0;
    }
    queueMicrotask(() => {
      this.emit("exit", this.exitCode, signal);
    });
    return true;
  }
}

function serializeJsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function attachJsonLineReader(stream: PassThrough, onLine: (line: string) => void): void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  stream.on("data", (chunk: string | Buffer) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    while (true) {
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) return;
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  });
}

function noEnvApiKey(): null {
  return null;
}

function projectRequest(projectCwd: string, url: string, init?: RequestInit): Request {
  const base = new URL(url, "http://localhost");
  base.searchParams.set("project", projectCwd);
  return new Request(base, init);
}

function makeWorkspaceFixture(): { projectCwd: string; sessionsDir: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "gsd-web-onboarding-"));
  const projectCwd = join(root, "project");
  const sessionsDir = join(root, "sessions");
  const milestoneDir = join(projectCwd, ".gsd", "milestones", "M001");
  const sliceDir = join(milestoneDir, "slices", "S02");
  const tasksDir = join(sliceDir, "tasks");

  mkdirSync(tasksDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  writeFileSync(
    join(milestoneDir, "M001-ROADMAP.md"),
    `# M001: Demo Milestone\n\n## Slices\n- [ ] **S02: First-run setup wizard** \`risk:medium\` \`depends:[S01]\`\n  > Browser onboarding\n`,
  );
  writeFileSync(
    join(sliceDir, "S02-PLAN.md"),
    `# S02: First-run setup wizard\n\n**Goal:** Demo\n**Demo:** Demo\n\n## Tasks\n- [ ] **T01: Establish shared onboarding auth truth and browser setup API** \`est:1h\`\n  Do the work.\n`,
  );
  writeFileSync(
    join(tasksDir, "T01-PLAN.md"),
    `# T01: Establish shared onboarding auth truth and browser setup API\n\n## Steps\n- do it\n`,
  );

  return {
    projectCwd,
    sessionsDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function createSessionFile(projectCwd: string, sessionsDir: string, sessionId: string, name: string): string {
  const sessionPath = join(sessionsDir, `2026-03-14T18-00-00-000Z_${sessionId}.jsonl`);
  writeFileSync(
    sessionPath,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: "2026-03-14T18:00:00.000Z",
        cwd: projectCwd,
      }),
      JSON.stringify({
        type: "session_info",
        id: "info-1",
        parentId: null,
        timestamp: "2026-03-14T18:00:01.000Z",
        name,
      }),
    ].join("\n") + "\n",
  );
  return sessionPath;
}

function fakeAutoDashboardData() {
  return {
    active: false,
    paused: false,
    stepMode: false,
    startTime: 0,
    elapsed: 0,
    currentUnit: null,
    completedUnits: [],
    basePath: "",
    totalCost: 0,
    totalTokens: 0,
  };
}

function fakeWorkspaceIndex() {
  return {
    milestones: [
      {
        id: "M001",
        title: "Demo Milestone",
        roadmapPath: ".gsd/milestones/M001/M001-ROADMAP.md",
        slices: [
          {
            id: "S02",
            title: "First-run setup wizard",
            done: false,
            planPath: ".gsd/milestones/M001/slices/S02/S02-PLAN.md",
            tasksDir: ".gsd/milestones/M001/slices/S02/tasks",
            tasks: [
              {
                id: "T01",
                title: "Establish shared onboarding auth truth and browser setup API",
                done: false,
                planPath: ".gsd/milestones/M001/slices/S02/tasks/T01-PLAN.md",
              },
            ],
          },
        ],
      },
    ],
    active: {
      milestoneId: "M001",
      sliceId: "S02",
      taskId: "T01",
      phase: "executing",
    },
    scopes: [
      { scope: "project", label: "project", kind: "project" },
      { scope: "M001", label: "M001: Demo Milestone", kind: "milestone" },
      { scope: "M001/S02", label: "M001/S02: First-run setup wizard", kind: "slice" },
      {
        scope: "M001/S02/T01",
        label: "M001/S02/T01: Establish shared onboarding auth truth and browser setup API",
        kind: "task",
      },
    ],
    validationIssues: [],
  };
}

function createHarness(onCommand: (command: any, harness: ReturnType<typeof createHarness>) => void) {
  let spawnCalls = 0;
  let child: FakeRpcChild | null = null;

  const harness = {
    spawn(command: string, args: readonly string[], options: Record<string, unknown>) {
      spawnCalls += 1;
      child = new FakeRpcChild();
      attachJsonLineReader(child.stdin, (line) => {
        onCommand(JSON.parse(line), harness);
      });
      void command;
      void args;
      void options;
      return child as any;
    },
    emit(payload: unknown) {
      if (!child) throw new Error("fake child not started");
      child.stdout.write(serializeJsonLine(payload));
    },
    get spawnCalls() {
      return spawnCalls;
    },
  };

  return harness;
}

function configureBridgeFixture(fixture: { projectCwd: string; sessionsDir: string }, sessionId: string) {
  const sessionPath = createSessionFile(fixture.projectCwd, fixture.sessionsDir, sessionId, "Onboarding Session");
  const harness = createHarness((command, current) => {
    if (command.type === "get_state") {
      current.emit({
        id: command.id,
        type: "response",
        command: "get_state",
        success: true,
        data: {
          sessionId,
          sessionFile: sessionPath,
          thinkingLevel: "off",
          isStreaming: false,
          isCompacting: false,
          steeringMode: "all",
          followUpMode: "all",
          autoCompactionEnabled: false,
          autoRetryEnabled: false,
          retryInProgress: false,
          retryAttempt: 0,
          messageCount: 0,
          pendingMessageCount: 0,
        },
      });
      return;
    }

    assert.fail(`unexpected bridge command during onboarding contract test: ${command.type}`);
  });

  bridge.configureBridgeServiceForTests({
    env: {
      GSD_WEB_PROJECT_CWD: fixture.projectCwd,
      GSD_WEB_PROJECT_SESSIONS_DIR: fixture.sessionsDir,
      GSD_WEB_PACKAGE_ROOT: repoRoot,
    },
    spawn: harness.spawn,
    indexWorkspace: async () => fakeWorkspaceIndex(),
    getAutoDashboardData: () => fakeAutoDashboardData(),
  });

  return harness;
}

test("boot and onboarding routes expose locked required state plus explicitly skippable optional setup when auth is missing", async (t) => {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  const authStorage = AuthStorage.inMemory({});
  configureBridgeFixture(fixture, "sess-missing-auth");
  onboarding.configureOnboardingServiceForTests({ authStorage, getEnvApiKey: noEnvApiKey, isExternalCliProvider: () => false });

  t.after(async () => {
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });

  const bootResponse = await bootRoute.GET(projectRequest(fixture.projectCwd, "/api/boot"));
  assert.equal(bootResponse.status, 200);
  const bootPayload = (await bootResponse.json()) as any;

  assert.equal(bootPayload.onboardingNeeded, true);
  assert.equal(bootPayload.onboarding.status, "blocked");
  assert.equal(bootPayload.onboarding.locked, true);
  assert.equal(bootPayload.onboarding.lockReason, "required_setup");
  assert.equal(bootPayload.onboarding.bridgeAuthRefresh.phase, "idle");
  assert.equal(bootPayload.onboarding.required.satisfied, false);
  assert.equal(bootPayload.onboarding.required.satisfiedBy, null);
  assert.equal(bootPayload.onboarding.optional.skippable, true);
  assert.ok(bootPayload.onboarding.optional.sections.every((section: any) => section.blocking === false));
  const remoteQuestionsSection = bootPayload.onboarding.optional.sections.find((section: any) => section.id === "remote_questions");
  assert.ok(remoteQuestionsSection, "remote_questions optional section must be present");

  const providerIds = bootPayload.onboarding.required.providers.map((provider: any) => provider.id);
  assert.deepEqual(providerIds, [
    "anthropic",
    "openai",
    "github-copilot",
    "openai-codex",
    "google-antigravity",
    "google-gemini-cli",
    "google",
    "groq",
    "xai",
    "openrouter",
    "mistral",
    "minimax",
    "minimax-cn",
    "ollama-cloud",
    "custom-openai",
    "cerebras",
    "azure-openai-responses",
    "alibaba-coding-plan",
    "alibaba-dashscope",
    "claude-code",
  ]);
	  const anthropicProvider = bootPayload.onboarding.required.providers.find((provider: any) => provider.id === "anthropic");
	  assert.equal(anthropicProvider.supports.apiKey, true);
	  assert.equal(anthropicProvider.supports.oauthAvailable, false);
	  const geminiCliProvider = bootPayload.onboarding.required.providers.find((provider: any) => provider.id === "google-gemini-cli");
	  assert.equal(geminiCliProvider.supports.oauth, false);
	  assert.equal(geminiCliProvider.supports.externalCli, true);
	  const antigravityProvider = bootPayload.onboarding.required.providers.find((provider: any) => provider.id === "google-antigravity");
	  assert.equal(antigravityProvider.supports.oauth, false);
	  assert.equal(antigravityProvider.supports.externalCli, true);
	  const xaiProvider = bootPayload.onboarding.required.providers.find((provider: any) => provider.id === "xai");
	  assert.equal(xaiProvider.supports.apiKey, true);
	  assert.equal(xaiProvider.supports.oauth, true);
	  assert.equal(xaiProvider.supports.oauthAvailable, true);

  const onboardingResponse = await onboardingRoute.GET(projectRequest(fixture.projectCwd, "/api/onboarding"));
  assert.equal(onboardingResponse.status, 200);
  const onboardingPayload = (await onboardingResponse.json()) as any;
  assert.equal(onboardingPayload.onboarding.locked, true);
  assert.equal(onboardingPayload.onboarding.optional.skippable, true);
});

test("runtime env-backed auth unlocks boot onboarding state and reports the environment source", async (t) => {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  const authStorage = AuthStorage.inMemory({});
  const previousGithubToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "ghu_runtime_env_token";
  configureBridgeFixture(fixture, "sess-env-auth");
  onboarding.configureOnboardingServiceForTests({
    authStorage,
    getEnvApiKey: (provider: string) => (provider === "github-copilot" ? process.env.GITHUB_TOKEN : undefined),
  });

  t.after(async () => {
    if (previousGithubToken === undefined) {
    delete process.env.GITHUB_TOKEN;
    } else {
    process.env.GITHUB_TOKEN = previousGithubToken;
    }
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });

  const bootResponse = await bootRoute.GET(projectRequest(fixture.projectCwd, "/api/boot"));
  assert.equal(bootResponse.status, 200);
  const bootPayload = (await bootResponse.json()) as any;

  assert.equal(bootPayload.onboardingNeeded, false);
  assert.equal(bootPayload.onboarding.locked, false);
  assert.equal(bootPayload.onboarding.lockReason, null);
  assert.equal(bootPayload.onboarding.bridgeAuthRefresh.phase, "idle");
  assert.deepEqual(bootPayload.onboarding.required.satisfiedBy, {
    providerId: "github-copilot",
    source: "environment",
  });
  const copilotProvider = bootPayload.onboarding.required.providers.find((provider: any) => provider.id === "github-copilot");
  assert.equal(copilotProvider.configured, true);
  assert.equal(copilotProvider.configuredVia, "environment");
});

test("failed API-key validation stays locked, redacts the error, and is reflected in boot state without persisting auth", async (t) => {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  const authStorage = AuthStorage.inMemory({});
  configureBridgeFixture(fixture, "sess-validation-failure");
  onboarding.configureOnboardingServiceForTests({
    authStorage,
    getEnvApiKey: noEnvApiKey,
    isExternalCliProvider: () => false,
    validateApiKey: async () => ({
      ok: false,
      message: "OpenAI rejected the provided key because Bearer invalid-demo-key is invalid",
    }),
  });

  t.after(async () => {
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });

  const validationResponse = await onboardingRoute.POST(
    projectRequest(fixture.projectCwd, "/api/onboarding", {
      method: "POST",
      body: JSON.stringify({
        action: "save_api_key",
        providerId: "openai",
        apiKey: "invalid-demo-key",
      }),
    }),
  );

  assert.equal(validationResponse.status, 422);
  const validationPayload = (await validationResponse.json()) as any;
  assert.equal(validationPayload.onboarding.locked, true);
  assert.equal(validationPayload.onboarding.required.satisfied, false);
  assert.equal(validationPayload.onboarding.lastValidation.status, "failed");
  assert.equal(validationPayload.onboarding.lastValidation.providerId, "openai");
  assert.equal(validationPayload.onboarding.lastValidation.persisted, false);
  assert.equal(validationPayload.onboarding.lockReason, "required_setup");
  assert.equal(validationPayload.onboarding.bridgeAuthRefresh.phase, "idle");
  assert.match(validationPayload.onboarding.lastValidation.message, /OpenAI rejected/i);
  assert.doesNotMatch(validationPayload.onboarding.lastValidation.message, /invalid-demo-key/);
  assert.equal(authStorage.hasAuth("openai"), false);

  const bootResponse = await bootRoute.GET(projectRequest(fixture.projectCwd, "/api/boot"));
  assert.equal(bootResponse.status, 200);
  const bootPayload = (await bootResponse.json()) as any;
  assert.equal(bootPayload.onboarding.locked, true);
  assert.equal(bootPayload.onboarding.lastValidation.status, "failed");
  assert.doesNotMatch(bootPayload.onboarding.lastValidation.message, /invalid-demo-key/);
});

test("direct prompt commands cannot bypass onboarding while required setup is still locked", async (t) => {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  const authStorage = AuthStorage.inMemory({});
  const harness = configureBridgeFixture(fixture, "sess-command-locked");
  onboarding.configureOnboardingServiceForTests({ authStorage, getEnvApiKey: noEnvApiKey, isExternalCliProvider: () => false });

  t.after(async () => {
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });

  const response = await commandRoute.POST(
    projectRequest(fixture.projectCwd, "/api/session/command", {
      method: "POST",
      body: JSON.stringify({ type: "prompt", message: "hello from bypass attempt" }),
    }),
  );

  assert.equal(response.status, 423);
  const payload = (await response.json()) as any;
  assert.equal(payload.success, false);
  assert.equal(payload.command, "prompt");
  assert.equal(payload.code, "onboarding_locked");
  assert.equal(payload.details.reason, "required_setup");
  assert.equal(payload.details.onboarding.locked, true);
  assert.equal(harness.spawnCalls, 0);

  const stateResponse = await commandRoute.POST(
    projectRequest(fixture.projectCwd, "/api/session/command", {
      method: "POST",
      body: JSON.stringify({ type: "get_state" }),
    }),
  );
  assert.equal(stateResponse.status, 200);
  const statePayload = (await stateResponse.json()) as any;
  assert.equal(statePayload.success, true);
  assert.equal(statePayload.command, "get_state");
  assert.equal(harness.spawnCalls, 1);
});

test("bridge auth refresh failures remain inspectable and keep the workspace locked after credentials validate", async (t) => {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  const authStorage = AuthStorage.inMemory({});
  configureBridgeFixture(fixture, "sess-refresh-failure");
  onboarding.configureOnboardingServiceForTests({
    authStorage,
    getEnvApiKey: noEnvApiKey,
    validateApiKey: async () => ({ ok: true, message: "openai credentials validated" }),
    refreshBridgeAuth: async () => {
      throw new Error("bridge restart failed for sk-refresh-secret-123456");
    },
  });

  t.after(async () => {
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });

  const validationResponse = await onboardingRoute.POST(
    projectRequest(fixture.projectCwd, "/api/onboarding", {
      method: "POST",
      body: JSON.stringify({
        action: "save_api_key",
        providerId: "openai",
        apiKey: "sk-valid-123456",
      }),
    }),
  );

  assert.equal(validationResponse.status, 503);
  const validationPayload = (await validationResponse.json()) as any;
  assert.equal(validationPayload.onboarding.required.satisfied, true);
  assert.equal(validationPayload.onboarding.locked, true);
  assert.equal(validationPayload.onboarding.lockReason, "bridge_refresh_failed");
  assert.equal(validationPayload.onboarding.lastValidation.status, "succeeded");
  assert.equal(validationPayload.onboarding.bridgeAuthRefresh.phase, "failed");
  assert.match(validationPayload.onboarding.bridgeAuthRefresh.error, /bridge restart failed/i);
  assert.doesNotMatch(validationPayload.onboarding.bridgeAuthRefresh.error, /sk-refresh-secret-123456/);
  assert.equal(authStorage.hasAuth("openai"), true);

  const bootResponse = await bootRoute.GET(projectRequest(fixture.projectCwd, "/api/boot"));
  const bootPayload = (await bootResponse.json()) as any;
  assert.equal(bootPayload.onboarding.locked, true);
  assert.equal(bootPayload.onboarding.lockReason, "bridge_refresh_failed");
  assert.equal(bootPayload.onboarding.bridgeAuthRefresh.phase, "failed");
});

test("successful API-key validation persists the credential and unlocks onboarding", async (t) => {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  const authStorage = AuthStorage.inMemory({});
  const harness = configureBridgeFixture(fixture, "sess-validation-success");
  onboarding.configureOnboardingServiceForTests({
    authStorage,
    getEnvApiKey: noEnvApiKey,
    validateApiKey: async () => ({ ok: true, message: "openai credentials validated" }),
  });

  t.after(async () => {
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });

  const validationResponse = await onboardingRoute.POST(
    projectRequest(fixture.projectCwd, "/api/onboarding", {
      method: "POST",
      body: JSON.stringify({
        action: "save_api_key",
        providerId: "openai",
        apiKey: "sk-valid-123456",
      }),
    }),
  );

  assert.equal(validationResponse.status, 200);
  const validationPayload = (await validationResponse.json()) as any;
  assert.equal(validationPayload.onboarding.locked, false);
  assert.deepEqual(validationPayload.onboarding.required.satisfiedBy, {
    providerId: "openai",
    source: "auth_file",
  });
  assert.equal(validationPayload.onboarding.lastValidation.status, "succeeded");
  assert.equal(validationPayload.onboarding.lastValidation.persisted, true);
  assert.equal(validationPayload.onboarding.lockReason, null);
  assert.equal(validationPayload.onboarding.bridgeAuthRefresh.phase, "succeeded");
  assert.equal(authStorage.hasAuth("openai"), true);
  assert.equal(harness.spawnCalls, 1);

  const bootResponse = await bootRoute.GET(projectRequest(fixture.projectCwd, "/api/boot"));
  const bootPayload = (await bootResponse.json()) as any;
  assert.equal(bootPayload.onboarding.locked, false);
  assert.equal(bootPayload.onboarding.lockReason, null);
  assert.equal(bootPayload.onboarding.bridgeAuthRefresh.phase, "succeeded");
  assert.equal(bootPayload.onboardingNeeded, false);
});

test("logout_provider removes saved auth, refreshes the bridge, and relocks onboarding when it was the only provider", async (t) => {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  const authStorage = AuthStorage.inMemory({
    openai: { type: "api_key", key: "sk-saved-logout" },
  } as any);
  const harness = configureBridgeFixture(fixture, "sess-logout-success");
  onboarding.configureOnboardingServiceForTests({ authStorage, getEnvApiKey: noEnvApiKey, isExternalCliProvider: () => false });

  t.after(async () => {
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });

  const bootBefore = await bootRoute.GET(projectRequest(fixture.projectCwd, "/api/boot"));
  const bootBeforePayload = (await bootBefore.json()) as any;
  assert.equal(bootBeforePayload.onboarding.locked, false);
  assert.equal(bootBeforePayload.onboarding.required.satisfiedBy.providerId, "openai");
  assert.equal(harness.spawnCalls, 1);

  const logoutResponse = await onboardingRoute.POST(
    projectRequest(fixture.projectCwd, "/api/onboarding", {
      method: "POST",
      body: JSON.stringify({
        action: "logout_provider",
        providerId: "openai",
      }),
    }),
  );

  assert.equal(logoutResponse.status, 200);
  const logoutPayload = (await logoutResponse.json()) as any;
  assert.equal(logoutPayload.onboarding.locked, true);
  assert.equal(logoutPayload.onboarding.lockReason, "required_setup");
  assert.equal(logoutPayload.onboarding.bridgeAuthRefresh.phase, "succeeded");
  assert.equal(logoutPayload.onboarding.lastValidation, null);
  assert.equal(authStorage.hasAuth("openai"), false);
  assert.equal(harness.spawnCalls, 2);

  const bootAfter = await bootRoute.GET(projectRequest(fixture.projectCwd, "/api/boot"));
  const bootAfterPayload = (await bootAfter.json()) as any;
  assert.equal(bootAfterPayload.onboarding.locked, true);
  assert.equal(bootAfterPayload.onboarding.lockReason, "required_setup");
  assert.equal(bootAfterPayload.onboarding.bridgeAuthRefresh.phase, "succeeded");
  assert.equal(bootAfterPayload.onboarding.required.satisfied, false);
});

test("logout_provider fails clearly for environment-backed auth that the browser cannot remove", async (t) => {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  const authStorage = AuthStorage.inMemory({});
  const previousGithubToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "ghu_env_only_token";
  configureBridgeFixture(fixture, "sess-logout-env");
  onboarding.configureOnboardingServiceForTests({
    authStorage,
    getEnvApiKey: (provider: string) => (provider === "github-copilot" ? process.env.GITHUB_TOKEN : undefined),
  });

  t.after(async () => {
    if (previousGithubToken === undefined) {
    delete process.env.GITHUB_TOKEN;
    } else {
    process.env.GITHUB_TOKEN = previousGithubToken;
    }
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });

  const bootBefore = await bootRoute.GET(projectRequest(fixture.projectCwd, "/api/boot"));
  const bootBeforePayload = (await bootBefore.json()) as any;
  assert.equal(bootBeforePayload.onboarding.locked, false);
  assert.equal(bootBeforePayload.onboarding.required.satisfiedBy.providerId, "github-copilot");
  assert.equal(bootBeforePayload.onboarding.required.satisfiedBy.source, "environment");

  const logoutResponse = await onboardingRoute.POST(
    projectRequest(fixture.projectCwd, "/api/onboarding", {
      method: "POST",
      body: JSON.stringify({
        action: "logout_provider",
        providerId: "github-copilot",
      }),
    }),
  );

  assert.equal(logoutResponse.status, 400);
  const logoutPayload = (await logoutResponse.json()) as any;
  assert.match(logoutPayload.error, /cannot be logged out from the browser surface/i);
  assert.equal(logoutPayload.onboarding.locked, false);
  assert.equal(logoutPayload.onboarding.required.satisfiedBy.providerId, "github-copilot");
  assert.equal(logoutPayload.onboarding.required.satisfiedBy.source, "environment");
});

test("claude-code ExternalCli provider is recognized as configured and unlocks onboarding", async (t) => {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  const authStorage = AuthStorage.inMemory({});
  configureBridgeFixture(fixture, "sess-claude-code-extcli");
	  onboarding.configureOnboardingServiceForTests({
	    authStorage,
	    getEnvApiKey: noEnvApiKey,
	    isExternalCliProvider: (id) => id === "claude-code",
	  });

  t.after(async () => {
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });

  const bootResponse = await bootRoute.GET(projectRequest(fixture.projectCwd, "/api/boot"));
  assert.equal(bootResponse.status, 200);
  const bootPayload = (await bootResponse.json()) as any;

  assert.equal(
    bootPayload.onboardingNeeded,
    false,
    "onboardingNeeded must be false when only claude-code is present",
  );
  assert.equal(bootPayload.onboarding.locked, false);
  assert.equal(bootPayload.onboarding.lockReason, null);
  assert.equal(bootPayload.onboarding.required.satisfied, true);
  assert.deepEqual(bootPayload.onboarding.required.satisfiedBy, {
    providerId: "claude-code",
    source: "external_cli",
  });

  const claudeCodeProvider = bootPayload.onboarding.required.providers.find(
    (provider: any) => provider.id === "claude-code",
  );
  assert.ok(claudeCodeProvider, "claude-code must appear in the providers list");
  assert.equal(claudeCodeProvider.configured, true);
  assert.equal(claudeCodeProvider.configuredVia, "external_cli");
  assert.equal(claudeCodeProvider.supports.externalCli, true);
  assert.equal(claudeCodeProvider.supports.apiKey, false);
  assert.equal(claudeCodeProvider.supports.oauth, false);
  assert.equal(claudeCodeProvider.recommended, false);
});

test("ExternalCli auth sentinels do not unlock onboarding when CLI is missing", async (t) => {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  const authStorage = AuthStorage.inMemory({
    "google-gemini-cli": { type: "api_key", key: "cli" },
    "google-antigravity": { type: "api_key", key: "cli" },
    "claude-code": { type: "api_key", key: "cli" },
  } as any);
  configureBridgeFixture(fixture, "sess-extcli-sentinel-missing");
  onboarding.configureOnboardingServiceForTests({
    authStorage,
    getEnvApiKey: noEnvApiKey,
    isExternalCliProvider: () => false,
  });

  t.after(async () => {
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });

  const bootResponse = await bootRoute.GET(projectRequest(fixture.projectCwd, "/api/boot"));
  assert.equal(bootResponse.status, 200);
  const bootPayload = (await bootResponse.json()) as any;

  assert.equal(bootPayload.onboardingNeeded, true);
  assert.equal(bootPayload.onboarding.locked, true);
  assert.equal(bootPayload.onboarding.required.satisfied, false);
  assert.equal(bootPayload.onboarding.required.satisfiedBy, null);

  for (const providerId of ["google-gemini-cli", "google-antigravity", "claude-code"]) {
    const provider = bootPayload.onboarding.required.providers.find((candidate: any) => candidate.id === providerId);
    assert.ok(provider, `${providerId} must appear in the providers list`);
    assert.equal(provider.configured, false);
    assert.equal(provider.configuredVia, null);
  }
});

test("validateAndSaveApiKey throws for claude-code because supportsApiKey is false", async (t) => {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  const authStorage = AuthStorage.inMemory({});
  configureBridgeFixture(fixture, "sess-claude-code-validate-apikey");
  onboarding.configureOnboardingServiceForTests({
    authStorage,
    getEnvApiKey: noEnvApiKey,
    isExternalCliProvider: (id) => id === "claude-code",
  });

  t.after(async () => {
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });

  const response = await onboardingRoute.POST(
    projectRequest(fixture.projectCwd, "/api/onboarding", {
      method: "POST",
      body: JSON.stringify({
        action: "save_api_key",
        providerId: "claude-code",
        apiKey: "somekey",
      }),
    }),
  );

  assert.equal(response.status, 400);
  const payload = (await response.json()) as any;
  assert.match(payload.error, /browser sign-in|does not support/i);
});

test("logoutProvider throws for claude-code because configuredVia is external_cli not auth_file", async (t) => {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  const authStorage = AuthStorage.inMemory({});
  configureBridgeFixture(fixture, "sess-claude-code-logout");
  onboarding.configureOnboardingServiceForTests({
    authStorage,
    getEnvApiKey: noEnvApiKey,
    isExternalCliProvider: (id) => id === "claude-code",
  });

  t.after(async () => {
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });

  const response = await onboardingRoute.POST(
    projectRequest(fixture.projectCwd, "/api/onboarding", {
      method: "POST",
      body: JSON.stringify({
        action: "logout_provider",
        providerId: "claude-code",
      }),
    }),
  );

  assert.equal(response.status, 400);
  const payload = (await response.json()) as any;
  assert.match(payload.error, /cannot be logged out from the browser surface/i);
});

function browserFixture(t: test.TestContext, scenario = "success") {
  const fixture = makeWorkspaceFixture();
  clearOnboardingEnv();
  configureBridgeFixture(fixture, "sess-browser");
  const authPath = join(fixture.sessionsDir, "auth.json");
  const preload = join(fixture.sessionsDir, "provider.mjs");
  const original = JSON.stringify({ other: { type: "api_key", key: ["other", "entry"].join("-") } });
  writeFileSync(authPath, original);
  const privateNames = [
    "GSD_WEB_AUTH_TOKEN", "OPENAI_API_KEY", "KIMI_API_KEY", "ANTHROPIC_AUTH_TOKEN",
    "COPILOT_GITHUB_TOKEN", "HF_TOKEN", "AWS_SECRET_ACCESS_KEY", "custom_api_key",
  ];
  const childEnv = scenario === "environment" ? {
    ...Object.fromEntries(privateNames.map((name) => [name, ["fixture", "only"].join("-")])),
    HOME: fixture.sessionsDir, TEMP: fixture.sessionsDir, TMP: fixture.sessionsDir,
    HTTPS_PROXY: "https://example.org/proxy",
    SSL_CERT_FILE: join(fixture.sessionsDir, "cert.pem"),
  } : {};
  writeFileSync(preload, `
    import { pathToFileURL } from "node:url";
    const scenario = ${JSON.stringify(scenario)};
    if (scenario === "environment") {
      const names = ${JSON.stringify(privateNames)};
      if (names.some((name) => Object.hasOwn(process.env, name))) throw new Error();
      if (process.env.HTTPS_PROXY !== "https://example.org/proxy" || !process.env.SSL_CERT_FILE?.endsWith("cert.pem")) throw new Error();
      if (!process.env.PATH || !process.env.HOME || process.env.TEMP !== process.env.HOME || process.env.TMP !== process.env.HOME) throw new Error();
    }
    if (scenario === "late_exit" || scenario === "late_cancel") {
      process.exitCode = 1;
      if (scenario === "late_cancel") {
        const { writeFileSync } = await import("node:fs");
        // Keep the child alive after its final message so the parent can still cancel.
        process.once("beforeExit", () => {
          writeFileSync(process.argv[3] + ".done", "");
          setTimeout(() => {}, 3000);
        });
      }
    }
    const runtimeDir = new URL("../../pi-coding-agent/dist/core/", pathToFileURL(process.argv[1]));
    if (scenario === "store") {
      const { AuthStorage } = await import(new URL("auth-storage.js", runtimeDir));
      AuthStorage.prototype.modify = async () => { throw new Error("write failed"); };
    }
    if (scenario === "restart") {
      const { ModelRuntime } = await import(new URL("model-runtime.js", runtimeDir));
      const login = ModelRuntime.prototype.login;
      ModelRuntime.prototype.login = async function(...args) {
        await login.apply(this, args);
        throw Object.assign(new Error(), { name: "CredentialSynchronizationError", operation: "login" });
      };
    }
    if (scenario === "timeout") {
      const schedule = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 900000 ? 50 : ms, ...args);
    }
    const privateValue = ["never", "return", "this"].join("-");
    globalThis.fetch = async url => {
      switch (new URL(url).pathname) {
        case "/login/device/code": return Response.json({
          device_code: privateValue, user_code: ["ABCD", "12345"].join("-"),
          verification_uri: scenario === "http" ? "http://example.org/device" : "https://example.org/device",
          interval: 1, expires_in: 30,
        });
        case "/login/oauth/access_token":
          if (scenario === "network") return new Response(privateValue, { status: 503 });
          if (!["success", "store", "restart", "late_exit", "late_cancel"].includes(scenario)) return Response.json({ error: scenario, error_description: privateValue });
          return Response.json({ access_token: privateValue });
        case "/copilot_internal/v2/token": return Response.json({ token: privateValue, expires_at: Date.now()/1000+3600 });
        case "/models": return Response.json({ data: [] });
        default: throw new Error("Unexpected request");
      }
    };
  `);
  let refreshes = 0;
  onboarding.configureOnboardingServiceForTests({
    authPath, getEnvApiKey: noEnvApiKey, isExternalCliProvider: () => false,
    refreshBridgeAuth: async () => { refreshes++; },
    env: {
      ...process.env,
      ...childEnv,
      GSD_WEB_PACKAGE_ROOT: scenario === "missing" ? fixture.sessionsDir : repoRoot,
      NODE_OPTIONS: ["--", "import=", pathToFileURL(preload).href].join(""),
    },
  });
  t.after(async () => {
    const service = onboarding.getOnboardingService();
    const flow = (await service.getState()).activeFlow;
    if (flow && ["running", "awaiting_input", "awaiting_browser_auth"].includes(flow.status)) {
      await service.cancelProviderFlow(flow.flowId);
    }
    onboarding.resetOnboardingServiceForTests();
    await bridge.resetBridgeServiceForTests();
    restoreOnboardingEnv();
    fixture.cleanup();
  });
  async function request(body?: object) {
    const req = projectRequest(fixture.projectCwd, "/api/onboarding", body && { method: "POST", body: JSON.stringify(body) });
    const response = await (body ? onboardingRoute.POST(req) : onboardingRoute.GET(req));
    const text = await response.text();
    assert.ok(!text.includes(["never", "return", "this"].join("-")));
    return JSON.parse(text);
  }
  async function waitFor(status: string) {
    for (let i = 0; i < 300; i++) {
      const { onboarding: state } = await request();
      if (scenario === "http") assert.equal(state.activeFlow.auth, null);
      if (state.activeFlow.status === status) return state;
      assert.notEqual(state.activeFlow.status, "failed", state.activeFlow.error);
      await delay(50);
    }
    assert.fail("Sign-in did not reach " + status);
  }
  async function copilot() {
    await request({ action: "start_provider_flow", providerId: "github-copilot" });
    const { activeFlow } = await waitFor("awaiting_input");
    assert.equal(activeFlow.prompt.allowEmpty, true);
    await request({ action: "continue_provider_flow", flowId: activeFlow.flowId, input: "" });
  }
  async function sendHelperEvent(event: object) {
    writeFileSync(preload, `
      process.stdout.write(${JSON.stringify(JSON.stringify(event) + "\n")});
      await new Promise((resolve) => setTimeout(resolve, 10000));
      process.exit(0);
    `);
    await request({ action: "start_provider_flow", providerId: "github-copilot" });
    for (let i = 0; i < 200; i++) {
      const { onboarding } = await request();
      if (onboarding.activeFlow.status !== "running") return onboarding.activeFlow;
      await delay(25);
    }
    assert.fail("The helper did not respond");
  }
  return { authPath, original, request, waitFor, copilot, sendHelperEvent, refreshes: () => refreshes };
}

test("web Copilot accepts a blank domain, shows the device code and refreshes saved auth", async (t) => {
  const web = browserFixture(t);
  await web.copilot();
  const { activeFlow } = await web.waitFor("awaiting_browser_auth");
  assert.equal(activeFlow.auth.url, "https://example.org/device");
  assert.equal(activeFlow.auth.instructions, "Enter code: " + ["ABCD", "12345"].join("-"));
  const state = await web.waitFor("succeeded");
  assert.equal(state.activeFlow.auth, null);
  assert.equal(state.required.satisfiedBy.providerId, "github-copilot");
  assert.equal(web.refreshes(), 1);
  assert.equal(JSON.parse(readFileSync(web.authPath, "utf8"))["github-copilot"].type, "oauth");
});

for (const [scenario, message] of [
  ["store", "Signed in, but the sign-in could not be saved. Check that auth.json can be written."],
  ["timeout", "Sign-in timed out. Start again."],
  ["access_denied", "Sign-in was refused. Nothing was changed."],
  ["expired_token", "The sign-in code expired. Start again."],
  ["network", "Could not reach github-copilot (HTTP 503)."],
  ["invalid", "Sign-in failed. Start again."],
  ["missing", "Sign-in could not start. Run gsd config in a terminal."],
]) {
  test("web sign-in keeps the old file and shows safe errors for " + scenario, async (t) => {
    const web = browserFixture(t, scenario);
    if (scenario === "missing" || scenario === "timeout") await web.request({ action: "start_provider_flow", providerId: "github-copilot" });
    else await web.copilot();
    const { activeFlow } = await web.waitFor("failed");
    assert.equal(activeFlow.error, message);
    assert.equal(activeFlow.auth, null);
    assert.ok(readFileSync(web.authPath, "utf8") === web.original);
    assert.equal(web.refreshes(), 0);
  });
}

test("web sign-in reports a saved credential even if models need a restart", async (t) => {
  const web = browserFixture(t, "restart");
  await web.copilot();
  const state = await web.waitFor("succeeded");
  assert.equal(state.lastValidation.message, "Signed in. Restart GSD to see the models.");
  assert.equal(state.required.satisfiedBy.providerId, "github-copilot");
  assert.equal(web.refreshes(), 1);
});

test("web Codex replaces a pending sign-in, supports paste and cancels cleanly", async (t) => {
  const web = browserFixture(t);
  async function start() {
    await web.request({ action: "start_provider_flow", providerId: "openai-codex" });
    const { activeFlow } = await web.waitFor("awaiting_input");
    assert.equal(activeFlow.prompt.kind, "manual_code");
    assert.ok(activeFlow.auth.url);
    return activeFlow.flowId;
  }
  const first = await start();
  const second = await start();
  assert.notEqual(first, second);
  const { onboarding: cancelled } = await web.request({ action: "cancel_provider_flow", flowId: second });
  assert.equal(cancelled.activeFlow.status, "cancelled");
  assert.equal(cancelled.activeFlow.error, null);
  assert.equal(cancelled.activeFlow.auth, null);
  await web.request({
    action: "continue_provider_flow", flowId: await start(),
    input: "https://example.org/?code=" + ["never", "return", "this"].join("-") + "&state=wrong",
  });
  assert.equal((await web.waitFor("failed")).activeFlow.error, "That address does not belong to this sign-in. Start again.");
  assert.ok(readFileSync(web.authPath, "utf8") === web.original);
});

test("web sign-in never reflects a bad flow id", async (t) => {
  const web = browserFixture(t);
  const result = await web.request({ action: "continue_provider_flow", flowId: ["never", "return", "this"].join("-"), input: "" });
  assert.equal(result.error, "Sign-in failed. Start again.");
});

test("web key writes and logout respect the file lock and preserve concurrent changes", async (t) => {
  const { createOnboardingAuthStorage } = await import("../../web/web-auth-storage.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-lock-"));
  const path = join(dir, "auth.json");
  const storage = createOnboardingAuthStorage(path);
  const key = { type: "api_key" as const, key: ["test", "key"].join("-") };
  const release = lockfile.lockSync(path);
  t.after(() => {
    if (lockfile.checkSync(path)) release();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.throws(() => storage.set("openai", key));
  assert.throws(() => storage.logout("openai"));
  writeFileSync(path, JSON.stringify({ other: key }));
  release();
  storage.set("openai", key);
  assert.ok(JSON.parse(readFileSync(path, "utf8")).other);
  writeFileSync(path, JSON.stringify({ another: key, openai: key }));
  storage.logout("openai");
  assert.ok(JSON.parse(readFileSync(path, "utf8")).another);
});

test("web auth never replaces an unreadable file with an empty snapshot", async (t) => {
  const { createOnboardingAuthStorage } = await import("../../web/web-auth-storage.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-invalid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "auth.json");
  const storage = createOnboardingAuthStorage(path);
  for (const content of ["{", "null", "[]", ""]) {
    writeFileSync(path, content);
    assert.throws(() => storage.set("openai", { type: "api_key", key: ["test", "key"].join("-") }));
    assert.throws(() => storage.logout("openai"));
    assert.equal(readFileSync(path, "utf8"), content);
  }
});

test("web Cancel dismisses a failed sign-in", async (t) => {
  const web = browserFixture(t, "missing");
  await web.request({ action: "start_provider_flow", providerId: "github-copilot" });
  const { activeFlow } = await web.waitFor("failed");
  const { onboarding } = await web.request({ action: "cancel_provider_flow", flowId: activeFlow.flowId });
  assert.equal(onboarding.activeFlow.status, "cancelled");
  assert.equal(onboarding.activeFlow.error, null);
  assert.equal(onboarding.lastValidation, null);
});

test("web sign-in refuses a non-text answer without consuming the prompt", async (t) => {
  const web = browserFixture(t);
  await web.request({ action: "start_provider_flow", providerId: "github-copilot" });
  const { activeFlow } = await web.waitFor("awaiting_input");
  const action = { action: "continue_provider_flow", flowId: activeFlow.flowId };
  const result = await web.request({ ...action, input: 17 });
  const { onboarding } = await web.request();
  assert.equal(onboarding.activeFlow.status, "awaiting_input");
  assert.deepEqual(onboarding.activeFlow.prompt, activeFlow.prompt);
  assert.equal(result.error, "Sign-in failed. Start again.");
  await web.request({ ...action, input: "" });
  await web.waitFor("awaiting_browser_auth");
});

for (const scenario of ["late_exit", "late_cancel"]) {
  test("web sign-in keeps the saved result after " + scenario, async (t) => {
    const web = browserFixture(t, scenario);
    await web.copilot();
    if (scenario === "late_cancel") {
      const marker = web.authPath + ".done";
      for (let i = 0; i < 300 && !existsSync(marker); i++) await delay(50);
      assert.ok(existsSync(marker));
      const { onboarding } = await web.request();
      await web.request({ action: "cancel_provider_flow", flowId: onboarding.activeFlow.flowId });
    }
    const state = scenario === "late_exit" ? await web.waitFor("succeeded") : (await web.request()).onboarding;
    assert.equal(JSON.parse(readFileSync(web.authPath, "utf8"))["github-copilot"].type, "oauth");
    assert.equal(state.activeFlow.status, "succeeded");
    assert.equal(state.lastValidation.persisted, true);
    assert.equal(state.required.satisfiedBy.providerId, "github-copilot");
    assert.equal(web.refreshes(), 1);
  });
}

test("web key writes and logout retry a busy lock, then stop with a fixed error", async (t) => {
  const { createOnboardingAuthStorage } = await import("../../web/web-auth-storage.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "auth.json");
  const storage = createOnboardingAuthStorage(path);
  const lock = lockfile.lockSync;
  let busy = 1;
  const attempts = t.mock.method(lockfile, "lockSync", (...args: Parameters<typeof lock>) => {
    if (busy-- > 0) throw Object.assign(new Error("busy"), { code: "ELOCKED" });
    return lock(...args);
  });
  storage.set("openai", { type: "api_key", key: ["test", "entry"].join("-") });
  assert.equal(storage.getCredentialsForProvider("openai").length, 1);
  busy = 1;
  storage.logout("openai");
  assert.equal(storage.getCredentialsForProvider("openai").length, 0);
  assert.equal(attempts.mock.callCount(), 4);
  busy = 20;
  assert.throws(() => storage.logout("openai"), { message: "Could not lock auth.json. Try again." });
  assert.equal(attempts.mock.callCount(), 14);
});

test("web sign-in shows a space-separated device code in the copy box", () => {
  const requireWeb = createRequire(join(repoRoot, "web/package.json"));
  const { buildSync } = requireWeb("esbuild");
  const { createElement } = requireWeb("react");
  const { renderToStaticMarkup } = requireWeb("react-dom/server");
  const { outputFiles } = buildSync({
    entryPoints: ["web/components/gsd/onboarding/step-authenticate.tsx"],
    bundle: true, platform: "node", packages: "external", write: false, jsx: "automatic", tsconfig: "web/tsconfig.json",
  });
  const component = { exports: {} as { StepAuthenticate: unknown } };
  new Function("module", "exports", "require", outputFiles[0].text)(component, component.exports, requireWeb);
  const provider = { id: "github-copilot", label: "Copilot", supports: { oauth: true, oauthAvailable: true } };
  const code = ["ABCD", "1234"].join(" ");
  const html = renderToStaticMarkup(createElement(component.exports.StepAuthenticate, {
    provider, requestState: "idle", bridgeRefreshPhase: "idle",
    activeFlow: {
      providerId: provider.id, status: "awaiting_browser_auth", progress: [],
      auth: { url: "https://example.org/device", instructions: "Enter code: " + code },
    },
  }));
  assert.ok(html.includes(">" + code + "<"));
});

test("web helper keeps its runtime settings without inheriting provider credentials", async (t) => {
  const web = browserFixture(t, "environment");
  await web.request({ action: "start_provider_flow", providerId: "github-copilot" });
  await web.waitFor("awaiting_input");
});

test("web refuses a blocked provider before starting a sign-in", async (t) => {
  const web = browserFixture(t);
  const result = await web.request({ action: "start_provider_flow", providerId: "anthropic" });
  assert.equal(result.error, "Sign-in failed. Start again.");
  assert.equal((await web.request()).onboarding.activeFlow, null);
});

test("web checks both Copilot and helper device links before display", async (t) => {
  const web = browserFixture(t, "http");
  await web.copilot();
  const { activeFlow } = await web.waitFor("failed");
  assert.equal(activeFlow.error, "Sign-in failed. Start again.");
  assert.equal(activeFlow.auth, null);
  const flow = await web.sendHelperEvent({
    type: "device_code", userCode: "", verificationUri: "http://example.org/device",
  });
  assert.equal(flow.status, "failed");
  assert.equal(flow.auth, null);
});

test("web accepts local HTTP sign-in links and refuses other HTTP hosts", async (t) => {
  const web = browserFixture(t);
  const local = await web.sendHelperEvent({ type: "auth", url: "http://127.0.0.1:1455/login" });
  assert.equal(local.status, "awaiting_browser_auth");
  await web.request({ action: "cancel_provider_flow", flowId: local.flowId });
  const remote = await web.sendHelperEvent({ type: "auth", url: "http://example.org/login" });
  assert.equal(remote.status, "failed");
  assert.equal(remote.auth, null);
});

for (const type of ["auth", "device_code"]) {
  test("web rejects oversized provider text for " + type, async (t) => {
    const web = browserFixture(t);
    const url = "https://example.org/login";
    const text = "x".repeat(8000);
    const flow = await web.sendHelperEvent(type === "auth"
      ? { type, url, instructions: text }
      : { type, verificationUri: url, userCode: text });
    assert.equal(flow.status, "failed");
    assert.equal(flow.auth, null);
    assert.ok(!flow.error.includes(text));
  });
}
