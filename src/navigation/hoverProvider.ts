import * as vscode from 'vscode';
import { createEntityLookup, discoverEntities, extractRepositoryEntityNames, extractRepositoryEntityNameAt, findEntityProperties, resolveEntityPropertyPathWithOwner, WorkspaceEntityIndex } from '../entityDiscovery';
import { isSameOrSharedModule } from '../workspace/moduleResolver';
import { extractAllJpqlQueries } from '../jpql/jpqlParser';
import { getJpqlDocumentation } from '../jpql/jpqlDocumentation';
import { getMongoOperatorAt, isMongoRepositoryAt, MONGO_REPOSITORY_TYPES } from '../mongoSupport';
import { formatMongoOperatorDocumentation, getMongoOperatorDocumentation } from '../mongoQueryLanguage';
import { parseDerivedMethodName } from '../derivedQuery/queryParser';
import { convertDerivedQueryToJpql } from '../derivedQuery/queryToJpql';
import { convertDerivedQueryToMongoQuery } from '../derivedQuery/queryToMongo';
import { parseJavaParameters } from '../javaParsing';
import { parseKotlinParameters } from '../kotlin/kotlinParser';

export class SpringJpaHoverProvider implements vscode.HoverProvider {
	public async provideHover(
		document: vscode.TextDocument,
		position: vscode.Position,
		_token: vscode.CancellationToken,
	): Promise<vscode.Hover | undefined> {
		const isJava = document.languageId === 'java' || document.languageId === 'kotlin' || document.uri.path.endsWith('.java') || document.uri.path.endsWith('.kt');
		if (!isJava) {
			return undefined;
		}
		const index = WorkspaceEntityIndex.getInstance();
		await index.ensureInitialized();
		let entities = index.getEntitiesForDocument(document);
		const repoEntityNames = extractRepositoryEntityNames(document.getText());
		const hasMissingRepoEntity = repoEntityNames.some(
			(name) => !entities.some((e) => e.name.toLowerCase() === name.toLowerCase() && isSameOrSharedModule(e.uri, document.uri))
		);
		if (entities.length === 0 || hasMissingRepoEntity) {
			entities = await discoverEntities(document);
		}
		const offset = document.offsetAt(position);
		const docText = document.getText();
		if (/@(?:Query|Aggregation)\s*\(/.test(docText) && MONGO_REPOSITORY_TYPES.test(docText)) {
			const mongoOperator = getMongoOperatorAt(docText, offset, entities);
			if (mongoOperator) {
				const documentation = getMongoOperatorDocumentation(mongoOperator.name);
				if (documentation) {
					const range = new vscode.Range(document.positionAt(mongoOperator.startOffset), document.positionAt(mongoOperator.endOffset));
					return new vscode.Hover(new vscode.MarkdownString(formatMongoOperatorDocumentation(documentation)), range);
				}
			}
		}

		const wordRange = document.getWordRangeAtPosition(position);
		if (!wordRange) {
			return undefined;
		}

		const word = document.getText(wordRange);
		let entity = entities.find((candidate) => candidate.name.toLowerCase() === word.toLowerCase() && isSameOrSharedModule(candidate.uri, document.uri))
			?? entities.find((candidate) => candidate.name.toLowerCase() === word.toLowerCase());
		if (!entity && repoEntityNames.some((n) => n.toLowerCase() === word.toLowerCase())) {
			entity = await index.discoverMissingEntity(word, document.uri);
		}
		if (entity) {
			return new vscode.Hover(new vscode.MarkdownString(`**JPA entity** ${entity.name}\n\n${entity.properties.length} properties\n\n${entity.uri.fsPath}`), wordRange);
		}

		const query = /@(Query|NativeQuery)\s*\(/.test(docText)
			? extractAllJpqlQueries(docText, entities).find(
				(candidate) => offset >= candidate.queryStartOffset && offset <= candidate.queryEndOffset,
			)
			: undefined;
		if (query) {
			const compoundDocumentation = findCompoundJpqlDocumentation(query.queryContent, query.queryStartOffset, offset);
			const jpqlDocumentation = compoundDocumentation?.documentation ?? getJpqlDocumentation(word);
			if (jpqlDocumentation) {
				const documentationRange = compoundDocumentation
					? new vscode.Range(document.positionAt(compoundDocumentation.startOffset), document.positionAt(compoundDocumentation.endOffset))
					: wordRange;
				return new vscode.Hover(new vscode.MarkdownString(formatJpqlDocumentation(jpqlDocumentation)), documentationRange);
			}
			const access = query.propertyAccesses.find((candidate) => offset >= candidate.startOffset && offset <= candidate.endOffset);
			if (access) {
				const entityName = query.aliases.get(access.alias);
				const target = createEntityLookup(entities, query.repositoryPackage).get(entityName?.toLowerCase() ?? '');
				const resolved = target && resolveEntityPropertyPathWithOwner(target, access.property, createEntityLookup(entities, query.repositoryPackage));
				if (resolved) {
					return new vscode.Hover(new vscode.MarkdownString(formatProperty(resolved.property.name, resolved.property.type, resolved.property.relation, resolved.owner.name)), wordRange);
				}
			}
		}

		const derivedPreview = createDerivedQueryHover(docText, offset, word, wordRange, entities);
		if (derivedPreview) {
			return derivedPreview;
		}

		const properties = findEntityProperties(document.getText(), entities);
		const property = properties.find((candidate) => candidate.name.toLowerCase() === word.toLowerCase());
		if (property) {
			return new vscode.Hover(new vscode.MarkdownString(formatProperty(property.name, property.type, property.relation)), wordRange);
		}
		return undefined;
	}
}

function createDerivedQueryHover(
	docText: string,
	offset: number,
	word: string,
	wordRange: vscode.Range,
	entities: readonly import('../entityModel').EntityInfo[],
): vscode.Hover | undefined {
	if (!parseDerivedMethodName(word)) {
		return undefined;
	}
	const repoEntityName = extractRepositoryEntityNameAt(docText, offset);
	if (!repoEntityName) {
		return undefined;
	}
	const escapedWord = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const searchWindow = docText.slice(Math.max(0, offset - 200), Math.min(docText.length, offset + 400));
	const javaSigRegex = new RegExp(`\\b([\\w$<>?[\\]\\s]+?)\\s+${escapedWord}\\s*\\(([\\s\\S]*?)\\)\\s*(?:throws\\s+[\\w$.,\\s]+)?;`);
	const kotlinSigRegex = new RegExp(`\\b(?:suspend\\s+)?fun\\s+${escapedWord}\\s*\\(([\\s\\S]*?)\\)(?:\\s*:\\s*([^\\n{=;]+))?`);
	const javaMatch = searchWindow.match(javaSigRegex);
	const kotlinMatch = !javaMatch ? searchWindow.match(kotlinSigRegex) : null;
	const sigMatch = javaMatch ?? kotlinMatch;
	const returnType = kotlinMatch ? (kotlinMatch[2]?.trim() ?? 'Unit') : (javaMatch?.[1]?.trim() ?? 'Object');
	const paramsText = kotlinMatch ? kotlinMatch[1] : (javaMatch?.[2] ?? '');
	const parameters = (kotlinMatch ? parseKotlinParameters(paramsText) : parseJavaParameters(paramsText)).map(({ name, type }) => ({ name, type }));
	const signature = {
		rawText: sigMatch?.[0] ?? `${word}()`,
		returnType,
		methodName: word,
		entityName: repoEntityName,
		parameters,
		startOffset: offset,
		endOffset: offset + word.length,
	};

	if (isMongoRepositoryAt(docText, offset)) {
		const mongoPreview = convertDerivedQueryToMongoQuery(signature, repoEntityName, entities, docText);
		if (mongoPreview) {
			const opts = mongoPreview.annotationOptions.length > 0 ? ` (${mongoPreview.annotationOptions.join(', ')})` : '';
			return new vscode.Hover(
				new vscode.MarkdownString(`**Spring Data MongoDB Derived Query**${opts}\n\nEquivalent \`@Query\` :\n\`\`\`json\n${mongoPreview.mongoQuery}\n\`\`\``),
				wordRange,
			);
		}
		return undefined;
	}

	const jpqlPreview = convertDerivedQueryToJpql(signature, repoEntityName, entities);
	if (!jpqlPreview) {
		return undefined;
	}
	return new vscode.Hover(
		new vscode.MarkdownString(`**Spring Data JPA Derived Query**\n\nRequête JPQL équivalente :\n\`\`\`sql\n${jpqlPreview.jpqlQuery}\n\`\`\``),
		wordRange,
	);
}

function findCompoundJpqlDocumentation(
	queryContent: string,
	queryStartOffset: number,
	documentOffset: number,
): { documentation: ReturnType<typeof getJpqlDocumentation>; startOffset: number; endOffset: number } | undefined {
	// Multi-word JOIN variants (LEFT OUTER JOIN, INNER JOIN, etc.)
	for (const match of queryContent.matchAll(/\b(LEFT(?:\s+OUTER)?|INNER|RIGHT|FULL|CROSS)\s+JOIN\b/gi)) {
		const startOffset = queryStartOffset + (match.index ?? 0);
		const endOffset = startOffset + match[0].length;
		if (documentOffset >= startOffset && documentOffset <= endOffset) {
			return { documentation: getJpqlDocumentation(match[0]), startOffset, endOffset };
		}
	}
	// CASE … END: highlight the full block when hovering any of its keywords
	const casePattern = /\bCASE\b[\s\S]*?\bEND\b/gi;
	for (const match of queryContent.matchAll(casePattern)) {
		const blockStart = queryStartOffset + (match.index ?? 0);
		const blockEnd = blockStart + match[0].length;
		if (documentOffset < blockStart || documentOffset > blockEnd) {
			continue;
		}
		// Find the exact keyword the cursor is on within the block
		const relativeOffset = documentOffset - blockStart;
		const kwPattern = /\b(CASE|WHEN|THEN|ELSE|END)\b/gi;
		for (const kw of match[0].matchAll(kwPattern)) {
			const kwStart = blockStart + (kw.index ?? 0);
			const kwEnd = kwStart + kw[0].length;
			if (documentOffset >= kwStart && documentOffset <= kwEnd) {
				return { documentation: getJpqlDocumentation(kw[1]), startOffset: blockStart, endOffset: blockEnd };
			}
			void relativeOffset; // consumed above
		}
	}
	return undefined;
}

function formatProperty(name: string, type: string, relation?: string, entityName?: string): string {
	const relationText = relation ? `\n\nRelation JPA: ${relation}` : '';
	const ownerText = entityName ? `\n\nEntité: ${entityName}` : '';
	return `**JPA property** ${name}\n\nType: ${type}${relationText}${ownerText}`;
}

function formatJpqlDocumentation(documentation: ReturnType<typeof getJpqlDocumentation>): string {
	if (!documentation) {
		return '';
	}
	return `**JPQL ${documentation.kind}**\n\n### ${documentation.title}\n${documentation.description}\n\n**Syntaxe**\n\`${documentation.syntax}\`\n\n**Exemple**\n\`${documentation.useCase}\``;
}
