import { EntityInfo } from '../entityModel';
import { createEntityLookup, resolveEntityHierarchy } from '../entityDiscovery';
import { findClosestProperty } from '../propertySuggestions';

export interface NativeSqlColumnDiagnostic {
	readonly message: string;
	readonly severity: 'warning';
	readonly startOffset: number;
	readonly endOffset: number;
	readonly code: 'UNKNOWN_SQL_COLUMN';
	readonly suggestedProperty?: string;
}

const SQL_CLAUSE_KEYWORDS = new Set([
	'WHERE', 'SET', 'HAVING', 'GROUP', 'ORDER', 'SELECT', 'JOIN', 'LEFT', 'RIGHT',
	'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'AS', 'AND', 'OR', 'UNION', 'LIMIT', 'OFFSET',
]);

function toSnakeCase(name: string): string {
	return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

export function validateNativeSqlColumns(
	queryContent: string,
	sourceOffsets: readonly number[],
	knownEntities: readonly EntityInfo[],
	repositoryPackage?: string,
	repositoryImports: readonly string[] = [],
	contextUri?: Parameters<typeof createEntityLookup>[3],
): readonly NativeSqlColumnDiagnostic[] {
	if (knownEntities.length === 0 || sourceOffsets.length === 0) {
		return [];
	}

	const diagnostics: NativeSqlColumnDiagnostic[] = [];
	const entityLookup = createEntityLookup(
		knownEntities,
		repositoryPackage,
		repositoryImports.map((name) => `import ${name};`).join('\n'),
		contextUri,
	);

	// Map SQL table aliases (FROM/JOIN table [AS] alias) to known JPA entities
	const aliasToEntity = new Map<string, EntityInfo>();
	for (const match of queryContent.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_$][\w$.]*)(?:\s+(?:AS\s+)?([A-Za-z_$][\w$]*))?/gi)) {
		const rawTable = match[1].toLowerCase();
		const simpleTable = rawTable.split('.').at(-1)!;
		const alias = match[2];
		if (!alias || SQL_CLAUSE_KEYWORDS.has(alias.toUpperCase())) {
			continue;
		}
		const entity = knownEntities.find((candidate) => [
			candidate.tableName,
			candidate.name,
			candidate.entityName,
		].some((name) => name?.toLowerCase() === simpleTable));
		if (entity) {
			aliasToEntity.set(alias.toLowerCase(), resolveEntityHierarchy(entity, entityLookup));
		}
	}

	if (aliasToEntity.size === 0) {
		return [];
	}

	// Mask string literals before scanning alias.column references
	const masked = queryContent.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"/g, (m) => ' '.repeat(m.length));
	const sourceOffsetAt = (index: number) => sourceOffsets[Math.min(index, sourceOffsets.length - 1)];

	for (const match of masked.matchAll(/\b([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\b/g)) {
		const alias = match[1].toLowerCase();
		const column = match[2];
		const entity = aliasToEntity.get(alias);
		if (!entity) {
			continue;
		}

		const validColumns = new Set<string>();
		const displaySuggestions: string[] = [];
		for (const prop of entity.properties) {
			const explicitCol = prop.columnName;
			if (explicitCol) {
				validColumns.add(explicitCol.toLowerCase());
				displaySuggestions.push(explicitCol);
			}
			validColumns.add(prop.name.toLowerCase());
			const snake = toSnakeCase(prop.name);
			validColumns.add(snake);
			if (!explicitCol) {
				displaySuggestions.push(snake);
			}
			if (prop.relation) {
				validColumns.add(`${snake}_id`);
				validColumns.add(`${prop.name.toLowerCase()}id`);
			}
		}

		if (!validColumns.has(column.toLowerCase())) {
			const colStart = (match.index ?? 0) + match[1].length + 1;
			const colEnd = colStart + column.length;
			const suggestion = findClosestProperty(column, displaySuggestions);
			diagnostics.push({
				message: `Unknown column '${column}' for table '${entity.tableName ?? entity.name}'.${suggestion ? ` Did you mean '${suggestion}'?` : ''}`,
				severity: 'warning',
				startOffset: sourceOffsetAt(colStart),
				endOffset: sourceOffsetAt(colEnd - 1) + 1,
				code: 'UNKNOWN_SQL_COLUMN',
				suggestedProperty: suggestion,
			});
		}
	}

	return diagnostics;
}
