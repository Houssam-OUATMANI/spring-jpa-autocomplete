export type RepositoryMethodKind = 'find' | 'read' | 'get' | 'query' | 'search' | 'stream' | 'count' | 'exists' | 'delete' | 'remove';
export type RepositoryQueryOperator = 'Equals' | 'Containing' | 'StartingWith' | 'EndingWith' | 'In' | 'NotIn' | 'Between' | 'GreaterThan' | 'LessThan' | 'IsNull' | 'IsNotNull' | 'True' | 'False';

export interface RepositoryMethodGenerationInput {
	readonly entityName: string;
	readonly propertyName: string;
	readonly propertyType: string;
	readonly kind: RepositoryMethodKind;
	readonly operator?: RepositoryQueryOperator;
	readonly returnType?: string;
	readonly language?: 'java' | 'kotlin';
}

export function generateRepositoryMethod(input: RepositoryMethodGenerationInput): string {
	const isKotlin = input.language === 'kotlin';
	const suffix = capitalize(input.propertyName);
	const operator = input.operator && input.operator !== 'Equals' ? input.operator : '';
	const methodSuffix = `${suffix}${operator}`;
	const parameterType = input.operator === 'In' || input.operator === 'NotIn' ? `Collection<${input.propertyType}>` : input.propertyType;
	const formatParam = (name: string, type: string) => isKotlin ? `${name}: ${type}` : `${type} ${name}`;
	const parameter = ['IsNull', 'IsNotNull', 'True', 'False'].includes(input.operator ?? '')
		? ''
		: input.operator === 'Between'
		? `${formatParam(`${input.propertyName}Start`, input.propertyType)}, ${formatParam(`${input.propertyName}End`, input.propertyType)}`
		: formatParam(input.propertyName, parameterType);
	const pageableParameter = /^(?:Page|Slice)</.test(input.returnType ?? '')
		? `${parameter ? ', ' : ''}${formatParam('pageable', 'Pageable')}`
		: '';
	const parameters = `${parameter}${pageableParameter}`;
	const formatSignature = (returnType: string, methodName: string, params: string) =>
		isKotlin
			? `fun ${methodName}(${params})${returnType === 'Unit' ? '' : `: ${returnType}`}`
			: `${returnType} ${methodName}(${params});`;

	switch (input.kind) {
		case 'exists':
			return formatSignature(isKotlin ? 'Boolean' : 'boolean', `existsBy${methodSuffix}`, parameter);
		case 'count':
			return formatSignature(isKotlin ? 'Long' : 'long', `countBy${methodSuffix}`, parameter);
		case 'delete':
			return formatSignature(isKotlin ? 'Unit' : 'void', `deleteBy${methodSuffix}`, parameter);
		case 'remove':
			return formatSignature(isKotlin ? 'Unit' : 'void', `removeBy${methodSuffix}`, parameter);
		case 'stream':
			return formatSignature(`Stream<${input.entityName}>`, `streamBy${methodSuffix}`, parameter);
		case 'read':
			return formatSignature(input.returnType ?? `Optional<${input.entityName}>`, `readBy${methodSuffix}`, parameters);
		case 'get':
			return formatSignature(input.returnType ?? `Optional<${input.entityName}>`, `getBy${methodSuffix}`, parameters);
		case 'query':
			return formatSignature(input.returnType ?? `Optional<${input.entityName}>`, `queryBy${methodSuffix}`, parameters);
		case 'search':
			return formatSignature(input.returnType ?? `Optional<${input.entityName}>`, `searchBy${methodSuffix}`, parameters);
		default:
			return formatSignature(input.returnType ?? `Optional<${input.entityName}>`, `findBy${methodSuffix}`, parameters);
	}
}

function capitalize(value: string): string {
	return value.length > 0 ? value[0].toUpperCase() + value.slice(1) : value;
}
