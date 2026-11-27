import {DatabaseSync, type SQLInputValue} from 'node:sqlite';
import type {RemoteSQL, SQLPreparedStatement, SQLResult} from 'remote-sql';

class NodeSQLitePrepared implements SQLPreparedStatement {
	constructor(
		readonly db: DatabaseSync,
		readonly sql: string,
		readonly args: SQLInputValue[] = [],
	) {}

	bind(...values: any[]): SQLPreparedStatement {
		return new NodeSQLitePrepared(this.db, this.sql, values);
	}

	run<T>(): SQLResult<T> {
		const statement = this.db.prepare(this.sql);
		if (statement.columns().length === 0) {
			statement.run(...this.args);
			return {results: []};
		}
		return {results: statement.all(...this.args) as T[]};
	}

	async all<T = any>(): Promise<SQLResult<T>> {
		return this.run<T>();
	}
}

/**
 * RemoteSQL on Node's built-in SQLite. Statements run synchronously (SQLite
 * is in-process, a write is microseconds with WAL); `batch` runs in one
 * transaction, as D1's does.
 */
export class RemoteNodeSQLite implements RemoteSQL {
	readonly db: DatabaseSync;

	constructor(path: string) {
		this.db = new DatabaseSync(path);
		if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
		this.db.exec('PRAGMA busy_timeout = 5000;');
	}

	prepare(sql: string): SQLPreparedStatement {
		return new NodeSQLitePrepared(this.db, sql);
	}

	async batch<T = any>(list: SQLPreparedStatement[]): Promise<SQLResult<T>[]> {
		this.db.exec('BEGIN');
		try {
			const results = list.map((statement) => (statement as NodeSQLitePrepared).run<T>());
			this.db.exec('COMMIT');
			return results;
		} catch (error) {
			this.db.exec('ROLLBACK');
			throw error;
		}
	}

	close(): void {
		this.db.close();
	}
}
