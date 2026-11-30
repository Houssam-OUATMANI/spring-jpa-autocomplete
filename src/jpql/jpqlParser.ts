import * as vscode from 'vscode';
import { EntityInfo } from '../entityModel';
import { createEntityLookup, referencedEntityNames, resolveEntityPropertyPath } from '../entityDiscovery';
import { decodeJavaString, maskJavaSource, parseJavaParameters, splitTopLevelParameters } from '../javaParsing';
import { parseKotlinParameters } from '../kotlin/kotlinParser';

export interface JpqlJoinInfo {
	readonly isFetch: boolean;
	readonly parentAlias: string;
	readonly property: string;
	readonly startOffset: number;
	readonly endOffset: number;
}

export interface JpqlQueryInfo {
	readonly rawQuery: string;
	readonly queryContent: string;
	readonly queryStartOffset: number; // offset in document where query string content starts
	readonly queryEndOffset: number;
	readonly sourceOffsets: readonly number[];
	readonly repositoryPackage?: string;
	readonly repositoryImports: readonly string[];
	readonly contextUri?: vscode.Uri;
	readonly isNative: boolean;
	readonly isModifying?: boolean;
	readonly isUpdateOrDelete?: boolean;
	readonly hasEntityGraph?: boolean;
	readonly joins?: readonly JpqlJoinInfo[];
	readonly selectedExpression?: string;
	readonly selectedAlias?: string;
	readonly selectedAliasOffset?: { startOffset: number; endOffset: number };
	readonly dtoProjectionType?: string;
	readonly functions: readonly { name: string; startOffset: number; endOffset: number }[];
	readonly aliases: ReadonlyMap<string, string>; // alias -> EntityName
	readonly namedParameters: readonly { name: string; startOffset: number; endOffset: number; contentStart: number; contentEnd: number }[];
	readonly positionalParameters: readonly { index: number; startOffset: number; endOffset: number; contentStart: number; contentEnd: number }[];
	readonly propertyAccesses: readonly {
		alias: string;
		property: string;
		startOffset: number;
		endOffset: number;
		contentStart: number;
		contentEnd: number;
		aliasStartOffset: number;
		aliasEndOffset: number;
	}[];
	readonly referencedEntities: readonly { name: string; startOffset: number; endOffset: number }[];
	readonly methodSignature?: JpqlMethodSignature;
}

export interface JpqlMethodSignature {
	readonly rawText: string;
	readonly methodName: string;
	readonly returnType: string;
	readonly startOffset: number;
	readonly endOffset: number;
	readonly isModifying?: boolean;
	readonly parameters: readonly { name: string; type: string; isParamAnnotated: boolean; paramName?: string; typeStartOffset: number; startOffset: number; endOffset: number }[];
}

