import { EntityProperty } from '../entityModel';
import { parseDerivedMethodName, ParsedDerivedMethod, ParsedPredicate } from './queryParser';
import { findClosestProperty } from '../propertySuggestions';

export interface MethodSignatureInfo {
	readonly rawText: string;
	readonly returnType: string;
	readonly methodName: string;
	readonly entityName?: string;
	readonly knownEntityNames?: readonly string[];
	readonly parameters: readonly { name: string; type: string }[];
	readonly startOffset: number;
	readonly endOffset: number;
}

export interface UnknownPropertyInfo {
	readonly name: string;
	readonly targetEntityName?: string;
	readonly inferredType?: string;
}

export interface DerivedMethodValidationDiagnostic {
	readonly message: string;
	readonly severity: 'error' | 'warning';
	readonly startOffset: number;
	readonly endOffset: number;
	readonly code?: 'INVALID_RETURN_TYPE' | 'MISSING_PARAMETER' | 'EXTRA_PARAMETER' | 'UNKNOWN_PROPERTY' | 'MISSING_PAGEABLE' | 'INVALID_PARAMETER_TYPE' | 'INVALID_OPERATOR_FOR_TYPE';
	readonly expectedReturnType?: string;
	readonly missingParam?: { name: string; type: string };
	readonly missingParams?: readonly { name: string; type: string }[];
	readonly suggestedProperty?: string;
	readonly unknownProperty?: UnknownPropertyInfo;
}

const PARAMETERLESS_OPERATORS = new Set([
	'IsNull', 'IsNotNull', 'NotNull', 'Null',
	'True', 'IsTrue', 'False', 'IsFalse',
	'IsEmpty', 'IsNotEmpty',
]);

const TWO_PARAMETER_OPERATORS = new Set(['Between']);
const RETURN_TYPE_WRAPPERS = new Set([
	'optional', 'list', 'set', 'collection', 'iterable', 'stream', 'page', 'slice', 'window', 'mono', 'flux', 'flow', 'future', 'completablefuture',
]);
const STRING_ONLY_OPERATORS = new Set([
	'StartingWith', 'IsStartingWith', 'EndingWith', 'IsEndingWith',
	'Containing', 'IsContaining', 'NotContaining', 'IsNotContaining', 'Contains',
	'Like', 'NotLike',
]);
const BOOLEAN_ONLY_OPERATORS = new Set(['True', 'IsTrue', 'False', 'IsFalse']);
const NON_STRING_SCALAR_TYPES = new Set([
	'byte', 'short', 'int', 'long', 'float', 'double', 'integer', 'bigdecimal', 'biginteger',
	'boolean', 'uuid', 'date', 'localdate', 'localdatetime', 'localtime', 'instant',
	'zoneddatetime', 'offsetdatetime',
]);

function isSpecialSpringDataParameter(paramType: string): boolean {
	return ['Pageable', 'Sort', 'Limit', 'ScrollPosition'].some((t) => paramType.includes(t))
		|| /\bClass\s*<[^>]+>/.test(paramType);
}

