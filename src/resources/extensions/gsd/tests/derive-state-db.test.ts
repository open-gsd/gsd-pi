import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { claimTestDispatch } from './helpers/unit-dispatch.ts';
import { releaseUnitRetry, storeUnitRetry } from '../db/unit-dispatch-retries.ts';
import { deriveState, invalidateStateCache, deriveStateFromDb, isGhostMilestone } from '../state.ts';
import { readCachedDeriveState, writeCachedDeriveState } from '../state/derive/cache.ts';
import type { GSDState } from '../types.ts';
import {
  openDatabase,
  closeDatabase,
  insertArtifact,
  isDbAvailable,
  insertMilestone,
  insertRequirement,
  insertAssessment,
  getAllMilestones,
  insertSlice,
  insertTask,
  getSliceTasks,
  _getAdapter,
  adoptOrTransitionLifecycle,
  executeDomainOperation,
  readDomainOperationFence,
} from '../gsd-db.ts';
// ─── Fixture Helpers ───────────────────────────────────────────────────────

function createFixtureBase(): string {
  const base = mkdtempSync(join(tmpdir(), 'gsd-derive-db-'));
  mkdirSync(join(base, '.gsd', 'milestones'), { recursive: true });
  return base;
}

function writeFile(base: string, relativePath: string, content: string): void {
  const full = join(base, '.gsd', relativePath);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
}

function insertArtifactRow(relativePath: string, content: string, opts?: {
  artifact_type?: string;
  milestone_id?: string | null;
  slice_id?: string | null;
  task_id?: string | null;
}): void {
  insertArtifact({
    path: relativePath,
    artifact_type: opts?.artifact_type ?? 'planning',
    milestone_id: opts?.milestone_id ?? null,
    slice_id: opts?.slice_id ?? null,
    task_id: opts?.task_id ?? null,
    full_content: content,
  });
}

function insertRequirementRow(id: string, status: string): void {
  insertRequirement({
    id,
    class: 'functional',
    status,
    description: `${id} ${status}`,
    why: 'test',
    source: 'test',
    primary_owner: '',
    supporting_slices: '',
    validation: '',
    notes: '',
    full_content: '',
    superseded_by: null,
  });
}

function cleanup(base: string): void {
  rmSync(base, { recursive: true, force: true });
}

// ═══════════════════════════════════════════════════════════════════════════
// Test Groups
// ═══════════════════════════════════════════════════════════════════════════

const ROADMAP_CONTENT = `# M001: Test Milestone

**Vision:** Test DB-backed derive state.

## Slices

- [ ] **S01: First Slice** \`risk:low\` \`depends:[]\`
  > After this: Slice done.

- [ ] **S02: Second Slice** \`risk:low\` \`depends:[S01]\`
  > After this: All done.
`;

const PLAN_CONTENT = `# S01: First Slice

**Goal:** Test executing.
**Demo:** Tests pass.

## Tasks

- [ ] **T01: First Task** \`est:10m\`
  First task description.

- [x] **T02: Done Task** \`est:10m\`
  Already done.
`;

const REQUIREMENTS_CONTENT = `# Requirements

## Active

### R001 — First Requirement
- Status: active
- Description: Something active.

### R002 — Second Requirement
- Status: active
- Description: Another active.

## Validated

### R003 — Validated
- Status: validated
- Description: Already validated.
`;

