import { EntityInfo, EntityProperty, JpaRelation, ProjectionTypeInfo } from '../entityModel';
import { splitTopLevelParameters } from '../javaParsing';

export interface ParsedKotlinParameter {
	readonly name: string;
	readonly type: string;
	readonly isParamAnnotated: boolean;
	readonly paramName?: string;
	readonly nameOffset: number;
	readonly typeStartOffset: number;
}

export function parseKotlinParameters(paramsText: string): ParsedKotlinParameter[] {
	const results: ParsedKotlinParameter[] = [];
	for (const { text: segment, startOffset: segmentOffset } of splitTopLevelParameters(paramsText)) {
		if (!segment) {
			continue;
		}
		const cleanSegment = segment.replace(/\s*=\s*[\s\S]*$/, '').trim();
		const paramMatch = cleanSegment.match(/@Param\s*\(\s*["']([^"']+)["']\s*\)/);
		const isParamAnnotated = /@(?:[\w$]+\.)*Param\b/.test(cleanSegment);
		const withoutAnnotations = cleanSegment.replace(/@[\w$.]+(?:\s*\([^)]*\))?\s*/g, '').replace(/\b(?:vararg|noinline|crossinline)\s+/g, '').trim();
		const colonIndex = withoutAnnotations.indexOf(':');
		if (colonIndex < 0) {
			continue;
		}
		const name = withoutAnnotations.slice(0, colonIndex).trim();
		const type = withoutAnnotations.slice(colonIndex + 1).trim();
		if (!name || !type) {
			continue;
		}
		const nameOffset = segmentOffset + Math.max(0, segment.indexOf(name));
		const typeStartOffset = segmentOffset + Math.max(0, segment.indexOf(type));
		results.push({
			name,
			type,
			isParamAnnotated,
			paramName: paramMatch?.[1],
			nameOffset,
			typeStartOffset,
		});
	}
	return results;
}

const KOTLIN_PACKAGE = /^\s*package\s+([\w.]+)/m;
const USE_SITE = '(?:(?:field|get|set|property|param|setparam|receiver|delegate):)?';
const KOTLIN_ENTITY_ANNOTATION = /@(?:(?:field|get|set|property|param|setparam|receiver|delegate):)?(?:[\w$]+\.)*(?:Entity|MappedSuperclass|Embeddable|Document|Table|Id|EmbeddedId)\b/;
const KOTLIN_CLASS_REGEX = /(?:(?:^|\n)\s*(?:@(?:(?:field|get|set|property|param|setparam|receiver|delegate):)?[A-Za-z_][\w$.]*(?:\([^)]*\))?\s*)*)*(?:(?:public|internal|private|open|abstract|final|data)\s+)*class\s+([A-Z]\w*)/g;

function extractBalancedParens(text: string, openIndex: number): { content: string; endIndex: number } | undefined {
	if (text[openIndex] !== '(') {
		return undefined;
	}
	let depth = 1;
	let i = openIndex + 1;
	while (i < text.length && depth > 0) {
		if (text[i] === '(') {
			depth++;
		} else if (text[i] === ')') {
			depth--;
		}
		i++;
	}
	if (depth !== 0) {
		return undefined;
	}
	return { content: text.slice(openIndex + 1, i - 1), endIndex: i };
}

const RELATION_MAP: Record<string, JpaRelation> = {
	OneToOne: 'OneToOne',
	OneToMany: 'OneToMany',
	ManyToOne: 'ManyToOne',
	ManyToMany: 'ManyToMany',
	ElementCollection: 'ElementCollection',
	Embedded: 'Embedded',
	EmbeddedId: 'EmbeddedId',
};

function stripComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
		.replace(/\/\/[^\r\n]*/g, (m) => ' '.repeat(m.length));
}

function lineColAt(text: string, offset: number): { line: number; character: number } {
	let line = 0;
	let lastNewline = -1;
	for (let i = 0; i < offset; i++) {
		if (text.charCodeAt(i) === 10) {
			line++;
			lastNewline = i;
		}
	}
	return { line, character: offset - lastNewline - 1 };
}

