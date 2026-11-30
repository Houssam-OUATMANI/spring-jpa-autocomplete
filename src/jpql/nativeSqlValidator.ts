import { EntityInfo } from '../entityModel';
import { createEntityLookup, resolveEntityHierarchy } from '../entityDiscovery';
import { findClosestProperty } from '../propertySuggestions';
import { getCachedMigrationSchema } from './migrationSchema';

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
	migrationSchema?: ReadonlyMap<string, ReadonlySet<string>>,
): readonly NativeSqlColumnDiagnostic[] {
	const effectiveSchema = migrationSchema ?? getCachedMigrationSchema(contextUri);
	if ((knownEntities.length === 0 && (!effectiveSchema || effectiveSchema.size === 0)) || sourceOffsets.length === 0) {
		return [];
	}

	const diagnostics: NativeSqlColumnDiagnostic[] = [];
	const entityLookup = createEntityLookup(
		knownEntities,
		repositoryPackage,
		repositoryImports.map((name) => `import ${name};`).join('\n'),
		contextUri,
	);

	// Map SQL table aliases (FROM/JOIN table [AS] alias) to known JPA entities and/or migration tables
	const aliasToTarget = new Map<string, { tableName: string; entity?: EntityInfo; migrationCols?: ReadonlySet<string> }>();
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
		const migrationCols = effectiveSchema?.get(simpleTable);
		if (entity || migrationCols) {
			aliasToTarget.set(alias.toLowerCase(), {
				tableName: entity?.tableName ?? entity?.name ?? simpleTable,
				entity: entity ? resolveEntityHierarchy(entity, entityLookup) : undefined,
				migrationCols,
			});
		}
	}

	if (aliasToTarget.size === 0) {
		return [];
	}

	// Mask string literals before scanning alias.column references
	const masked = queryContent.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"/g, (m) => ' '.repeat(m.length));
	const sourceOffsetAt = (index: number) => sourceOffsets[Math.min(index, sourceOffsets.length - 1)];

	for (const match of masked.matchAll(/\b([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\b/g)) {
		const alias = match[1].toLowerCase();
		const column = match[2];
		const target = aliasToTarget.get(alias);
		if (!target) {
			continue;
		}

		const validColumns = new Set<string>();
		const displaySuggestions: string[] = [];
		if (target.entity) {
			for (const prop of target.entity.properties) {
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
		}
		if (target.migrationCols) {
			for (const col of target.migrationCols) {
				validColumns.add(col.toLowerCase());
				displaySuggestions.push(col);
			}
		}

		if (!validColumns.has(column.toLowerCase())) {
			const colStart = (match.index ?? 0) + match[1].length + 1;
			const colEnd = colStart + column.length;
			const suggestion = findClosestProperty(column, [...new Set(displaySuggestions)]);
			diagnostics.push({
				message: `Unknown column '${column}' for table '${target.tableName}'.${suggestion ? ` Did you mean '${suggestion}'?` : ''}`,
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
