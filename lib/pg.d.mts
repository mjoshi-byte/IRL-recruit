export type Result<T> = { rows: T[]; fields: { name: string; dataTypeID: number }[]; rowCount: number; affectedRows: number };
export type Queryable = {
  query<T = any>(sql: string, params?: unknown[]): Promise<Result<T>>;
  exec(sql: string): Promise<void>;
};
export type Db = Queryable & {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
export function connect(connectionString?: string, options?: Record<string, unknown>): Db;
