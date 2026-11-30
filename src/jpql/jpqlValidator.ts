import { EntityInfo } from '../entityModel';
import { JpqlQueryInfo } from './jpqlParser';
import { createEntityLookup, resolveEntityPropertyPath } from '../entityDiscovery';
import { findClosestProperty } from '../propertySuggestions';
import { validateNativeSqlColumns } from './nativeSqlValidator';

export interface JpqlDiagnostic {
	readonly message: string;
	readonly severity: 'error' | 'warning';
	readonly startOffset: number;
	readonly endOffset: number;
	readonly code: 'UNKNOWN_ENTITY' | 'UNKNOWN_PROPERTY' | 'UNKNOWN_ALIAS' | 'MISSING_METHOD_PARAM' | 'UNUSED_METHOD_PARAM' | 'MISSING_PARAM_ANNOTATION' | 'INVALID_RETURN_TYPE' | 'INVALID_PARAMETER_TYPE' | 'MIXED_PARAMETER_STYLE' | 'MISSING_MODIFYING_ANNOTATION' | 'POTENTIAL_N_PLUS_ONE' | 'UNKNOWN_SQL_COLUMN';
	readonly paramName?: string;
	readonly suggestedProperty?: string;
	readonly suggestedAlias?: string;
	readonly unknownAlias?: string;
}