describe('derive-state-db', async () => {

  // ─── Test 1: DB-backed deriveState produces identical GSDState ─────────
  test('derive-state-db: DB path matches file path', async () => {
    const base = createFixtureBase();
    try {
      // Write files to disk (for file-only path)
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/tasks/.gitkeep', '');
      writeFile(base, 'milestones/M001/slices/S01/tasks/T01-PLAN.md', '# T01 Plan');
      writeFile(base, 'REQUIREMENTS.md', REQUIREMENTS_CONTENT);


      // Now open DB, insert matching artifacts + milestone hierarchy
      openDatabase(':memory:');
      assert.ok(isDbAvailable(), 'db-match: DB is available after open');

      // Insert milestone hierarchy so deriveState takes the DB path (#2631 fix)
      insertMilestone({ id: 'M001', title: 'Test Milestone', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'First Slice', status: 'active', risk: 'low', depends: [] });
      insertSlice({ id: 'S02', milestoneId: 'M001', title: 'Second Slice', status: 'pending', risk: 'low', depends: ['S01'] });
      insertTask({ id: 'T01', sliceId: 'S01', milestoneId: 'M001', title: 'First Task', status: 'pending' });
      insertTask({ id: 'T02', sliceId: 'S01', milestoneId: 'M001', title: 'Done Task', status: 'complete' });
      insertRequirementRow('R001', 'active');
      insertRequirementRow('R002', 'active');
      insertRequirementRow('R003', 'validated');

      insertArtifactRow('milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT, {
        artifact_type: 'roadmap',
        milestone_id: 'M001',
      });
      insertArtifactRow('milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT, {
        artifact_type: 'plan',
        milestone_id: 'M001',
        slice_id: 'S01',
      });
      insertArtifactRow('REQUIREMENTS.md', REQUIREMENTS_CONTENT, {
        artifact_type: 'requirements',
      });

      // Derive state from DB
      invalidateStateCache();
      const dbState = await deriveState(base);

      assert.equal(dbState.phase, 'executing');
      assert.equal(dbState.activeMilestone?.id, 'M001');
      assert.equal(dbState.activeSlice?.id, 'S01');
      assert.equal(dbState.activeTask?.id, 'T01');
      assert.equal(dbState.progress?.tasks?.done, 1);
      assert.equal(dbState.progress?.tasks?.total, 2);

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 2: DB-unavailable runtime does not derive from markdown ──────
  test('derive-state-db: DB-unavailable runtime does not derive from markdown by default', async () => {
    const base = createFixtureBase();
    try {
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/tasks/.gitkeep', '');
      writeFile(base, 'milestones/M001/slices/S01/tasks/T01-PLAN.md', '# T01 Plan');

      // No DB open — isDbAvailable() is false
      assert.ok(!isDbAvailable(), 'fallback: DB is not available');
      invalidateStateCache();
      const state = await deriveState(base);

      assert.deepStrictEqual(state.phase, 'pre-planning', 'runtime degrade: phase is pre-planning');
      assert.deepStrictEqual(state.activeMilestone, null, 'runtime degrade: markdown milestone is not imported');
      assert.deepStrictEqual(state.activeSlice, null, 'runtime degrade: markdown slice is not imported');
      assert.deepStrictEqual(state.activeTask, null, 'runtime degrade: markdown task is not imported');
      assert.ok(
        state.blockers.some(b => b.includes('DB unavailable')),
        'runtime degrade: blocker explains unavailable DB',
      );
      assert.ok(
        state.nextAction.includes('/gsd migrate'),
        'runtime degrade: next action points to explicit migration',
      );
    } finally {
      cleanup(base);
    }
  });

  // ─── Test 3: Empty DB remains authoritative ───────────────────────────
  test('derive-state-db: empty DB does not import markdown milestones', async () => {
    const base = createFixtureBase();
    try {
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/tasks/.gitkeep', '');
      writeFile(base, 'milestones/M001/slices/S01/tasks/T01-PLAN.md', '# T01 Plan');

      // Open DB but insert nothing — empty DB is authoritative at runtime.
      openDatabase(':memory:');
      assert.ok(isDbAvailable(), 'empty-db: DB is available');

      invalidateStateCache();
      const state = await deriveState(base);

      assert.deepStrictEqual(getAllMilestones().length, 0, 'empty-db: markdown milestones are not imported');
      assert.deepStrictEqual(state.activeMilestone, null, 'empty-db: no active milestone from disk');
      assert.deepStrictEqual(state.registry, [], 'empty-db: registry remains empty');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  test('derive-state-db: opens existing project DB before querying milestones', async (t) => {
    const base = createFixtureBase();
    t.after(() => {
      closeDatabase();
      cleanup(base);
    });

    const dbPath = join(base, '.gsd', 'gsd.db');
    assert.equal(openDatabase(dbPath), true);
    insertMilestone({ id: 'M001', title: 'Cold DB Milestone', status: 'active' });
    insertSlice({ id: 'S01', milestoneId: 'M001', title: 'Ready Slice', status: 'active', risk: 'low', depends: [] });
    insertTask({ id: 'T01', sliceId: 'S01', milestoneId: 'M001', title: 'Ready Task', status: 'pending' });
    closeDatabase();
    assert.equal(isDbAvailable(), false);

    const state = await deriveStateFromDb(base);

    assert.equal(state.activeMilestone?.id, 'M001');
    assert.equal(state.activeSlice?.id, 'S01');
    assert.equal(state.activeTask?.id, 'T01');
    assert.notEqual(state.nextAction, 'No milestones found. Run /gsd to create one.');
  });

  // ─── Test 4: Partial DB content does not fill gaps from disk ──────────
  test('derive-state-db: partial DB does not fill requirements from disk', async () => {
    const base = createFixtureBase();
    try {
      // Write all files to disk
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/tasks/.gitkeep', '');
      writeFile(base, 'milestones/M001/slices/S01/tasks/T01-PLAN.md', '# T01 Plan');
      writeFile(base, 'REQUIREMENTS.md', REQUIREMENTS_CONTENT);

      // Open DB — insert milestone hierarchy + partial artifacts (#2631 fix)
      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Test Milestone', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'First Slice', status: 'active', risk: 'low', depends: [] });
      insertTask({ id: 'T01', sliceId: 'S01', milestoneId: 'M001', title: 'First Task', status: 'pending' });
      // Only insert the roadmap artifact — plan and requirements missing from DB
      insertArtifactRow('milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT, {
        artifact_type: 'roadmap',
        milestone_id: 'M001',
      });

      invalidateStateCache();
      const state = await deriveState(base);

      // Should work from DB hierarchy, but requirements are DB-authoritative.
      assert.deepStrictEqual(state.phase, 'executing', 'partial-db: phase is executing');
      assert.deepStrictEqual(state.activeMilestone?.id, 'M001', 'partial-db: activeMilestone is M001');
      assert.deepStrictEqual(state.activeSlice?.id, 'S01', 'partial-db: activeSlice is S01');
      assert.deepStrictEqual(state.activeTask?.id, 'T01', 'partial-db: activeTask is T01');
      assert.deepStrictEqual(state.requirements?.active, 0, 'partial-db: requirements.active not imported from disk');
      assert.deepStrictEqual(state.requirements?.validated, 0, 'partial-db: requirements.validated not imported from disk');
      assert.deepStrictEqual(state.requirements?.total, 0, 'partial-db: requirements.total not imported from disk');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  test('derive-state-db: partial task rows do not import missing plan tasks', async (t) => {
    const base = createFixtureBase();
    t.after(() => {
      closeDatabase();
      cleanup(base);
    });

    const partialTaskPlan = `# S01: First Slice

**Goal:** Test partial task DB reconciliation.
**Demo:** Tests pass.

## Tasks

- [x] **T01: Existing Complete** \`est:10m\`
  Already complete in DB.

- [ ] **T02: Missing Pending** \`est:10m\`
  Missing from DB but present in the plan.
`;
    writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
    writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', partialTaskPlan);
    writeFile(base, 'milestones/M001/slices/S01/tasks/.gitkeep', '');
    writeFile(base, 'milestones/M001/slices/S01/tasks/T01-PLAN.md', '# T01 Plan');
    writeFile(base, 'milestones/M001/slices/S01/tasks/T02-PLAN.md', '# T02 Plan');

    openDatabase(':memory:');
    insertMilestone({ id: 'M001', title: 'Test Milestone', status: 'active' });
    insertSlice({ id: 'S01', milestoneId: 'M001', title: 'First Slice', status: 'active', risk: 'low', depends: [] });
    insertTask({ id: 'T01', sliceId: 'S01', milestoneId: 'M001', title: 'Existing Complete', status: 'complete' });

    invalidateStateCache();
    const state = await deriveState(base);

    const dbTasks = getSliceTasks('M001', 'S01');
    assert.deepStrictEqual(dbTasks.length, 1, 'partial-task-db: missing T02 is not imported from plan');
    assert.deepStrictEqual(dbTasks.find(t => t.id === 'T01')?.status, 'complete', 'partial-task-db: existing complete T01 preserved');
    assert.deepStrictEqual(dbTasks.find(t => t.id === 'T02'), undefined, 'partial-task-db: missing T02 absent from DB');
    assert.deepStrictEqual(state.phase, 'summarizing', 'partial-task-db: phase follows DB tasks only');
    assert.deepStrictEqual(state.activeTask, null, 'partial-task-db: no active task from disk-only plan row');
    assert.deepStrictEqual(state.progress?.tasks, { done: 1, total: 1 }, 'partial-task-db: task progress is DB-only');
  });

  test('derive-state-db: disk SUMMARY does not complete a pending DB task', async (t) => {
    const base = createFixtureBase();
    t.after(() => {
      closeDatabase();
      cleanup(base);
    });

    writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
    writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT);
    writeFile(base, 'milestones/M001/slices/S01/tasks/T01-SUMMARY.md', '# T01 Summary\n\nManual disk edit.');

    openDatabase(':memory:');
    insertMilestone({ id: 'M001', title: 'Test Milestone', status: 'active' });
    insertSlice({ id: 'S01', milestoneId: 'M001', title: 'First Slice', status: 'active', risk: 'low', depends: [] });
    insertTask({ id: 'T01', sliceId: 'S01', milestoneId: 'M001', title: 'First Task', status: 'pending' });

    invalidateStateCache();
    const state = await deriveStateFromDb(base);

    assert.deepStrictEqual(getSliceTasks('M001', 'S01').find(t => t.id === 'T01')?.status, 'pending');
    assert.deepStrictEqual(state.phase, 'executing');
    assert.deepStrictEqual(state.activeTask?.id, 'T01');
  });

  test('derive-state-db: empty DB does not import milestone completion and dependencies', async (t) => {
    const base = createFixtureBase();
    t.after(() => {
      closeDatabase();
      cleanup(base);
    });

    writeFile(base, 'milestones/M001/M001-ROADMAP.md', `# M001: Foundation

**Vision:** Foundation.

## Slices

- [x] **S01: Done** \`risk:low\` \`depends:[]\`
  > After this: Done.
`);
    writeFile(base, 'milestones/M001/M001-VALIDATION.md', '---\nverdict: pass\nremediation_round: 0\n---\n\nPassed.');
    writeFile(base, 'milestones/M001/M001-SUMMARY.md', '# M001 Summary\n\nDone.');
    writeFile(base, 'milestones/M002/M002-CONTEXT.md', '---\ndepends_on:\n  - M001\n---\n\n# M002: Dependent\n');
    writeFile(base, 'milestones/M002/M002-ROADMAP.md', `# M002: Dependent

**Vision:** Active work.

## Slices

- [ ] **S01: Work** \`risk:low\` \`depends:[]\`
  > After this: Done.
`);
    writeFile(base, 'milestones/M003/M003-CONTEXT.md', '---\ndepends_on:\n  - M002\n---\n\n# M003: Blocked\n');

    openDatabase(':memory:');

    invalidateStateCache();
    const state = await deriveState(base);

    const milestones = getAllMilestones();
    assert.deepStrictEqual(milestones.length, 0, 'disk-import: markdown milestones are not imported');
    assert.deepStrictEqual(state.activeMilestone, null, 'disk-import: no active milestone from markdown');
    assert.deepStrictEqual(state.registry, [], 'disk-import: registry remains DB-only');
  });


  // ─── Test 6: DB content with multi-milestone registry ─────────────────
  test('derive-state-db: multi-milestone from DB', async () => {
    const base = createFixtureBase();

    const completedRoadmap = `# M001: First Milestone

**Vision:** Already done.

## Slices

- [x] **S01: Done** \`risk:low\` \`depends:[]\`
  > After this: Done.
`;
    const summaryContent = `# M001 Summary\n\nFirst milestone complete.`;

    const activeRoadmap = `# M002: Second Milestone

**Vision:** Currently active.

## Slices

- [ ] **S01: In Progress** \`risk:low\` \`depends:[]\`
  > After this: Done.
`;

    try {
      // Create milestone dirs on disk (needed for directory scanning)
      // Also write roadmap files to disk — resolveMilestoneFile checks file existence
      // The DB only provides content, not file discovery
      mkdirSync(join(base, '.gsd', 'milestones', 'M001'), { recursive: true });
      mkdirSync(join(base, '.gsd', 'milestones', 'M002'), { recursive: true });
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', completedRoadmap);
      writeFile(base, 'milestones/M001/M001-VALIDATION.md', `---\nverdict: pass\nremediation_round: 0\n---\n\n# Validation\nPassed.`);
      writeFile(base, 'milestones/M001/M001-SUMMARY.md', summaryContent);
      writeFile(base, 'milestones/M002/M002-ROADMAP.md', activeRoadmap);

      // Put roadmap content in DB only
      openDatabase(':memory:');
      // Insert milestone rows so deriveState takes the DB path (#2631 fix:
      // empty milestones table now triggers disk→DB sync, which would create
      // rows without slices — insert explicitly to get the full DB path).
      insertMilestone({ id: 'M001', title: 'First Milestone', status: 'complete' });
      insertMilestone({ id: 'M002', title: 'Second Milestone', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'Done', status: 'complete', risk: 'low', depends: [] });
      insertSlice({ id: 'S01', milestoneId: 'M002', title: 'In Progress', status: 'active', risk: 'low', depends: [] });
      insertArtifactRow('milestones/M001/M001-ROADMAP.md', completedRoadmap, {
        artifact_type: 'roadmap',
        milestone_id: 'M001',
      });
      insertArtifactRow('milestones/M001/M001-SUMMARY.md', summaryContent, {
        artifact_type: 'summary',
        milestone_id: 'M001',
      });
      insertArtifactRow('milestones/M002/M002-ROADMAP.md', activeRoadmap, {
        artifact_type: 'roadmap',
        milestone_id: 'M002',
      });

      invalidateStateCache();
      const state = await deriveState(base);

      assert.deepStrictEqual(state.registry.length, 2, 'multi-ms-db: registry has 2 entries');
      assert.deepStrictEqual(state.registry[0]?.id, 'M001', 'multi-ms-db: registry[0] is M001');
      assert.deepStrictEqual(state.registry[0]?.status, 'complete', 'multi-ms-db: M001 is complete');
      assert.deepStrictEqual(state.registry[1]?.id, 'M002', 'multi-ms-db: registry[1] is M002');
      assert.deepStrictEqual(state.registry[1]?.status, 'active', 'multi-ms-db: M002 is active');
      assert.deepStrictEqual(state.activeMilestone?.id, 'M002', 'multi-ms-db: activeMilestone is M002');
      assert.deepStrictEqual(state.phase, 'planning', 'multi-ms-db: phase is planning (no plan for S01)');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 7: Cache invalidation works for DB path ─────────────────────
  test('derive-state-db: cache invalidation', async () => {
    const base = createFixtureBase();
    try {
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/tasks/.gitkeep', '');
      writeFile(base, 'milestones/M001/slices/S01/tasks/T01-PLAN.md', '# T01 Plan');

      openDatabase(':memory:');
      // Insert milestone/slice/task rows so deriveState takes the DB path (#2631 fix)
      insertMilestone({ id: 'M001', title: 'Test Milestone', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'First Slice', status: 'active', risk: 'low', depends: [] });
      insertTask({ id: 'T01', sliceId: 'S01', milestoneId: 'M001', title: 'First Task', status: 'pending' });
      insertArtifactRow('milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT, {
        artifact_type: 'roadmap',
        milestone_id: 'M001',
      });
      insertArtifactRow('milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT, {
        artifact_type: 'plan',
        milestone_id: 'M001',
        slice_id: 'S01',
      });

      invalidateStateCache();
      const state1 = await deriveState(base);
      assert.deepStrictEqual(state1.activeTask?.id, 'T01', 'cache-inv: first call gets T01');

      // Simulate task completion by updating the plan in DB
      const updatedPlan = PLAN_CONTENT.replace('- [ ] **T01:', '- [x] **T01:');
      insertArtifactRow('milestones/M001/slices/S01/S01-PLAN.md', updatedPlan, {
        artifact_type: 'plan',
        milestone_id: 'M001',
        slice_id: 'S01',
      });
      // Also update file on disk (cachedLoadFile may read from disk for some paths)
      writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', updatedPlan);
      // Update task status in DB so DB-path also sees completion (#2631 fix).
      // Raw SQL: the fixture is unadopted, so the generic status writer refuses it.
      _getAdapter()!.prepare("UPDATE tasks SET status = 'complete' WHERE milestone_id = 'M001' AND id = 'T01'").run();

      // Without invalidation, should return cached result (T01 still active)
      const state2 = await deriveState(base);
      assert.deepStrictEqual(state2.activeTask?.id, 'T01', 'cache-inv: cached result still has T01');

      // After invalidation, should pick up updated content
      invalidateStateCache();
      const state3 = await deriveState(base);
      assert.deepStrictEqual(state3.phase, 'summarizing', 'cache-inv: after invalidation, phase is summarizing (all tasks done)');
      assert.deepStrictEqual(state3.activeTask, null, 'cache-inv: activeTask is null after all done');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 7b: lock flip must not serve a basePath-keyed cache hit ─────
  // The derive cache is keyed on basePath only, but deriveStateFromDb filters
  // by GSD_MILESTONE_LOCK. auto.ts's capture/restoreMilestoneLockEnv call
  // invalidateStateCache() on every flip; this guards that the cache is
  // genuinely lock-blind (so that invalidate call is load-bearing, not
  // redundant) and that invalidation defeats the stale read.
  test('derive-state-db: a milestone-lock flip needs explicit cache invalidation', () => {
    const prevLock = process.env.GSD_MILESTONE_LOCK;
    try {
      const base = '/tmp/gsd-lock-flip-fixture';
      const stateA = { phase: 'planning' } as unknown as GSDState;
      process.env.GSD_MILESTONE_LOCK = 'M001';
      writeCachedDeriveState(base, stateA);

      // Lock flips but basePath is unchanged → the cache still hits.
      process.env.GSD_MILESTONE_LOCK = 'M002';
      assert.strictEqual(readCachedDeriveState(base), stateA, 'basePath-only cache ignores the lock flip');

      // What the lock-env functions do on flip:
      invalidateStateCache();
      assert.strictEqual(readCachedDeriveState(base), null, 'invalidation defeats the stale-lock read');
    } finally {
      if (prevLock === undefined) delete process.env.GSD_MILESTONE_LOCK;
      else process.env.GSD_MILESTONE_LOCK = prevLock;
    }
  });

  // ═════════════════════════════════════════════════════════════════════════
  // New: deriveStateFromDb() cross-validation tests
  // ═════════════════════════════════════════════════════════════════════════

  // ─── Test 8: Pre-planning — milestone exists, no roadmap, no slices ───
  test('derive-state-db: pre-planning via DB', async () => {
    const base = createFixtureBase();
    try {
      // Create milestone dir on disk with a CONTEXT file (not a ghost)
      writeFile(base, 'milestones/M001/M001-CONTEXT.md', '# M001: First\n\nSome context.');


      // Now open DB, populate hierarchy
      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'First', status: 'active' });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);


      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 9: Executing — active task with partial completion ──────────
  test('derive-state-db: executing via DB', async () => {
    const base = createFixtureBase();
    try {
      // Build filesystem fixture
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/tasks/.gitkeep', '');
      writeFile(base, 'milestones/M001/slices/S01/tasks/T01-PLAN.md', '# T01 Plan');


      // Build matching DB state
      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Test Milestone', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'First Slice', status: 'active', risk: 'low', depends: [] });
      insertSlice({ id: 'S02', milestoneId: 'M001', title: 'Second Slice', status: 'pending', risk: 'low', depends: ['S01'] });
      insertTask({ id: 'T01', sliceId: 'S01', milestoneId: 'M001', title: 'First Task', status: 'pending' });
      insertTask({ id: 'T02', sliceId: 'S01', milestoneId: 'M001', title: 'Done Task', status: 'complete' });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.phase, 'executing', 'exec-db: phase is executing');
      assert.deepStrictEqual(dbState.activeMilestone?.id, 'M001', 'exec-db: activeMilestone is M001');
      assert.deepStrictEqual(dbState.activeSlice?.id, 'S01', 'exec-db: activeSlice is S01');
      assert.deepStrictEqual(dbState.activeTask?.id, 'T01', 'exec-db: activeTask is T01');
      assert.deepStrictEqual(dbState.progress?.tasks?.done, 1, 'exec-db: tasks.done = 1');
      assert.deepStrictEqual(dbState.progress?.tasks?.total, 2, 'exec-db: tasks.total = 2');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 10: Summarizing — all tasks complete, no slice summary ──────
  test('derive-state-db: summarizing via DB', async () => {
    const base = createFixtureBase();
    try {
      const allDonePlan = `# S01: First Slice

**Goal:** Test summarizing.
**Demo:** Tests pass.

## Tasks

- [x] **T01: First Task** \`est:10m\`
  First task description.

- [x] **T02: Done Task** \`est:10m\`
  Already done.
`;
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', allDonePlan);
      writeFile(base, 'milestones/M001/slices/S01/tasks/.gitkeep', '');
      writeFile(base, 'milestones/M001/slices/S01/tasks/T01-PLAN.md', '# T01 Plan');


      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Test Milestone', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'First Slice', status: 'active', risk: 'low', depends: [] });
      insertSlice({ id: 'S02', milestoneId: 'M001', title: 'Second Slice', status: 'pending', risk: 'low', depends: ['S01'] });
      insertTask({ id: 'T01', sliceId: 'S01', milestoneId: 'M001', title: 'First Task', status: 'complete' });
      insertTask({ id: 'T02', sliceId: 'S01', milestoneId: 'M001', title: 'Done Task', status: 'complete' });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.phase, 'summarizing', 'summarize-db: phase is summarizing');
      assert.deepStrictEqual(dbState.activeSlice?.id, 'S01', 'summarize-db: activeSlice is S01');
      assert.deepStrictEqual(dbState.activeTask, null, 'summarize-db: activeTask is null');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 11: Complete — all milestones complete ──────────────────────
  test('derive-state-db: all complete via DB', async () => {
    const base = createFixtureBase();
    try {
      const completedRoadmap = `# M001: Done Milestone

**Vision:** Already done.

## Slices

- [x] **S01: Done** \`risk:low\` \`depends:[]\`
  > After this: Done.
`;
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', completedRoadmap);
      writeFile(base, 'milestones/M001/M001-VALIDATION.md', '---\nverdict: pass\nremediation_round: 0\n---\n\n# Validation\nPassed.');
      writeFile(base, 'milestones/M001/M001-SUMMARY.md', '# M001 Summary\n\nDone.');


      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Done Milestone', status: 'complete' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'Done', status: 'complete', risk: 'low', depends: [] });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.phase, 'complete', 'complete-db: phase is complete');
      assert.deepStrictEqual(dbState.registry.length, 1, 'complete-db: registry has 1 entry');
      assert.deepStrictEqual(dbState.registry[0]?.status, 'complete', 'complete-db: M001 is complete');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 12: Blocked — slice deps unmet ──────────────────────────────
  test('derive-state-db: blocked slice via DB', async () => {
    const base = createFixtureBase();
    try {
      // Roadmap with S02 depending on S01, but S01 not done
      const blockedRoadmap = `# M001: Blocked Test

**Vision:** Test blocked state.

## Slices

- [ ] **S01: First** \`risk:low\` \`depends:[S02]\`
  > After this: First done.

- [ ] **S02: Second** \`risk:low\` \`depends:[S01]\`
  > After this: Second done.
`;
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', blockedRoadmap);


      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Blocked Test', status: 'active' });
      // Circular deps — both depend on each other, neither done
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'First', status: 'pending', risk: 'low', depends: ['S02'] });
      insertSlice({ id: 'S02', milestoneId: 'M001', title: 'Second', status: 'pending', risk: 'low', depends: ['S01'] });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.phase, 'blocked', 'blocked-db: phase is blocked when no slice deps are satisfied');
      assert.deepStrictEqual(dbState.activeSlice, null, 'blocked-db: no activeSlice is selected through unmet deps');
      assert.ok(dbState.blockers.some(b => b.includes('No slice eligible')), 'blocked-db: blocker explains no eligible slice');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 13: Parked milestone ────────────────────────────────────────
  test('derive-state-db: parked milestone via DB', async () => {
    const base = createFixtureBase();
    try {
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
      writeFile(base, 'milestones/M001/M001-PARKED.md', 'Parked for now.');
      writeFile(base, 'milestones/M002/M002-CONTEXT.md', '# M002: Active After Park\n\nReady.');


      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Test Milestone', status: 'parked' });
      insertMilestone({ id: 'M002', title: 'Active After Park', status: 'active' });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.activeMilestone?.id, 'M002', 'parked-db: activeMilestone is M002');
      assert.ok(dbState.registry.some(e => e.id === 'M001' && e.status === 'parked'), 'parked-db: M001 is parked in registry');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 14: Validating-milestone — all slices done, no terminal validation ─
  test('derive-state-db: validating-milestone via DB', async () => {
    const base = createFixtureBase();
    try {
      const doneRoadmap = `# M001: Validate Test

**Vision:** Test validation.

## Slices

- [x] **S01: Done Slice** \`risk:low\` \`depends:[]\`
  > After this: Done.
`;
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', doneRoadmap);
      // No VALIDATION file → validating-milestone phase


      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Validate Test', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'Done Slice', status: 'complete', risk: 'low', depends: [] });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.phase, 'validating-milestone', 'validate-db: phase is validating-milestone');
      assert.deepStrictEqual(dbState.activeMilestone?.id, 'M001', 'validate-db: activeMilestone is M001');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  test('derive-state-db: adopted milestone still follows a legacy passing assessment', async (t) => {
    const base = createFixtureBase();
    t.after(() => {
      closeDatabase();
      cleanup(base);
    });

    openDatabase(':memory:');
    insertMilestone({ id: 'M001', title: 'Canonical Validation', status: 'active' });
    insertSlice({ id: 'S01', milestoneId: 'M001', title: 'Done Slice', status: 'complete', risk: 'low', depends: [] });
    insertAssessment({
      path: 'milestones/M001/M001-VALIDATION.md',
      milestoneId: 'M001',
      status: 'pass',
      scope: 'milestone-validation',
      fullContent: 'verdict: pass',
    });
    const fence = readDomainOperationFence();
    executeDomainOperation({
      operationType: 'test.milestone.adopt',
      idempotencyKey: 'test/derive-state/adopt-milestone',
      expectedRevision: fence.revision,
      expectedAuthorityEpoch: fence.authorityEpoch,
      actorType: 'test',
      sourceTransport: 'test',
      payload: { milestoneId: 'M001' },
    }, (context) => {
      adoptOrTransitionLifecycle(context, {
        itemKind: 'milestone',
        milestoneId: 'M001',
        lifecycleStatus: 'ready',
      });
      return {
        events: [{
          eventType: 'test.milestone.adopted',
          entityType: 'milestone',
          entityId: 'M001',
          payload: { milestoneId: 'M001' },
          destinations: ['test'],
        }],
        projections: [{
          projectionKey: 'test/milestone/m001/adopted',
          projectionKind: 'test',
          rendererVersion: '1',
        }],
      };
    });

    invalidateStateCache();
    const dbState = await deriveStateFromDb(base);

    assert.deepStrictEqual(dbState.phase, 'completing-milestone');
  });

  for (const verdict of ['needs-attention', 'needs-remediation']) {
    test(`#3250: only a stored validation retry unblocks ${verdict}`, async (t) => {
      const base = createFixtureBase();
      t.after(() => { closeDatabase(); cleanup(base); });
      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Validate', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'Done', status: 'complete' });
      insertAssessment({
        path: 'milestones/M001/M001-VALIDATION.md', milestoneId: 'M001',
        status: verdict, scope: 'milestone-validation', fullContent: `verdict: ${verdict}`,
      });
      const unitType = 'validate-milestone';
      const unitId = 'M001';
      claimTestDispatch(base, { milestoneId: unitId, unitType, unitId });
      storeUnitRetry(unitType, { unitId, failureContext: verdict, attempt: 1 });
      const pending = await deriveStateFromDb(base);
      assert.equal(pending.phase, 'validating-milestone');
      assert.deepEqual(pending.blockers, []);
      releaseUnitRetry(unitType, unitId);
      const released = await deriveStateFromDb(base);
      assert.equal(released.phase, 'blocked');
      assert.ok(released.blockers.some(message => message.includes(verdict)));
    });
  }

  // ─── Test 14b: needs-remediation + all slices done → blocked (#4506) ──
  test('derive-state-db: needs-remediation with all slices done returns blocked (#4506)', async () => {
    const base = createFixtureBase();
    try {
      const doneRoadmap = `# M001: Stuck Remediation

**Vision:** Test needs-remediation loop guard.

## Slices

- [x] **S01: Done Slice** \`risk:low\` \`depends:[]\`
  > After this: Done.
`;
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', doneRoadmap);
      writeFile(base, 'milestones/M001/M001-VALIDATION.md',
        '---\nverdict: needs-remediation\nremediation_round: 1\n---\n\n# Validation\nNeeds fixes.');


      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Stuck Remediation', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'Done Slice', status: 'complete', risk: 'low', depends: [] });
      insertAssessment({
        path: 'milestones/M001/M001-VALIDATION.md',
        milestoneId: 'M001',
        status: 'needs-remediation',
        scope: 'milestone-validation',
        fullContent: 'verdict: needs-remediation',
      });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.phase, 'blocked', 'remediation-stuck-db: phase is blocked');
      assert.deepStrictEqual(dbState.activeMilestone?.id, 'M001', 'remediation-stuck-db: activeMilestone is M001');
      assert.ok(
        dbState.blockers.some(b => b.includes('needs-remediation') && b.includes('M001')),
        'remediation-stuck-db: blocker message mentions milestone and verdict',
      );
      assert.ok(
        dbState.blockers.some(b => b.includes('/gsd dispatch reassess')),
        'remediation-stuck-db: blocker message points users to the reassess command',
      );
      assert.ok(
        dbState.blockers.every(b => !b.includes('gsd_reassess_roadmap')),
        'remediation-stuck-db: blocker message does not expose the internal tool name',
      );

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  test('derive-state-db: needs-attention with all slices done returns blocked', async () => {
    const base = createFixtureBase();
    try {
      const doneRoadmap = `# M001: Needs Attention

**Vision:** Test needs-attention loop guard.

## Slices

- [x] **S01: Done Slice** \`risk:low\` \`depends:[]\`
  > After this: Done.
`;
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', doneRoadmap);
      writeFile(base, 'milestones/M001/M001-VALIDATION.md',
        '---\nverdict: needs-attention\nremediation_round: 0\n---\n\n# Validation\nNeeds attention.');


      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Needs Attention', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'Done Slice', status: 'complete', risk: 'low', depends: [] });
      insertAssessment({
        path: 'milestones/M001/M001-VALIDATION.md',
        milestoneId: 'M001',
        status: 'needs-attention',
        scope: 'milestone-validation',
        fullContent: 'verdict: needs-attention',
      });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.phase, 'blocked', 'needs-attention-db: phase is blocked');
      assert.deepStrictEqual(dbState.activeMilestone?.id, 'M001', 'needs-attention-db: activeMilestone is M001');
      assert.deepStrictEqual(dbState.registry[0]?.status, 'active', 'needs-attention-db: milestone stays active, not parked');
      assert.ok(
        dbState.blockers.some(b => b.includes('needs-attention') && b.includes('/gsd validate-milestone')),
        'needs-attention-db: blocker names the canonical re-validation path',
      );
      assert.ok(
        dbState.blockers.every(b => !b.includes('/gsd verdict')),
        'needs-attention-db: no removed verdict override is offered',
      );

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 15: Completing-milestone — terminal validation, no summary ──
  test('derive-state-db: completing-milestone via DB', async () => {
    const base = createFixtureBase();
    try {
      const doneRoadmap = `# M001: Complete Test

**Vision:** Test completion.

## Slices

- [x] **S01: Done Slice** \`risk:low\` \`depends:[]\`
  > After this: Done.
`;
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', doneRoadmap);
      writeFile(base, 'milestones/M001/M001-VALIDATION.md', '---\nverdict: pass\nremediation_round: 0\n---\n\n# Validation\nPassed.');


      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Complete Test', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'Done Slice', status: 'complete', risk: 'low', depends: [] });
      insertAssessment({
        path: 'milestones/M001/M001-VALIDATION.md',
        milestoneId: 'M001',
        status: 'pass',
        scope: 'milestone-validation',
        fullContent: 'verdict: pass',
      });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.phase, 'completing-milestone', 'completing-db: phase is completing-milestone');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 16: Replanning-slice — REPLAN-TRIGGER file exists ───────────
  test('derive-state-db: replanning-slice via DB', async () => {
    const base = createFixtureBase();
    try {
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/tasks/.gitkeep', '');
      writeFile(base, 'milestones/M001/slices/S01/tasks/T01-PLAN.md', '# T01 Plan');
      writeFile(base, 'milestones/M001/slices/S01/S01-REPLAN-TRIGGER.md', 'Replan triggered.');


      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Test Milestone', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'First Slice', status: 'active', risk: 'low', depends: [] });
      insertSlice({ id: 'S02', milestoneId: 'M001', title: 'Second Slice', status: 'pending', risk: 'low', depends: ['S01'] });
      insertTask({ id: 'T01', sliceId: 'S01', milestoneId: 'M001', title: 'First Task', status: 'pending' });
      insertTask({ id: 'T02', sliceId: 'S01', milestoneId: 'M001', title: 'Done Task', status: 'complete' });

      // Seed the replan_triggered_at column — DB path uses column instead of disk file
      const { _getAdapter } = await import('../gsd-db.ts');
      const adapter = _getAdapter();
      adapter!.prepare(
        "UPDATE slices SET replan_triggered_at = :ts WHERE milestone_id = :mid AND id = :sid",
      ).run({ ":ts": new Date().toISOString(), ":mid": "M001", ":sid": "S01" });


      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.phase, 'replanning-slice', 'replan-db: phase is replanning-slice');
      assert.ok(
        Object.hasOwn(dbState, 'activeWorkspace'),
        'replan-db: state preserves explicit activeWorkspace field for auto-loop consumers',
      );

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 17: Performance — deriveStateFromDb < 1ms on populated DB ───
  test('derive-state-db: performance assertion', async () => {
    const base = createFixtureBase();
    try {
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/tasks/.gitkeep', '');
      writeFile(base, 'milestones/M001/slices/S01/tasks/T01-PLAN.md', '# T01 Plan');

      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Test Milestone', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'First Slice', status: 'active', risk: 'low', depends: [] });
      insertSlice({ id: 'S02', milestoneId: 'M001', title: 'Second Slice', status: 'pending', risk: 'low', depends: ['S01'] });
      insertTask({ id: 'T01', sliceId: 'S01', milestoneId: 'M001', title: 'First Task', status: 'pending' });
      insertTask({ id: 'T02', sliceId: 'S01', milestoneId: 'M001', title: 'Done Task', status: 'complete' });

      // Warm up (first call may incur filesystem IO for flag file checks)
      invalidateStateCache();
      await deriveStateFromDb(base);

      // Timed run
      const start = performance.now();
      invalidateStateCache();
      await deriveStateFromDb(base);
      const elapsed = performance.now() - start;

      console.log(`  deriveStateFromDb() took ${elapsed.toFixed(3)}ms`);
      // Use 25ms threshold — catches real regressions without flaking on
      // slower CI runners (Windows agents measured at ~12ms under load;
      // the 10ms threshold was too tight for those environments).
      assert.ok(elapsed < 25, `perf-db: deriveStateFromDb() <25ms (got ${elapsed.toFixed(3)}ms)`);

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 18: Multi-milestone with deps — M001 complete, M002 depends on M001, M003 depends on M002 ─
  test('derive-state-db: multi-milestone deps via DB', async () => {
    const base = createFixtureBase();
    try {
      const m1Roadmap = `# M001: First

**Vision:** First.

## Slices

- [x] **S01: Done** \`risk:low\` \`depends:[]\`
  > After this: Done.
`;
      const m2Roadmap = `# M002: Second

**Vision:** Second.

## Slices

- [ ] **S01: Active** \`risk:low\` \`depends:[]\`
  > After this: Done.
`;
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', m1Roadmap);
      writeFile(base, 'milestones/M001/M001-VALIDATION.md', '---\nverdict: pass\nremediation_round: 0\n---\n\nPassed.');
      writeFile(base, 'milestones/M001/M001-SUMMARY.md', '# M001 Summary\n\nDone.');
      writeFile(base, 'milestones/M002/M002-ROADMAP.md', m2Roadmap);
      writeFile(base, 'milestones/M002/M002-CONTEXT.md', '---\ndepends_on:\n  - M001\n---\n\n# M002: Second\n\nDepends on M001.');
      writeFile(base, 'milestones/M003/M003-CONTEXT.md', '---\ndepends_on:\n  - M002\n---\n\n# M003: Third\n\nDepends on M002.');


      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'First', status: 'complete', depends_on: [] });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'Done', status: 'complete', risk: 'low', depends: [] });
      insertMilestone({ id: 'M002', title: 'Second', status: 'active', depends_on: ['M001'] });
      insertSlice({ id: 'S01', milestoneId: 'M002', title: 'Active', status: 'pending', risk: 'low', depends: [] });
      insertMilestone({ id: 'M003', title: 'Third', status: 'active', depends_on: ['M002'] });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.activeMilestone?.id, 'M002', 'multi-deps-db: activeMilestone is M002 (M001 complete, M003 dep unmet)');

      // Check registry statuses
      const m1reg = dbState.registry.find(e => e.id === 'M001');
      const m2reg = dbState.registry.find(e => e.id === 'M002');
      const m3reg = dbState.registry.find(e => e.id === 'M003');
      assert.deepStrictEqual(m1reg?.status, 'complete', 'multi-deps-db: M001 is complete');
      assert.deepStrictEqual(m2reg?.status, 'active', 'multi-deps-db: M002 is active');
      assert.deepStrictEqual(m3reg?.status, 'pending', 'multi-deps-db: M003 is pending (dep M002 unmet)');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 19: K002 — both 'complete' and 'done' treated as done ───────
  test('derive-state-db: K002 status handling', async () => {
    const base = createFixtureBase();
    try {
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/tasks/.gitkeep', '');
      writeFile(base, 'milestones/M001/slices/S01/tasks/T01-PLAN.md', '# T01 Plan');

      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Test Milestone', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'First Slice', status: 'active', risk: 'low', depends: [] });
      insertSlice({ id: 'S02', milestoneId: 'M001', title: 'Second Slice', status: 'pending', risk: 'low', depends: ['S01'] });
      // Use 'done' status (the alternative from K002)
      insertTask({ id: 'T01', sliceId: 'S01', milestoneId: 'M001', title: 'First Task', status: 'pending' });
      insertTask({ id: 'T02', sliceId: 'S01', milestoneId: 'M001', title: 'Done Task', status: 'done' });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.phase, 'executing', 'k002-db: phase is executing');
      assert.deepStrictEqual(dbState.activeTask?.id, 'T01', 'k002-db: activeTask is T01 (T02 done)');
      assert.deepStrictEqual(dbState.progress?.tasks?.done, 1, 'k002-db: tasks.done counts done status');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 20: Dual-path wiring — deriveState() uses DB when populated ─
  test('derive-state-db: dual-path wiring', async () => {
    const base = createFixtureBase();
    try {
      writeFile(base, 'milestones/M001/M001-ROADMAP.md', ROADMAP_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/S01-PLAN.md', PLAN_CONTENT);
      writeFile(base, 'milestones/M001/slices/S01/tasks/.gitkeep', '');
      writeFile(base, 'milestones/M001/slices/S01/tasks/T01-PLAN.md', '# T01 Plan');

      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Test Milestone', status: 'active' });
      insertSlice({ id: 'S01', milestoneId: 'M001', title: 'First Slice', status: 'active', risk: 'low', depends: [] });
      insertSlice({ id: 'S02', milestoneId: 'M001', title: 'Second Slice', status: 'pending', risk: 'low', depends: ['S01'] });
      insertTask({ id: 'T01', sliceId: 'S01', milestoneId: 'M001', title: 'First Task', status: 'pending' });
      insertTask({ id: 'T02', sliceId: 'S01', milestoneId: 'M001', title: 'Done Task', status: 'complete' });

      // deriveState() should automatically use DB path since milestones table is populated
      invalidateStateCache();
      const state = await deriveState(base);

      assert.deepStrictEqual(state.phase, 'executing', 'dual-path: phase is executing');
      assert.deepStrictEqual(state.activeMilestone?.id, 'M001', 'dual-path: activeMilestone is M001');
      assert.deepStrictEqual(state.activeSlice?.id, 'S01', 'dual-path: activeSlice is S01');
      assert.deepStrictEqual(state.activeTask?.id, 'T01', 'dual-path: activeTask is T01');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 21: Ghost milestone skipped (no DB row, no worktree) ─────────
  test('derive-state-db: ghost milestone skipped when no DB row and no worktree', async () => {
    const base = createFixtureBase();
    try {
      // Ghost: milestone dir exists with only META.json, no context/roadmap/summary
      mkdirSync(join(base, '.gsd', 'milestones', 'M001'), { recursive: true });
      writeFileSync(join(base, '.gsd', 'milestones', 'M001', 'META.json'), '{}');
      // Real milestone
      writeFile(base, 'milestones/M002/M002-CONTEXT.md', '# M002: Real\n\nReal milestone.');


      openDatabase(':memory:');
      // Only insert M002 — M001 has no DB row (simulates row loss / never inserted)
      insertMilestone({ id: 'M002', title: 'Real', status: 'active' });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      // Ghost should be skipped — M002 should be active
      assert.deepStrictEqual(dbState.activeMilestone?.id, 'M002', 'ghost-db: activeMilestone is M002 (ghost skipped)');
      // Ghost should not appear in registry
      assert.ok(!dbState.registry.some(e => e.id === 'M001'), 'ghost-db: M001 not in registry');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Test 22: Needs-discussion — DB status, not CONTEXT-DRAFT ─────────
  test('derive-state-db: needs-discussion via DB status', async () => {
    const base = createFixtureBase();
    try {
      writeFile(base, 'milestones/M001/M001-CONTEXT-DRAFT.md', '# M001: Draft\n\nDraft content.');


      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'Draft', status: 'needs-discussion' });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      assert.deepStrictEqual(dbState.phase, 'needs-discussion', 'discuss-db: phase is needs-discussion');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  test('derive-state-db: missing context resolves milestone directory once', async () => {
    const base = createFixtureBase();
    const phaseDir = join(realpathSync.native(base), '.gsd', 'phases', '01-m001');
    let phaseDirExistsChecks = 0;
    const mutableFs = fs as { existsSync: typeof fs.existsSync };
    const originalExistsSync = fs.existsSync;
    mutableFs.existsSync = ((path) => {
      if (String(path) === phaseDir) phaseDirExistsChecks += 1;
      return originalExistsSync(path);
    }) as typeof fs.existsSync;
    syncBuiltinESMExports();

    try {
      mkdirSync(phaseDir, { recursive: true });

      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'First', status: 'queued' });

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      // A content-less queued shell (no CONTEXT, no CONTEXT-DRAFT, no slices)
      // is a phantom and must NOT be promoted to active (#1524). Readiness
      // comes from the artifacts table, so derive must not probe the milestone
      // directory on disk.
      assert.equal(dbState.activeMilestone, null, 'single-resolve: content-less queued shell is not promoted');
      assert.equal(
        phaseDirExistsChecks,
        0,
        'single-resolve: live derive does not probe the milestone directory for CONTEXT files',
      );

      closeDatabase();
    } finally {
      mutableFs.existsSync = originalExistsSync;
      syncBuiltinESMExports();
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Regression: disk-only milestones synced into DB (#2416) ─────────
  test('derive-state-db: disk-only milestone auto-synced into DB (#2416)', async () => {
    const base = createFixtureBase();
    try {
      // M001 is complete and exists in DB. M002 is disk-only — no DB row.
      writeFile(base, 'milestones/M001/M001-SUMMARY.md', '# M001 Summary\n\nDone.');
      writeFile(base, 'milestones/M002/M002-CONTEXT.md', '# M002: Queued\n\nQueued milestone.');

      openDatabase(':memory:');
      // Only insert M001 — simulates the state after migration guard ran then /gsd queue added M002
      insertMilestone({ id: 'M001', title: 'First', status: 'complete' });

      invalidateStateCache();
      const state = await deriveStateFromDb(base);

      assert.deepStrictEqual(state.phase, 'complete', 'disk-sync-2416: disk-only milestone is not imported');
      assert.deepStrictEqual(state.registry.length, 1, 'disk-sync-2416: only DB milestones visible in registry');
      assert.deepStrictEqual(state.registry[0]?.id, 'M001', 'disk-sync-2416: registry[0] is M001');
      assert.deepStrictEqual(state.registry[0]?.status, 'complete', 'disk-sync-2416: M001 is complete');
      assert.deepStrictEqual(state.registry[1], undefined, 'disk-sync-2416: M002 remains absent without explicit import');
      assert.deepStrictEqual(state.activeMilestone, null, 'disk-sync-2416: no active milestone from disk-only row');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Queued milestone row not clobbered by later plan (#2416 root cause) ──
  test('derive-state-db: queued milestone row survives gsd_plan_milestone INSERT OR IGNORE', async () => {
    try {
      openDatabase(':memory:');

      // Simulates gsd_milestone_generate_id inserting a minimal queued row
      insertMilestone({ id: 'M001', status: 'queued' });

      const before = getAllMilestones();
      assert.equal(before.length, 1, 'queued-row: one row after generate_id');
      assert.equal(before[0]!.status, 'queued', 'queued-row: status is queued');

      // Simulates gsd_plan_milestone calling insertMilestone (INSERT OR IGNORE)
      insertMilestone({ id: 'M001', title: 'Planned Title', status: 'active' });

      const after = getAllMilestones();
      assert.equal(after.length, 1, 'queued-row: still one row after plan');
      // INSERT OR IGNORE keeps the original row — status stays 'queued'
      assert.equal(after[0]!.status, 'queued', 'queued-row: INSERT OR IGNORE preserves original status');

      closeDatabase();
    } finally {
      closeDatabase();
    }
  });

  // ─── Queued milestone with worktree not flagged as ghost (#2921) ──────
  test('derive-state-db: queued milestone with worktree not flagged as ghost (#2921)', async () => {
    const base = createFixtureBase();
    try {
      // M001: complete milestone with summary
      writeFile(base, 'milestones/M001/M001-SUMMARY.md', '# M001 Summary\n\nDone.');

      // M002: queued milestone — directory + slices dir exists, but no content files.
      // This is what happens when ensureMilestoneDbRow creates M002 but the DB row
      // is lost during worktree teardown.
      mkdirSync(join(base, '.gsd', 'milestones', 'M002', 'slices'), { recursive: true });

      // A worktree exists for M002, proving it's a legitimate milestone
      mkdirSync(join(base, '.gsd', 'worktrees', 'M002'), { recursive: true });

      // isGhostMilestone should NOT treat M002 as ghost when worktree exists
      assert.ok(!isGhostMilestone(base, 'M002'), 'ghost-wt: M002 with worktree is NOT a ghost');

      // DB has M001 complete but M002 row was lost
      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'First', status: 'complete' });
      // No M002 row — simulates DB row loss during worktree teardown

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      // M002 is legitimate legacy disk state but is not authoritative without a DB row.
      const m002Entry = dbState.registry.find(e => e.id === 'M002');
      assert.equal(m002Entry, undefined, 'ghost-wt: M002 should not be imported into registry');
      assert.deepStrictEqual(dbState.activeMilestone, null, 'ghost-wt: no active milestone from disk-only worktree');
      assert.equal(dbState.phase, 'complete', 'ghost-wt: DB-only M001 completion drives state');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });

  // ─── Queued milestone with DB row not flagged as ghost (#2921) ────────
  test('derive-state-db: queued milestone with DB row not flagged as ghost (#2921)', async () => {
    const base = createFixtureBase();
    try {
      // M001: complete milestone with summary
      writeFile(base, 'milestones/M001/M001-SUMMARY.md', '# M001 Summary\n\nDone.');

      // M002: queued milestone — directory exists with CONTEXT file and DB row
      mkdirSync(join(base, '.gsd', 'milestones', 'M002', 'slices'), { recursive: true });
      writeFile(base, 'milestones/M002/M002-CONTEXT.md', '# M002 Context\n\nPlanned milestone.');

      // DB has both M001 complete and M002 queued
      openDatabase(':memory:');
      insertMilestone({ id: 'M001', title: 'First', status: 'complete' });
      insertMilestone({ id: 'M002', title: 'Second', status: 'queued' });
      insertArtifactRow('milestones/M002/M002-CONTEXT.md', '# M002 Context\n\nPlanned milestone.', {
        artifact_type: 'CONTEXT',
        milestone_id: 'M002',
      });

      // isGhostMilestone should NOT treat M002 as ghost when DB row + content files exist
      assert.ok(!isGhostMilestone(base, 'M002'), 'ghost-dbrow: M002 with DB row and content is NOT a ghost');

      invalidateStateCache();
      const dbState = await deriveStateFromDb(base);

      // M002 should not be skipped
      const m002Entry = dbState.registry.find(e => e.id === 'M002');
      assert.ok(m002Entry !== undefined, 'ghost-dbrow: M002 should be in registry');
      assert.deepStrictEqual(dbState.activeMilestone?.id, 'M002', 'ghost-dbrow: M002 should be active');
      assert.notEqual(dbState.phase, 'complete', 'ghost-dbrow: phase should not be complete');

      closeDatabase();
    } finally {
      closeDatabase();
      cleanup(base);
    }
  });
});