function parseKotlinType(rawType: string): { type: string; isCollection: boolean } {
	const cleaned = rawType.replace(/\?/g, '').trim();
	const isCollection = /^(?:List|MutableList|Set|MutableSet|Collection|MutableCollection|Iterable)<.+>$/.test(cleaned);
	return { type: cleaned, isCollection };
}

function extractKotlinProperties(
	rawBody: string,
	fullText: string,
	baseOffset: number,
): EntityProperty[] {
	const properties: EntityProperty[] = [];
	const seen = new Set<string>();
	const propRegex = new RegExp(
		`((?:@${USE_SITE}[A-Za-z_][\\w$.]*(?:\\([^)]*\\))?\\s*)*)(?:(?:private|protected|public|internal|override|lateinit)\\s+)*(?:val|var)\\s+([a-z_$][\\w$]*)\\s*:\\s*([A-Za-z_$][\\w$.?]*(?:\\s*<[^<>]*(?:<[^<>]*>[^<>]*)*>)?\\??)(?=\\s*(?:=|,|\\)|$|\\n|\\/\\/|\\/\\*))`,
		'gm',
	);

	let match: RegExpExecArray | null;
	while ((match = propRegex.exec(rawBody)) !== null) {
		const annotations = match[1] ?? '';
		const name = match[2];
		if (seen.has(name) || new RegExp(`@${USE_SITE}(?:[\\w$]+\\.)*Transient\\b`).test(annotations)) {
			continue;
		}
		seen.add(name);

		const { type, isCollection } = parseKotlinType(match[3]);
		const isId = new RegExp(`@${USE_SITE}(?:[\\w$]+\\.)*(?:Id|EmbeddedId)\\b`).test(annotations);
		const columnName = annotations.match(new RegExp(`@${USE_SITE}(?:[\\w$]+\\.)*Column\\s*\\([^)]*\\bname\\s*=\\s*"([^"]+)"`))?.[1];
		const mongoFieldName = annotations.match(new RegExp(`@${USE_SITE}(?:[\\w$]+\\.)*Field\\s*\\(\\s*(?:value\\s*=\\s*|name\\s*=\\s*)?"([^"]+)"`))?.[1];
		const relationMatch = annotations.match(new RegExp(`@${USE_SITE}(?:[\\w$]+\\.)*(OneToOne|OneToMany|ManyToOne|ManyToMany|ElementCollection|Embedded|EmbeddedId)\\b`))?.[1];
		const relation = relationMatch ? RELATION_MAP[relationMatch] : undefined;
		const mappedBy = annotations.match(/\bmappedBy\s*=\s*"([^"]+)"/)?.[1];
		const fetchMatch = annotations.match(/\bfetch\s*=\s*FetchType\.(EAGER|LAZY)\b/)?.[1] as 'EAGER' | 'LAZY' | undefined;
		const targetEntity = annotations.match(/\btargetEntity\s*=\s*([A-Z]\w*)::class/)?.[1];

		const nameOffset = baseOffset + (match.index ?? 0) + match[0].lastIndexOf(name);
		const loc = lineColAt(fullText, nameOffset);

		properties.push({
			name,
			type,
			isId,
			relation,
			targetEntity,
			mappedBy,
			fetchType: fetchMatch,
			columnName,
			mongoFieldName,
			isCollection,
			location: { line: loc.line, character: loc.character, length: name.length },
		});
	}
	return properties;
}

