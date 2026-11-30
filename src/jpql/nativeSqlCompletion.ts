import * as vscode from 'vscode';
import { EntityInfo } from '../entityModel';
import { extractAllJpqlQueries, JpqlQueryInfo } from './jpqlParser';
import { SqlDialect } from './sqlDialect';
import { getCachedMigrationSchema, loadMigrationSchema } from './migrationSchema';

const COMMON_SQL_KEYWORDS = [
	'SELECT', 'DISTINCT', 'FROM', 'WHERE', 'JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'OUTER JOIN', 'ON',
	'AND', 'OR', 'NOT', 'IN', 'IS NULL', 'IS NOT NULL', 'LIKE', 'BETWEEN', 'EXISTS', 'AS', 'GROUP BY', 'HAVING',
	'ORDER BY', 'ASC', 'DESC', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'INSERT INTO', 'UPDATE',
	'SET', 'DELETE FROM', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'UNION', 'NULL', 'TRUE', 'FALSE',
];

const DIALECT_KEYWORDS: Record<SqlDialect, readonly string[]> = {
	generic: ['OFFSET', 'FETCH FIRST'],
	postgresql: ['LIMIT', 'OFFSET', 'RETURNING', 'ILIKE', 'DISTINCT ON', 'ON CONFLICT', 'JSONB'],
	mysql: ['LIMIT', 'OFFSET', 'INSERT IGNORE', 'REPLACE INTO', 'ON DUPLICATE KEY UPDATE', 'AUTO_INCREMENT', 'IFNULL'],
	mariadb: ['LIMIT', 'OFFSET', 'INSERT IGNORE', 'REPLACE INTO', 'ON DUPLICATE KEY UPDATE', 'AUTO_INCREMENT', 'IFNULL', 'RETURNING'],
	sqlserver: ['TOP', 'OFFSET', 'FETCH NEXT', 'OUTPUT', 'ISNULL', 'NVARCHAR', 'IDENTITY'],
	oracle: ['FETCH FIRST', 'FETCH NEXT', 'ROWNUM', 'NVL', 'SYSDATE', 'DUAL', 'RETURNING INTO'],
	h2: ['LIMIT', 'OFFSET', 'FETCH FIRST', 'IDENTITY'],
};

const SQL_RESERVED = new Set([...COMMON_SQL_KEYWORDS, ...Object.values(DIALECT_KEYWORDS).flat()].flatMap((keyword) => keyword.toLowerCase().split(/\s+/)));

interface SqlSuggestion {
	readonly label: string;
	readonly detail: string;
	readonly kind: vscode.CompletionItemKind;
}

