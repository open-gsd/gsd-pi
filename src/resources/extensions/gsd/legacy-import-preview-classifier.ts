// Project/App: gsd-pi
// File Purpose: Deterministic classification boundary for legacy import Preview candidates.

import { compareText, deepFreeze } from "./legacy-import-utils.js";

import {
  LEGACY_IMPORT_BASE_DATABASE_SCHEMA_VERSION,
  type LegacyImportPreviewChange,
  type LegacyImportPreviewCounts,
  type LegacyImportPreviewDiagnosis,
  type LegacyImportPreviewResolution,
  type LegacyImportPreviewSource,
  type LegacyImportSha256,
  type LegacyImportTarget,
  type LegacyImportValue,
} from "./legacy-import-contract.js";
import {
  isLegacyImportBaseSnapshotSchemaVersion,
  type LegacyImportBaseRowSet,
  type LegacyImportBaseSnapshot,
} from "./legacy-import-preview-base.js";
import type {
  LegacyImportCompleteRowSet,
  LegacyImportInterpretation,
  LegacyImportInterpretationCandidate,
} from "./legacy-import-preview-interpretation.js";
import {
  LEGACY_IMPORT_BOOLEAN_COLUMNS,
  LEGACY_IMPORT_COMPLETE_TARGET_KINDS,
  LEGACY_IMPORT_JSON_COLUMNS,
  LEGACY_IMPORT_KNOWLEDGE_MEMORY_ROW_TARGET_KIND,
  LEGACY_IMPORT_TARGET_ADAPTERS,
  legacyImportKnowledgeCell,
  legacyImportKnowledgeMemoryRowCells,
  legacyImportKnowledgeRow,
  legacyImportTargetIdentity,
  type LegacyImportTargetAdapter,
} from "./legacy-import-preview-classifier-targets.js";
import {
  canonicalLegacyImportJson,
  hashLegacyImportValue,
} from "./legacy-import-preview.js";
import { splitPipeRow } from "./knowledge-parser.js";
import {
  compareLifecycleShadow,
  normalizeCanonicalLifecycleStatus,
  normalizeLegacyLifecycleStatus,
} from "./db/lifecycle-shadow-comparison.js";

export interface LegacyImportClassification {
  applicable: boolean;
  sources: readonly LegacyImportPreviewSource[];
  changes: readonly LegacyImportPreviewChange[];
  diagnoses: readonly LegacyImportPreviewDiagnosis[];
  resolutions: readonly LegacyImportPreviewResolution[];
  counts: LegacyImportPreviewCounts;
  source_set_hash: LegacyImportSha256;
  change_set_hash: LegacyImportSha256;
}

export type LegacyImportClassificationErrorCode =
  | "LEGACY_IMPORT_CLASSIFICATION_BASE_INCONSISTENT"
  | "LEGACY_IMPORT_CLASSIFICATION_SOURCE_INCONSISTENT"
  | "LEGACY_IMPORT_CLASSIFICATION_CANDIDATE_INCONSISTENT"
  | "LEGACY_IMPORT_CLASSIFICATION_TARGET_UNSUPPORTED"
  | "LEGACY_IMPORT_CLASSIFICATION_NORMALIZED_VALUE_INVALID"
  | "LEGACY_IMPORT_CLASSIFICATION_DECISION_AUTHORITY_INVALID"
  | "LEGACY_IMPORT_CLASSIFICATION_LIFECYCLE_AUTHORITY_INVALID"
  | "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID"
  | "LEGACY_IMPORT_CLASSIFICATION_DIAGNOSIS_RESOLUTION_INVALID"
  | "LEGACY_IMPORT_CLASSIFICATION_CHANGE_ID_COLLISION";

export class LegacyImportClassificationError extends Error {
  readonly stage = "classification";
  readonly retryable = false;
  readonly code: LegacyImportClassificationErrorCode;
  readonly context: Readonly<Record<string, LegacyImportValue>>;

  constructor(
    code: LegacyImportClassificationErrorCode,
    message: string,
    context: Readonly<Record<string, LegacyImportValue>> = {},
  ) {
    super(message);
    this.name = "LegacyImportClassificationError";
    this.code = code;
    this.context = context;
  }
}

type JsonRecord = Record<string, LegacyImportValue>;
type HierarchyKind = "milestone" | "slice" | "task";

interface TargetAddress {
  rowSet: LegacyImportBaseRowSet;
  identity: string;
  memberKey: string;
  field?: string;
  hierarchyAddress?: string;
}

interface PreparedCandidate {
  candidate: LegacyImportInterpretationCandidate;
  address: TargetAddress;
  patch: JsonRecord;
}

interface AmbiguityEvidence {
  raw: LegacyImportInterpretationCandidate["raw"];
  stableId: string;
}

function fail(
  code: LegacyImportClassificationErrorCode,
  message: string,
  context: Readonly<Record<string, LegacyImportValue>> = {},
): never {
  throw new LegacyImportClassificationError(code, message, context);
}

function asRecord(value: LegacyImportValue, label: string): JsonRecord {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_NORMALIZED_VALUE_INVALID",
      `${label} must be a JSON object`,
      { label },
    );
  }
  return value as JsonRecord;
}

function rowAddress(rowSet: LegacyImportBaseRowSet, rowIdentity: string): string {
  return `${rowSet}\0${rowIdentity}`;
}

function memberKey(rowSet: LegacyImportBaseRowSet, value: Readonly<JsonRecord>): string {
  switch (rowSet) {
    case "milestones":
    case "requirements":
    case "decisions": return String(value.id);
    case "slices": return `${String(value.milestone_id)}/${String(value.id)}`;
    case "tasks": return `${String(value.milestone_id)}/${String(value.slice_id)}/${String(value.id)}`;
    case "artifacts": return String(value.path);
    case "assessments": return completeMemberKey(rowSet, value);
    default:
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
        `legacy import row set ${rowSet} cannot authorize deletes`,
        { row_set: rowSet },
      );
  }
}

function requiredStringIdentity(
  rowSet: LegacyImportBaseRowSet,
  value: Readonly<JsonRecord>,
  field: string,
): string {
  const identity = value[field];
  if (typeof identity !== "string" || identity.trim().length === 0) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
      `legacy import complete ${rowSet} row ${field} identity must be a nonblank string`,
      { row_set: rowSet, field },
    );
  }
  return identity;
}

function optionalStringIdentity(
  rowSet: LegacyImportBaseRowSet,
  value: Readonly<JsonRecord>,
  field: string,
): string | null {
  const identity = value[field];
  if (identity === null || identity === undefined) return null;
  return requiredStringIdentity(rowSet, value, field);
}

function completeMemberKey(
  rowSet: LegacyImportBaseRowSet,
  value: Readonly<JsonRecord>,
): string {
  switch (rowSet) {
    case "milestones":
    case "requirements":
    case "decisions":
      return requiredStringIdentity(rowSet, value, "id");
    case "slices":
      return [
        requiredStringIdentity(rowSet, value, "milestone_id"),
        requiredStringIdentity(rowSet, value, "id"),
      ].join("/");
    case "tasks":
      return [
        requiredStringIdentity(rowSet, value, "milestone_id"),
        requiredStringIdentity(rowSet, value, "slice_id"),
        requiredStringIdentity(rowSet, value, "id"),
      ].join("/");
    case "artifacts":
      return requiredStringIdentity(rowSet, value, "path");
    case "assessments": {
      const milestoneId = requiredStringIdentity(rowSet, value, "milestone_id");
      const sliceId = optionalStringIdentity(rowSet, value, "slice_id");
      const taskId = optionalStringIdentity(rowSet, value, "task_id");
      const scope = requiredStringIdentity(rowSet, value, "scope");
      if (taskId !== null && sliceId === null) {
        fail(
          "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
          "legacy import complete assessment task identity requires a slice identity",
        );
      }
      return [milestoneId, sliceId, taskId, scope]
        .filter((part): part is string => part !== null)
        .join("/");
    }
    default:
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
        `legacy import row set ${rowSet} cannot authorize deletes`,
        { row_set: rowSet },
      );
  }
}