export function validateJpql(
	queryInfo: JpqlQueryInfo,
	knownEntities: readonly EntityInfo[],
): readonly JpqlDiagnostic[] {
	const diagnostics: JpqlDiagnostic[] = [];
	const entityMap = createEntityLookup(knownEntities, queryInfo.repositoryPackage, queryInfo.repositoryImports.map((name) => `import ${name};`).join('\n'), queryInfo.contextUri);

	// 1. Validate entities (skip if native SQL)
	if (!queryInfo.isNative && knownEntities.length > 0) {
		for (const ref of queryInfo.referencedEntities) {
			if (!entityMap.has(ref.name.toLowerCase())) {
				diagnostics.push({
					message: `Unknown JPA entity '${ref.name}'.`,
					severity: 'error',
					startOffset: ref.startOffset,
					endOffset: ref.endOffset,
					code: 'UNKNOWN_ENTITY',
				});
			}
		}
	}

	// 2. Validate selected alias and property accesses on aliases: alias.property
	if (!queryInfo.isNative) {
		validateReturnType(queryInfo, entityMap, diagnostics);
		if (queryInfo.isUpdateOrDelete && queryInfo.methodSignature) {
			if (!queryInfo.isModifying) {
				diagnostics.push({
					message: "Modifying query ('UPDATE' or 'DELETE') requires '@Modifying' annotation.",
					severity: 'error',
					startOffset: queryInfo.methodSignature.startOffset,
					endOffset: queryInfo.methodSignature.endOffset,
					code: 'MISSING_MODIFYING_ANNOTATION',
				});
			}
			const ret = queryInfo.methodSignature.returnType.trim();
			if (!['int', 'Integer', 'void', 'boolean', 'Boolean'].includes(ret)) {
				diagnostics.push({
					message: `Modifying query method '${queryInfo.methodSignature.methodName}' must return 'int', 'Integer', 'void', or 'boolean', but returns '${ret}'.`,
					severity: 'error',
					startOffset: queryInfo.methodSignature.startOffset,
					endOffset: queryInfo.methodSignature.endOffset,
					code: 'INVALID_RETURN_TYPE',
				});
			}
		}

		if (knownEntities.length > 0 && queryInfo.aliases.size > 0) {
			if (queryInfo.selectedAlias && !queryInfo.dtoProjectionType && !queryInfo.aliases.has(queryInfo.selectedAlias)) {
				const availableAliases = [...queryInfo.aliases.keys()];
				const suggestion = findClosestProperty(queryInfo.selectedAlias, availableAliases)
					?? (availableAliases.length === 1 ? availableAliases[0] : undefined);
				const offset = queryInfo.selectedAliasOffset ?? {
					startOffset: queryInfo.queryStartOffset,
					endOffset: queryInfo.queryStartOffset + queryInfo.selectedAlias.length,
				};
				diagnostics.push({
					message: `Unknown alias '${queryInfo.selectedAlias}'.${suggestion ? ` Did you mean '${suggestion}'?` : ''}`,
					severity: 'error',
					startOffset: offset.startOffset,
					endOffset: offset.endOffset,
					code: 'UNKNOWN_ALIAS',
					unknownAlias: queryInfo.selectedAlias,
					suggestedAlias: suggestion,
				});
			}
		}

		for (const propAccess of queryInfo.propertyAccesses) {
			const targetEntityName = queryInfo.aliases.get(propAccess.alias);
			if (targetEntityName) {
				const entity = entityMap.get(targetEntityName.toLowerCase());
				if (entity) {
					const hasProp = resolveEntityPropertyPath(entity, propAccess.property, entityMap) !== undefined;
					if (!hasProp) {
						const suggestion = findClosestProperty(propAccess.property.split('.').pop() ?? propAccess.property, entity.properties.map((property) => property.name));
						diagnostics.push({
							message: `Unknown property '${propAccess.property}' on entity '${entity.name}'.${suggestion ? ` Did you mean '${suggestion}'?` : ''}`,
							severity: 'error',
							startOffset: propAccess.startOffset,
							endOffset: propAccess.endOffset,
							code: 'UNKNOWN_PROPERTY',
							suggestedProperty: suggestion,
						});
					}
				}
			} else if (knownEntities.length > 0 && queryInfo.aliases.size > 0) {
				const availableAliases = [...queryInfo.aliases.keys()];
				const suggestion = findClosestProperty(propAccess.alias, availableAliases)
					?? (availableAliases.length === 1 ? availableAliases[0] : undefined);
				diagnostics.push({
					message: `Unknown alias '${propAccess.alias}'.${suggestion ? ` Did you mean '${suggestion}'?` : ''}`,
					severity: 'error',
					startOffset: propAccess.aliasStartOffset,
					endOffset: propAccess.aliasEndOffset,
					code: 'UNKNOWN_ALIAS',
					unknownAlias: propAccess.alias,
					suggestedAlias: suggestion,
				});
			}
		}
	}

	// 2b. Validate Native SQL table/column references against known @Table/@Column metadata
	if (queryInfo.isNative && knownEntities.length > 0) {
		diagnostics.push(
			...validateNativeSqlColumns(
				queryInfo.queryContent,
				queryInfo.sourceOffsets,
				knownEntities,
				queryInfo.repositoryPackage,
				queryInfo.repositoryImports,
				queryInfo.contextUri,
			),
		);
	}

	// 3. Validate named parameters vs method parameters
	if (queryInfo.methodSignature) {
		const methodParams = queryInfo.methodSignature.parameters;
		const queryParamNames = new Set<string>();
		const usedMethodParameters = new Set<number>();
		const hasNamed = queryInfo.namedParameters.length > 0;
		const hasPositional = queryInfo.positionalParameters.length > 0;
		if (hasNamed && hasPositional) {
			const parameter = queryInfo.positionalParameters[0];
			diagnostics.push({
				message: 'A JPQL query cannot mix named and positional parameters.',
				severity: 'error',
				startOffset: parameter.startOffset,
				endOffset: parameter.endOffset,
				code: 'MIXED_PARAMETER_STYLE',
			});
		}

		for (const namedParam of queryInfo.namedParameters) {
			queryParamNames.add(namedParam.name.toLowerCase());
			const methodParam = methodParams.find((parameter) =>
				(parameter.paramName ?? parameter.name).toLowerCase() === namedParam.name.toLowerCase(),
			);
			if (!methodParam) {
				diagnostics.push({
					message: `Named parameter ':${namedParam.name}' is not declared by method '${queryInfo.methodSignature.methodName}'.`,
					severity: 'error',
					startOffset: namedParam.startOffset,
					endOffset: namedParam.endOffset,
					code: 'MISSING_METHOD_PARAM',
					paramName: namedParam.name,
				});
			} else if (methodParam) {
				usedMethodParameters.add(methodParams.indexOf(methodParam));
				const propertyType = findParameterPropertyType(queryInfo, namedParam, entityMap);
				if (propertyType && !areJpqlParameterTypesCompatible(propertyType, methodParam.type)) {
					diagnostics.push({
						message: `Parameter ':${namedParam.name}' expects type '${propertyType}', but method parameter '${methodParam.name}' has type '${methodParam.type}'.`,
						severity: 'error',
						startOffset: methodParam.startOffset,
						endOffset: methodParam.endOffset,
						code: 'INVALID_PARAMETER_TYPE',
						paramName: namedParam.name,
					});
				}
			}
		}

		// Also check if any named parameter is missing @Param annotation when there are multiple parameters
		if (methodParams.length > 1) {
			for (const p of methodParams) {
				const effectiveName = (p.paramName ?? p.name).toLowerCase();
				if (!p.isParamAnnotated && queryParamNames.has(effectiveName)) {
					diagnostics.push({
						message: `Method parameter '${p.name}' is used in @Query but missing '@Param(\"${p.name}\")' annotation.`,
						severity: 'warning',
						// typeStartOffset is the insertion point for @Param (before the type keyword).
						// Fall back to nameOffset when typeStartOffset is unavailable (e.g. tests).
						startOffset: p.typeStartOffset ?? p.startOffset,
						endOffset: p.endOffset,
						code: 'MISSING_PARAM_ANNOTATION',
						paramName: p.name,
					});
				}
			}
		}

		for (const positionalParam of queryInfo.positionalParameters) {
			const parameterIndex = positionalParam.index - 1;
			const methodParam = methodParams[parameterIndex];
			if (!methodParam || positionalParam.index < 1) {
				diagnostics.push({
					message: `Positional parameter '?${positionalParam.index}' has no matching method parameter.`,
					severity: 'error',
					startOffset: positionalParam.startOffset,
					endOffset: positionalParam.endOffset,
					code: 'MISSING_METHOD_PARAM',
				});
				continue;
			}
			usedMethodParameters.add(parameterIndex);
			const propertyType = findParameterPropertyType(queryInfo, positionalParam, entityMap);
			if (propertyType && !areJpqlParameterTypesCompatible(propertyType, methodParam.type)) {
				diagnostics.push({
					message: `Positional parameter '?${positionalParam.index}' expects type '${propertyType}', but method parameter '${methodParam.name}' has type '${methodParam.type}'.`,
					severity: 'error',
					startOffset: methodParam.startOffset,
					endOffset: methodParam.endOffset,
					code: 'INVALID_PARAMETER_TYPE',
				});
			}
		}

		// Check unused parameters (ignoring Pageable / Sort)
		if (hasNamed || hasPositional) {
			for (const [index, p] of methodParams.entries()) {
				if (['Pageable', 'Sort', 'Limit'].some((t) => p.type.includes(t))) {
					continue;
				}
				const effectiveName = (p.paramName ?? p.name).toLowerCase();
				if (hasNamed ? !queryParamNames.has(effectiveName) : !usedMethodParameters.has(index)) {
					diagnostics.push({
						message: `Method parameter '${p.name}' is not used in the query.`,
						severity: 'warning',
						startOffset: p.startOffset,
						endOffset: p.endOffset,
						code: 'UNUSED_METHOD_PARAM',
						paramName: p.name,
					});
				}
			}
		}
	}

	// 4. JPA Performance Linter: N+1 query detection
	if (!queryInfo.isNative && !queryInfo.hasEntityGraph && !queryInfo.isUpdateOrDelete && queryInfo.joins) {
		for (const join of queryInfo.joins) {
			if (join.isFetch) {
				continue;
			}
			const parentEntityName = queryInfo.aliases.get(join.parentAlias);
			if (!parentEntityName) {
				continue;
			}
			const parentEntity = entityMap.get(parentEntityName.toLowerCase());
			if (!parentEntity) {
				continue;
			}
			const prop = resolveEntityPropertyPath(parentEntity, join.property, entityMap);
			if (prop && (prop.relation === 'OneToMany' || prop.relation === 'ManyToMany' || prop.isCollection)) {
				diagnostics.push({
					message: `Potential N+1 query: association '${join.parentAlias}.${join.property}' is joined without 'FETCH'. Use 'JOIN FETCH ${join.parentAlias}.${join.property}' or define an '@EntityGraph'.`,
					severity: 'warning',
					startOffset: join.startOffset,
					endOffset: join.endOffset,
					code: 'POTENTIAL_N_PLUS_ONE',
				});
			}
		}
	}

	return diagnostics;
}

