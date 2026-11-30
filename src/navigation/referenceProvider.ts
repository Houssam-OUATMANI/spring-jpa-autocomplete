import * as vscode from 'vscode';
import { extractRepositoryEntityNameAt, WorkspaceEntityIndex } from '../entityDiscovery';
import { extractAllJpqlQueries } from '../jpql/jpqlParser';
import { parseDerivedMethodName } from '../derivedQuery/queryParser';
import { findMongoFieldAccesses, findMongoTemplateFieldAccesses, getMongoRepositoryRanges, MONGO_REPOSITORY_TYPES } from '../mongoSupport';
import { isSameOrSharedModule } from '../workspace/moduleResolver';

export class SpringJpaReferenceProvider implements vscode.ReferenceProvider {
	public async provideReferences(
		document: vscode.TextDocument,
		position: vscode.Position,
		_context: vscode.ReferenceContext,
		_token: vscode.CancellationToken,
	): Promise<vscode.Location[]> {
		const isJava = document.languageId === 'java' || document.languageId === 'kotlin' || document.uri.path.endsWith('.java') || document.uri.path.endsWith('.kt');
		if (!isJava) {
			return [];
		}
		const index = WorkspaceEntityIndex.getInstance();
		await index.ensureInitialized();
		const allEntities = index.getEntitiesForDocument(document);

		const wordRange = document.getWordRangeAtPosition(position);
		if (!wordRange) {
			return [];
		}
		const word = document.getText(wordRange);

		// 1. Check if the cursor is on an entity property in an indexed entity
		const currentEntities = index.getEntitiesForUri(document.uri);
		const entity = currentEntities.find((e) =>
			e.properties.some((p) => p.name.toLowerCase() === word.toLowerCase()),
		);
		if (!entity) {
			return [];
		}
		const property = entity.properties.find((p) => p.name.toLowerCase() === word.toLowerCase())!;

		const references: vscode.Location[] = [];

		// Add property definition location itself
		if (property.location) {
			const defPos = new vscode.Position(property.location.line, property.location.character);
			references.push(new vscode.Location(document.uri, new vscode.Range(defPos, new vscode.Position(property.location.line, property.location.character + property.name.length))));
		}

		// Search across candidate repository and open documents in workspace
		const candidateDocs = await index.getCandidateDocuments();
		for (const doc of candidateDocs) {
			const isDocJava = doc.languageId === 'java' || doc.uri.path.endsWith('.java');
			if (!isDocJava || (doc.uri.toString() !== document.uri.toString() && !isSameOrSharedModule(doc.uri, document.uri))) {
				continue;
			}
			const text = doc.getText();

			const hasMongoRepo = MONGO_REPOSITORY_TYPES.test(text) && /@(?:Query|Aggregation)\s*\(/.test(text);
			const hasMongoTemplate = /\b(?:Reactive)?MongoTemplate\b/.test(text) && /\bCriteria\s*\.\s*where\s*\(/.test(text);
			if (hasMongoRepo || hasMongoTemplate) {
				const accesses = [
					...(hasMongoRepo ? findMongoFieldAccesses(text, allEntities) : []),
					...(hasMongoTemplate ? findMongoTemplateFieldAccesses(text, allEntities) : []),
				];
				for (const access of accesses) {
					if (access.entity.uri.toString() === entity.uri.toString()
						&& access.property.name.toLowerCase() === property.name.toLowerCase()) {
						references.push(new vscode.Location(
							doc.uri,
							new vscode.Range(doc.positionAt(access.startOffset), doc.positionAt(access.endOffset)),
						));
					}
				}
			}

			// Check JPQL queries
			if (/@(Query|NativeQuery)\s*\(/.test(text)) {
				const jpqlQueries = extractAllJpqlQueries(text, allEntities);
				const mongoRanges = hasMongoRepo ? getMongoRepositoryRanges(text) : [];
				for (const query of jpqlQueries) {
					if (mongoRanges.some(r => query.queryStartOffset >= r.start && query.queryStartOffset <= r.end)) {
						continue;
					}
					for (const access of query.propertyAccesses) {
						const targetEntity = query.aliases.get(access.alias);
						if (targetEntity && targetEntity.toLowerCase() === entity.name.toLowerCase()) {
							if (access.property.toLowerCase() === property.name.toLowerCase()) {
								const start = doc.positionAt(access.startOffset);
								const end = doc.positionAt(access.endOffset);
								references.push(new vscode.Location(doc.uri, new vscode.Range(start, end)));
							}
						}
					}
				}
			}

			// Check derived query repository methods
			const isRepo = /\b(?:JpaRepository|MongoRepository|ReactiveMongoRepository|ReactiveCrudRepository|CrudRepository|ListCrudRepository|PagingAndSortingRepository|JpaSpecificationExecutor)\s*<\s*([A-Z]\w*)/.test(text);
			if (isRepo) {
				const methodRegex = /\b(?:find|read|get|query|search|stream|count|exists|delete|remove)\w*By[A-Za-z0-9_]+/g;
				let match: RegExpExecArray | null;
				while ((match = methodRegex.exec(text)) !== null) {
					const startOffset = match.index;
					const repoEntityName = extractRepositoryEntityNameAt(text, startOffset);
					if (repoEntityName?.toLowerCase() !== entity.name.toLowerCase()) {
						continue;
					}

					const parsed = parseDerivedMethodName(match[0]);
					if (!parsed) {
						continue;
					}

					for (const predicate of parsed.predicates) {
						const cleaned = predicate.propertyName.replace(/_/g, '').toLowerCase();
						if (cleaned === property.name.toLowerCase()) {
							const predStartOffset = startOffset + predicate.startOffset;
							const start = doc.positionAt(predStartOffset);
							const end = doc.positionAt(predStartOffset + predicate.propertyName.length);
							references.push(new vscode.Location(doc.uri, new vscode.Range(start, end)));
						}
					}
				}
			}
		}

		return references;
	}
}
