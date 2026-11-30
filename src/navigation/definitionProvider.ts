import * as vscode from 'vscode';
import { createEntityLookup, discoverEntities, extractRepositoryEntityNames, extractRepositoryEntityNameAt, findEntityProperties, resolveEntityPropertyPathWithOwner, WorkspaceEntityIndex } from '../entityDiscovery';
import { isSameOrSharedModule } from '../workspace/moduleResolver';
import { extractAllJpqlQueries } from '../jpql/jpqlParser';
import { parseDerivedMethodName } from '../derivedQuery/queryParser';
import { findMongoFieldAt, findMongoTemplateFieldAccesses, isMongoRepositoryAt, MONGO_REPOSITORY_TYPES } from '../mongoSupport';

export class SpringJpaDefinitionProvider implements vscode.DefinitionProvider {
	public async provideDefinition(
		document: vscode.TextDocument,
		position: vscode.Position,
		token: vscode.CancellationToken,
	): Promise<vscode.Definition | undefined> {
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
		const repositoryPackage = document.getText().match(/\bpackage\s+([\w.]+)\s*;/)?.[1];
		const entityMap = createEntityLookup(entities, repositoryPackage, document.getText(), document.uri);

		const lineText = document.lineAt(position.line).text;
		const wordRange = document.getWordRangeAtPosition(position);
		if (!wordRange) {
			return undefined;
		}
		const word = document.getText(wordRange);

		// 1. Navigation from Repository generic: JpaRepository<User, Long>
		const genericMatch = lineText.match(/\b(?:JpaRepository|MongoRepository|ReactiveMongoRepository|CrudRepository|ReactiveCrudRepository|ListCrudRepository|PagingAndSortingRepository)\s*<\s*([A-Z]\w*)/);
		if (genericMatch && genericMatch[1] === word) {
			let targetEntity = entityMap.get(word.toLowerCase());
			if (!targetEntity) {
				targetEntity = await index.discoverMissingEntity(word, document.uri);
			}
			if (targetEntity) {
				return new vscode.Location(targetEntity.uri, new vscode.Position(0, 0));
			}
		}

		// 2. Navigation inside @Query
		const docText = document.getText();
		const offset = document.offsetAt(position);
		const hasMongoRepo = MONGO_REPOSITORY_TYPES.test(docText) && /@(?:Query|Aggregation)\s*\(/.test(docText);
		const hasMongoTemplate = /\b(?:Reactive)?MongoTemplate\b/.test(docText) && /\bCriteria\s*\.\s*where\s*\(/.test(docText);

		let mongoFieldLocation = hasMongoRepo ? findMongoFieldAt(docText, offset, entities) : undefined;
		if (!mongoFieldLocation && hasMongoTemplate) {
			mongoFieldLocation = findMongoTemplateFieldAccesses(docText, entities).find((field) =>
				offset >= field.startOffset && offset <= field.endOffset,
			);
		}
		if (mongoFieldLocation?.property.location) {
			return new vscode.Location(
				mongoFieldLocation.entity.uri,
				new vscode.Position(mongoFieldLocation.property.location.line, mongoFieldLocation.property.location.character),
			);
		}
		const hasJpql = /@(Query|NativeQuery)\s*\(/.test(docText);
		const jpqlQueries = hasJpql ? extractAllJpqlQueries(docText, entities) : [];
		const activeQuery = (hasMongoRepo && isMongoRepositoryAt(docText, offset)) ? undefined : jpqlQueries.find(
			(q) => offset >= q.queryStartOffset && offset <= q.queryEndOffset,
		);

		if (activeQuery) {
			const positionalParam = activeQuery.positionalParameters.find(
				(parameter) => offset >= parameter.startOffset && offset <= parameter.endOffset,
			);
			if (positionalParam && activeQuery.methodSignature) {
				const methodParam = activeQuery.methodSignature.parameters[positionalParam.index - 1];
				if (methodParam) {
					return new vscode.Location(document.uri, document.positionAt(methodParam.startOffset));
				}
			}

			// Check if clicking on named parameter :param
			const param = activeQuery.namedParameters.find(
				(p) => offset >= p.startOffset && offset <= p.endOffset,
			);
			if (param && activeQuery.methodSignature) {
				const methodParam = activeQuery.methodSignature.parameters.find(
					(mp) => (mp.paramName ?? mp.name).toLowerCase() === param.name.toLowerCase(),
				);
				if (methodParam) {
					const pos = document.positionAt(methodParam.startOffset);
					return new vscode.Location(document.uri, pos);
				}
			}

			// Check if clicking on alias property: u.email
			const propAccess = activeQuery.propertyAccesses.find(
				(pa) => offset >= pa.startOffset && offset <= pa.endOffset,
			);
			if (propAccess) {
				const entityName = activeQuery.aliases.get(propAccess.alias);
				if (entityName) {
					const entity = entityMap.get(entityName.toLowerCase());
					if (entity) {
						const resolved = resolveEntityPropertyPathWithOwner(entity, propAccess.property, entityMap);
						if (resolved?.property.location) {
							return new vscode.Location(
								resolved.owner.uri,
								new vscode.Position(resolved.property.location.line, resolved.property.location.character),
							);
						}
					}
				}
			}
		}

		// 3. Navigation inside Derived Query method: findByEmailAndActive
		const methodRegex = /\b(?:find|read|get|query|search|stream|count|exists|delete|remove)\w*By[A-Za-z_]+/g;
		let methodMatch: RegExpExecArray | null;
		while ((methodMatch = methodRegex.exec(lineText)) !== null) {
			const methodStart = methodMatch.index;
			const methodEnd = methodMatch.index + methodMatch[0].length;

			if (position.character >= methodStart && position.character <= methodEnd) {
				const methodName = methodMatch[0];
				const parsed = parseDerivedMethodName(methodName);
				if (!parsed) {
					break;
				}

				// Find which entity this repository manages
				const repoEntityMatch = docText.match(/\b(?:JpaRepository|MongoRepository|ReactiveMongoRepository|CrudRepository|ReactiveCrudRepository|ListCrudRepository)\s*<\s*([A-Z]\w*)/);
				const targetEntityName = repoEntityMatch ? repoEntityMatch[1] : undefined;
				const targetEntity = targetEntityName ? entityMap.get(targetEntityName.toLowerCase()) : entities[0];

				if (!targetEntity) {
					break;
				}

				const offsetInMethod = position.character - methodStart;
				const predicate = parsed.predicates.find(
					(p) => offsetInMethod >= p.startOffset && offsetInMethod <= p.endOffset,
				);

				if (predicate) {
					// Match property in target entity
					const cleanedPropName = predicate.propertyName.replace(/_/g, '').toLowerCase();
					const accessibleProperties = findEntityProperties(docText, entities, extractRepositoryEntityNameAt(docText, methodStart));
					const prop = accessibleProperties.find(
						(p) => p.name.replace(/_/g, '').toLowerCase() === cleanedPropName,
					);
					if (prop && prop.location) {
						return new vscode.Location(
							targetEntity.uri,
							new vscode.Position(prop.location.line, prop.location.character),
						);
					}
				}
			}
		}

		return undefined;
	}
}
