// gsd-pi — Extension Sort: Topological dependency ordering
// Copyright (c) 2026 Jeremy McSpadden <jeremy@fluxlabs.net>

import { findExtensionManifest } from './extension-registry.js'

export interface SortWarning {
  declaringId: string
  missingId?: string
  message: string
}

export interface SortResult {
  sortedPaths: string[]
  warnings: SortWarning[]
}

/**
 * Sort extension entry paths in topological dependency-first order using Kahn's BFS algorithm.
 *
 * - Extensions without manifests are prepended in input order.
 * - Missing dependencies produce a structured warning but do not block loading.
 * - Cycles produce warnings; cycle participants are appended alphabetically.
 * - Self-dependencies are silently ignored.
 */
export function sortExtensionPaths(paths: string[]): SortResult {
  const warnings: SortWarning[] = []
  const pathsWithoutId: string[] = []
  const copies = new Map<string, { dir: string; paths: string[]; deps: string[] }>()
  const skipped = new Set<string>()

  // The first copy wins. Keep all its entry points in declaration order.
  for (const path of paths) {
    const found = findExtensionManifest(path)
    if (!found) {
      pathsWithoutId.push(path)
      continue
    }
    const { dir, manifest } = found
    const { id } = manifest
    const copy = copies.get(id)
    if (!copy) {
      const deps = manifest.dependencies?.extensions
      copies.set(id, { dir, paths: [path], deps: Array.isArray(deps) ? deps : [] })
    } else if (copy.dir === dir) {
      copy.paths.push(path)
    } else if (!skipped.has(dir)) {
      skipped.add(dir)
      warnings.push({
        declaringId: id,
        message: `Skipping duplicate extension '${id}' at ${dir}. Using ${copy.dir}.`,
      })
    }
  }

  // Step 2: Build graph — inDegree and dependents adjacency
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>() // dep → [ids that depend on dep]

  for (const id of copies.keys()) {
    if (!inDegree.has(id)) inDegree.set(id, 0)
    if (!dependents.has(id)) dependents.set(id, [])
  }

  for (const [id, { deps }] of copies) {
    for (const depId of deps) {
      // Silently ignore self-deps
      if (depId === id) continue

      if (!copies.has(depId)) {
        // Missing dependency — warn and skip edge
        warnings.push({
          declaringId: id,
          missingId: depId,
          message: `Extension '${id}' declares dependency '${depId}' which is not installed — loading anyway`,
        })
        continue
      }

      // Valid edge: id depends on depId → increment inDegree[id], add id to dependents[depId]
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1)
      const depDependents = dependents.get(depId) ?? []
      depDependents.push(id)
      dependents.set(depId, depDependents)
    }
  }

  // Step 3: Kahn's algorithm — start with nodes that have inDegree 0
  const sorted: string[] = []
  // Ready queue: IDs with inDegree 0, maintained in alphabetical order
  const ready: string[] = [...copies.keys()]
    .filter(id => inDegree.get(id) === 0)
    .sort()

  while (ready.length > 0) {
    const id = ready.shift()!
    sorted.push(...copies.get(id)!.paths)

    const deps = dependents.get(id) ?? []
    for (const depId of deps) {
      const newDegree = (inDegree.get(depId) ?? 0) - 1
      inDegree.set(depId, newDegree)
      if (newDegree === 0) {
        // Insert into ready queue maintaining alphabetical order
        const insertIdx = ready.findIndex(r => r > depId)
        if (insertIdx === -1) {
          ready.push(depId)
        } else {
          ready.splice(insertIdx, 0, depId)
        }
      }
    }
  }

  // Step 4: Cycle handling — any remaining IDs with inDegree > 0
  const cycleIds = [...copies.keys()]
    .filter(id => (inDegree.get(id) ?? 0) > 0)
    .sort()

  if (cycleIds.length > 0) {
    const cycleSet = new Set(cycleIds)

    for (const id of cycleIds) {
      const { paths, deps } = copies.get(id)!
      for (const depId of deps) {
        if (depId === id) continue
        if (!cycleSet.has(depId)) continue

        // Both id and depId are in cycle — emit warning
        warnings.push({
          declaringId: id,
          missingId: depId,
          message: `Extension '${id}' and '${depId}' form a dependency cycle — loading both anyway (alphabetical order)`,
        })
      }

      sorted.push(...paths)
    }
  }

  return {
    sortedPaths: [...pathsWithoutId, ...sorted],
    warnings,
  }
}