function normalizeStoredValue(rowSet: LegacyImportBaseRowSet, field: string, value: LegacyImportValue): LegacyImportValue {
  const column = `${rowSet}.${field}`;
  if (LEGACY_IMPORT_BOOLEAN_COLUMNS.has(column) && (value === 0 || value === 1)) return value === 1;
  if (!LEGACY_IMPORT_JSON_COLUMNS.has(column) || typeof value !== "string") return value;
  try {
    return JSON.parse(value) as LegacyImportValue;
  } catch {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_BASE_INCONSISTENT",
      `legacy import base ${rowSet}.${field} is not valid JSON`,
      { row_set: rowSet, field },
    );
  }
}

function validateBase(base: LegacyImportBaseSnapshot): void {
  if (
    !isLegacyImportBaseSnapshotSchemaVersion(base.snapshot_schema_version)
    || base.database_schema_version !== LEGACY_IMPORT_BASE_DATABASE_SCHEMA_VERSION
    || hashLegacyImportValue(base.rows) !== base.relevant_rows_hash
  ) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_BASE_INCONSISTENT",
      "legacy import classification base identity is inconsistent",
    );
  }
}

function validateSources(
  sources: readonly LegacyImportPreviewSource[],
): { ordered: LegacyImportPreviewSource[]; byId: Map<string, LegacyImportPreviewSource> } {
  const ordered = [...sources].sort((left, right) => (
    compareText(left.path, right.path) || compareText(left.source_id, right.source_id)
  ));
  const byId = new Map<string, LegacyImportPreviewSource>();
  const paths = new Set<string>();
  for (const source of ordered) {
    if (byId.has(source.source_id) || paths.has(source.path)) {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_SOURCE_INCONSISTENT",
        "legacy import classification sources are duplicated",
        { source_id: source.source_id, path: source.path },
      );
    }
    byId.set(source.source_id, source);
    paths.add(source.path);
  }
  return { ordered, byId };
}

function validateProvenance(
  sourceId: string,
  parserId: string,
  parserVersion: string,
  sources: ReadonlyMap<string, LegacyImportPreviewSource>,
): void {
  const source = sources.get(sourceId);
  if (
    source === undefined
    || source.parser_id !== parserId
    || source.parser_version !== parserVersion
  ) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_SOURCE_INCONSISTENT",
      "legacy import evidence provenance does not match its source",
      { source_id: sourceId },
    );
  }
}

function validateCandidate(
  candidate: LegacyImportInterpretationCandidate,
  sources: ReadonlyMap<string, LegacyImportPreviewSource>,
): void {
  const { candidate_id: candidateId, ordinal: _ordinal, ...pending } = candidate;
  if (hashLegacyImportValue(pending) !== candidateId) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_CANDIDATE_INCONSISTENT",
      "legacy import candidate identity is inconsistent",
      { candidate_id: candidateId },
    );
  }
  if (candidate.raw.source_id !== candidate.provenance.source_id) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_CANDIDATE_INCONSISTENT",
      "legacy import candidate raw evidence and provenance disagree",
      { candidate_id: candidateId },
    );
  }
  validateProvenance(
    candidate.provenance.source_id,
    candidate.provenance.parser_id,
    candidate.provenance.parser_version,
    sources,
  );
}

function validateDiagnosisResolutionBijection(
  diagnoses: readonly LegacyImportPreviewDiagnosis[],
  resolutions: readonly LegacyImportPreviewResolution[],
): void {
  const diagnosisIds = new Set<string>();
  for (const diagnosis of diagnoses) {
    if (diagnosisIds.has(diagnosis.diagnosis_id)) {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_DIAGNOSIS_RESOLUTION_INVALID",
        "duplicate legacy import diagnosis",
        { diagnosis_id: diagnosis.diagnosis_id },
      );
    }
    diagnosisIds.add(diagnosis.diagnosis_id);
  }
  const resolutionIds = new Set<string>();
  for (const resolution of resolutions) {
    if (resolutionIds.has(resolution.diagnosis_id)) {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_DIAGNOSIS_RESOLUTION_INVALID",
        "duplicate legacy import resolution",
        { diagnosis_id: resolution.diagnosis_id },
      );
    }
    if (!diagnosisIds.has(resolution.diagnosis_id)) {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_DIAGNOSIS_RESOLUTION_INVALID",
        "orphan legacy import resolution",
        { diagnosis_id: resolution.diagnosis_id },
      );
    }
    resolutionIds.add(resolution.diagnosis_id);
  }
  if (resolutionIds.size !== diagnosisIds.size) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_DIAGNOSIS_RESOLUTION_INVALID",
      "every legacy import diagnosis requires exactly one resolution",
    );
  }
}

function buildBaseRows(base: LegacyImportBaseSnapshot): Map<string, JsonRecord> {
  const rows = new Map<string, JsonRecord>();
  const decisionRows = new Map<string, JsonRecord>();
  const decisionMemories: JsonRecord[] = [];
  for (const row of base.rows) {
    if (row.row_set === "decision_memories") {
      decisionMemories.push({ ...row.value });
      continue;
    }
    const key = rowAddress(row.row_set, row.identity);
    if (rows.has(key)) {
      fail("LEGACY_IMPORT_CLASSIFICATION_BASE_INCONSISTENT", "legacy import base row identity is duplicated");
    }
    const value = row.row_set === "knowledge_memories"
      ? legacyImportKnowledgeRow(row.value)
      : { ...row.value };
    rows.set(key, value);
    if (row.row_set === "decisions") decisionRows.set(String(value.id), value);
  }

  for (const memory of decisionMemories) {
    const id = memory.source_decision_id;
    const structured = memory.structured_fields;
    if (typeof id !== "string" || typeof structured !== "string") {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_DECISION_AUTHORITY_INVALID",
        "legacy import decision memory authority is malformed",
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(structured);
    } catch {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_DECISION_AUTHORITY_INVALID",
        "legacy import decision memory structured_fields is malformed",
        { decision_id: id },
      );
    }
    const fields = asRecord(parsed as LegacyImportValue, "decision memory structured_fields");
    if (fields.sourceDecisionId !== id) {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_DECISION_AUTHORITY_INVALID",
        "legacy import decision memory identity is inconsistent",
        { decision_id: id },
      );
    }
    const decisionIdentity = canonicalLegacyImportJson({ id });
    if (fields.deleted === true) {
      decisionRows.delete(id);
      rows.delete(rowAddress("decisions", decisionIdentity));
      continue;
    }
    const effective = { ...(decisionRows.get(id) ?? { id }) };
    for (const field of LEGACY_IMPORT_TARGET_ADAPTERS.decision.fields) {
      if (field === "id") continue;
      const memoryField = fields[field];
      if (memoryField !== undefined) effective[field] = memoryField;
    }
    rows.set(rowAddress("decisions", decisionIdentity), effective);
  }
  return rows;
}

function validateNormalizedIdentity(
  kind: string,
  expected: Readonly<JsonRecord>,
  normalized: Readonly<JsonRecord>,
  requireEveryField: boolean,
  errorCode: LegacyImportClassificationErrorCode = "LEGACY_IMPORT_CLASSIFICATION_NORMALIZED_VALUE_INVALID",
): void {
  for (const [field, expectedValue] of Object.entries(expected)) {
    if (requireEveryField && !Object.hasOwn(normalized, field)) {
      fail(
        errorCode,
        `legacy import ${kind} normalized row is missing identity field ${field}`,
        { target_kind: kind, field },
      );
    }
    if (
      (requireEveryField || normalized[field] !== undefined)
      && canonicalLegacyImportJson(normalized[field]) !== canonicalLegacyImportJson(expectedValue)
    ) {
      fail(
        errorCode,
        `legacy import ${kind} normalized identity disagrees with its target`,
        { target_kind: kind, field, expected: expectedValue, actual: normalized[field] },
      );
    }
  }
}

