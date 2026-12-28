# GSD-side Vault checkpoint branching contract

This is a local prerequisite for #3015, not a declaration of cmux Vault branch
support. The current stock cmux GSD timeline has no verified native-entry
checkpoint adapter. GSD must not masquerade as Pi or use Pi's chronological
JSONL truncation. No native round trip or checkpoint launch is implied.

## Identity and storage

A future supported host adapter needs to provide the authorized, exact native
session file, session ID, cwd and selected entry ID. The GSD-side
`identifyGsdVaultCheckpoint` operation validates these values and returns a
revision digest of the parsed session entries. It neither repairs the source
nor infers a checkpoint from text, timestamp or turn number. Current-format
(version 3) persisted sessions with complete parent ancestry are supported,
including multiple native roots created by first-message edits. Legacy,
missing and malformed inputs fail explicitly.

`createGsdVaultBranch` validates the revision immediately before branching and
uses the existing native in-memory session-tree operation. It retains native
label, summary, compaction, and accounting rules, including exclusion of
external-child usage. It creates a new native session identity and file in the
original session directory, with source-file lineage and selected-entry
provenance. Workflow state is not copied, rewound or replayed.

The caller supplies a stable request ID retained across retries. The request
is scoped to the source session directory and tied to the exact anchor,
revision and launcher configuration. Its stable destination is published
with an exclusive hard link after staging and flushing bytes on the same
filesystem; staging files are private and removed by the creator. If the
filesystem does not support this operation, creation fails rather than falling
back to replacing an existing path. This is process-retry reconciliation,
not a promise of persistence across filesystem or power failure.

A retry of a committed request validates the existing result, including the
initial-entry count and digest of the committed ancestry prefix, and returns the
same new identity, even after the source or branch has advanced. Conflicting
requests, truncated or changed initial ancestry, unreadable results and
unwritable storage fail without overwriting the source or result. A distinct request ID represents distinct
user intent. A crash before publication may leave an uncommitted private
staging directory; it is not a session or successful result.

## Launch boundary

The adapter returns the recorded cwd and literal GSD exact-resume argv using
the same construction as the existing Vault restore bridge. No process or
cmux call is performed here. The future host must confirm capability, issue
a stable request, translate its selected checkpoint to the native anchor,
and reconcile the resulting identity before opening it with that argv.
Native cmux round-trip acceptance remains separate.
