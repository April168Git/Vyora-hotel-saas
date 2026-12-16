import pg from 'pg';

pg.types.setTypeParser(1082, (v) => v);          // date stays 'YYYY-MM-DD'
pg.types.setTypeParser(20, (v) => Number(v));    // bigint satang -> number (safe up to 9e15)

export type Tx = pg.PoolClient;

export async function transaction<T>(pool: pg.Pool, fn: (tx: Tx) => Promise<T>, hotelId?: string): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    // Scoped to this transaction, so a pooled connection never leaks a tenant.
    if (hotelId) await tx.query("SELECT set_config('app.hotel_id', $1, true)", [hotelId]);
    const result = await fn(tx);
    await tx.query('COMMIT');
    return result;
  } catch (e) {
    await tx.query('ROLLBACK');
    throw e;
  } finally {
    tx.release();
  }
}
