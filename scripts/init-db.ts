import fs from 'fs';
import path from 'path';
import sql from 'mssql';
import config from '../src/config';

async function initialize(): Promise<void> {
  const master = new sql.ConnectionPool({
    server: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    database: 'master',
    options: { encrypt: config.db.encrypt, trustServerCertificate: config.db.trustServerCertificate }
  });
  await master.connect();
  try {
    await master.request()
      .input('databaseName', sql.NVarChar(128), config.db.database)
      .query(`IF DB_ID(@databaseName) IS NULL
              BEGIN
                DECLARE @createDatabase NVARCHAR(300) = N'CREATE DATABASE ' + QUOTENAME(@databaseName);
                EXEC(@createDatabase);
              END;`);
  } finally {
    await master.close();
  }

  const database = new sql.ConnectionPool({
    server: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    database: config.db.database,
    options: { encrypt: config.db.encrypt, trustServerCertificate: config.db.trustServerCertificate }
  });
  await database.connect();
  try {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
    await database.request().batch(schema);
  } finally {
    await database.close();
  }
  console.log(`Database "${config.db.database}" is ready.`);
}

initialize().catch((error: unknown) => {
  console.error('Database initialization failed:', error);
  process.exitCode = 1;
});