function normalizedStatusCandidate(value: LegacyImportValue): string {
  if (value !== null && !Array.isArray(value) && typeof value === "object") {
    return normalizeStatus((value as JsonRecord).status);
  }
  return normalizeStatus(value);
}

function asHierarchyKind(value: string): HierarchyKind | undefined {
  if (value === "milestone" || value === "slice" || value === "task") return value;
  return undefined;
}

function targetAddress(
  base: LegacyImportBaseSnapshot,
  candidate: LegacyImportInterpretationCandidate,
): { address: TargetAddress; normalized: JsonRecord } {
  const { target } = candidate;
  const hierarchyStatusField = target.field === "status"
    && (target.kind === "milestone" || target.kind === "slice" || target.kind === "task");
  if (target.kind.endsWith("-status") || hierarchyStatusField) {
    const itemKindValue = hierarchyStatusField
      ? target.kind
      : target.kind.slice(0, -"-status".length);
    const itemKind = asHierarchyKind(itemKindValue);
    if (itemKind === undefined) failUnsupportedTarget(target);
    const hierarchyAdapter = LEGACY_IMPORT_TARGET_ADAPTERS[itemKind];
    let hierarchyIdentityValue: JsonRecord;
    try {
      hierarchyIdentityValue = { ...legacyImportTargetIdentity(hierarchyAdapter, target.key).identity };
    } catch {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_NORMALIZED_VALUE_INVALID",
        `legacy import ${itemKind} target key is malformed`,
        { target_kind: itemKind },
      );
    }
    const milestoneId = itemKind === "milestone"
      ? hierarchyIdentityValue.id
      : hierarchyIdentityValue.milestone_id;
    const sliceId = itemKind === "milestone"
      ? null
      : hierarchyIdentityValue.slice_id ?? hierarchyIdentityValue.id;
    const taskId = itemKind === "task" ? hierarchyIdentityValue.id : null;
    const lifecycleIdentity = {
      project_id: base.authority.project_id,
      item_kind: itemKind,
      milestone_id: milestoneId,
      slice_id: sliceId,
      task_id: taskId,
    };
    if (candidate.normalized !== null && !Array.isArray(candidate.normalized) && typeof candidate.normalized === "object") {
      validateNormalizedIdentity(itemKind, hierarchyIdentityValue, candidate.normalized as JsonRecord, false);
    }
    return {
      address: {
        rowSet: "item_lifecycles",
        identity: canonicalLegacyImportJson(lifecycleIdentity),
        memberKey: target.key,
        field: "lifecycle_status",
        hierarchyAddress: rowAddress(
          hierarchyAdapter.rowSet,
          canonicalLegacyImportJson(hierarchyIdentityValue),
        ),
      },
      normalized: { lifecycle_status: normalizedStatusCandidate(candidate.normalized) },
    };
  }

  const adapter = targetAdapter(target);
  const normalized = target.field === undefined
    ? asRecord(candidate.normalized, `legacy import ${target.kind} candidate`)
    : {};
  let identityValue: JsonRecord;
  try {
    identityValue = { ...legacyImportTargetIdentity(adapter, target.key).identity };
  } catch {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_NORMALIZED_VALUE_INVALID",
      `legacy import ${target.kind} target key is malformed`,
      { target_kind: target.kind },
    );
  }
  validateNormalizedIdentity(target.kind, identityValue, normalized, false);
  return {
    address: {
      rowSet: adapter.rowSet,
      identity: canonicalLegacyImportJson(identityValue),
      memberKey: target.key,
      ...(target.field === undefined ? {} : { field: adapter.aliases[target.field] ?? target.field }),
    },
    normalized,
  };
}

function normalizeStatus(value: LegacyImportValue): string {
  if (typeof value !== "string") {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_NORMALIZED_VALUE_INVALID",
      "legacy import lifecycle status must be a string",
    );
  }
  const normalized = normalizeCanonicalLifecycleStatus(value) ?? normalizeLegacyLifecycleStatus(value);
  if (normalized === null) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_NORMALIZED_VALUE_INVALID",
      "legacy import lifecycle status is unsupported",
      { status: value },
    );
  }
  return normalized;
}

function failUnsupportedTarget(target: LegacyImportTarget): never {
  fail(
    "LEGACY_IMPORT_CLASSIFICATION_TARGET_UNSUPPORTED",
    `unsupported legacy import comparison target ${target.kind}`,
    { target_kind: target.kind, target_key: target.key },
  );
}

function targetAdapter(target: LegacyImportTarget): LegacyImportTargetAdapter {
  const adapters = LEGACY_IMPORT_TARGET_ADAPTERS as Readonly<
    Partial<Record<string, LegacyImportTargetAdapter>>
  >;
  const adapter = adapters[target.kind];
  if (adapter === undefined) failUnsupportedTarget(target);
  return adapter;
}

function candidatePatch(
  prepared: ReturnType<typeof targetAddress>,
  candidate: LegacyImportInterpretationCandidate,
): JsonRecord {
  if (prepared.address.rowSet === "item_lifecycles") return prepared.normalized;
  const adapter = targetAdapter(candidate.target);
  const patch: JsonRecord = {};
  const entries = candidate.target.field === undefined
    ? Object.entries(prepared.normalized)
    : [[candidate.target.field, candidate.normalized] as const];
  for (const [inputField, value] of entries) {
    const field = adapter.aliases[inputField] ?? inputField;
    if (adapter.metadata.has(inputField)) continue;
    if (!adapter.fields.has(field)) {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_NORMALIZED_VALUE_INVALID",
        `legacy import ${candidate.target.kind} field ${inputField} is not comparable`,
        { target_kind: candidate.target.kind, field: inputField },
      );
    }
    patch[field] = adapter.rowSet === "slices" && field === "depends"
      ? normalizeStoredValue(adapter.rowSet, field, value)
      : value;
  }
  if (Object.keys(patch).length === 0) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_NORMALIZED_VALUE_INVALID",
      `legacy import ${candidate.target.kind} candidate has no comparable fields`,
      { target_kind: candidate.target.kind },
    );
  }
  return patch;
}

function prepareCandidate(
  base: LegacyImportBaseSnapshot,
  candidate: LegacyImportInterpretationCandidate,
): PreparedCandidate {
  const prepared = targetAddress(base, candidate);
  return { candidate, address: prepared.address, patch: candidatePatch(prepared, candidate) };
}

function targetKey(target: LegacyImportTarget): string {
  return canonicalLegacyImportJson(target);
}

function unresolvedTargets(
  resolutions: readonly LegacyImportPreviewResolution[],
): { fields: Set<string>; rows: Set<string>; wildcardRows: Set<string> } {
  const fields = new Set<string>();
  const rows = new Set<string>();
  const wildcardRows = new Set<string>();
  for (const resolution of resolutions) {
    if (
      resolution.target === undefined
      || (resolution.disposition !== "requires-user" && resolution.disposition !== "unsupported")
    ) continue;
    const row = targetKey({ kind: resolution.target.kind, key: resolution.target.key });
    rows.add(row);
    if (resolution.target.field === undefined) wildcardRows.add(row);
    else fields.add(targetKey(resolution.target));
  }
  return { fields, rows, wildcardRows };
}

function targetIsUnresolved(
  unresolved: ReturnType<typeof unresolvedTargets>,
  target: LegacyImportTarget,
): boolean {
  const row = targetKey({ kind: target.kind, key: target.key });
  return target.field === undefined
    ? unresolved.rows.has(row)
    : unresolved.wildcardRows.has(row) || unresolved.fields.has(targetKey(target));
}

function targetOrHierarchyIsUnresolved(
  unresolved: ReturnType<typeof unresolvedTargets>,
  target: LegacyImportTarget,
): boolean {
  if (targetIsUnresolved(unresolved, target)) return true;
  if (target.kind.endsWith("-status")) {
    return targetIsUnresolved(unresolved, {
      kind: target.kind.slice(0, -"-status".length),
      key: target.key,
    });
  }
  if (target.field === "status" && asHierarchyKind(target.kind) !== undefined) {
    return targetIsUnresolved(unresolved, { kind: `${target.kind}-status`, key: target.key });
  }
  return false;
}