export function validateDerivedMethodSignature(
	signature: MethodSignatureInfo,
	properties: readonly EntityProperty[],
): readonly DerivedMethodValidationDiagnostic[] {
	const parsed = parseDerivedMethodName(signature.methodName);
	if (!parsed) {
		return [];
	}

	const diagnostics: DerivedMethodValidationDiagnostic[] = [];
	const propMap = buildPropertyLookupMap(properties);

	// 1. Validate property existence
	for (const predicate of parsed.predicates) {
		const prop = findProperty(predicate.propertyName, propMap);
		if (!prop) {
			const start = signature.startOffset + signature.rawText.indexOf(signature.methodName) + predicate.startOffset;
			const end = start + predicate.propertyName.length;
			const suggestion = findClosestProperty(predicate.propertyName, properties.map((property) => property.name));

			let inferredType = 'String';
			const normalParams = signature.parameters.filter((p) => !isSpecialSpringDataParameter(p.type));
			let normalParamIndex = 0;
			for (const p of parsed.predicates) {
				if (p.operator && PARAMETERLESS_OPERATORS.has(p.operator)) {
					continue;
				}
				if (p === predicate) {
					const param = normalParams[normalParamIndex];
					if (param) {
						inferredType = param.type.replace(/^(?:Collection|List|Set|Iterable)<(.+)>$/, '$1');
					} else if (p.operator && ['IsTrue', 'IsFalse', 'True', 'False'].includes(p.operator)) {
						inferredType = 'boolean';
					}
					break;
				}
				normalParamIndex += (p.operator && TWO_PARAMETER_OPERATORS.has(p.operator)) ? 2 : 1;
			}

			const normalizedPropName = predicate.propertyName.includes('_')
				? predicate.propertyName.split('_').pop()!
				: predicate.propertyName;
			const fieldName = normalizedPropName[0].toLowerCase() + normalizedPropName.slice(1);

			diagnostics.push({
				message: `Unknown entity property '${predicate.propertyName}' in derived query method.${suggestion ? ` Did you mean '${suggestion}'?` : ''}`,
				severity: 'error',
				startOffset: start,
				endOffset: end,
				code: 'UNKNOWN_PROPERTY',
				suggestedProperty: suggestion,
				unknownProperty: {
					name: fieldName,
					targetEntityName: signature.entityName,
					inferredType,
				},
			});
		} else {
			const start = signature.startOffset + signature.rawText.indexOf(signature.methodName) + predicate.startOffset;
			const end = start + predicate.rawText.length;
			const propTypeNorm = normalizeType(prop.type);
			if (predicate.ignoreCase && propTypeNorm !== 'string' && propTypeNorm !== 'charsequence' && propTypeNorm !== 'object') {
				diagnostics.push({
					message: `IgnoreCase is only supported on String properties, but '${prop.name}' has type '${prop.type}'.`,
					severity: 'warning',
					startOffset: start,
					endOffset: end,
					code: 'INVALID_OPERATOR_FOR_TYPE',
				});
			}
			if (predicate.operator && BOOLEAN_ONLY_OPERATORS.has(predicate.operator) && propTypeNorm !== 'boolean' && propTypeNorm !== 'object') {
				diagnostics.push({
					message: `Operator '${predicate.operator}' requires a boolean property, but '${prop.name}' has type '${prop.type}'.`,
					severity: 'error',
					startOffset: start,
					endOffset: end,
					code: 'INVALID_OPERATOR_FOR_TYPE',
				});
			} else if (
				predicate.operator
				&& STRING_ONLY_OPERATORS.has(predicate.operator)
				&& !prop.isCollection
				&& !/^(?:collection|list|set|iterable)</i.test(prop.type)
				&& NON_STRING_SCALAR_TYPES.has(propTypeNorm)
			) {
				diagnostics.push({
					message: `String operator '${predicate.operator}' is incompatible with property '${prop.name}' of type '${prop.type}'.`,
					severity: 'error',
					startOffset: start,
					endOffset: end,
					code: 'INVALID_OPERATOR_FOR_TYPE',
				});
			}
		}
	}
	for (const order of parsed.orderBy) {
		if (!findProperty(order.propertyName, propMap)) {
			const start = signature.startOffset + signature.rawText.indexOf(signature.methodName) + signature.methodName.indexOf(order.propertyName);
			const suggestion = findClosestProperty(order.propertyName, properties.map((property) => property.name));
			diagnostics.push({
				message: `Unknown entity property '${order.propertyName}' in OrderBy clause.${suggestion ? ` Did you mean '${suggestion}'?` : ''}`,
				severity: 'error',
				startOffset: start,
				endOffset: start + order.propertyName.length,
				code: 'UNKNOWN_PROPERTY',
					suggestedProperty: suggestion,
			});
		}
	}

	// 2. Validate return type
	diagnostics.push(...validateReturnType(signature, parsed));

	// 3. Validate method parameters
	const paramDiags = validateParameters(signature, parsed, propMap);
	diagnostics.push(...paramDiags);

	return diagnostics;
}

