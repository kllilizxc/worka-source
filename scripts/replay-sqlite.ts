/** Small portable SQLite seam for Node 24 production and Bun development/tests. */
const implementation = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
  ? (await import('bun:sqlite' as string)).Database
  : (await import('node:sqlite')).DatabaseSync;
export class Database {
  private readonly db: any;
  constructor(path: string, options?: { readonly?: boolean }) { this.db = new implementation(path, typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined' ? options : { readOnly: options?.readonly ?? false }); }
  prepare(sql: string) {
    const statement = this.db.prepare(sql);
    return { all: (...values: any[]): any[] => statement.all(...values), get: (...values: any[]): any => statement.get(...values), run: (...values: any[]): { changes: number } => { const result = statement.run(...values); return { changes: Number(result.changes) }; } };
  }
  exec(sql: string): void { this.db.exec(sql); }
  close(): void { this.db.close(); }
}

export type DatabaseLike = Pick<Database, "prepare" | "exec" | "close">;
