import * as vscode from 'vscode';
import {
	discoverEntities,
	extractRepositoryEntityNameAt,
	findEntityProperties,
	isExcludedJavaUri,
	WorkspaceEntityIndex,
} from '../entityDiscovery';
import { validateDerivedMethodSignature, MethodSignatureInfo } from '../derivedQuery/queryValidator';
import { extractAllJpqlQueries } from '../jpql/jpqlParser';
import { validateJpql } from '../jpql/jpqlValidator';
import { loadMigrationSchema } from '../jpql/migrationSchema';
import { maskJavaSource, parseJavaParameters } from '../javaParsing';
import { parseKotlinParameters } from '../kotlin/kotlinParser';
import { validateJpaEntities } from '../entityValidator';
import { validateEntityGraphs } from '../entityGraph/entityGraphSupport';
import { getMongoRepositoryRanges, validateMongoQueries, validateMongoTemplateQueries } from '../mongoSupport';

export type DiagnosticDisplayMode = 'all' | 'errors' | 'warnings' | 'off';

export function shouldDisplayDiagnostic(mode: DiagnosticDisplayMode, severity: 'error' | 'warning'): boolean {
	return mode === 'all' || (mode === 'errors' && severity === 'error') || (mode === 'warnings' && severity === 'warning');
}

export function isJavaDocument(document: vscode.TextDocument): boolean {
	return document.languageId === 'java'
		|| document.languageId === 'kotlin'
		|| document.uri.path.endsWith('.java')
		|| document.uri.path.endsWith('.kt');
}

