export const RTK_VERSION: string;
export function resolveRtkReleaseAsset(
  platform: string,
  arch: string,
  version?: string,
): { name: string; sha256: string; url: string } | null;
