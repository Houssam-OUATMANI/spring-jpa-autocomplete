import * as vscode from 'vscode';
import {
	discoverEntities,
	extractRepositoryEntityNames,
	extractRepositoryEntityNameAt,
	findEntityProperties,
	getIndexedEntities,
	WorkspaceEntityIndex,
} from '../entityDiscovery';
import { isRepositoryDeclarationHeader, isRepositoryMethodContext, JPA_KEYWORDS } from '../jpaKeywords';
import { createKeywordItem } from '../legacyHelpers';
import { createDerivedQueryCompletions } from '../derivedQuery/queryCompletion';
import { createJpqlCompletions } from '../jpql/jpqlCompletion';
import { resolveSqlDialect } from '../jpql/sqlDialect';
import { isSameOrSharedModule } from '../workspace/moduleResolver';
import { createEntityGraphCompletions } from '../entityGraph/entityGraphSupport';
import { createMongoQueryCompletions, createMongoTemplateCompletions, isMongoRepositoryAt } from '../mongoSupport';

export function registerSpringJpaCompletionProvider(entityIndex: WorkspaceEntityIndex): vscode.Disposable {
	return vscode.languages.registerCompletionItemProvider(
		[{ language: 'java', scheme: 'file' }, { language: 'kotlin', scheme: 'file' }],
		{
			async provideCompletionItems(document, position) {
				const linePrefix = document.lineAt(position.line).text.slice(0, position.character);
				const docText = document.getText();
				const offset = document.offsetAt(position);
				const sourcePrefix = docText.slice(0, offset);
				if (isRepositoryDeclarationHeader(sourcePrefix)) {
					return undefined;
				}
				const repoEntityNames = extractRepositoryEntityNames(docText);
				let entities = getIndexedEntities(document);
				const hasMissingRepoEntity = repoEntityNames.some(
					(name) => !entities.some((e) => e.name.toLowerCase() === name.toLowerCase() && isSameOrSharedModule(e.uri, document.uri)),
				);
				if (entities.length === 0 || hasMissingRepoEntity || !entityIndex.isReady()) {
					entities = await discoverEntities(document);
				}

				const repoEntityAtCursor = extractRepositoryEntityNameAt(docText, offset);
				if (repoEntityAtCursor && !entities.some((e) => e.name.toLowerCase() === repoEntityAtCursor.toLowerCase() && isSameOrSharedModule(e.uri, document.uri))) {
					const discovered = await entityIndex.discoverMissingEntity(repoEntityAtCursor, document.uri);
					if (discovered) {
						entities = getIndexedEntities(document);
					}
				}

				if (/\b(?:Reactive)?MongoTemplate\b/.test(docText) && /\bCriteria\s*\.\s*where\s*\(/.test(docText)) {
					const mongoTemplateItems = createMongoTemplateCompletions(document, position, entities);
					if (mongoTemplateItems && mongoTemplateItems.length > 0) {
						return mongoTemplateItems;
					}
				}

				// A. EntityGraph completion
				if (/@EntityGraph\b/.test(docText)) {
					const entityGraphItems = createEntityGraphCompletions(document, position, entities.filter((entity) => !entity.isMongoDocument));
					if (entityGraphItems && entityGraphItems.length > 0) {
						return entityGraphItems;
					}
				}

				if (/@(?:Query|Aggregation)\s*\(/.test(docText) && /\b(?:MongoRepository|ReactiveMongoRepository)\s*</.test(docText)) {
					const mongoQueryItems = createMongoQueryCompletions(document, position, entities);
					if (mongoQueryItems && mongoQueryItems.length > 0) {
						return mongoQueryItems;
					}
				}

				// B. JPQL Completion inside @Query
				if (/@(?:Query|NativeQuery)\s*\(/.test(docText) && !isMongoRepositoryAt(docText, offset)) {
					const hasNativeQuery = /@NativeQuery\b|nativeQuery\s*=\s*true/.test(docText);
					const sqlDialect = hasNativeQuery ? await resolveSqlDialect(document, false) : 'generic';
					const jpaEntities = entities.filter((entity) => !entity.isMongoDocument);
					const jpqlItems = createJpqlCompletions(document, position, jpaEntities, sqlDialect, () => entityIndex.getProjectionTypesForDocument(document));
					if (jpqlItems && jpqlItems.length > 0) {
						return jpqlItems;
					}
				}

				if (!isRepositoryMethodContext(sourcePrefix)) {
					return undefined;
				}

				// C. Derived Query & Keyword Completion
				const properties = findEntityProperties(docText, entities, repoEntityAtCursor ?? extractRepositoryEntityNameAt(docText, offset), document.uri);
				const queryBackend = isMongoRepositoryAt(docText, offset) ? 'mongo' : 'jpa';
				const derivedItems = createDerivedQueryCompletions(linePrefix, properties, position, queryBackend);
				if (derivedItems.length > 0) {
					return derivedItems;
				}

				const word = linePrefix.match(/[A-Za-z]*$/)?.[0] ?? '';
				const afterBy = /\b(?:find|read|get|query|search|stream|count|exists|delete|remove)\w*By\w+$/.test(linePrefix);
				const replacementRange = new vscode.Range(
					new vscode.Position(position.line, afterBy ? position.character : position.character - word.length),
					position,
				);

				const items: vscode.CompletionItem[] = JPA_KEYWORDS
					.filter((keyword) => afterBy ? keyword.kind !== 'prefix' : keyword.label.toLowerCase().startsWith(word.toLowerCase()))
					.map((keyword) => createKeywordItem(keyword, word, replacementRange));

				for (const property of properties) {
					if (word.length === 0 || property.name.toLowerCase().startsWith(word.toLowerCase())) {
						const item = new vscode.CompletionItem(property.name, vscode.CompletionItemKind.Field);
						item.detail = `Entity property: ${property.type}`;
						item.textEdit = vscode.TextEdit.replace(
							replacementRange,
							property.name[0].toUpperCase() + property.name.slice(1),
						);
						items.push(item);
					}
				}

				return items;
			},
		},
		'.', ':', ' ',
	);
}