export function extractAllJpqlQueries(documentText: string, knownEntities: readonly EntityInfo[], contextUri?: vscode.Uri): JpqlQueryInfo[] {
	const queries: JpqlQueryInfo[] = [];
	const maskedText = maskJavaSource(documentText);
	const queryAnnotationRegex = /@(Query|NativeQuery)\s*\(/g;

	let match: RegExpExecArray | null;
	while ((match = queryAnnotationRegex.exec(maskedText)) !== null) {
		const argsStart = queryAnnotationRegex.lastIndex;
		const argsEnd = findClosingParenthesis(maskedText, argsStart - 1);
		if (argsEnd < 0) {
			continue;
		}
		const annotationArgs = documentText.slice(argsStart, argsEnd);
		const methodEnd = findMethodEnd(maskedText, argsEnd + 1);
		if (methodEnd < 0) {
			queryAnnotationRegex.lastIndex = argsEnd + 1;
			continue;
		}
		const fullMatch = documentText.slice(match.index, methodEnd);
		const afterArgsMasked = maskedText.slice(argsEnd + 1, methodEnd);
		const javaSignatureMatch = afterArgsMasked.match(/(?:@\w+(?:\([^)]*\))?\s*)*([\w$<>?.[\]\s]+?)\s+([A-Za-z_$]\w*)\s*\(([\s\S]*?)\)\s*(?:throws\s+[\w$.,\s]+)?;/);
		let isKotlinSig = false;
		let returnType = '';
		let methodName = '';
		let paramsStart = 0;
		let rawParamsLength = 0;

		if (javaSignatureMatch) {
			returnType = javaSignatureMatch[1].trim();
			methodName = javaSignatureMatch[2];
			rawParamsLength = javaSignatureMatch[3].length;
			paramsStart = argsEnd + 1 + (javaSignatureMatch.index ?? 0) + javaSignatureMatch[0].indexOf(javaSignatureMatch[3]);
		} else {
			const kotlinHeaderMatch = afterArgsMasked.match(/(?:@\w+(?:\([^)]*\))?\s*)*(?:suspend\s+)?fun\s+([A-Za-z_$]\w*)\s*\(/);
			if (!kotlinHeaderMatch || kotlinHeaderMatch.index === undefined) {
				queryAnnotationRegex.lastIndex = argsEnd + 1;
				continue;
			}
			const openParen = kotlinHeaderMatch.index + kotlinHeaderMatch[0].length - 1;
			const closeParen = findClosingParenthesis(afterArgsMasked, openParen);
			if (closeParen < 0) {
				queryAnnotationRegex.lastIndex = argsEnd + 1;
				continue;
			}
			isKotlinSig = true;
			methodName = kotlinHeaderMatch[1];
			paramsStart = argsEnd + 1 + openParen + 1;
			rawParamsLength = closeParen - (openParen + 1);
			const retMatch = afterArgsMasked.slice(closeParen + 1).match(/^\s*:\s*([^\n{=;]+)/);
			returnType = retMatch?.[1]?.trim() ?? 'Unit';
		}
		const paramsText = documentText.slice(paramsStart, paramsStart + rawParamsLength);

		const isNative = match[1] === 'NativeQuery' || /\bnativeQuery\s*=\s*true\b/.test(annotationArgs);

		const querySource = extractQuerySource(documentText, argsStart, argsEnd, annotationArgs);

		if (!querySource || !querySource.content) {
			continue;
		}
		const { content: queryContent, sourceOffsets } = querySource;
		const contentStartOffset = sourceOffsets[0];
		const queryEndOffset = sourceOffsets[sourceOffsets.length - 1] + 1;

		const isModifying = /@Modifying\b/.test(documentText.slice(Math.max(0, match.index - 150), methodEnd));
		const hasEntityGraph = /@EntityGraph\b/.test(documentText.slice(Math.max(0, match.index - 250), methodEnd));
		const isUpdateOrDelete = /^\s*(?:UPDATE\b|DELETE\b)/i.test(queryContent.trim());

		// Extract method signature
		const methodParamsOffset = paramsStart;
		const methodSignature: JpqlMethodSignature = {
			rawText: fullMatch,
			methodName,
			returnType,
			startOffset: match.index,
			endOffset: match.index + fullMatch.length,
			isModifying,
			parameters: parseMethodParametersWithOffsets(paramsText, methodParamsOffset, isKotlinSig),
		};

		// Parse JPQL structure
		const aliases = resolveAliases(queryContent, knownEntities, documentText.match(/\bpackage\s+([\w.]+)\s*;/)?.[1], documentText, contextUri);
		const repositoryImports = [...documentText.matchAll(/\bimport\s+([\w.]+)\s*;/g)].map((importMatch) => importMatch[1]);
		const selectionMatch = queryContent.match(/\bSELECT\s+(?:DISTINCT\s+)?([\s\S]*?)\s+FROM\b/i);
		const selectedExpression = selectionMatch?.[1].trim();
		const selectedAlias = selectedExpression && /^[A-Za-z_]\w*$/.test(selectedExpression) ? selectedExpression : undefined;
		const sourceOffsetAt = (index: number) => sourceOffsets[Math.min(index, sourceOffsets.length - 1)];
		let selectedAliasOffset: { startOffset: number; endOffset: number } | undefined;
		if (selectedAlias && selectionMatch && selectionMatch.index !== undefined) {
			const selectPart = selectionMatch[0];
			const exprIndexInMatch = selectPart.indexOf(selectedAlias);
			if (exprIndexInMatch >= 0) {
				const aliasContentStart = selectionMatch.index + exprIndexInMatch;
				const aliasContentEnd = aliasContentStart + selectedAlias.length;
				selectedAliasOffset = {
					startOffset: sourceOffsetAt(aliasContentStart),
					endOffset: sourceOffsetAt(aliasContentEnd - 1) + 1,
				};
			}
		}
		const dtoProjectionType = selectedExpression?.match(/^NEW\s+([\w$.]+)\s*\(/i)?.[1];
		const functions = extractFunctions(queryContent, sourceOffsetAt);
		const namedParameters = extractNamedParameters(queryContent, sourceOffsetAt);
		const positionalParameters = extractPositionalParameters(queryContent, sourceOffsetAt);
		const propertyAccesses = extractPropertyAccesses(queryContent, sourceOffsetAt);
		const referencedEntities = extractReferencedEntities(queryContent, sourceOffsetAt);
		const joins: JpqlJoinInfo[] = [];
		const joinRegex = /\bJOIN\s+(FETCH\s+)?([A-Za-z_]\w*)\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/gi;
		let joinMatch: RegExpExecArray | null;
		while ((joinMatch = joinRegex.exec(queryContent)) !== null) {
			const start = sourceOffsetAt(joinMatch.index);
			const end = sourceOffsetAt(joinMatch.index + joinMatch[0].length - 1) + 1;
			joins.push({
				isFetch: Boolean(joinMatch[1]),
				parentAlias: joinMatch[2],
				property: joinMatch[3],
				startOffset: start,
				endOffset: end,
			});
		}

		queries.push({
			rawQuery: fullMatch,
			queryContent,
			queryStartOffset: contentStartOffset,
			queryEndOffset,
			sourceOffsets,
			repositoryPackage: documentText.match(/\bpackage\s+([\w.]+)\s*;/)?.[1],
			repositoryImports,
			contextUri,
			isNative,
			isModifying,
			isUpdateOrDelete,
			hasEntityGraph,
			joins,
			selectedExpression,
			selectedAlias,
			selectedAliasOffset,
			dtoProjectionType,
			functions,
			aliases,
			namedParameters,
			positionalParameters,
			propertyAccesses,
			referencedEntities,
			methodSignature,
		});
	}

	return queries;
}

function extractFunctions(query: string, sourceOffsetAt: (index: number) => number): { name: string; startOffset: number; endOffset: number }[] {
	const functions: { name: string; startOffset: number; endOffset: number }[] = [];
	for (const match of query.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
		const name = match[1].toUpperCase();
		if (name === 'FROM' || name === 'JOIN' || name === 'WHERE') {
			continue;
		}
		const startOffset = sourceOffsetAt(match.index);
		functions.push({ name, startOffset, endOffset: sourceOffsetAt(match.index + match[1].length - 1) + 1 });
	}
	return functions;
}

function findClosingParenthesis(text: string, openingOffset: number): number {
	let depth = 0;
	let quote: '"' | "'" | undefined;
	for (let offset = openingOffset; offset < text.length; offset++) {
		if (text.startsWith('"""', offset)) {
			offset += 2;
			continue;
		}
		const character = text[offset];
		if (quote) {
			if (character === '\\') {
				offset++;
			} else if (character === quote) {
				quote = undefined;
			}
			continue;
		}
		if (character === '"' || character === "'") {
			quote = character;
		} else if (character === '(') {
			depth++;
		} else if (character === ')' && --depth === 0) {
			return offset;
		}
	}
	return -1;
}

function findMethodEnd(text: string, startOffset: number): number {
	const methodText = text.slice(startOffset);
	const javaMatch = methodText.match(/^(?:\s*@\w+(?:\([^)]*\))?\s*)*[\w$<>?.[\]\s]+?\s+[A-Za-z_$]\w*\s*\(([\s\S]*?)\)\s*(?:throws\s+[\w$.,\s]+)?;/);
	if (javaMatch) {
		return startOffset + javaMatch[0].length;
	}
	const kotlinHeader = methodText.match(/^(?:\s*@\w+(?:\([^)]*\))?\s*)*\s*(?:suspend\s+)?fun\s+[A-Za-z_$]\w*\s*\(/);
	if (!kotlinHeader) {
		return -1;
	}
	const openParen = startOffset + kotlinHeader[0].length - 1;
	const closeParen = findClosingParenthesis(text, openParen);
	if (closeParen < 0) {
		return -1;
	}
	const retMatch = text.slice(closeParen + 1).match(/^\s*:\s*[^\n{=;]+/);
	return closeParen + 1 + (retMatch ? retMatch[0].length : 0);
}

interface QuerySource {
	readonly content: string;
	readonly sourceOffsets: readonly number[];
}

function extractQuerySource(text: string, argsStart: number, argsEnd: number, annotationArgs: string): QuerySource | undefined {
	const valueMatch = /\bvalue\s*=/.exec(annotationArgs);
	const expressionStart = argsStart + (valueMatch ? valueMatch.index + valueMatch[0].length : 0);
	const tokens: { content: string; offsets: number[]; start: number; end: number }[] = [];
	let index = expressionStart;
	let depth = 0;
	while (index < argsEnd) {
		if (text[index] === ',' && depth === 0) {
			break;
		}
		if (text.startsWith('"""', index)) {
			const end = text.indexOf('"""', index + 3);
			if (end < 0) {
				break;
			}
			const content = text.slice(index + 3, end);
			tokens.push({ content, offsets: Array.from({ length: content.length }, (_character, offset) => index + 3 + offset), start: index, end: end + 3 });
			index = end + 3;
			continue;
		}
		if (text[index] === '"') {
			const start = index++;
			let escaped = false;
			while (index < argsEnd) {
				if (!escaped && text[index] === '"') {
					break;
				}
				escaped = !escaped && text[index] === '\\';
				if (text[index] !== '\\') {
					escaped = false;
				}
				index++;
			}
			const raw = text.slice(start + 1, index);
			const content = decodeJavaString(raw);
			const offsets: number[] = [];
			for (let rawIndex = 0; rawIndex < raw.length; rawIndex++) {
				if (raw[rawIndex] === '\\' && rawIndex + 1 < raw.length) {
					offsets.push(start + 1 + rawIndex);
					rawIndex++;
				} else {
					offsets.push(start + 1 + rawIndex);
				}
			}
			tokens.push({ content, offsets, start, end: Math.min(index + 1, argsEnd) });
			index++;
			continue;
		}
		if (text[index] === '(') {
			depth++;
		} else if (text[index] === ')') {
			depth = Math.max(0, depth - 1);
		}
		index++;
	}
	const selected = tokens;
	if (selected.length === 0) {
		return undefined;
	}
	return {
		content: selected.map((token) => token.content).join(''),
		sourceOffsets: selected.flatMap((token) => token.offsets),
	};
}

const JPQL_CLAUSE_KEYWORDS = new Set([
	'WHERE', 'SET', 'HAVING', 'GROUP', 'ORDER', 'SELECT', 'FETCH', 'JOIN', 'LEFT', 'RIGHT',
	'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'IN', 'AS', 'UPDATE', 'DELETE', 'FROM', 'AND', 'OR', 'BY',
]);

function resolveAliases(query: string, knownEntities: readonly EntityInfo[], preferredPackage?: string, sourceText?: string, contextUri?: vscode.Uri): Map<string, string> {
	const aliases = new Map<string, string>();
	const entityMap = createEntityLookup(knownEntities, preferredPackage, sourceText, contextUri);

	// 1. FROM Entity [AS] alias, or UPDATE Entity [AS] alias
	const fromMatches = query.matchAll(/\b(?:FROM|UPDATE)\s+([A-Z]\w*)(?:\s+(?:AS\s+)?([A-Za-z_]\w*))?/gi);
	for (const m of fromMatches) {
		const entityName = m[1];
		const candidateAlias = m[2];
		const alias = candidateAlias && !JPQL_CLAUSE_KEYWORDS.has(candidateAlias.toUpperCase())
			? candidateAlias
			: entityName;
		aliases.set(alias, entityName);
	}

	// 2. JOIN alias.prop [AS] joinAlias. Repeat to resolve chained joins.
	const joinMatches = [...query.matchAll(/\bJOIN\s+(?:FETCH\s+)?([A-Za-z_]\w*)\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(?:\s+(?:AS\s+)?([A-Za-z_]\w*))?/gi)];
	let changed = true;
	while (changed) {
		changed = false;
		for (const m of joinMatches) {
			const joinAlias = m[3];
			if (!joinAlias || JPQL_CLAUSE_KEYWORDS.has(joinAlias.toUpperCase())) {
				continue;
			}
			const parentEntityName = aliases.get(m[1]);
			const parentEntity = parentEntityName ? entityMap.get(parentEntityName.toLowerCase()) : undefined;
			if (!parentEntity) {
				continue;
			}
			const property = resolveEntityPropertyPath(parentEntity, m[2], entityMap);
			const targetName = property?.targetEntity ?? referencedEntityNames(property?.type ?? '')
				.find((name) => entityMap.has(name.toLowerCase()));
			const targetEntity = targetName ? entityMap.get(targetName.toLowerCase()) : undefined;
			if (targetEntity && aliases.get(joinAlias) !== targetEntity.name) {
				aliases.set(joinAlias, targetEntity.name);
				changed = true;
			}
		}
	}

	return aliases;
}

function extractNamedParameters(query: string, sourceOffsetAt: (index: number) => number): { name: string; startOffset: number; endOffset: number; contentStart: number; contentEnd: number }[] {
	const results: { name: string; startOffset: number; endOffset: number; contentStart: number; contentEnd: number }[] = [];
	let quote: "'" | '"' | undefined;
	for (let offset = 0; offset < query.length; offset++) {
		if (quote) {
			if (query[offset] === quote && query[offset + 1] === quote) {
				offset++;
			} else if (query[offset] === quote) {
				quote = undefined;
			}
			continue;
		}
		if (query[offset] === "'" || query[offset] === '"') {
			quote = query[offset] as "'" | '"';
			continue;
		}
		if (query[offset] !== ':' || query[offset - 1] === ':') {
			continue;
		}
		const match = query.slice(offset + 1).match(/^([A-Za-z_]\w*)/);
		if (!match) {
			continue;
		}
		const name = match[1];
		const end = offset + name.length + 1;
		results.push({
			name,
			startOffset: sourceOffsetAt(offset),
			endOffset: sourceOffsetAt(end - 1) + 1,
			contentStart: offset,
			contentEnd: end,
		});
		offset = end - 1;
	}
	return results;
}

function maskJpqlNonPropertyTokens(query: string): string {
	return query
		.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"/g, (match) => ' '.repeat(match.length))
		.replace(/\bNEW\s+([\w$.]+)\s*\(/gi, (match, typeName: string) => {
			return match.replace(typeName, ' '.repeat(typeName.length));
		});
}

function extractPropertyAccesses(query: string, sourceOffsetAt: (index: number) => number): {
	alias: string;
	property: string;
	startOffset: number;
	endOffset: number;
	contentStart: number;
	contentEnd: number;
	aliasStartOffset: number;
	aliasEndOffset: number;
}[] {
	const results: {
		alias: string;
		property: string;
		startOffset: number;
		endOffset: number;
		contentStart: number;
		contentEnd: number;
		aliasStartOffset: number;
		aliasEndOffset: number;
	}[] = [];
	const masked = maskJpqlNonPropertyTokens(query);
	const regex = /\b([A-Za-z_]\w*)\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\b/g;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(masked)) !== null) {
		const alias = match[1];
		const property = match[2];
		const aliasStart = match.index;
		const aliasEnd = aliasStart + alias.length;
		const propStart = aliasEnd + 1;
		results.push({
			alias,
			property,
			startOffset: sourceOffsetAt(propStart),
			endOffset: sourceOffsetAt(propStart + property.length - 1) + 1,
			contentStart: propStart,
			contentEnd: propStart + property.length,
			aliasStartOffset: sourceOffsetAt(aliasStart),
			aliasEndOffset: sourceOffsetAt(aliasEnd - 1) + 1,
		});
	}
	return results;
}

function extractPositionalParameters(query: string, sourceOffsetAt: (index: number) => number): { index: number; startOffset: number; endOffset: number; contentStart: number; contentEnd: number }[] {
	const results: { index: number; startOffset: number; endOffset: number; contentStart: number; contentEnd: number }[] = [];
	let automaticIndex = 0;
	let quote: "'" | '"' | undefined;
	for (let offset = 0; offset < query.length; offset++) {
		if (quote) {
			if (query[offset] === quote && query[offset + 1] === quote) {
				offset++;
			} else if (query[offset] === quote) {
				quote = undefined;
			}
			continue;
		}
		if (query[offset] === "'" || query[offset] === '"') {
			quote = query[offset] as "'" | '"';
			continue;
		}
		if (query[offset] !== '?') {
			continue;
		}
		const start = offset;
		while (/\d/.test(query[offset + 1] ?? '')) {
			offset++;
		}
		automaticIndex++;
		const explicitIndex = query.slice(start + 1, offset + 1);
		results.push({
			index: explicitIndex ? Number(explicitIndex) : automaticIndex,
			startOffset: sourceOffsetAt(start),
			endOffset: sourceOffsetAt(offset) + 1,
			contentStart: start,
			contentEnd: offset + 1,
		});
	}
	return results;
}

const JPQL_NON_ENTITY_KEYWORDS = new Set([
	'WHERE', 'SET', 'HAVING', 'GROUP', 'ORDER', 'SELECT', 'FETCH', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'IN', 'AS', 'UPDATE', 'DELETE', 'FROM'
]);

function extractReferencedEntities(query: string, sourceOffsetAt: (index: number) => number): { name: string; startOffset: number; endOffset: number }[] {
	const results: { name: string; startOffset: number; endOffset: number }[] = [];
	const regex = /\b(?:FROM|JOIN|UPDATE)\s+(?!FETCH\b)([A-Za-z_$]\w*)\b(?!\s*\.)/gi;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(query)) !== null) {
		const name = match[1];
		if (JPQL_NON_ENTITY_KEYWORDS.has(name.toUpperCase())) {
			continue;
		}
		const nameOffset = match.index + match[0].lastIndexOf(name);
		results.push({
			name,
			startOffset: sourceOffsetAt(nameOffset),
			endOffset: sourceOffsetAt(nameOffset + name.length - 1) + 1,
		});
	}
	return results;
}

function parseMethodParametersWithOffsets(
	paramsText: string,
	baseOffset: number,
	isKotlin = false,
): JpqlMethodSignature['parameters'] {
	return splitTopLevelParameters(paramsText, baseOffset).map((part) => {
		const parsed = isKotlin
			? parseKotlinParameters(part.text)[0]
			: parseJavaParameters(part.text, part.startOffset)[0];
		if (!parsed) {
			return undefined;
		}
		// typeStartOffset points to the very beginning of this parameter's text
		// (i.e. before any existing annotations/modifiers and the type keyword).
		// It is used by the quick-fix to insert @Param in the correct position.
		const typeStartOffset = part.startOffset + part.text.search(/\S/);
		const nameOffset = isKotlin ? part.startOffset + parsed.nameOffset : parsed.nameOffset;
		return {
			name: parsed.name,
			type: parsed.type,
			isParamAnnotated: parsed.isParamAnnotated,
			paramName: parsed.paramName,
			typeStartOffset,
			startOffset: nameOffset,
			endOffset: nameOffset + parsed.name.length,
		};
	}).filter((parameter): parameter is NonNullable<typeof parameter> => parameter !== undefined);
}
