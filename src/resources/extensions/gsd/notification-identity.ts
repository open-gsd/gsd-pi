// Host-owned notification identifiers. Missing identities never imply a duplicate.
export type NotificationOccurrence = Readonly<Record<string, string | number>>;

export interface NotificationDeliveryIdentity {
  projectScope: string;
  sessionId: string;
  occurrence: NotificationOccurrence;
}

/** Read the real session manager identity, never substitute a shared default. */
export function notificationSessionId(ctx: unknown): string | undefined {
  try {
    const id = (ctx as { sessionManager?: { getSessionId?: () => unknown } } | undefined)
      ?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.trim() ? id : undefined;
  } catch {
    return undefined;
  }
}

export function notificationDeliveryKey(identity: NotificationDeliveryIdentity): string | undefined {
  if (!identity.projectScope || !identity.sessionId.trim() || !Object.keys(identity.occurrence).length) return undefined;
  return JSON.stringify([identity.projectScope, identity.sessionId,
    Object.keys(identity.occurrence).sort().map((key) => [key, identity.occurrence[key]])]);
}