function conflictingField(left: PreparedCandidate, right: PreparedCandidate): string | undefined {
  return Object.keys(left.patch).find((field) => (
    Object.hasOwn(right.patch, field)
    && canonicalLegacyImportJson(left.patch[field]) !== canonicalLegacyImportJson(right.patch[field])
  ));
}

function contradictoryRow(left: PreparedCandidate, right: PreparedCandidate, field: string) {
  const [first, second] = [left, right].sort((a, b) => (
    a.candidate.raw.locator.start_byte - b.candidate.raw.locator.start_byte
  ));
  const { raw, candidate_id, target } = first.candidate;
  const kind = target.kind.replace(/-status$/u, "");
  const describe = (entry: PreparedCandidate) => {
    const value = [...canonicalLegacyImportJson(entry.patch[field])];
    const text = value.length > 80 ? value.slice(0, 79).join("") + "…" : value.join("");
    return `${text} (line ${entry.candidate.raw.locator.line ?? "?"})`;
  };
  return ambiguityFromEvidence(
    [{ raw, stableId: candidate_id }],
    { kind, key: target.key },
    "contradictory-source-row",
    `One file gives ${kind} ${target.key} two values for ${field}: ${describe(first)} and ${describe(second)}. Keep one value or leave the row out.`,
  );
}

function statusConflict(candidate: LegacyImportInterpretationCandidate, wanted: LegacyImportValue, actual: LegacyImportValue) {
  const kind = candidate.target.kind.replace(/-status$/u, "");
  const key = candidate.target.key;
  return ambiguityFromEvidence(
    [{ raw: candidate.raw, stableId: candidate.candidate_id }],
    { kind, key },
    "status-change-contradicts-lifecycle",
    `The source gives ${kind} ${key} status ${wanted}, but its database lifecycle status is ${actual}. Keep the database row or use a workflow command to change its status.`,
  );
}

function ambiguityFromEvidence(
  evidence: readonly AmbiguityEvidence[],
  target: LegacyImportTarget,
  code: string,
  message: string,
): { diagnosis: LegacyImportPreviewDiagnosis; resolution: LegacyImportPreviewResolution } {
  const anchor = [...evidence].sort((left, right) => compareText(left.stableId, right.stableId))[0];
  const diagnosisValue = {
    code,
    severity: "blocker" as const,
    source_id: anchor.raw.source_id,
    locator: anchor.raw.locator,
    raw_value: anchor.raw.value,
    message,
  };
  const diagnosis = {
    diagnosis_id: hashLegacyImportValue({ ...diagnosisValue, target }),
    ...diagnosisValue,
  };
  return {
    diagnosis,
    resolution: { diagnosis_id: diagnosis.diagnosis_id, disposition: "requires-user", target },
  };
}

function ambiguityFor(
  claims: readonly PreparedCandidate[],
): { diagnosis: LegacyImportPreviewDiagnosis; resolution: LegacyImportPreviewResolution } {
  const ordered = [...claims].sort((left, right) => compareText(
    left.candidate.candidate_id,
    right.candidate.candidate_id,
  ));
  const anchor = ordered[0].candidate;
  const target = anchor.target.field === undefined
    ? anchor.target
    : { kind: anchor.target.kind, key: anchor.target.key };
  return ambiguityFromEvidence(
    ordered.map(({ candidate }) => ({ raw: candidate.raw, stableId: candidate.candidate_id })),
    target,
    "conflicting-legacy-import-target",
    "Multiple retained sources claim one authoritative import target; no route is selected automatically.",
  );
}

const KNOWLEDGE_ROW_CONFLICT_MESSAGE = "A KNOWLEDGE.md table row is not imported into the database: the database row with its id has different content. The database row is kept, so the next render replaces the row in the file.";

/**
 * The loss report for a KNOWLEDGE.md row that the database row with its id
 * wins over. The database content is never lost to file text without the
 * explicit choice of the operator (`knowledgeFileRows`), so the Preview plans
 * no change for the row and says that the file row is lost: a forgotten id
 * stays forgotten, and an active row with other content is kept.
 */
/** The reason code of a milestone CONTEXT or RESEARCH file candidate. */
const MILESTONE_NARRATIVE_REASON = "milestone-narrative-artifact";

/** The id that names a milestone CONTEXT or RESEARCH document in a `--choice=<id>.use-file` option. */
export function legacyImportNarrativeFileRowId(normalized: LegacyImportValue): string {
  const row = normalized as JsonRecord;
  return `${String(row["milestone_id"])}-${String(row["artifact_type"])}`;
}

/**
 * The loss report for a milestone CONTEXT or RESEARCH file whose text differs
 * from its database artifact row. As for a KNOWLEDGE.md row, the database row
 * is kept unless the operator chose the file text explicitly.
 */
function narrativeRowConflict(
  candidate: LegacyImportInterpretationCandidate,
): { diagnosis: LegacyImportPreviewDiagnosis; resolution: LegacyImportPreviewResolution } {
  const diagnosisValue = {
    code: "artifact-row-conflict",
    severity: "warning" as const,
    source_id: candidate.raw.source_id,
    locator: candidate.raw.locator,
    raw_value: candidate.raw.value,
    message: `${legacyImportNarrativeFileRowId(candidate.normalized)} file text is not imported into the database: the database artifact row ${candidate.target.key} has different text. The database row is kept.`,
  };
  const diagnosis = { diagnosis_id: hashLegacyImportValue(diagnosisValue), ...diagnosisValue };
  return { diagnosis, resolution: { diagnosis_id: diagnosis.diagnosis_id, disposition: "preserved" } };
}

function knowledgeRowLoss(
  candidate: LegacyImportInterpretationCandidate,
  forgotten: boolean,
): { diagnosis: LegacyImportPreviewDiagnosis; resolution: LegacyImportPreviewResolution } {
  const diagnosisValue = {
    code: forgotten ? "knowledge-row-not-imported" : "knowledge-row-conflict",
    severity: "warning" as const,
    source_id: candidate.raw.source_id,
    locator: candidate.raw.locator,
    raw_value: candidate.raw.value,
    message: forgotten
      ? "A KNOWLEDGE.md table row is not imported into the database: the database row with its id was forgotten, so the next render removes the row from the file."
      : KNOWLEDGE_ROW_CONFLICT_MESSAGE,
  };
  const diagnosis = { diagnosis_id: hashLegacyImportValue(diagnosisValue), ...diagnosisValue };
  return { diagnosis, resolution: { diagnosis_id: diagnosis.diagnosis_id, disposition: "preserved" } };
}

/**
 * The diagnoses and resolutions of the interpretation, with the report for a
 * KNOWLEDGE.md memory-id row decided against the active database memory that
 * has its id. The same cells give an info report: the row is a render of the
 * memory, so nothing is lost. Other cells give the conflict report of a
 * K/P/L row. With no such memory the not-imported warning stays.
 */
