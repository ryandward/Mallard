/**
 * An in-memory DuckDB 2.0 for a test, opened for the length of `use` and closed however it ends. A test runs
 * its queries in order (`inOrder`), so nothing is in flight when the connection closes: closing a connection
 * under a running query blocks the client.
 */
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';

export const withEngine = async <T>(use: (connection: DuckDBConnection) => Promise<T>): Promise<T> => {
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();
  return use(connection).finally(() => {
    connection.closeSync();
    instance.closeSync();
  });
};

/** Each item's work, one after another, in the order of the items. */
export const inOrder = <T, R>(items: readonly T[], each: (item: T) => Promise<R>): Promise<readonly R[]> =>
  items.reduce<Promise<readonly R[]>>(async (done, item) => [...(await done), await each(item)], Promise.resolve([]));