function findParameterPropertyType(
	queryInfo: JpqlQueryInfo,
	namedParameter: JpqlQueryInfo['namedParameters'][number] | JpqlQueryInfo['positionalParameters'][number],
	entityMap: Map<string, EntityInfo>,
): string | undefined {
	const precedingAccesses = queryInfo.propertyAccesses
		.filter((access) => access.endOffset <= namedParameter.startOffset)
		.filter((access) => /^[\s(=<>!+*/-]*$/.test(queryInfo.queryContent.slice(access.contentEnd, namedParameter.contentStart)));
	const access = precedingAccesses[precedingAccesses.length - 1];
	if (!access) {
		return undefined;
	}
	const entityName = queryInfo.aliases.get(access.alias);
	const entity = entityName ? entityMap.get(entityName.toLowerCase()) : undefined;
	return entity ? resolveEntityPropertyPath(entity, access.property, entityMap)?.type : undefined;
}

const BOXED_TO_PRIMITIVE: Record<string, string> = {
	integer: 'int',
	long: 'long',
	boolean: 'boolean',
	double: 'double',
	float: 'float',
	byte: 'byte',
	short: 'short',
	character: 'char',
};

const NUMERIC_TYPES = new Set(['byte', 'short', 'int', 'long', 'float', 'double', 'bigdecimal', 'biginteger']);

function areJpqlParameterTypesCompatible(propertyType: string, parameterType: string): boolean {
	const property = normalizeJavaType(propertyType).toLowerCase();
	const parameter = normalizeJavaType(parameterType).toLowerCase();

	const propNorm = BOXED_TO_PRIMITIVE[property] ?? property;
	const paramNorm = BOXED_TO_PRIMITIVE[parameter] ?? parameter;

	if (propNorm === paramNorm || property === 'object' || parameter === 'object') {
		return true;
	}

	if (NUMERIC_TYPES.has(propNorm) && NUMERIC_TYPES.has(paramNorm)) {
		return true;
	}

	const parameterElement = parameter.match(/^(?:collection|list|set|iterable|stream)<(.+)>$/)?.[1];
	if (parameterElement) {
		return areJpqlParameterTypesCompatible(propertyType, parameterElement);
	}

	return false;
}

function normalizeJavaType(type: string): string {
	return type
		.replace(/^\?\s*(?:extends|super)\s+/, '')
		.replace(/\?/g, '')
		.replace(/\s+/g, '')
		.replace(/\b(?:java\.lang|java\.util|java\.util\.stream|org\.springframework\.data\.domain)\./g, '');
}

function validateReturnType(
	queryInfo: JpqlQueryInfo,
	entityMap: Map<string, EntityInfo>,
	diagnostics: JpqlDiagnostic[],
): void {
	if (!queryInfo.methodSignature || (!queryInfo.selectedAlias && !queryInfo.dtoProjectionType)) {
		return;
	}
	if (!/^[\w$]+(?:\.[\w$]+)*(?:\s*<.*>)?(?:\[\])?$/.test(queryInfo.methodSignature.returnType.trim())) {
		return;
	}

	const selectedType = queryInfo.dtoProjectionType ?? queryInfo.aliases.get(queryInfo.selectedAlias!);
	if (!selectedType || (!queryInfo.dtoProjectionType && !entityMap.has(selectedType.toLowerCase()))) {
		return;
	}

	const returnType = normalizeJavaType(queryInfo.methodSignature.returnType);
	const selectedEntity = queryInfo.dtoProjectionType ? undefined : entityMap.get(selectedType.toLowerCase());
	const expectedType = normalizeJavaType(selectedEntity?.name ?? selectedType).split('.').pop();
	const containerType = returnType.match(/^(?:List|Set|Collection|Iterable|Stream|Page|Slice|Window|Optional|Mono|Flux|Flow)<(.+)>$/)?.[1];
	const actualType = normalizeJavaType(containerType ?? returnType).split('.').pop();
	if (actualType === expectedType) {
		return;
	}

	const returnStart = queryInfo.methodSignature.startOffset + queryInfo.rawQuery.indexOf(queryInfo.methodSignature.returnType);
	diagnostics.push({
		message: `JPQL query selects '${selectedType}', but method returns '${queryInfo.methodSignature.returnType}'.`,
		severity: 'error',
		startOffset: returnStart,
		endOffset: returnStart + queryInfo.methodSignature.returnType.length,
		code: 'INVALID_RETURN_TYPE',
	});
}
