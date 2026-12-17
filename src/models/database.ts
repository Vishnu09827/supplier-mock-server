import sql from 'mssql';
import config from '../config';

export interface ResultSetHeader {
  insertId: number;
  affectedRows: number;
}

const pool = new sql.ConnectionPool({
  server: config.db.host,
  port: config.db.port,
  user: config.db.user,
  password: config.db.password,
  database: config.db.database,
  options: {
    encrypt: config.db.encrypt,
    trustServerCertificate: config.db.trustServerCertificate
  },
  pool: { max: 10, min: 0, idleTimeoutMillis: 30000 }
});

let connection: Promise<sql.ConnectionPool> | undefined;
const getPool = (): Promise<sql.ConnectionPool> => {
  const connected = connection || pool.connect();
  connection = connected;
  return connected;
};

function bind(request: sql.Request, statement: string, params: unknown[]): string {
  let index = 0;
  const bound = statement.replace(/\?/g, () => {
    const name = `p${index}`;
    request.input(name, params[index]);
    index += 1;
    return `@${name}`;
  });
  if (index !== params.length) throw new Error(`SQL parameter count mismatch: expected ${index}, received ${params.length}`);
  return bound;
}

async function execute<T>(request: sql.Request, statement: string, params: unknown[]): Promise<T> {
  const result = await request.query(bind(request, statement, params));
  const affectedRows = result.rowsAffected.reduce((total, count) => total + count, 0);
  if (/^\s*INSERT\b/i.test(statement) && result.recordset?.[0]?.insertId !== undefined) {
    return {
      insertId: Number(result.recordset[0].insertId),
      affectedRows
    } as T;
  }
  if (result.recordset) return result.recordset as T;
  return { affectedRows } as T;
}

export async function query<T = unknown>(statement: string, params: unknown[] = []): Promise<T> {
  const request = (await getPool()).request();
  return execute<T>(request, statement, params);
}

export async function withTransaction<T>(work: (run: <R = unknown>(statement: string, params?: unknown[]) => Promise<R>) => Promise<T>): Promise<T> {
  const transaction = new sql.Transaction(await getPool());
  await transaction.begin();
  const run = <R = unknown>(statement: string, params: unknown[] = []): Promise<R> =>
    execute<R>(new sql.Request(transaction), statement, params);
  try {
    const result = await work(run);
    await transaction.commit();
    return result;
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
}

/** Atomically create or increment a control number under concurrent requests. */
export async function nextControl(name = 'interchange'): Promise<number> {
  const [row] = await query<{ value: number }[]>(
    `MERGE counters WITH (HOLDLOCK) AS target
     USING (SELECT ? AS name) AS source ON target.name = source.name
     WHEN MATCHED THEN UPDATE SET value = target.value + 1
     WHEN NOT MATCHED THEN INSERT (name, value) VALUES (source.name, 1)
     OUTPUT inserted.value AS value;`,
    [name]
  );
  if (!row) throw new Error('Failed to allocate EDI control number');
  return Number(row.value);
}

export async function closeDatabase(): Promise<void> {
  if (connection) {
    await (await connection).close();
    connection = undefined;
  }
}