export function createNativeSqlCompletions(
	document: vscode.TextDocument,
	position: vscode.Position,
	entities: readonly EntityInfo[],
	queries?: readonly JpqlQueryInfo[],
	dialect: SqlDialect = 'generic',
): vscode.CompletionItem[] | undefined {
	const documentText = document.getText();
	const documentOffset = document.offsetAt(position);
	const query = (queries ?? extractAllJpqlQueries(documentText, entities)).find((candidate) =>
		candidate.isNative
			&& candidate.sourceOffsets.length > 0
			&& documentOffset >= candidate.sourceOffsets[0]
			&& documentOffset <= candidate.sourceOffsets[candidate.sourceOffsets.length - 1] + 1,
	);
	if (!query) {
		return undefined;
	}

	const queryOffset = query.sourceOffsets.findIndex((sourceOffset) => sourceOffset >= documentOffset);
	const cursorOffset = queryOffset < 0 ? query.queryContent.length : queryOffset;
	const beforeCursor = query.queryContent.slice(0, cursorOffset);
	const partial = beforeCursor.endsWith('.')
		? ''
		: beforeCursor.match(/[A-Za-z_$][\w$]*$/)?.[0] ?? '';
	const sqlKeywords = [...COMMON_SQL_KEYWORDS, ...DIALECT_KEYWORDS[dialect]];
	const replacementRange = new vscode.Range(
		new vscode.Position(position.line, position.character - partial.length),
		position,
	);
	const migrationSchema = getCachedMigrationSchema(document.uri);
	if (!migrationSchema) {
		void loadMigrationSchema(document.uri);
	}
	const aliasEntities = resolveSqlAliases(query.queryContent, entities);
	const aliasMigrationTables = resolveMigrationSqlAliases(query.queryContent, migrationSchema);
	const tableContext = beforeCursor.match(/\b(?:FROM|JOIN)\s+([A-Za-z_$][\w$]*)?$/i);
	const columnContext = beforeCursor.match(/\b([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)?$/);
	let suggestions: SqlSuggestion[];

	if (tableContext) {
		suggestions = [
			...entities.map((entity) => ({
				label: entity.tableName ?? entity.name,
				detail: `Table for ${entity.name}`,
				kind: vscode.CompletionItemKind.Class,
			})),
			...[...(migrationSchema?.keys() ?? [])].map((tableName) => ({
				label: tableName,
				detail: 'Migration schema table',
				kind: vscode.CompletionItemKind.Struct,
			})),
		];
	} else if (columnContext && (aliasEntities.has(columnContext[1].toLowerCase()) || aliasMigrationTables.has(columnContext[1].toLowerCase()))) {
		const aliasKey = columnContext[1].toLowerCase();
		const entity = aliasEntities.get(aliasKey);
		const migrationCols = aliasMigrationTables.get(aliasKey);
		suggestions = [
			...(entity?.properties.map((property) => ({
				label: property.columnName ?? property.name,
				detail: `${entity.name}.${property.name}: ${property.type}`,
				kind: vscode.CompletionItemKind.Field,
			})) ?? []),
			...[...(migrationCols ?? [])].map((col) => ({
				label: col,
				detail: `Migration column (${aliasKey}.${col})`,
				kind: vscode.CompletionItemKind.Field,
			})),
		];
	} else {
		suggestions = [
			...sqlKeywords.map((label) => ({ label, detail: `${dialect} SQL keyword`, kind: vscode.CompletionItemKind.Keyword })),
			...entities.flatMap((entity) => entity.properties.map((property) => ({
				label: property.columnName ?? property.name,
				detail: `${entity.name}.${property.name}: ${property.type}`,
				kind: vscode.CompletionItemKind.Field,
			}))),
		];
	}

	const seen = new Set<string>();
	return suggestions
		.filter((suggestion) => {
			const key = suggestion.label.toLowerCase();
			if (!key.startsWith(partial.toLowerCase()) || seen.has(key)) {
				return false;
			}
			seen.add(key);
			return true;
		})
		.map((suggestion) => {
			const item = new vscode.CompletionItem(suggestion.label, suggestion.kind);
			item.detail = suggestion.detail;
			item.filterText = suggestion.label;
			item.textEdit = vscode.TextEdit.replace(replacementRange, suggestion.label);
			return item;
		});
}

function resolveSqlAliases(
	query: string,
	entities: readonly EntityInfo[],
): Map<string, EntityInfo> {
	const aliases = new Map<string, EntityInfo>();
	for (const match of query.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_$][\w$.]*)(?:\s+(?:AS\s+)?([A-Za-z_$][\w$]*))?/gi)) {
		const table = match[1].toLowerCase();
		const tableSimpleName = table.split('.').at(-1)!;
		const entity = entities.find((candidate) => [
			candidate.tableName,
			candidate.name,
			candidate.entityName,
		].some((name) => name?.toLowerCase() === table || name?.toLowerCase() === tableSimpleName));
		if (!entity) {
			continue;
		}
		const alias = match[2] && !SQL_RESERVED.has(match[2].toLowerCase()) ? match[2] : tableSimpleName;
		aliases.set(alias.toLowerCase(), entity);
	}
	return aliases;
}

function resolveMigrationSqlAliases(
	query: string,
	migrationSchema: ReadonlyMap<string, ReadonlySet<string>> | undefined,
): Map<string, ReadonlySet<string>> {
	const aliases = new Map<string, ReadonlySet<string>>();
	if (!migrationSchema || migrationSchema.size === 0) {
		return aliases;
	}
	for (const match of query.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_$][\w$.]*)(?:\s+(?:AS\s+)?([A-Za-z_$][\w$]*))?/gi)) {
		const tableSimpleName = match[1].toLowerCase().split('.').at(-1)!;
		const alias = match[2];
		if (!alias || SQL_RESERVED.has(alias.toLowerCase())) {
			continue;
		}
		const cols = migrationSchema.get(tableSimpleName);
		if (cols) {
			aliases.set(alias.toLowerCase(), cols);
		}
	}
	return aliases;
}