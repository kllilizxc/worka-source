/**
 * Error types of the execution store subsystem.
 *
 * This module is a leaf: the budget calculators, the worker RPC client, and
 * the public `ExecutionStore` all throw these, so the classes live here to
 * keep the dependency graph free of cycles. `execution-store.ts` re-exports
 * them as part of its public contract.
 */
import type { RecordSnapshot } from './types'
import type { ExecutionMeta } from './execution-store'

export class ExecutionStoreError extends Error {
  readonly code: string

  constructor(message: string, code = 'execution-store-error') {
    super(message)
    this.name = 'ExecutionStoreError'
    this.code = code
  }
}

export class ExecutionBudgetError extends ExecutionStoreError {
  constructor(field: string, limit: number) {
    super(`${field} exceeds the configured ${limit}-byte limit`, 'execution-budget')
    this.name = 'ExecutionBudgetError'
  }
}

export class ExecutionCapacityError extends ExecutionStoreError {
  constructor(reason: string) {
    super(`Execution store capacity is full: ${reason}`, 'execution-capacity')
    this.name = 'ExecutionCapacityError'
  }
}

export class ExecutionIdReuseError extends ExecutionStoreError {
  constructor(id: string) {
    super(`Execution id '${id}' is already reserved for a different request`, 'execution-id-reuse')
    this.name = 'ExecutionIdReuseError'
  }
}

export class ExecutionRevisionConflictError extends ExecutionStoreError {
  readonly current?: RecordSnapshot<ExecutionMeta>

  constructor(id: string, current?: RecordSnapshot<ExecutionMeta>) {
    super(`Execution revision conflict for ${id}`, 'execution-revision-conflict')
    this.name = 'ExecutionRevisionConflictError'
    this.current = current
  }
}
