import type { RecordSnapshot } from './types';

export class CoreStoreClosedError extends Error {
  readonly code = 'closed'

  constructor() {
    super('CoreStore is closed')
    this.name = 'CoreStoreClosedError'
  }
}

export class RevisionConflictError extends Error {
  readonly code = 'revision-conflict'
  readonly table: string
  readonly key: string
  readonly expectedRevision: string | number | null | undefined
  readonly current: RecordSnapshot | undefined

  constructor(
    table: string,
    key: string,
    expectedRevision: string | number | null | undefined,
    current: RecordSnapshot | undefined,
  ) {
    const actual = current?.revision ?? 'absent'
    super(
      `Revision conflict for ${table}/${key}: expected ${String(expectedRevision)}, ` +
        `current ${actual}`,
    )
    this.name = 'RevisionConflictError'
    this.table = table
    this.key = key
    this.expectedRevision = expectedRevision
    this.current = current
  }
}

export class CoreRecordNotFoundError extends Error {
  readonly code = 'not-found'
  readonly table: string
  readonly key: string

  constructor(table: string, key: string) {
    super(`No record exists for ${table}/${key}`)
    this.name = 'CoreRecordNotFoundError'
    this.table = table
    this.key = key
  }
}