function knowledgeMemoryRowReports(
  base: LegacyImportBaseSnapshot,
  interpretation: LegacyImportInterpretation,
): { diagnoses: LegacyImportPreviewDiagnosis[]; resolutions: LegacyImportPreviewResolution[] } {
  const databaseCells = new Map(base.rows
    .filter((row) => row.row_set === "knowledge_memory_rows")
    .map((row) => [String(row.value["id"]), canonicalLegacyImportJson(legacyImportKnowledgeMemoryRowCells(row.value))]));
  const memoryIds = new Map<string, string>();
  for (const resolution of interpretation.resolutions) {
    if (resolution.target?.kind === LEGACY_IMPORT_KNOWLEDGE_MEMORY_ROW_TARGET_KIND) {
      memoryIds.set(resolution.diagnosis_id, resolution.target.key);
    }
  }
  const decided = new Map<string, string>();
  const diagnoses = interpretation.diagnoses.map((diagnosis) => {
    const memoryId = memoryIds.get(diagnosis.diagnosis_id);
    const cells = memoryId === undefined ? undefined : databaseCells.get(memoryId);
    if (cells === undefined) return diagnosis;
    const fileCells = splitPipeRow(String(diagnosis.raw_value).trim()).slice(1).map(legacyImportKnowledgeCell);
    const same = canonicalLegacyImportJson(fileCells) === cells;
    const diagnosisValue = {
      code: same ? "knowledge-memory-row-not-imported" : "knowledge-row-conflict",
      severity: same ? "info" as const : "warning" as const,
      source_id: diagnosis.source_id,
      locator: diagnosis.locator,
      raw_value: diagnosis.raw_value,
      message: same
        ? "A KNOWLEDGE.md table row with a memory id is not imported into the database: an active database memory has that id and the same content, so the row is already in the database."
        : KNOWLEDGE_ROW_CONFLICT_MESSAGE,
    };
    const diagnosisId = hashLegacyImportValue(diagnosisValue);
    decided.set(diagnosis.diagnosis_id, diagnosisId);
    return { diagnosis_id: diagnosisId, ...diagnosisValue };
  });
  const resolutions = interpretation.resolutions.map((resolution) => {
    const diagnosisId = decided.get(resolution.diagnosis_id);
    return diagnosisId === undefined ? resolution : { ...resolution, diagnosis_id: diagnosisId };
  });
  return { diagnoses, resolutions };
}

function valuesMatch(rowSet: LegacyImportBaseRowSet, current: JsonRecord, patch: JsonRecord): boolean {
  return Object.entries(patch).every(([field, value]) => (
    canonicalLegacyImportJson(normalizeStoredValue(rowSet, field, current[field] ?? null))
      === canonicalLegacyImportJson(value)
  ));
}

function requireLifecycleHierarchy(
  candidate: PreparedCandidate,
  rows: ReadonlyMap<string, JsonRecord>,
): JsonRecord {
  const hierarchy = candidate.address.hierarchyAddress === undefined
    ? undefined
    : rows.get(candidate.address.hierarchyAddress);
  if (hierarchy === undefined) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_LIFECYCLE_AUTHORITY_INVALID",
      "legacy import canonical lifecycle has no hierarchy row",
      { target_key: candidate.candidate.target.key },
    );
  }
  return hierarchy;
}

function lifecycleMatches(
  candidate: PreparedCandidate,
  current: JsonRecord,
  rows: ReadonlyMap<string, JsonRecord>,
): boolean {
  const desired = candidate.patch.lifecycle_status;
  const canonical = current.lifecycle_status;
  if (typeof desired !== "string" || typeof canonical !== "string") return false;
  const normalizedCanonical = normalizeCanonicalLifecycleStatus(canonical);
  if (normalizedCanonical === null) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_LIFECYCLE_AUTHORITY_INVALID",
      "legacy import canonical lifecycle status is invalid",
      { lifecycle_status: canonical },
    );
  }
  const hierarchy = requireLifecycleHierarchy(candidate, rows);
  const legacyStatus = typeof hierarchy.status === "string" ? hierarchy.status : null;
  const shadow = compareLifecycleShadow(legacyStatus, normalizedCanonical);
  const sameStatus = desired === normalizedCanonical
    || compareLifecycleShadow(desired, normalizedCanonical).kind === "semantic_match_exact_delta";
  return sameStatus && (shadow.kind === "match" || shadow.kind === "semantic_match_exact_delta");
}

/**
 * An Import Application keeps the legacy status of an existing hierarchy row
 * aligned with its lifecycle row. This reads a row candidate that changes the
 * status of such a row. A row with no lifecycle row is adopted together with
 * the status change (`adoption`). A row whose lifecycle row disagrees with the
 * new status is not imported (`conflict`): the lifecycle row is the authority,
 * and only a workflow Domain Operation moves it. A status that the lifecycle
 * row agrees with gives neither.
 */
function existingRowStatusChange(
  base: LegacyImportBaseSnapshot,
  { candidate, address, patch }: PreparedCandidate,
  current: JsonRecord,
  rows: ReadonlyMap<string, JsonRecord>,
): {
  adoption?: Omit<LegacyImportPreviewChange, "change_id">;
  conflict?: ReturnType<typeof ambiguityFromEvidence>;
} | undefined {
  const itemKind = asHierarchyKind(candidate.target.kind);
  const status = patch.status;
  if (
    itemKind === undefined
    || typeof status !== "string"
    || valuesMatch(address.rowSet, current, { status })
    // The plan refuses an unknown status, so it gets no lifecycle claim here.
    || (normalizeCanonicalLifecycleStatus(status) ?? normalizeLegacyLifecycleStatus(status)) === null
  ) return undefined;
  const statusCandidate = {
    ...candidate,
    target: { kind: `${itemKind}-status`, key: candidate.target.key },
    normalized: status,
  };
  const lifecycleRow = rowAddress("item_lifecycles", targetAddress(base, statusCandidate).address.identity);
  const lifecycle = rows.get(lifecycleRow);
  if (lifecycle === undefined) {
    return { adoption: makeChange("create", statusCandidate, "existing-row-status-change") };
  }
  const shadow = compareLifecycleShadow(
    status,
    typeof lifecycle.lifecycle_status === "string" ? lifecycle.lifecycle_status : null,
  ).kind;
  if (shadow === "match" || shadow === "semantic_match_exact_delta") return undefined;
  return {
    conflict: statusConflict(candidate, status, lifecycle.lifecycle_status),
  };
}

function makeChange(
  action: "create" | "update" | "preserve",
  candidate: LegacyImportInterpretationCandidate,
  reasonCode: string,
): Omit<LegacyImportPreviewChange, "change_id"> {
  return {
    action,
    target: candidate.target,
    raw: candidate.raw,
    normalized: candidate.normalized,
    provenance: candidate.provenance,
    reason_code: reasonCode,
  };
}

function completeRawMembers(complete: LegacyImportCompleteRowSet): Map<string, LegacyImportValue> {
  if (!Array.isArray(complete.raw.value)) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
      "legacy import complete row set raw collection must be an array",
    );
  }
  const members = new Map<string, LegacyImportValue>();
  for (const value of complete.raw.value) {
    if (value === null || Array.isArray(value) || typeof value !== "object") {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
        "legacy import complete row set raw collection contains a non-row member",
      );
    }
    const key = completeMemberKey(complete.row_set, value as JsonRecord);
    if (members.has(key)) {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
        "legacy import complete row set raw collection contains duplicate member keys",
        { member_key: key },
      );
    }
    members.set(key, value);
  }
  return members;
}

function validateCompleteSet(
  complete: LegacyImportCompleteRowSet,
  sources: ReadonlyMap<string, LegacyImportPreviewSource>,
): LegacyImportCompleteRowSet {
  const { complete_set_id: completeSetId, ...pending } = complete;
  if (hashLegacyImportValue(pending) !== completeSetId) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
      "legacy import complete row set identity is inconsistent",
      { complete_set_id: completeSetId },
    );
  }
  if (LEGACY_IMPORT_COMPLETE_TARGET_KINDS[complete.row_set] !== complete.target_kind) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
      `legacy import row set ${complete.row_set} cannot authorize ${complete.target_kind} deletes`,
      { row_set: complete.row_set, target_kind: complete.target_kind },
    );
  }
  validateProvenance(
    complete.provenance.source_id,
    complete.provenance.parser_id,
    complete.provenance.parser_version,
    sources,
  );
  if (complete.raw.source_id !== complete.provenance.source_id) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
      "legacy import complete row set raw evidence and provenance disagree",
    );
  }
  const memberKeys = [...complete.member_keys].sort(compareText);
  if (new Set(memberKeys).size !== memberKeys.length || memberKeys.some((key) => key.length === 0)) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
      "legacy import complete row set member keys are invalid",
    );
  }
  const rawMemberKeys = [...completeRawMembers(complete).keys()].sort(compareText);
  if (canonicalLegacyImportJson(rawMemberKeys) !== canonicalLegacyImportJson(memberKeys)) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
      "legacy import complete row set member keys disagree with its raw collection",
    );
  }
  return { ...complete, member_keys: memberKeys };
}

