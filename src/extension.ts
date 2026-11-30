import * as vscode from 'vscode';
import { discoverEntities, extractRepositoryEntityNames, extractRepositoryEntityNameAt, findEntityProperties, getIndexedEntities, isExcludedJavaUri, WorkspaceEntityIndex } from './entityDiscovery';
import { isJpaPrefix, isRepositoryDeclarationHeader, isRepositoryMethodContext, JPA_KEYWORDS, validateDerivedMethod } from './jpaKeywords';
import { createKeywordItem } from './legacyHelpers';
import { createDerivedQueryCompletions } from './derivedQuery/queryCompletion';
import { validateDerivedMethodSignature, MethodSignatureInfo } from './derivedQuery/queryValidator';
import { extractAllJpqlQueries } from './jpql/jpqlParser';
import { validateJpql } from './jpql/jpqlValidator';
import { createJpqlCompletions } from './jpql/jpqlCompletion';
import { SpringJpaDefinitionProvider } from './navigation/definitionProvider';
import { SpringJpaHoverProvider } from './navigation/hoverProvider';
import { SpringJpaCodeLensProvider } from './navigation/codeLensProvider';
import { SpringJpaCodeActionProvider } from './actions/codeActionProvider';
import { generateRepositoryMethod, RepositoryMethodKind, RepositoryQueryOperator } from './repositoryGenerator';
import { maskJavaSource, parseJavaParameters } from './javaParsing';
import { clearDialectCache, resolveSqlDialect, SQL_DIALECT_OPTIONS, setDocumentSqlDialect, SqlDialectSetting } from './jpql/sqlDialect';
import { clearModuleCache, discoverWorkspaceModules, isSameOrSharedModule, normalizePath } from './workspace/moduleResolver';
import { validateJpaEntities } from './entityValidator';
import { SpringJpaReferenceProvider } from './navigation/referenceProvider';
import { SpringJpaRenameProvider } from './navigation/renameProvider';
import { createEntityGraphCompletions, validateEntityGraphs } from './entityGraph/entityGraphSupport';
import { createMongoQueryCompletions, createMongoTemplateCompletions, getMongoRepositoryRanges, isMongoRepositoryAt, MONGO_REPOSITORY_TYPES, validateMongoQueries, validateMongoTemplateQueries } from './mongoSupport';

export { createKeywordItem, extractMethodParameterNames } from './legacyHelpers';

export type DiagnosticDisplayMode = 'all' | 'errors' | 'warnings' | 'off';

const INSTALLATION_WELCOME_KEY = 'springJpa.installationWelcomeShown';
const GITHUB_REPOSITORY_URL = 'https://github.com/Houssam-OUATMANI/spring-jpa-autocomplete';

export function shouldDisplayDiagnostic(mode: DiagnosticDisplayMode, severity: 'error' | 'warning'): boolean {
	return mode === 'all' || (mode === 'errors' && severity === 'error') || (mode === 'warnings' && severity === 'warning');
}

export function isJavaDocument(document: vscode.TextDocument): boolean {
	return document.languageId === 'java' || document.uri.path.endsWith('.java');
}

