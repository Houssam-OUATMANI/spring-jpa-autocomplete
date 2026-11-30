import * as vscode from 'vscode';
import { isSameOrSharedModule, resolveModuleInfo } from '../workspace/moduleResolver';

const MIGRATION_GLOB = '**/{db/migration,db/changelog}/**/*.{sql,xml}';
const MIGRATION_EXCLUDE = '**/{target,build,out,.gradle,.vscode-test,node_modules}/**';
const CACHE_TTL_MS = 15_000;

const SQL_CONSTRAINT_KEYWORDS = new Set([
	'PRIMARY', 'FOREIGN', 'CONSTRAINT', 'UNIQUE', 'CHECK', 'INDEX', 'KEY', 'PARTITION', 'LIKE',
]);

const schemaCache = new Map<string, { expiresAt: number; schema: Map<string, Set<string>>; pending?: Promise<Map<string, Set<string>>> }>();

export function clearMigrationSchemaCache(): void {
	schemaCache.clear();
}

function stripIdentifierQuotes(identifier: string): string {
	return identifier.replace(/^[`"[]|[`"\]]$/g, '').trim();
}

function addColumn(schema: Map<string, Set<string>>, rawTable: string, rawColumn: string): void {
	const table = stripIdentifierQuotes(rawTable).split('.').at(-1)?.toLowerCase();
	const column = stripIdentifierQuotes(rawColumn);
	if (!table || !column || SQL_CONSTRAINT_KEYWORDS.has(column.toUpperCase())) {
		return;
	}
	let columns = schema.get(table);
	if (!columns) {
		columns = new Set<string>();
		schema.set(table, columns);
	}
	columns.add(column);
}

function splitTopLevelCommas(body: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	let inSingleQuote = false;
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (ch === "'" && body[i - 1] !== '\\') {
			inSingleQuote = !inSingleQuote;
			continue;
		}
		if (inSingleQuote) {
			continue;
		}
		if (ch === '(') {
			depth++;
		} else if (ch === ')') {
			depth = Math.max(0, depth - 1);
		} else if (ch === ',' && depth === 0) {
			parts.push(body.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(body.slice(start));
	return parts;
}

export function parseMigrationSchemas(contents: readonly { path: string; text: string }[]): Map<string, Set<string>> {
	const schema = new Map<string, Set<string>>();
	for (const { path, text } of contents) {
		if (path.toLowerCase().endsWith('.xml')) {
			parseLiquibaseXmlInto(text, schema);
		} else {
			parseSqlMigrationInto(text, schema);
		}
	}
	return schema;
}

function parseSqlMigrationInto(rawSql: string, schema: Map<string, Set<string>>): void {
	const sql = rawSql
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/--[^\r\n]*/g, ' ');

	// CREATE TABLE [IF NOT EXISTS] [schema.]table ( ... )
	const createTableRegex = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"[\w.\]]+)\s*\(/gi;
	let match: RegExpExecArray | null;
	while ((match = createTableRegex.exec(sql)) !== null) {
		const tableName = match[1];
		const bodyStart = createTableRegex.lastIndex;
		let depth = 1;
		let i = bodyStart;
		while (i < sql.length && depth > 0) {
			if (sql[i] === '(') {
				depth++;
			} else if (sql[i] === ')') {
				depth--;
			}
			i++;
		}
		if (depth !== 0) {
			continue;
		}
		const body = sql.slice(bodyStart, i - 1);
		for (const item of splitTopLevelCommas(body)) {
			const trimmed = item.trim();
			if (!trimmed) {
				continue;
			}
			const colMatch = trimmed.match(/^([`"[\w\]]+)\s+/);
			if (colMatch) {
				addColumn(schema, tableName, colMatch[1]);
			}
		}
	}

	// ALTER TABLE [schema.]table ADD [COLUMN] [IF NOT EXISTS] col ...
	const alterRegex = /\bALTER\s+TABLE\s+([`"[\w.\]]+)\s+([^;]+);/gi;
	while ((match = alterRegex.exec(sql)) !== null) {
		const tableName = match[1];
		const clauses = splitTopLevelCommas(match[2]);
		for (const clause of clauses) {
			const addMatch = clause.trim().match(/^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([`"[\w\]]+)\s+/i);
			if (addMatch) {
				addColumn(schema, tableName, addMatch[1]);
			}
		}
	}
}

function parseLiquibaseXmlInto(xml: string, schema: Map<string, Set<string>>): void {
	const blockRegex = /<(createTable|addColumn)\b[^>]*\btableName\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/\1>/gi;
	let match: RegExpExecArray | null;
	while ((match = blockRegex.exec(xml)) !== null) {
		const tableName = match[2];
		const body = match[3];
		for (const colMatch of body.matchAll(/<column\b[^>]*\bname\s*=\s*["']([^"']+)["']/gi)) {
			addColumn(schema, tableName, colMatch[1]);
		}
	}
}

export function getCachedMigrationSchema(contextUri?: vscode.Uri): Map<string, Set<string>> | undefined {
	const moduleId = contextUri ? (resolveModuleInfo(contextUri).id || 'default') : 'default';
	const entry = schemaCache.get(moduleId);
	if (entry && entry.expiresAt > Date.now()) {
		return entry.schema;
	}
	return entry?.schema;
}

export async function loadMigrationSchema(contextUri?: vscode.Uri): Promise<Map<string, Set<string>>> {
	const moduleId = contextUri ? (resolveModuleInfo(contextUri).id || 'default') : 'default';
	const existing = schemaCache.get(moduleId);
	if (existing && existing.expiresAt > Date.now()) {
		return existing.schema;
	}
	if (existing?.pending) {
		return existing.pending;
	}
	if (typeof vscode.workspace?.findFiles !== 'function') {
		return new Map();
	}

	const pending = (async () => {
		const schema = new Map<string, Set<string>>();
		try {
			const files = await vscode.workspace.findFiles(MIGRATION_GLOB, MIGRATION_EXCLUDE, 100);
			const scopedFiles = contextUri
				? files.filter((uri) => isSameOrSharedModule(uri, contextUri))
				: files;
			const targetFiles = scopedFiles.length > 0 ? scopedFiles : files;
			const contents: { path: string; text: string }[] = [];
			for (const uri of targetFiles) {
				try {
					const bytes = await vscode.workspace.fs.readFile(uri);
					contents.push({ path: uri.path, text: Buffer.from(bytes).toString('utf8') });
				} catch {
					// ignore unreadable migration files
				}
			}
			const parsed = parseMigrationSchemas(contents);
			for (const [table, cols] of parsed) {
				schema.set(table, cols);
			}
		} catch {
			// ignore
		}
		schemaCache.set(moduleId, { expiresAt: Date.now() + CACHE_TTL_MS, schema });
		return schema;
	})();

	schemaCache.set(moduleId, {
		expiresAt: existing?.expiresAt ?? 0,
		schema: existing?.schema ?? new Map(),
		pending,
	});
	return pending;
}