function validateReturnType(
	signature: MethodSignatureInfo,
	parsed: ParsedDerivedMethod,
): DerivedMethodValidationDiagnostic[] {
	const ret = signature.returnType.trim();
	const methodOffsetInSig = signature.rawText.indexOf(signature.methodName);
	const retStart = signature.startOffset + signature.rawText.indexOf(ret);
	const retEnd = retStart + ret.length;
	const diagnostics: DerivedMethodValidationDiagnostic[] = [];

	if (parsed.isExists) {
		if (!/^(?:boolean|Boolean|Mono<\s*Boolean\s*>)$/.test(ret)) {
			diagnostics.push({
				message: `'${parsed.rawMethodName}' must return boolean or Boolean, but returns '${ret}'.`,
				severity: 'error',
				startOffset: retStart,
				endOffset: retEnd,
				code: 'INVALID_RETURN_TYPE',
				expectedReturnType: 'boolean',
			});
		}
	} else if (parsed.isCount) {
		if (!/^(?:long|Long|int|Integer|Mono<\s*(?:Long|Integer)\s*>)$/.test(ret)) {
			diagnostics.push({
				message: `'${parsed.rawMethodName}' must return a numeric count type (long or Long), but returns '${ret}'.`,
				severity: 'error',
				startOffset: retStart,
				endOffset: retEnd,
				code: 'INVALID_RETURN_TYPE',
				expectedReturnType: 'long',
			});
		}
	}

	const hasDynamicProjection = signature.parameters.some((p) => /\bClass\s*<[^>]+>/.test(p.type));
	if (!parsed.isExists && !parsed.isCount && !parsed.isDelete && signature.entityName && !hasDynamicProjection) {
		const returnedEntity = findKnownEntityType(ret, signature.knownEntityNames ?? []);
		if (returnedEntity && returnedEntity.toLowerCase() !== signature.entityName.toLowerCase()) {
			const expectedReturnType = replaceEntityType(ret, returnedEntity, signature.entityName);
			diagnostics.push({
				message: `Derived query method '${parsed.rawMethodName}' belongs to entity '${signature.entityName}', but returns '${ret}'.`,
				severity: 'error',
				startOffset: retStart,
				endOffset: retEnd,
				code: 'INVALID_RETURN_TYPE',
				expectedReturnType,
			});
		}
	}

	// Check if return type is Page<T> but method lacks Pageable
	if (ret.startsWith('Page<') || ret.startsWith('Page ')) {
		const hasPageable = signature.parameters.some((p) => p.type.includes('Pageable'));
		if (!hasPageable) {
			diagnostics.push({
				message: `Repository method returning '${ret}' must declare a 'Pageable' parameter.`,
				severity: 'warning',
				startOffset: signature.startOffset + methodOffsetInSig,
				endOffset: signature.startOffset + methodOffsetInSig + signature.methodName.length,
				code: 'MISSING_PAGEABLE',
			});
		}
	}

	return diagnostics;
}

function findKnownEntityType(type: string, knownEntityNames: readonly string[]): string | undefined {
	const normalized = type.replace(/\s+/g, '').replace(/\?/g, '');
	const genericStart = normalized.indexOf('<');
	let returnedType = normalized;
	if (genericStart >= 0) {
		const wrapperName = normalized.slice(0, genericStart).split('.').at(-1)?.toLowerCase();
		if (!wrapperName || !RETURN_TYPE_WRAPPERS.has(wrapperName) || !normalized.endsWith('>')) {
			return undefined;
		}
		returnedType = normalized.slice(genericStart + 1, -1);
		if (returnedType.includes('<') || returnedType.includes(',')) {
			return undefined;
		}
	}
	returnedType = returnedType.replace(/\[\]$/, '');
	const simpleTypeName = returnedType.split('.').at(-1);
	return knownEntityNames.find((name) => name.toLowerCase() === simpleTypeName?.toLowerCase());
}

function replaceEntityType(type: string, currentEntity: string, expectedEntity: string): string {
	const escapedEntity = currentEntity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return type.replace(new RegExp(`(?:[\\w$]+\\.)*${escapedEntity}\\b`), expectedEntity);
}