function matchesCompleteSetSource(
  candidate: LegacyImportInterpretationCandidate,
  complete: LegacyImportCompleteRowSet,
): boolean {
  return candidate.raw.source_id === complete.raw.source_id
    && candidate.provenance.source_id === complete.provenance.source_id
    && candidate.provenance.parser_id === complete.provenance.parser_id
    && candidate.provenance.parser_version === complete.provenance.parser_version;
}

function validateCompleteMemberCandidates(
  complete: LegacyImportCompleteRowSet,
  candidates: readonly PreparedCandidate[],
): void {
  const rawMembers = completeRawMembers(complete);
  const memberKeys = new Set(complete.member_keys);
  for (const prepared of candidates) {
    const { address, candidate } = prepared;
    if (
      preparedAuthorityRow(prepared)
        === completeAuthorityRow(complete.row_set, address.memberKey)
      && matchesCompleteSetSource(candidate, complete)
      && !memberKeys.has(address.memberKey)
    ) {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
        "legacy import complete row set omits a same-source candidate",
        { row_set: complete.row_set, member_key: address.memberKey },
      );
    }
  }
  for (const key of complete.member_keys) {
    const sameSourceClaims = candidates.filter((prepared) => (
      preparedAuthorityRow(prepared) === completeAuthorityRow(complete.row_set, key)
      && prepared.address.memberKey === key
      && matchesCompleteSetSource(prepared.candidate, complete)
    ));
    const claims = sameSourceClaims.filter(({ candidate }) => (
      candidate.target.kind === complete.target_kind && candidate.target.field === undefined
    ));
    if (claims.length !== 1) {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
        "legacy import complete row set member candidate has no exactly-one same-source authoritative row candidate",
        { row_set: complete.row_set, member_key: key },
      );
    }
    validateNormalizedIdentity(
      complete.target_kind,
      asRecord(JSON.parse(claims[0].address.identity) as LegacyImportValue, "complete row identity"),
      asRecord(claims[0].candidate.normalized, "complete row candidate"),
      true,
      "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
    );
    const candidate = claims[0].candidate;
    const rawMember = rawMembers.get(key);
    if (rawMember === undefined) {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
        "legacy import complete row set member keys disagree with its raw collection",
        { member_key: key },
      );
    }
    let candidateRawValue = candidate.raw.value;
    if (candidate.raw.locator.json_pointer === undefined && typeof candidateRawValue === "string") {
      try {
        candidateRawValue = JSON.parse(candidateRawValue) as LegacyImportValue;
      } catch {
        // Non-JSON string evidence compares as retained below.
      }
    }
    if (canonicalLegacyImportJson(candidateRawValue) !== canonicalLegacyImportJson(rawMember)) {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
        "legacy import complete row set member candidate contradicts the retained raw collection",
        { member_key: key },
      );
    }
    for (const fieldClaim of sameSourceClaims) {
      if (claims.includes(fieldClaim)) continue;
      if (fieldClaim.address.rowSet !== complete.row_set) continue;
      if (!valuesMatch(complete.row_set, claims[0].patch, fieldClaim.patch)) {
        fail(
          "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
          "legacy import complete row set has contradictory same-source row and field candidates",
          { row_set: complete.row_set, member_key: key },
        );
      }
    }
  }
}

function preparedCandidatesForRow(
  candidates: readonly PreparedCandidate[],
  rowSet: LegacyImportBaseRowSet,
  key: string,
): PreparedCandidate[] {
  return candidates.filter((candidate) => (
    preparedAuthorityRow(candidate) === completeAuthorityRow(rowSet, key)
  ));
}

function completeAuthorityRow(rowSet: LegacyImportBaseRowSet, member: string): string {
  return `${rowSet}\0${member}`;
}

function preparedAuthorityRow(candidate: PreparedCandidate): string {
  const targetKind = candidate.candidate.target.kind.endsWith("-status")
    ? candidate.candidate.target.kind.slice(0, -"-status".length)
    : candidate.candidate.target.kind;
  const adapter = targetAdapter({ ...candidate.candidate.target, kind: targetKind });
  return completeAuthorityRow(adapter.rowSet, candidate.address.memberKey);
}

function targetForBaseRow(rowSet: LegacyImportBaseRowSet, value: JsonRecord): LegacyImportTarget {
  const kind = LEGACY_IMPORT_COMPLETE_TARGET_KINDS[rowSet];
  if (kind === undefined) {
    fail("LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID", `legacy import ${rowSet} cannot be deleted`);
  }
  return { kind, key: memberKey(rowSet, value) };
}

function addFinalChange(
  changes: LegacyImportPreviewChange[],
  pending: Omit<LegacyImportPreviewChange, "change_id">,
  ids: Set<string>,
): void {
  const changeId = hashLegacyImportValue(pending);
  if (ids.has(changeId)) {
    fail(
      "LEGACY_IMPORT_CLASSIFICATION_CHANGE_ID_COLLISION",
      "legacy import classified changes have a duplicate identity",
      { change_id: changeId },
    );
  }
  ids.add(changeId);
  changes.push({ change_id: changeId, ...pending });
}

function derivedCounts(
  sources: readonly LegacyImportPreviewSource[],
  changes: readonly LegacyImportPreviewChange[],
  resolutions: readonly LegacyImportPreviewResolution[],
): LegacyImportPreviewCounts {
  return {
    create: changes.filter((change) => change.action === "create").length,
    update: changes.filter((change) => change.action === "update").length,
    delete: changes.filter((change) => change.action === "delete").length,
    preserve: changes.filter((change) => change.action === "preserve").length,
    unparsed: sources.filter((source) => source.outcome === "unparsed").length,
    unresolved: resolutions.filter((resolution) => (
      resolution.disposition === "requires-user" || resolution.disposition === "unsupported"
    )).length,
  };
}

/**
 * `knowledgeFileRows` holds the ids that the operator chose explicitly: a
 * knowledge id (K/P/L###) or a milestone document id (M###-CONTEXT,
 * M###-RESEARCH). For these, the file text replaces a differing active
 * database row as an `update` change. A forgotten knowledge id stays forgotten.
 */
