import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import lockfile from "proper-lockfile";
import { dirname } from "node:path";

import { getEnvApiKey } from "../../packages/pi-ai/src/env-api-keys.ts";
import {
  getOAuthProviders,
  type OAuthCredentials,
  type OAuthProviderInterface,
} from "../../packages/pi-ai/dist/oauth.js";

export type ApiKeyCredential = {
  type: "api_key";
  key: string;
};

export type OAuthCredential = {
  type: "oauth";
} & OAuthCredentials;

export type StoredCredential = ApiKeyCredential | OAuthCredential;
export type StoredCredentialEntry = StoredCredential | StoredCredential[];
export type StoredCredentialData = Record<string, StoredCredentialEntry>;

export interface OnboardingAuthStorage {
  reload(): void;
  set(provider: string, credential: ApiKeyCredential): void;
  getCredentialsForProvider(provider: string): StoredCredential[];
  hasAuth(provider: string): boolean;
  getOAuthProviders(): OAuthProviderInterface[];
  logout(providerId: string): void;
}

function ensureAuthFile(authPath: string): void {
  const parentDir = dirname(authPath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }
  try {
    writeFileSync(authPath, "{}", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

function readCredentials(path: string): StoredCredentialData {
  try {
    const data = JSON.parse(readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    // A JSON parse error can contain part of a credential.
  }
  throw new Error("Could not read auth.json. Check the file and try again.");
}

function acquireAuthLock(path: string): () => void {
  // Match the terminal's retry window, including pending lock removal on Windows.
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 1; ; attempt++) {
    try {
      return lockfile.lockSync(path, { stale: 30_000 });
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      const retryable = code === "ELOCKED" || (process.platform === "win32" && code === "EPERM");
      if (!retryable || attempt === 10) throw new Error("Could not lock auth.json. Try again.");
      Atomics.wait(wait, 0, 0, 20);
    }
  }
}

class FileOnboardingAuthStorage implements OnboardingAuthStorage {
  private data: StoredCredentialData = {};
  private readonly authPath: string;

  constructor(authPath: string) {
    this.authPath = authPath;
    ensureAuthFile(authPath);
    this.reload();
  }

  reload(): void {
    this.data = readCredentials(this.authPath);
  }

  private update(change: (data: StoredCredentialData) => void): void {
    const release = acquireAuthLock(this.authPath);
    try {
      const data = readCredentials(this.authPath);
      change(data);
      writeFileSync(this.authPath, JSON.stringify(data, null, 2), "utf-8");
      chmodSync(this.authPath, 0o600);
      this.data = data;
    } finally {
      release();
    }
  }

  getCredentialsForProvider(provider: string): StoredCredential[] {
    const entry = this.data[provider];
    if (!entry) return [];
    return Array.isArray(entry) ? entry : [entry];
  }

  set(provider: string, credential: ApiKeyCredential): void {
    this.update((data) => {
      const entry = data[provider];
      const existing = Array.isArray(entry) ? entry : entry ? [entry] : [];
      const next = this.mergeApiKeyCredentials(existing, credential);
      data[provider] = next.length === 1 ? next[0] : next;
    });
  }

  hasAuth(provider: string): boolean {
    if (this.getCredentialsForProvider(provider).length > 0) {
      return true;
    }
    return Boolean(getEnvApiKey(provider));
  }

  getOAuthProviders(): OAuthProviderInterface[] {
    return getOAuthProviders();
  }

  logout(providerId: string): void {
    this.update((data) => { delete data[providerId]; });
  }

  private mergeApiKeyCredentials(existing: StoredCredential[], credential: ApiKeyCredential): StoredCredential[] {
    const alreadyStored = existing.some((entry) => entry.type === "api_key" && entry.key === credential.key);
    if (alreadyStored) {
      return existing;
    }
    return [...existing, credential];
  }
}

export function createOnboardingAuthStorage(authPath: string): OnboardingAuthStorage {
  return new FileOnboardingAuthStorage(authPath);
}