export function parseKotlinEntityModels<TUri>(
	text: string,
	uri: TUri,
	projectionTypes?: ProjectionTypeInfo<TUri>[],
): EntityInfo<TUri>[] {
	const clean = stripComments(text);
	const packageName = clean.match(KOTLIN_PACKAGE)?.[1];
	const hasModelAnnotation = KOTLIN_ENTITY_ANNOTATION.test(clean);
	if (!hasModelAnnotation && !projectionTypes) {
		return [];
	}

	const entities: EntityInfo<TUri>[] = [];
	let match: RegExpExecArray | null;
	KOTLIN_CLASS_REGEX.lastIndex = 0;

	while ((match = KOTLIN_CLASS_REGEX.exec(clean)) !== null) {
		const fullHeader = match[0];
		const className = match[1];
		const headerStart = match.index ?? 0;
		let cursor = headerStart + fullHeader.length;

		let ctorParams = '';
		let ctorOffset = headerStart;
		const afterName = clean.slice(cursor);
		const parenMatch = afterName.match(/^\s*\(/);
		if (parenMatch) {
			const parenOpen = cursor + parenMatch[0].length - 1;
			const balanced = extractBalancedParens(clean, parenOpen);
			if (balanced) {
				ctorParams = balanced.content;
				ctorOffset = parenOpen + 1;
				cursor = balanced.endIndex;
			}
		}

		const superMatch = clean.slice(cursor).match(/^\s*:\s*([A-Z]\w*)/);
		const superclassName = superMatch?.[1];
		if (superMatch) {
			cursor += superMatch[0].length;
		}

		const isEntity = new RegExp(`@${USE_SITE}(?:[\\w$]+\\.)*(?:Entity|Id|EmbeddedId|Table|MappedSuperclass|Embeddable)\\b`).test(fullHeader)
			|| (hasModelAnnotation && new RegExp(`@${USE_SITE}(?:[\\w$]+\\.)*(?:Id|EmbeddedId)\\b`).test(clean));
		const hasEntityAnnotation = new RegExp(`@${USE_SITE}(?:[\\w$]+\\.)*Entity\\b`).test(fullHeader);
		const isMongoDocument = new RegExp(`@${USE_SITE}(?:[\\w$]+\\.)*Document\\b`).test(fullHeader);
		const isMappedSuperclass = new RegExp(`@${USE_SITE}(?:[\\w$]+\\.)*MappedSuperclass\\b`).test(fullHeader);
		const isEmbeddable = new RegExp(`@${USE_SITE}(?:[\\w$]+\\.)*Embeddable\\b`).test(fullHeader);
		const isFinal = /\bfinal\b/.test(fullHeader) && isEntity && !isMappedSuperclass;
		const entityName = fullHeader.match(/@Entity\s*\(\s*(?:name\s*=\s*)?"([^"]+)"/)?.[1];
		const tableName = fullHeader.match(/@Table\s*\([^)]*\bname\s*=\s*"([^"]+)"/)?.[1];

		if (projectionTypes && !isEntity && !isMongoDocument) {
			projectionTypes.push({
				name: className,
				packageName,
				kind: /\bdata\s+class\b/.test(fullHeader) ? 'record' : 'class',
				uri,
				properties: extractKotlinProperties(ctorParams, text, ctorOffset),
			});
			continue;
		}

		if (!isEntity && !isMongoDocument) {
			continue;
		}

		const braceOpen = clean.indexOf('{', cursor);
		let bodyText = '';
		let bodyOffset = cursor;
		if (braceOpen >= 0 && /^\s*(?:,[^{]*|\s*)$/.test(clean.slice(cursor, braceOpen))) {
			let depth = 1;
			let i = braceOpen + 1;
			while (i < clean.length && depth > 0) {
				if (clean[i] === '{') {
					depth++;
				} else if (clean[i] === '}') {
					depth--;
				}
				i++;
			}
			bodyText = clean.slice(braceOpen + 1, i - 1);
			bodyOffset = braceOpen + 1;
		}

		const ctorProps = ctorParams ? extractKotlinProperties(ctorParams, text, ctorOffset) : [];
		const bodyProps = bodyText ? extractKotlinProperties(bodyText, text, bodyOffset) : [];
		const propMap = new Map<string, EntityProperty>();
		for (const p of [...ctorProps, ...bodyProps]) {
			propMap.set(p.name, p);
		}

		const classNameOffset = headerStart + fullHeader.lastIndexOf(className);
		const loc = lineColAt(text, classNameOffset);

		entities.push({
			name: className,
			entityName,
			tableName,
			packageName,
			uri,
			isEntity: !isMongoDocument,
			hasEntityAnnotation: isMongoDocument ? false : hasEntityAnnotation,
			isMongoDocument,
			isFinal,
			superclassName,
			isMappedSuperclass,
			isEmbeddable,
			properties: [...propMap.values()],
			location: { line: loc.line, character: loc.character, length: className.length },
		});
	}

	return entities;
}