export function classifyLegacyImportChanges(
  baseInput: LegacyImportBaseSnapshot,
  interpretationInput: LegacyImportInterpretation,
  knowledgeFileRows: ReadonlySet<string> = new Set(),
): LegacyImportClassification {
  const base = structuredClone(baseInput);
  const interpretation = structuredClone(interpretationInput);
  validateBase(base);
  const { ordered: sources, byId: sourcesById } = validateSources(interpretation.sources);
  interpretation.candidates.forEach((candidate) => validateCandidate(candidate, sourcesById));
  validateDiagnosisResolutionBijection(interpretation.diagnoses, interpretation.resolutions);

  const completeSets = interpretation.complete_row_sets.map((complete) => (
    validateCompleteSet(complete, sourcesById)
  ));
  const completeSetsByRowSet = new Map<LegacyImportBaseRowSet, LegacyImportCompleteRowSet[]>();
  for (const complete of completeSets) {
    const rowSets = completeSetsByRowSet.get(complete.row_set) ?? [];
    if (rowSets.some((existing) => existing.provenance.source_id === complete.provenance.source_id)) {
      fail(
        "LEGACY_IMPORT_CLASSIFICATION_COMPLETE_SET_INVALID",
        "one legacy import source contributed duplicate complete row sets",
        { row_set: complete.row_set, source_id: complete.provenance.source_id },
      );
    }
    rowSets.push(complete);
    completeSetsByRowSet.set(complete.row_set, rowSets);
  }

  // A roadmap badge can be older than a slice plan. Check both the
  // database and the incoming work before comparing or writing that badge.
  const plannedSlices = new Set<string>();
  for (const { row_set, value } of base.rows) {
    if (row_set === "tasks" || (row_set === "artifacts" && String(value.artifact_type).toUpperCase() === "PLAN")) {
      plannedSlices.add(`${value.milestone_id}/${value.slice_id}`);
    }
    if (row_set === "slices" && (value.goal || value.demo || value.success_criteria || value.proof_level
      || value.integration_closure || value.observability_impact)) {
      plannedSlices.add(memberKey("slices", value));
    }
  }
  for (const { target, reason_code, classification } of interpretation.candidates) {
    if (classification !== "compare") continue;
    if (target.kind === "task") plannedSlices.add(target.key.slice(0, target.key.lastIndexOf("/")));
    if (reason_code === "slice-plan-content") plannedSlices.add(target.key);
  }

  // One document has one artifact row. /gsd migrate stored a milestone CONTEXT
  // or RESEARCH row under the '.gsd/'-prefixed path, so the file targets that
  // row when the database has no row at the gsd_summary_save path.
  const artifactPaths = new Set(base.rows
    .filter((row) => row.row_set === "artifacts")
    .map((row) => String(row.value["path"])));
  for (const candidate of interpretation.candidates) {
    if (candidate.target.kind === "slice" && candidate.target.field === undefined
      && plannedSlices.has(candidate.target.key) && candidate.classification === "compare") {
      const slice = asRecord(candidate.normalized, "slice");
      if (slice.sketch === true) {
        delete slice.sketch;
        delete slice.tasks;
      }
    }
    const stored = `.gsd/${candidate.target.key}`;
    if (
      candidate.reason_code !== MILESTONE_NARRATIVE_REASON
      || artifactPaths.has(candidate.target.key)
      || !artifactPaths.has(stored)
    ) continue;
    (candidate.target as { key: string }).key = stored;
    (candidate.normalized as JsonRecord)["path"] = stored;
  }

  const rows = buildBaseRows(base);
  const originalRows = new Map([...rows].map(([key, row]) => [key, { ...row }]));
  const forgottenKnowledge = new Set(base.rows
    .filter((row) => row.row_set === "knowledge_memories" && row.value["superseded_by"] != null)
    .map((row) => rowAddress(row.row_set, row.identity)));
  const preserves = interpretation.candidates.filter((candidate) => candidate.classification === "preserve");
  const prepared = interpretation.candidates
    .filter((candidate) => candidate.classification === "compare")
    .map((candidate) => prepareCandidate(base, candidate));
  for (const complete of completeSets) {
    validateCompleteMemberCandidates(complete, prepared);
  }

  const { diagnoses, resolutions } = knowledgeMemoryRowReports(base, interpretation);
  const excludedTargets = unresolvedTargets(resolutions);
  const excludedRows = new Set<string>();

  for (const [rowSet, rowSets] of completeSetsByRowSet) {
    const memberKeys = new Set(rowSets.flatMap((complete) => complete.member_keys));
    for (const candidate of prepared) {
      if (
        preparedAuthorityRow(candidate)
          === completeAuthorityRow(rowSet, candidate.address.memberKey)
      ) {
        memberKeys.add(candidate.address.memberKey);
      }
    }
    for (const [addressKey, row] of originalRows) {
      if (!addressKey.startsWith(`${rowSet}\0`)) continue;
      const key = memberKey(rowSet, row);
      memberKeys.add(key);
    }
    for (const key of memberKeys) {
      const rowCandidates = preparedCandidatesForRow(prepared, rowSet, key);
      const otherSourceClaims = rowCandidates.filter((candidate) => (
        !matchesCompleteSetSource(candidate.candidate, rowSets[0])
      ));
      const retainedByCompleteSet = rowSets[0].member_keys.includes(key);
      const authoritativeCandidate = rowCandidates.find((candidate) => (
        candidate.address.field === undefined
        && matchesCompleteSetSource(candidate.candidate, rowSets[0])
      ));
      const hasCompletenessConflict = rowSets.length > 1
        || (!retainedByCompleteSet && otherSourceClaims.length > 0)
        || (authoritativeCandidate !== undefined && otherSourceClaims.some((candidate) => (
          conflictingField(authoritativeCandidate, candidate) !== undefined
        )));
      if (!hasCompletenessConflict) continue;

      excludedRows.add(completeAuthorityRow(rowSet, key));
      const target = { kind: rowSets[0].target_kind, key };
      const evidence: AmbiguityEvidence[] = [
        ...rowSets.map((complete) => ({
          raw: complete.preview_raw ?? complete.raw,
          stableId: complete.complete_set_id,
        })),
        ...rowCandidates.map(({ candidate }) => ({
          raw: candidate.raw,
          stableId: candidate.candidate_id,
        })),
      ];
      if (!targetIsUnresolved(excludedTargets, target)) {
        const ambiguity = ambiguityFromEvidence(
          evidence,
          target,
          "conflicting-legacy-import-completeness",
          "Multiple retained sources claim completeness for one authoritative row; no route is selected automatically.",
        );
        diagnoses.push(ambiguity.diagnosis);
        resolutions.push(ambiguity.resolution);
      }
    }
  }

  const claims = new Map<string, PreparedCandidate[]>();
  const slices = new Set(base.rows
    .filter((row) => row.row_set === "slices")
    .map((row) => memberKey("slices", row.value)));
  for (const entry of prepared) {
    const row = preparedAuthorityRow(entry);
    const { target } = entry.candidate;
    if (target.kind === "slice" && !excludedRows.has(row) && !targetOrHierarchyIsUnresolved(excludedTargets, target)) {
      slices.add(target.key);
    }
    claims.set(row, [...(claims.get(row) ?? []), entry]);
  }
  // Decide the whole row before emitting any of its fields. A conflict
  // between files still takes precedence over two lines in one file.
  const conflicts = new Map<string, ReturnType<typeof ambiguityFromEvidence>>();
  const adoptions = new Map<string, Omit<LegacyImportPreviewChange, "change_id">>();
  for (const [row, grouped] of claims) {
    if (excludedRows.has(row)) continue;
    pairs: for (let i = 0; i < grouped.length; i++) {
      const left = grouped[i];
      for (const right of grouped.slice(i + 1)) {
        const field = conflictingField(left, right);
        if (field === undefined) continue;
        if (left.candidate.provenance.source_id !== right.candidate.provenance.source_id) {
          conflicts.set(row, ambiguityFor(grouped));
          break pairs;
        }
        if (!conflicts.has(row)) conflicts.set(row, contradictoryRow(left, right, field));
      }
    }
    if (conflicts.has(row)) continue;

    const explicit = grouped.find(({ address }) => address.rowSet === "item_lifecycles");
    for (const entry of grouped) {
      const { candidate, address, patch } = entry;
      if (targetOrHierarchyIsUnresolved(excludedTargets, candidate.target)) continue;
      const current = rows.get(rowAddress(address.rowSet, address.identity));
      if (current === undefined) continue;
      if (address.rowSet === "item_lifecycles") {
        if (patch.lifecycle_status !== current.lifecycle_status && !lifecycleMatches(entry, current, rows)) {
          conflicts.set(row, statusConflict(candidate, patch.lifecycle_status, current.lifecycle_status));
          break;
        }
      } else {
        // An exact SUMMARY claim supplies the final shadow, including when
        // it repairs stale checkbox text. An open-status no-op does not.
        if (explicit && explicit.patch.lifecycle_status === rows.get(
          rowAddress(explicit.address.rowSet, explicit.address.identity),
        )?.lifecycle_status) continue;
        const change = existingRowStatusChange(base, entry, current, rows);
        if (change?.conflict) conflicts.set(row, change.conflict);
        if (!explicit && change?.adoption) adoptions.set(row, change.adoption);
      }
    }
  }

  // A dependency may have no candidate at all (for example an unread
  // roadmap line). Conflicting candidates are handled by the walk below.
  for (const { candidate, address, patch } of prepared) {
    const { target, raw, candidate_id } = candidate;
    if (target.kind !== "slice" || !Array.isArray(patch.depends)) continue;
    const row = completeAuthorityRow("slices", target.key);
    if (conflicts.has(row) || excludedRows.has(row) || targetOrHierarchyIsUnresolved(excludedTargets, target)) continue;
    const [milestone, slice] = target.key.split("/");
    const self = patch.depends.includes(slice);
    const missing = patch.depends.map((id) => `${milestone}/${id}`).filter((key) => !slices.has(key));
    if (!self && missing.length === 0) continue;
    // An unchanged claim emits no write, even if the stored list is stale.
    const current = rows.get(rowAddress(address.rowSet, address.identity));
    if (current && valuesMatch(address.rowSet, current, patch)) continue;
    const hint = !self && sourcesById.get(raw.source_id)?.path.endsWith("-ROADMAP.md")
      ? " A missing slice may have been skipped."
      : "";
    conflicts.set(row, ambiguityFromEvidence(
      [{ raw, stableId: candidate_id }],
      { kind: "slice", key: target.key },
      self ? "self-slice-dependency" : "missing-slice-dependency",
      `Slice ${target.key} depends on ${self ? "itself" : "missing " + missing.join(", ")}.${hint} Fix the dependency or leave the slice out.`,
    ));
  }

  // Only an absent parent prevents a child from being written. Follow the
  // reverse edges once per missing row, even for cycles or out-of-order plans.
  if (conflicts.size > 0) {
    const absent = new Set<string>();
    const dependents = new Map<string, Map<string, string>>();
    for (const entry of prepared) {
      const { candidate, address, patch } = entry;
      const { key, kind } = candidate.target;
      if (asHierarchyKind(kind.replace(/-status$/u, "")) === undefined) continue;
      if (!rows.has(address.hierarchyAddress ?? rowAddress(address.rowSet, address.identity))) absent.add(key);
      const [milestone, slice, task] = key.split("/");
      const parents: string[] = [];
      if (slice !== undefined) parents.push(milestone);
      if (task !== undefined) parents.push(`${milestone}/${slice}`);
      if (kind === "slice" && Array.isArray(patch.depends)) {
        for (const id of patch.depends) parents.push(`${milestone}/${id}`);
      }
      for (const parent of parents) {
        const children = dependents.get(parent) ?? new Map<string, string>();
        children.set(key, preparedAuthorityRow(entry));
        dependents.set(parent, children);
      }
    }
    for (const [row, { diagnosis, resolution }] of conflicts) {
      excludedRows.add(row);
      const target = resolution.target!;
      if (asHierarchyKind(target.kind.replace(/-status$/u, "")) !== undefined) {
        const blocked = new Set([target.key]);
        for (const key of blocked) {
          if (!absent.has(key)) continue;
          for (const [child, childRow] of dependents.get(key) ?? []) {
            blocked.add(child);
            excludedRows.add(childRow);
          }
        }
        blocked.delete(target.key);
        if (blocked.size > 0) {
          diagnosis.message += ` Also kept out: ${[...blocked].sort(compareText).join(", ")}.`;
          const { diagnosis_id: _, ...value } = diagnosis;
          diagnosis.diagnosis_id = hashLegacyImportValue({ ...value, target });
          resolution.diagnosis_id = diagnosis.diagnosis_id;
        }
      }
      diagnoses.push(diagnosis);
      resolutions.push(resolution);
    }
  }
  const pendingChanges: Array<Omit<LegacyImportPreviewChange, "change_id">> = [];
  for (const [row, adoption] of adoptions) {
    if (!excludedRows.has(row)) pendingChanges.push(adoption);
  }
  const orderedCandidates = [...prepared].sort((left, right) => {
    const fieldOrder = Number(left.address.field !== undefined) - Number(right.address.field !== undefined);
    const patchBreadth = Object.keys(right.patch).length - Object.keys(left.patch).length;
    return fieldOrder || patchBreadth || compareText(
      canonicalLegacyImportJson([left.candidate.target, left.candidate.candidate_id]),
      canonicalLegacyImportJson([right.candidate.target, right.candidate.candidate_id]),
    );
  });
  for (const preparedCandidate of orderedCandidates) {
    const { candidate, address, patch } = preparedCandidate;
    if (
      excludedRows.has(preparedAuthorityRow(preparedCandidate))
      || targetOrHierarchyIsUnresolved(excludedTargets, candidate.target)
    ) {
      continue;
    }
    const key = rowAddress(address.rowSet, address.identity);
    const current = rows.get(key);
    if (
      address.rowSet === "knowledge_memories"
      && current !== undefined
      && (
        forgottenKnowledge.has(key)
        || (!valuesMatch(address.rowSet, current, patch) && !knowledgeFileRows.has(candidate.target.key))
      )
    ) {
      const loss = knowledgeRowLoss(candidate, forgottenKnowledge.has(key));
      diagnoses.push(loss.diagnosis);
      resolutions.push(loss.resolution);
      continue;
    }
    if (
      candidate.reason_code === MILESTONE_NARRATIVE_REASON
      && current !== undefined
      && !valuesMatch(address.rowSet, current, { full_content: patch["full_content"] })
      && !knowledgeFileRows.has(legacyImportNarrativeFileRowId(candidate.normalized))
    ) {
      const loss = narrativeRowConflict(candidate);
      diagnoses.push(loss.diagnosis);
      resolutions.push(loss.resolution);
      continue;
    }
    const complete = completeSetsByRowSet.get(address.rowSet)?.[0];
    const completeMember = complete?.member_keys.includes(address.memberKey) === true;
    if (current === undefined) {
      if (address.rowSet === "item_lifecycles") {
        requireLifecycleHierarchy(preparedCandidate, rows);
      }
      pendingChanges.push(makeChange(
        "create",
        candidate,
        completeMember ? "candidate-row-absent-from-base" : candidate.reason_code,
      ));
      rows.set(key, { ...patch });
      continue;
    }
    const equal = address.rowSet === "item_lifecycles"
      ? lifecycleMatches(preparedCandidate, current, rows)
      : valuesMatch(address.rowSet, current, patch);
    if (!equal) {
      Object.assign(current, patch);
      pendingChanges.push(makeChange(
        "update",
        candidate,
        completeMember ? "candidate-row-differs-from-base" : candidate.reason_code,
      ));
    }
  }

  for (const complete of completeSets) {
    if ((completeSetsByRowSet.get(complete.row_set)?.length ?? 0) > 1) continue;
    const members = new Set(complete.member_keys);
    for (const [addressKey, row] of originalRows) {
      if (!addressKey.startsWith(`${complete.row_set}\0`)) continue;
      const key = memberKey(complete.row_set, row);
      if (members.has(key)) continue;
      const target = targetForBaseRow(complete.row_set, row);
      if (
        excludedRows.has(completeAuthorityRow(complete.row_set, key))
        || targetIsUnresolved(excludedTargets, target)
      ) continue;
      pendingChanges.push({
        action: "delete",
        target,
        raw: complete.preview_raw ?? complete.raw,
        normalized: null,
        provenance: complete.provenance,
        reason_code: "complete-snapshot-row-absent",
      });
    }
  }
  for (const candidate of preserves) {
    pendingChanges.push(makeChange("preserve", candidate, candidate.reason_code));
  }

  const changes: LegacyImportPreviewChange[] = [];
  const changeIds = new Set<string>();
  for (const pending of pendingChanges) addFinalChange(changes, pending, changeIds);
  changes.sort((left, right) => compareText(left.change_id, right.change_id));
  diagnoses.sort((left, right) => compareText(left.diagnosis_id, right.diagnosis_id));
  resolutions.sort((left, right) => compareText(left.diagnosis_id, right.diagnosis_id));
  validateDiagnosisResolutionBijection(diagnoses, resolutions);
  const counts = derivedCounts(sources, changes, resolutions);
  return deepFreeze({
    applicable: counts.unresolved === 0,
    sources,
    changes,
    diagnoses,
    resolutions,
    counts,
    source_set_hash: hashLegacyImportValue(sources),
    change_set_hash: hashLegacyImportValue(changes),
  });
}