export function hasJpaDiagnosticTargets(text: string): boolean {
	return /\b(?:JpaRepository|MongoRepository|ReactiveMongoRepository|CrudRepository|ReactiveCrudRepository|ListCrudRepository|PagingAndSortingRepository|JpaSpecificationExecutor|(?:Reactive)?MongoTemplate)\s*[<.\s]/.test(text)
		|| /\bCriteria\s*\.\s*where\s*\(/.test(text)
		|| /@(Query|NativeQuery|Aggregation|EntityGraph)\s*\(/.test(text)
		|| /@(?:Entity|Document|MappedSuperclass|Embeddable|Id|EmbeddedId)\b/.test(text);
}

export function activate(context: vscode.ExtensionContext) {
	const entityIndex = WorkspaceEntityIndex.getInstance();
	entityIndex.setStorage(context.workspaceState);
	entityIndex.setStorageUri(context.storageUri);
	const diagnosticTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const output = vscode.window.createOutputChannel('Spring Data JPA Tools');
	context.subscriptions.push(output);
	void showInstallationWelcome(context, output);
	void entityIndex.ensureInitialized().then(() => {
		scheduleWorkspaceJavaDiagnostics();
	}).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		output.appendLine(`Could not initialize the Spring JPA entity index: ${message}`);
	});
	void discoverWorkspaceModules();
	const isExcludedJavaDocument = (document: vscode.TextDocument) => isExcludedJavaUri(
		document.uri,
		vscode.workspace.getConfiguration('springJpa').get<boolean>('includeTestSources', true),
	);

	const rebuildIndex = vscode.commands.registerCommand('springJpa.rebuildIndex', async () => {
		const started = Date.now();
		clearModuleCache();
		clearDialectCache();
		void discoverWorkspaceModules();
		entityIndex.clear(true);
		await entityIndex.ensureInitialized();
		for (const document of vscode.workspace.textDocuments) {
			if (isJavaDocument(document) && !isExcludedJavaDocument(document)) {
				await refreshJavaDiagnostics(document);
			}
		}
		vscode.window.showInformationMessage(`Spring JPA index rebuilt (${entityIndex.getAllEntities().length} entities).`);
		if (vscode.workspace.getConfiguration('springJpa').get<boolean>('enablePerformanceDiagnostics', false)) {
			output.appendLine(`Index rebuilt in ${Date.now() - started}ms.`);
		}
	});
	context.subscriptions.push(rebuildIndex);

	const selectSqlDialect = vscode.commands.registerCommand('springJpa.selectSqlDialect', async () => {
		const configuration = vscode.workspace.getConfiguration('springJpa');
		const currentDocument = vscode.window.activeTextEditor?.document;
		const currentDialect = currentDocument ? await resolveSqlDialect(currentDocument) : configuration.get<SqlDialectSetting>('sqlDialect', 'auto');
		const selected = await vscode.window.showQuickPick(
			[
				{ label: 'Workspace default', value: 'workspace' },
				...SQL_DIALECT_OPTIONS.map((option) => ({ label: option.label, value: option.value })),
			],
			{ placeHolder: currentDocument ? `Current dialect: ${currentDialect}` : 'Choose the SQL dialect for this workspace', title: 'Spring JPA: SQL dialect' },
		);
		if (!selected) {
			return;
		}
		if (currentDocument && selected.value !== 'workspace') {
			const dialect = selected.value as SqlDialectSetting;
			setDocumentSqlDialect(currentDocument, dialect);
			vscode.window.showInformationMessage(`SQL dialect set to ${selected.label} for the current file.`);
			return;
		}
		await configuration.update('sqlDialect', selected.value === 'workspace' ? 'auto' : selected.value, vscode.ConfigurationTarget.Workspace);
		vscode.window.showInformationMessage(`Workspace SQL dialect set to ${selected.label === 'Workspace default' ? 'Auto-detect' : selected.label}.`);
	});
	context.subscriptions.push(selectSqlDialect);

	const openEntity = vscode.commands.registerCommand('springJpa.openEntity', async (uri: vscode.Uri) => {
		if (uri) {
			await vscode.window.showTextDocument(uri);
		}
	});
	context.subscriptions.push(openEntity);

	const openRepository = vscode.commands.registerCommand('springJpa.openRepository', async (uri: vscode.Uri) => {
		if (uri) {
			await vscode.window.showTextDocument(uri);
		}
	});
	context.subscriptions.push(openRepository);

	const generateMethod = vscode.commands.registerCommand('springJpa.generateRepositoryMethod', async () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.document.languageId !== 'java') {
			vscode.window.showWarningMessage('Open a Java repository to generate a method.');
			return;
		}
		const repositoryMatch = editor.document.getText().match(/\b(?:JpaRepository|CrudRepository|ListCrudRepository|PagingAndSortingRepository)\s*<\s*([A-Z]\w*)/);
		if (!repositoryMatch) {
			vscode.window.showWarningMessage('The active Java file is not a supported Spring Data repository.');
			return;
		}
		const entities = await discoverEntities(editor.document);
		const properties = findEntityProperties(editor.document.getText(), entities, repositoryMatch[1]);
		const selectedWord = editor.document.getText(editor.document.getWordRangeAtPosition(editor.selection.active) ?? new vscode.Range(editor.selection.active, editor.selection.active));
		const property = properties.find((candidate) => candidate.name.toLowerCase() === selectedWord.toLowerCase());
		if (!property) {
			vscode.window.showWarningMessage('Place the cursor on an entity property.');
			return;
		}
		const kind = await vscode.window.showQuickPick([
			{ label: 'find', description: 'Generate Optional<Entity> findBy...' },
			{ label: 'read', description: 'Generate readBy...' },
			{ label: 'get', description: 'Generate getBy...' },
			{ label: 'query', description: 'Generate queryBy...' },
			{ label: 'search', description: 'Generate searchBy...' },
			{ label: 'stream', description: 'Generate Stream<Entity> streamBy...' },
			{ label: 'exists', description: 'Generate boolean existsBy...' },
			{ label: 'count', description: 'Generate long countBy...' },
			{ label: 'delete', description: 'Generate void deleteBy...' },
			{ label: 'remove', description: 'Generate void removeBy...' },
		], { placeHolder: 'Choose a repository method' });
		if (!kind) {
			return;
		}
		let returnType: string | undefined;
		if (['find', 'read', 'get', 'query', 'search'].includes(kind.label)) {
			const result = await vscode.window.showQuickPick([
				{ label: 'Optional', description: `Optional<${repositoryMatch[1]}>` },
				{ label: 'List', description: `List<${repositoryMatch[1]}>` },
				{ label: 'Page', description: `Page<${repositoryMatch[1]}> with Pageable` },
				{ label: 'Slice', description: `Slice<${repositoryMatch[1]}> with Pageable` },
				{ label: 'Entity', description: repositoryMatch[1] },
			], { placeHolder: 'Choose a return type' });
			if (!result) {
				return;
			}
			returnType = result.label === 'Entity' ? repositoryMatch[1] : `${result.label}<${repositoryMatch[1]}>`;
		}
		const operator = await vscode.window.showQuickPick([
			{ label: 'Equals', description: 'Exact match' },
			{ label: 'Containing', description: 'Contains text' },
			{ label: 'StartingWith', description: 'Starts with text' },
			{ label: 'EndingWith', description: 'Ends with text' },
			{ label: 'In', description: 'Match a collection of values' },
			{ label: 'NotIn', description: 'Exclude a collection of values' },
			{ label: 'Between', description: 'Match a range' },
			{ label: 'GreaterThan', description: 'Strictly greater than' },
			{ label: 'LessThan', description: 'Strictly less than' },
			{ label: 'IsNull', description: 'Match null values' },
			{ label: 'IsNotNull', description: 'Match non-null values' },
			{ label: 'True', description: 'Match true values' },
			{ label: 'False', description: 'Match false values' },
		], { placeHolder: 'Choose a query operator' });
		if (!operator) {
			return;
		}
		const method = generateRepositoryMethod({
			entityName: repositoryMatch[1],
			propertyName: property.name,
			propertyType: property.type,
			kind: kind.label as RepositoryMethodKind,
			operator: operator.label as RepositoryQueryOperator,
			returnType,
		});
		const closeBrace = editor.document.getText().lastIndexOf('}');
		if (closeBrace < 0) {
			return;
		}
		const edit = new vscode.WorkspaceEdit();
		edit.insert(editor.document.uri, editor.document.positionAt(closeBrace), `\n\t${method}\n`);
		const imports = new Set<string>();
		if (method.includes('Optional<')) {
			imports.add('java.util.Optional');
		}
		if (method.includes('Collection<')) {
			imports.add('java.util.Collection');
		}
		if (method.includes('List<')) {
			imports.add('java.util.List');
		}
		if (method.includes('Set<')) {
			imports.add('java.util.Set');
		}
		if (method.includes('Stream<')) {
			imports.add('java.util.stream.Stream');
		}
		if (method.includes('Page<')) {
			imports.add('org.springframework.data.domain.Page');
		}
		if (method.includes('Slice<')) {
			imports.add('org.springframework.data.domain.Slice');
		}
		if (method.includes('Pageable ')) {
			imports.add('org.springframework.data.domain.Pageable');
		}
		const missingImports = [...imports].filter((importName) =>
			!new RegExp(`\\bimport\\s+${importName.replaceAll('.', '\\.')}\\s*;`).test(editor.document.getText()),
		);
		if (missingImports.length > 0) {
			const importOffset = editor.document.getText().startsWith('package ')
				? editor.document.getText().indexOf(';') + 1
				: 0;
			edit.insert(editor.document.uri, editor.document.positionAt(importOffset), `\n\n${missingImports.map((importName) => `import ${importName};`).join('\n')}`);
		}
		await vscode.workspace.applyEdit(edit);
	});
	context.subscriptions.push(generateMethod);

	// Incremental file watcher for Java files
	const watcher = vscode.workspace.createFileSystemWatcher('**/*.java');
	const indexWatchedDocument = async (uri: vscode.Uri) => {
		if (isExcludedJavaUri(uri, vscode.workspace.getConfiguration('springJpa').get<boolean>('includeTestSources', true))) {
			return;
		}
		try {
			clearModuleCache();
			let doc: vscode.TextDocument;
			try {
				doc = await vscode.workspace.openTextDocument(uri);
			} catch {
				await new Promise((resolve) => setTimeout(resolve, 100));
				doc = await vscode.workspace.openTextDocument(uri);
			}
			await indexJavaDocument(doc);
		} catch (error) {
			output.appendLine(`Could not index Java file ${uri.toString()}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	watcher.onDidChange(indexWatchedDocument);
	watcher.onDidCreate(indexWatchedDocument);
	watcher.onDidDelete((uri) => {
		if (isExcludedJavaUri(uri, vscode.workspace.getConfiguration('springJpa').get<boolean>('includeTestSources', true))) {
			return;
		}
		entityIndex.removeUri(uri);
		diagnostics.delete(uri);
		scheduleWorkspaceJavaDiagnostics();
	});
	context.subscriptions.push(watcher);

	// Watchers for build descriptors (Maven POMs, Gradle build/settings files) across microservices
	const buildPatterns = [
		'**/pom.xml',
		'**/build.gradle',
		'**/build.gradle.kts',
		'**/settings.gradle',
		'**/settings.gradle.kts',
	];
	for (const pattern of buildPatterns) {
		const bWatcher = vscode.workspace.createFileSystemWatcher(pattern);
		bWatcher.onDidCreate(async (uri) => {
			clearModuleCache();
			void discoverWorkspaceModules();
			const normalized = normalizePath(uri);
			const lastSlash = normalized.lastIndexOf('/');
			if (lastSlash > 0) {
				const moduleDir = normalized.slice(0, lastSlash);
				await entityIndex.scanFolder(moduleDir);
			}
			scheduleWorkspaceJavaDiagnostics();
		});
		bWatcher.onDidChange(() => {
			clearModuleCache();
			clearDialectCache();
			void discoverWorkspaceModules();
			scheduleWorkspaceJavaDiagnostics();
		});
		bWatcher.onDidDelete(() => {
			clearModuleCache();
			clearDialectCache();
			void discoverWorkspaceModules();
			scheduleWorkspaceJavaDiagnostics();
		});
		context.subscriptions.push(bWatcher);
	}

	// Watcher for Spring / DB configuration files
	const configWatcher = vscode.workspace.createFileSystemWatcher('**/{application*,bootstrap*,persistence.xml,hibernate.properties}');
	const handleConfigChange = () => {
		clearDialectCache();
		scheduleWorkspaceJavaDiagnostics();
	};
	configWatcher.onDidChange(handleConfigChange);
	configWatcher.onDidCreate(handleConfigChange);
	configWatcher.onDidDelete(handleConfigChange);
	context.subscriptions.push(configWatcher);

	// Dynamic workspace folder addition and removal listener
	if (typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') {
		context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders((event) => {
			clearModuleCache();
			clearDialectCache();
			void discoverWorkspaceModules();
			for (const removed of event.removed) {
				const prefix = removed.uri.toString();
				for (const [uriKey] of (entityIndex as any).entitiesByUri ?? []) {
					if (uriKey.startsWith(prefix)) {
						entityIndex.removeUri(vscode.Uri.parse(uriKey));
						diagnostics.delete(vscode.Uri.parse(uriKey));
					}
				}
			}
			for (const _added of event.added) {
				void entityIndex.ensureInitialized().then(() => scheduleWorkspaceJavaDiagnostics());
			}
		}));
	}

	const diagnostics = vscode.languages.createDiagnosticCollection('spring-jpa-autocomplete');
	context.subscriptions.push(diagnostics);

	// 1. Completion Provider
	const completionProvider = vscode.languages.registerCompletionItemProvider(
		{ language: 'java', scheme: 'file' },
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
					(name) => !entities.some((e) => e.name.toLowerCase() === name.toLowerCase() && isSameOrSharedModule(e.uri, document.uri))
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

				// B. Derived Query & Keyword Completion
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
		'.', ':', ' '
	);
	context.subscriptions.push(completionProvider);

	// 2. Definition Provider (Go to Definition - Ctrl+Click)
	const definitionProvider = vscode.languages.registerDefinitionProvider(
		{ language: 'java', scheme: 'file' },
		new SpringJpaDefinitionProvider()
	);
	context.subscriptions.push(definitionProvider);

	const hoverProvider = vscode.languages.registerHoverProvider(
		{ language: 'java', scheme: 'file' },
		new SpringJpaHoverProvider(),
	);
	context.subscriptions.push(hoverProvider);

	const codeLensProvider = vscode.languages.registerCodeLensProvider(
		{ language: 'java', scheme: 'file' },
		new SpringJpaCodeLensProvider(),
	);
	context.subscriptions.push(codeLensProvider);

	// 3. Code Action Provider (Quick-Fixes - Alt+Enter)
	const codeActionProvider = vscode.languages.registerCodeActionsProvider(
		{ language: 'java', scheme: 'file' },
		new SpringJpaCodeActionProvider(),
		{ providedCodeActionKinds: SpringJpaCodeActionProvider.providedCodeActionKinds }
	);
	context.subscriptions.push(codeActionProvider);

	const referenceProvider = vscode.languages.registerReferenceProvider(
		{ language: 'java', scheme: 'file' },
		new SpringJpaReferenceProvider(),
	);
	context.subscriptions.push(referenceProvider);

	const renameProvider = vscode.languages.registerRenameProvider(
		{ language: 'java', scheme: 'file' },
		new SpringJpaRenameProvider(),
	);
	context.subscriptions.push(renameProvider);

	// 4. Diagnostics Refresh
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
		const hasJpaRepository = /\b(?:JpaRepository|CrudRepository|ReactiveCrudRepository|ListCrudRepository|PagingAndSortingRepository|JpaSpecificationExecutor)\s*</.test(docText);

		// Check if current file has diagnostic targets
		const isRepo = derivedMode !== 'off'
			&& /\b(?:JpaRepository|MongoRepository|ReactiveMongoRepository|CrudRepository|ReactiveCrudRepository|ListCrudRepository|PagingAndSortingRepository|JpaSpecificationExecutor)\s*<\s*[A-Z]\w*/.test(docText);
		const hasJpqlQueries = jpqlMode !== 'off'
			&& /@(Query|NativeQuery)\s*\(/.test(docText)
			&& (!hasMongoRepository || hasJpaRepository);
		const hasMongoQueries = mongoMode !== 'off' && /@(Query|Aggregation)\s*\(/.test(docText) && hasMongoRepository;
		const hasMongoTemplate = mongoMode !== 'off' && /\b(?:Reactive)?MongoTemplate\b/.test(docText) && /\bCriteria\s*\.\s*where\s*\(/.test(docText);
		const hasEntityGraphs = jpqlMode !== 'off' && /@EntityGraph\s*\(/.test(docText);
		const hasEntities = derivedMode !== 'off' && /@(?:[\w$]+\.)*(?:Entity|MappedSuperclass|Embeddable|Table|Id|EmbeddedId)\b/.test(docText);
		if (!isRepo && !hasJpqlQueries && !hasMongoQueries && !hasMongoTemplate && !hasEntities && !hasEntityGraphs) {
			diagnostics.set(document.uri, documentDiagnostics);
			return;
		}

		const entities = await discoverEntities(document);

		if (isRepo) {
			const maskedDocText = maskJavaSource(docText);
			// A. Derived Query Methods Diagnostics (Validation of signature, return types, parameters, properties)
			const methodRegex = /\b([\w$<>?[\]\s]+?)\s+((?:find|read|get|query|search|stream|count|exists|delete|remove)\w*By[A-Za-z0-9_]+)\s*\(([\s\S]*?)\)\s*(?:throws\s+[\w$.,\s]+)?;/g;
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
				const returnType = methodMatch[1].trim();
				const methodName = methodMatch[2];
				const paramsText = methodMatch[3];
				const endOffset = methodMatch.index + fullText.length;
				const repositoryEntityName = extractRepositoryEntityNameAt(docText, startOffset);

				let properties = propertiesByEntity.get(repositoryEntityName);
				if (!properties) {
					properties = findEntityProperties(docText, entities, repositoryEntityName, document.uri);
					propertiesByEntity.set(repositoryEntityName, properties);
				}
				const parameters = parseMethodParameters(paramsText);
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

				const diags = validateDerivedMethodSignature(sig, properties);
				for (const d of diags) {
					if (!shouldDisplayDiagnostic(derivedMode, d.severity)) {
						continue;
					}
					const start = document.positionAt(d.startOffset);
					const end = document.positionAt(d.endOffset);
					const severity = d.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
					const diagnostic = new vscode.Diagnostic(new vscode.Range(start, end), d.message, severity);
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

		// B. JPQL Query Diagnostics (@Query annotations, multi-line, text blocks, aliases, params)
		if (hasJpqlQueries) {
			const jpaEntities = entities.filter((entity) => !entity.isMongoDocument);
			const jpqlQueries = extractAllJpqlQueries(docText, jpaEntities, document.uri);
			const mongoRanges = hasMongoRepository ? getMongoRepositoryRanges(docText) : [];
			for (const q of jpqlQueries) {
				if (mongoRanges.some((r) => q.queryStartOffset >= r.start && q.queryStartOffset <= r.end)) {
					continue;
				}
				const jpqlDiags = validateJpql(q, jpaEntities);
				for (const d of jpqlDiags) {
					if (!shouldDisplayDiagnostic(jpqlMode, d.severity)) {
						continue;
					}
					const start = document.positionAt(d.startOffset);
					const end = document.positionAt(d.endOffset);
					const severity = d.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
					const diagnostic = new vscode.Diagnostic(new vscode.Range(start, end), d.message, severity);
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
			const egDiags = validateEntityGraphs(docText, entities.filter((entity) => !entity.isMongoDocument));
			for (const d of egDiags) {
				if (!shouldDisplayDiagnostic(jpqlMode, d.severity)) {
					continue;
				}
				const start = document.positionAt(d.startOffset);
				const end = document.positionAt(d.endOffset);
				const severity = d.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
				const diagnostic = new vscode.Diagnostic(new vscode.Range(start, end), d.message, severity);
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
			const entityDiags = validateJpaEntities(currentEntities, allEntities, docText);
			for (const diag of entityDiags) {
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

	context.subscriptions.push(vscode.workspace.onDidOpenTextDocument((document) => {
		const isJava = document.languageId === 'java' || document.uri.path.endsWith('.java');
		if (!isJava || isExcludedJavaDocument(document)) {
			return;
		}
		void indexJavaDocument(document);
	}));
	context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(({ document }) => {
		const isJava = document.languageId === 'java' || document.uri.path.endsWith('.java');
		if (!isJava || isExcludedJavaDocument(document)) {
			return;
		}
		if (!hasJpaDiagnosticTargets(document.getText()) && !entityIndex.hasUri(document.uri)) {
			return;
		}
		scheduleJavaDiagnostics(document);
	}));
	context.subscriptions.push(vscode.workspace.onDidSaveTextDocument((document) => {
		const isJava = document.languageId === 'java' || document.uri.path.endsWith('.java');
		if (isJava && !isExcludedJavaDocument(document)) {
			void indexJavaDocument(document, true);
		}
	}));
	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
		if (event.affectsConfiguration('springJpa')) {
			if (event.affectsConfiguration('springJpa.includeTestSources')) {
				entityIndex.clear();
				diagnostics.clear();
				void entityIndex.ensureInitialized().then(() => scheduleWorkspaceJavaDiagnostics());
				return;
			}
			scheduleWorkspaceJavaDiagnostics();
		}
	}));

	for (const document of vscode.workspace.textDocuments) {
		if (!isExcludedJavaDocument(document)) {
			void indexJavaDocument(document);
		}
	}

	context.subscriptions.push({
		dispose: () => {
			for (const timer of diagnosticTimers.values()) {
				clearTimeout(timer);
			}
			diagnosticTimers.clear();
		},
	});
}

async function showInstallationWelcome(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
	if (context.globalState.get<boolean>(INSTALLATION_WELCOME_KEY, false)) {
		return;
	}

	try {
		await context.globalState.update(INSTALLATION_WELCOME_KEY, true);
		const action = await vscode.window.showInformationMessage(
			'Thanks for installing Spring Data JPA Tools! If you find it useful, please consider supporting the project by starring it on GitHub.',
			'⭐ Star on GitHub',
		);
		if (action === '⭐ Star on GitHub') {
			const opened = await vscode.env.openExternal(vscode.Uri.parse(GITHUB_REPOSITORY_URL));
			if (!opened) {
				vscode.window.showErrorMessage('Could not open the GitHub repository. You can find it at github.com/Houssam-OUATMANI/spring-jpa-autocomplete.');
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		output.appendLine(`Could not show the installation welcome message: ${message}`);
		vscode.window.showErrorMessage(`Could not show the Spring Data JPA Tools welcome message: ${message}`);
	}
}

function parseMethodParameters(paramsText: string): { name: string; type: string }[] {
	return parseJavaParameters(paramsText).map(({ name, type }) => ({ name, type }));
}

export async function deactivate() {
	const index = WorkspaceEntityIndex.getInstance();
	await index.persistCache();
	index.disposeWorker();
}