function validateParameters(
	signature: MethodSignatureInfo,
	parsed: ParsedDerivedMethod,
	propMap: Map<string, EntityProperty>,
): DerivedMethodValidationDiagnostic[] {
	const diagnostics: DerivedMethodValidationDiagnostic[] = [];

	// Filter out pagination, sorting, and dynamic projection parameters
	const normalParams = signature.parameters.filter((p) => !isSpecialSpringDataParameter(p.type));

	// Compute expected parameter count and types
	interface ExpectedParam {
		name: string;
		type: string;
		predicateText: string;
	}
	const expected: ExpectedParam[] = [];

	for (const predicate of parsed.predicates) {
		if (predicate.operator && PARAMETERLESS_OPERATORS.has(predicate.operator)) {
			continue;
		}

		const prop = findProperty(predicate.propertyName, propMap);
		const propType = prop?.type ?? 'Object';
		const baseParamName = prop?.name ?? uncapitalize(predicate.propertyName);

		if (predicate.operator && TWO_PARAMETER_OPERATORS.has(predicate.operator)) {
			expected.push({ name: `${baseParamName}Start`, type: propType, predicateText: predicate.rawText });
			expected.push({ name: `${baseParamName}End`, type: propType, predicateText: predicate.rawText });
		} else if (predicate.operator === 'In' || predicate.operator === 'NotIn') {
			expected.push({ name: `${baseParamName}s`, type: `Collection<${propType}>`, predicateText: predicate.rawText });
		} else {
			expected.push({ name: baseParamName, type: propType, predicateText: predicate.rawText });
		}
	}

	if (normalParams.length < expected.length) {
		const missingCount = expected.length - normalParams.length;
		const missingParams = expected.slice(normalParams.length).map(({ name, type }) => ({ name, type }));
		const methodOffsetInSig = signature.rawText.indexOf(signature.methodName);
		const start = signature.startOffset + methodOffsetInSig;
		const end = start + signature.methodName.length;

		diagnostics.push({
			message: `Derived query method '${signature.methodName}' expects at least ${expected.length} parameter(s) (${expected.map((e) => `${e.type} ${e.name}`).join(', ')}), but found ${normalParams.length}.`,
			severity: 'error',
			startOffset: start,
			endOffset: end,
			code: 'MISSING_PARAMETER',
			missingParam: missingParams[0],
			missingParams,
		});
	} else if (normalParams.length > expected.length) {
		const methodOffsetInSig = signature.rawText.indexOf(signature.methodName);
		const start = signature.startOffset + methodOffsetInSig;
		diagnostics.push({
			message: `Derived query method '${signature.methodName}' expects ${expected.length} parameter(s), but found ${normalParams.length}.`,
			severity: 'error',
			startOffset: start,
			endOffset: start + signature.methodName.length,
			code: 'EXTRA_PARAMETER',
		});
	}

	const comparableCount = Math.min(normalParams.length, expected.length);
	for (let index = 0; index < comparableCount; index++) {
		const actual = normalizeType(normalParams[index].type);
		const expectedType = normalizeType(expected[index].type);
		if (!areCompatibleTypes(actual, expectedType)) {
			const methodOffsetInSig = signature.rawText.indexOf(signature.methodName);
			const parameterOffset = signature.rawText.indexOf(normalParams[index].name, methodOffsetInSig);
			const start = signature.startOffset + Math.max(parameterOffset, methodOffsetInSig);
			diagnostics.push({
				message: `Parameter '${normalParams[index].name}' has type '${normalParams[index].type}', but property '${expected[index].name}' expects '${expected[index].type}'.`,
				severity: 'error',
				startOffset: start,
				endOffset: start + normalParams[index].name.length,
				code: 'INVALID_PARAMETER_TYPE',
			});
		}
	}

	return diagnostics;
}

function normalizeType(type: string): string {
	return type.replace(/\s+/g, '').replace(/\?/g, '').replace(/java\.lang\./g, '').replace(/java\.util\./g, '').toLowerCase();
}

function areCompatibleTypes(actual: string, expected: string): boolean {
	if (actual === expected || actual === 'object' || expected === 'object') {
		return true;
	}
	if (expected.startsWith('collection<') && /^(collection|list|set|iterable)<.+>$/.test(actual)) {
		const actualElement = actual.slice(actual.indexOf('<') + 1, -1);
		const expectedElement = expected.slice(expected.indexOf('<') + 1, -1);
		return areCompatibleTypes(actualElement, expectedElement);
	}
	const numeric = new Set(['byte', 'short', 'int', 'long', 'float', 'double', 'integer', 'bigdecimal', 'biginteger']);
	if (numeric.has(actual) && numeric.has(expected)) {
		return true;
	}
	return false;
}

function buildPropertyLookupMap(properties: readonly EntityProperty[]): Map<string, EntityProperty> {
	const map = new Map<string, EntityProperty>();
	for (const prop of properties) {
		map.set(prop.name.toLowerCase(), prop);
		// also support without underscores or lowercased
		map.set(prop.name.replace(/_/g, '').toLowerCase(), prop);
	}
	return map;
}

function findProperty(name: string, map: Map<string, EntityProperty>): EntityProperty | undefined {
	const cleaned = name.replace(/_/g, '').toLowerCase();
	return map.get(cleaned) ?? map.get(name.toLowerCase());
}

function uncapitalize(val: string): string {
	if (!val) {
		return val;
	}
	return val[0].toLowerCase() + val.slice(1);
}