export function hasJpaDiagnosticTargets(text: string): boolean {
	return /\b(?:JpaRepository|MongoRepository|ReactiveMongoRepository|CrudRepository|ReactiveCrudRepository|ListCrudRepository|PagingAndSortingRepository|JpaSpecificationExecutor|(?:Reactive)?MongoTemplate)\s*[<.\s]/.test(text)
		|| /\bCriteria\s*\.\s*where\s*\(/.test(text)
		|| /@(Query|NativeQuery|Aggregation|EntityGraph)\s*\(/.test(text)
		|| /@(?:(?:field|get|set|property|param|setparam|receiver|delegate):)?(?:Entity|Document|MappedSuperclass|Embeddable|Id|EmbeddedId)\b/.test(text);
}

export interface DiagnosticsController {
	isExcludedJavaDocument(document: vscode.TextDocument): boolean;
	refreshJavaDiagnostics(document: vscode.TextDocument): Promise<void>;
	scheduleJavaDiagnostics(document: vscode.TextDocument, cascade?: boolean): void;
	scheduleWorkspaceJavaDiagnostics(exceptUri?: string): void;
	indexJavaDocument(document: vscode.TextDocument, persist?: boolean, cascade?: boolean): Promise<boolean>;
	dispose(): void;
}

export function createDiagnosticsController(
	diagnostics: vscode.DiagnosticCollection,
	entityIndex: WorkspaceEntityIndex,
	output: vscode.OutputChannel,
): DiagnosticsController {
	const diagnosticTimers = new Map<string, ReturnType<typeof setTimeout>>();

	const isExcludedJavaDocument = (document: vscode.TextDocument) => isExcludedJavaUri(
		document.uri,
		vscode.workspace.getConfiguration('springJpa').get<boolean>('includeTestSources', true),
	);

	const refreshJavaDiagnostics = async (document: vscode.TextDocument) => {
		if (!isJavaDocument(document)) {
			return;
		}
		if (isExcludedJavaDocument(document)) {
			diagnostics.delete(document.uri);
			return;
		}

		const started = Date.now();
		const documentDiagnostics: vscode.Diagnostic[] = [];
		const docText = document.getText();
		const derivedMode = vscode.workspace.getConfiguration('springJpa').get<DiagnosticDisplayMode>('diagnostics.derivedQueries', 'all');
		const jpqlMode = vscode.workspace.getConfiguration('springJpa').get<DiagnosticDisplayMode>('diagnostics.jpql', 'all');
		const mongoMode = vscode.workspace.getConfiguration('springJpa').get<DiagnosticDisplayMode>('diagnostics.mongoQueries', 'all');
		const hasMongoRepository = /\b(?:MongoRepository|ReactiveMongoRepository)\s*</.test(docText);
		const hasJpaRepository = /\b(?:JpaRepository|CrudRepository|ReactiveCrudRepository|CoroutineCrudRepository|ListCrudRepository|PagingAndSortingRepository|JpaSpecificationExecutor)\s*</.test(docText);

		const isRepo = derivedMode !== 'off'
			&& /\b(?:JpaRepository|MongoRepository|ReactiveMongoRepository|CrudRepository|ReactiveCrudRepository|CoroutineCrudRepository|ListCrudRepository|PagingAndSortingRepository|JpaSpecificationExecutor)\s*<\s*[A-Z]\w*/.test(docText);
		const hasJpqlQueries = jpqlMode !== 'off'
			&& /@(Query|NativeQuery)\s*\(/.test(docText)
			&& (!hasMongoRepository || hasJpaRepository);
		const hasMongoQueries = mongoMode !== 'off' && /@(Query|Aggregation)\s*\(/.test(docText) && hasMongoRepository;
		const hasMongoTemplate = mongoMode !== 'off' && /\b(?:Reactive)?MongoTemplate\b/.test(docText) && /\bCriteria\s*\.\s*where\s*\(/.test(docText);
		const hasEntityGraphs = jpqlMode !== 'off' && /@EntityGraph\s*\(/.test(docText);
		const hasEntities = derivedMode !== 'off' && /@(?:(?:field|get|set|property|param|setparam|receiver|delegate):)?(?:[\w$]+\.)*(?:Entity|MappedSuperclass|Embeddable|Table|Id|EmbeddedId)\b/.test(docText);
		if (!isRepo && !hasJpqlQueries && !hasMongoQueries && !hasMongoTemplate && !hasEntities && !hasEntityGraphs) {
			diagnostics.set(document.uri, documentDiagnostics);
			return;
		}

		const entities = await discoverEntities(document);

		if (isRepo) {
			const isKotlin = document.languageId === 'kotlin' || document.uri.path.endsWith('.kt');
			const maskedDocText = maskJavaSource(docText);
			const methodRegex = isKotlin
				? /\b(?:suspend\s+)?fun\s+((?:find|read|get|query|search|stream|count|exists|delete|remove)\w*By[A-Za-z0-9_]+)\s*\(([\s\S]*?)\)(?:\s*:\s*([^\n{=;]+))?/g
				: /\b([\w$<>?[\]\s]+?)\s+((?:find|read|get|query|search|stream|count|exists|delete|remove)\w*By[A-Za-z0-9_]+)\s*\(([\s\S]*?)\)\s*(?:throws\s+[\w$.,\s]+)?;/g;
			let methodMatch: RegExpExecArray | null;
			const knownEntityNames = entities
				.filter((entity) => entity.isEntity || entity.isMongoDocument)
				.flatMap((entity) => [entity.name, entity.entityName].filter((name): name is string => Boolean(name)));
			const propertiesByEntity = new Map<string | undefined, ReturnType<typeof findEntityProperties>>();

			while ((methodMatch = methodRegex.exec(docText)) !== null) {
				const startOffset = methodMatch.index;
				const prevDelim = Math.max(
					maskedDocText.lastIndexOf(';', startOffset),
					maskedDocText.lastIndexOf('{', startOffset),
					maskedDocText.lastIndexOf('}', startOffset),
				);
				const methodPrefix = docText.slice(prevDelim >= 0 ? prevDelim : 0, startOffset);
				if (/@(?:[\w$]+\.)*(?:Query|NativeQuery|Procedure)\b/.test(methodPrefix)) {
					continue;
				}

				const fullText = methodMatch[0];
				const returnType = isKotlin ? (methodMatch[3]?.trim() ?? 'Unit') : methodMatch[1].trim();
				const methodName = isKotlin ? methodMatch[1] : methodMatch[2];
				const paramsText = isKotlin ? methodMatch[2] : methodMatch[3];
				const endOffset = methodMatch.index + fullText.length;
				const repositoryEntityName = extractRepositoryEntityNameAt(docText, startOffset);

				let properties = propertiesByEntity.get(repositoryEntityName);
				if (!properties) {
					properties = findEntityProperties(docText, entities, repositoryEntityName, document.uri);
					propertiesByEntity.set(repositoryEntityName, properties);
				}
				const parameters = (isKotlin ? parseKotlinParameters(paramsText) : parseJavaParameters(paramsText))
					.map(({ name, type }) => ({ name, type }));
				const sig: MethodSignatureInfo = {
					rawText: fullText,
					returnType,
					methodName,
					entityName: repositoryEntityName,
					knownEntityNames,
					parameters,
					startOffset,
					endOffset,
				};

				for (const d of validateDerivedMethodSignature(sig, properties)) {
					if (!shouldDisplayDiagnostic(derivedMode, d.severity)) {
						continue;
					}
					const diagnostic = new vscode.Diagnostic(
						new vscode.Range(document.positionAt(d.startOffset), document.positionAt(d.endOffset)),
						d.message,
						d.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning,
					);
					diagnostic.source = 'spring-jpa';
					if (d.code) {
						diagnostic.code = d.code;
					}
					if (d.missingParam) {
						(diagnostic as vscode.Diagnostic & { missingParam?: typeof d.missingParam }).missingParam = d.missingParam;
					}
					if (d.missingParams) {
						(diagnostic as vscode.Diagnostic & { missingParams?: typeof d.missingParams }).missingParams = d.missingParams;
					}
					if (d.expectedReturnType) {
						(diagnostic as vscode.Diagnostic & { expectedReturnType?: string }).expectedReturnType = d.expectedReturnType;
					}
					if (d.suggestedProperty) {
						(diagnostic as vscode.Diagnostic & { suggestedProperty?: string }).suggestedProperty = d.suggestedProperty;
					}
					documentDiagnostics.push(diagnostic);
				}
			}
		}

		if (hasJpqlQueries) {
			const jpaEntities = entities.filter((entity) => !entity.isMongoDocument);
			const jpqlQueries = extractAllJpqlQueries(docText, jpaEntities, document.uri);
			if (jpqlQueries.some((q) => q.isNative)) {
				await loadMigrationSchema(document.uri);
			}
			const mongoRanges = hasMongoRepository ? getMongoRepositoryRanges(docText) : [];
			for (const q of jpqlQueries) {
				if (mongoRanges.some((r) => q.queryStartOffset >= r.start && q.queryStartOffset <= r.end)) {
					continue;
				}
				for (const d of validateJpql(q, jpaEntities)) {
					if (!shouldDisplayDiagnostic(jpqlMode, d.severity)) {
						continue;
					}
					const diagnostic = new vscode.Diagnostic(
						new vscode.Range(document.positionAt(d.startOffset), document.positionAt(d.endOffset)),
						d.message,
						d.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning,
					);
					diagnostic.source = 'spring-jpa';
					diagnostic.code = d.code;
					if (d.suggestedProperty) {
						(diagnostic as vscode.Diagnostic & { suggestedProperty?: string }).suggestedProperty = d.suggestedProperty;
					}
					if (d.suggestedAlias) {
						(diagnostic as vscode.Diagnostic & { suggestedAlias?: string }).suggestedAlias = d.suggestedAlias;
					}
					if (d.unknownAlias) {
						(diagnostic as vscode.Diagnostic & { unknownAlias?: string }).unknownAlias = d.unknownAlias;
					}
					documentDiagnostics.push(diagnostic);
				}
			}
		}

		if (hasMongoQueries) {
			for (const diag of validateMongoQueries(docText, entities)) {
				if (!shouldDisplayDiagnostic(mongoMode, 'error')) {
					continue;
				}
				const diagnostic = new vscode.Diagnostic(
					new vscode.Range(document.positionAt(diag.startOffset), document.positionAt(diag.endOffset)),
					diag.message,
					vscode.DiagnosticSeverity.Error,
				);
				diagnostic.source = 'spring-jpa';
				diagnostic.code = diag.code;
				if (diag.suggestedProperty) {
					(diagnostic as vscode.Diagnostic & { suggestedProperty?: string }).suggestedProperty = diag.suggestedProperty;
				}
				documentDiagnostics.push(diagnostic);
			}
		}

		if (hasMongoTemplate) {
			for (const diag of validateMongoTemplateQueries(docText, entities)) {
				if (!shouldDisplayDiagnostic(mongoMode, 'error')) {
					continue;
				}
				const diagnostic = new vscode.Diagnostic(
					new vscode.Range(document.positionAt(diag.startOffset), document.positionAt(diag.endOffset)),
					diag.message,
					vscode.DiagnosticSeverity.Error,
				);
				diagnostic.source = 'spring-jpa';
				diagnostic.code = diag.code;
				if (diag.suggestedProperty) {
					(diagnostic as vscode.Diagnostic & { suggestedProperty?: string }).suggestedProperty = diag.suggestedProperty;
				}
				documentDiagnostics.push(diagnostic);
			}
		}

		if (hasEntityGraphs) {
			for (const d of validateEntityGraphs(docText, entities.filter((entity) => !entity.isMongoDocument))) {
				if (!shouldDisplayDiagnostic(jpqlMode, d.severity)) {
					continue;
				}
				const diagnostic = new vscode.Diagnostic(
					new vscode.Range(document.positionAt(d.startOffset), document.positionAt(d.endOffset)),
					d.message,
					d.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning,
				);
				diagnostic.source = 'spring-jpa';
				diagnostic.code = d.code;
				if (d.suggestedProperty) {
					(diagnostic as vscode.Diagnostic & { suggestedProperty?: string }).suggestedProperty = d.suggestedProperty;
				}
				documentDiagnostics.push(diagnostic);
			}
		}

		if (hasEntities) {
			const currentEntities = entityIndex.getEntitiesForUri(document.uri).filter((entity) => !entity.isMongoDocument);
			const allEntities = entityIndex.getEntitiesForDocument(document).filter((entity) => !entity.isMongoDocument);
			for (const diag of validateJpaEntities(currentEntities, allEntities, docText)) {
				if (!shouldDisplayDiagnostic(derivedMode, diag.severity)) {
					continue;
				}
				const startPos = new vscode.Position(diag.line, diag.character);
				const endPos = new vscode.Position(diag.line, diag.character + diag.length);
				const vsDiag = new vscode.Diagnostic(
					new vscode.Range(startPos, endPos),
					diag.message,
					diag.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning,
				);
				vsDiag.source = 'spring-jpa';
				vsDiag.code = diag.code;
				documentDiagnostics.push(vsDiag);
			}
		}

		diagnostics.set(document.uri, documentDiagnostics);
		if (vscode.workspace.getConfiguration('springJpa').get<boolean>('enablePerformanceDiagnostics', false)) {
			output.appendLine(`Diagnostics ${document.uri.toString()} computed in ${Date.now() - started}ms (${documentDiagnostics.length} findings).`);
		}
	};

	const scheduleJavaDiagnostics = (document: vscode.TextDocument, cascade = true) => {
		if (!isJavaDocument(document) || isExcludedJavaDocument(document)) {
			return;
		}
		const key = document.uri.toString();
		const existingTimer = diagnosticTimers.get(key);
		if (existingTimer) {
			clearTimeout(existingTimer);
		}
		diagnosticTimers.set(key, setTimeout(() => {
			diagnosticTimers.delete(key);
			void indexJavaDocument(document, false, cascade);
		}, Math.max(0, vscode.workspace.getConfiguration('springJpa').get<number>('diagnosticDebounceMs', 150))));
	};

	const scheduleWorkspaceJavaDiagnostics = (exceptUri?: string) => {
		for (const document of vscode.workspace.textDocuments) {
			if (isJavaDocument(document) && document.uri.toString() !== exceptUri && !isExcludedJavaDocument(document) && hasJpaDiagnosticTargets(document.getText())) {
				scheduleJavaDiagnostics(document, false);
			}
		}
	};

	const indexJavaDocument = async (document: vscode.TextDocument, persist = false, cascade = true): Promise<boolean> => {
		try {
			const structuralChange = await entityIndex.updateDocumentAsync(document, persist);
			await refreshJavaDiagnostics(document);
			if (cascade && structuralChange) {
				scheduleWorkspaceJavaDiagnostics(document.uri.toString());
			}
			return structuralChange;
		} catch (error) {
			output.appendLine(`Could not index Java file ${document.uri.toString()}: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		}
	};

	const dispose = () => {
		for (const timer of diagnosticTimers.values()) {
			clearTimeout(timer);
		}
		diagnosticTimers.clear();
	};

	return {
		isExcludedJavaDocument,
		refreshJavaDiagnostics,
		scheduleJavaDiagnostics,
		scheduleWorkspaceJavaDiagnostics,
		indexJavaDocument,
		dispose,
	};
}
