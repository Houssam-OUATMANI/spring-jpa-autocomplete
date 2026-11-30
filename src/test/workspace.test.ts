import * as assert from 'assert';
import * as vscode from 'vscode';
import { discoverEntities, findEntityProperties, parseEntity, WorkspaceEntityIndex } from '../entityDiscovery';
import { clearModuleCache, isSameModule, isSameOrSharedModule, normalizePath, resolveModuleInfo } from '../workspace/moduleResolver';
import { hasJpaDiagnosticTargets } from '../extension';
import { extractAllJpqlQueries } from '../jpql/jpqlParser';
import { validateJpql } from '../jpql/jpqlValidator';
import { SpringJpaCodeLensProvider } from '../navigation/codeLensProvider';
import { clearDialectCache, detectSqlDialect, isDialectConfigFile, resolveSqlDialect } from '../jpql/sqlDialect';

suite('Workspace & Microservices Test Suite', () => {
	test('ModuleResolver identifies Maven/Gradle microservices and shared modules from URI paths', () => {
		clearModuleCache();
		const authUserUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/User.java');
		const authRepoUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/UserRepository.java');
		const orderUserUri = vscode.Uri.parse('file:///workspace/order-service/src/main/java/com/example/order/User.java');
		const commonBaseUri = vscode.Uri.parse('file:///workspace/common-lib/src/main/java/com/example/common/BaseEntity.java');

		const authMod = resolveModuleInfo(authUserUri);
		assert.strictEqual(authMod.name, 'auth-service');
		assert.strictEqual(authMod.isShared, false);

		const orderMod = resolveModuleInfo(orderUserUri);
		assert.strictEqual(orderMod.name, 'order-service');
		assert.strictEqual(orderMod.isShared, false);

		const commonMod = resolveModuleInfo(commonBaseUri);
		assert.strictEqual(commonMod.name, 'common-lib');
		assert.strictEqual(commonMod.isShared, true);

		assert.strictEqual(isSameModule(authUserUri, authRepoUri), true);
		assert.strictEqual(isSameModule(authUserUri, orderUserUri), false);
		assert.strictEqual(isSameOrSharedModule(commonBaseUri, authUserUri), true);
		assert.strictEqual(isSameOrSharedModule(orderUserUri, authUserUri), false);
	});

	test('WorkspaceEntityIndex isolates microservice entities with identical names and inherits shared modules', () => {
		clearModuleCache();
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);

		const authUserUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/User.java');
		index.updateDocument({
			uri: authUserUri,
			languageId: 'java',
			getText: () => 'package com.example.auth; @Entity public class User { @Id private Long id; private String email; }',
		} as any);

		const orderUserUri = vscode.Uri.parse('file:///workspace/order-service/src/main/java/com/example/order/User.java');
		index.updateDocument({
			uri: orderUserUri,
			languageId: 'java',
			getText: () => 'package com.example.order; @Entity public class User { @Id private Long id; private String customerName; }',
		} as any);

		const commonBaseUri = vscode.Uri.parse('file:///workspace/common-lib/src/main/java/com/example/common/BaseEntity.java');
		index.updateDocument({
			uri: commonBaseUri,
			languageId: 'java',
			getText: () => 'package com.example.common; @MappedSuperclass public class BaseEntity { @Id private Long id; private String createdBy; }',
		} as any);

		const authRepoUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/UserRepository.java');
		const authRepoDoc = { uri: authRepoUri, languageId: 'java', getText: () => 'package com.example.auth; public interface UserRepository extends JpaRepository<User, Long> {}' } as any;

		const authEntities = index.getEntitiesForDocument(authRepoDoc);
		const userEntityInAuth = authEntities.find((e) => e.name === 'User');
		assert.ok(userEntityInAuth, 'User entity should be found in auth-service');
		assert.strictEqual(userEntityInAuth?.uri.toString(), authUserUri.toString());
		assert.ok(userEntityInAuth?.properties.some((p) => p.name === 'email'), 'Should resolve auth-service User with email');
		assert.strictEqual(userEntityInAuth?.properties.some((p) => p.name === 'customerName'), false, 'Should not leak order-service customerName');

		const baseEntityInAuth = authEntities.find((e) => e.name === 'BaseEntity');
		assert.ok(baseEntityInAuth, 'BaseEntity from common-lib should be accessible in auth-service');

		const orderRepoUri = vscode.Uri.parse('file:///workspace/order-service/src/main/java/com/example/order/OrderRepository.java');
		const orderRepoDoc = { uri: orderRepoUri, languageId: 'java', getText: () => 'package com.example.order; public interface OrderRepository extends JpaRepository<User, Long> {}' } as any;

		const orderEntities = index.getEntitiesForDocument(orderRepoDoc);
		const userEntityInOrder = orderEntities.find((e) => e.name === 'User');
		assert.ok(userEntityInOrder, 'User entity should be found in order-service');
		assert.strictEqual(userEntityInOrder?.uri.toString(), orderUserUri.toString());
		assert.ok(userEntityInOrder?.properties.some((p) => p.name === 'customerName'), 'Should resolve order-service User with customerName');
		assert.strictEqual(userEntityInOrder?.properties.some((p) => p.name === 'email'), false, 'Should not leak auth-service email');

		index.clear(false);
	});

	test('getRepositoriesForEntity scopes CodeLens and repository links to the calling microservice', () => {
		clearModuleCache();
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);

		const authRepoUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/UserRepository.java');
		index.updateDocument({
			uri: authRepoUri,
			languageId: 'java',
			getText: () => 'package com.example.auth; public interface UserRepository extends JpaRepository<User, Long> {}',
		} as any);

		const orderRepoUri = vscode.Uri.parse('file:///workspace/order-service/src/main/java/com/example/order/UserRepository.java');
		index.updateDocument({
			uri: orderRepoUri,
			languageId: 'java',
			getText: () => 'package com.example.order; public interface UserRepository extends JpaRepository<User, Long> {}',
		} as any);

		const authUserUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/User.java');
		const authRepos = index.getRepositoriesForEntity('User', authUserUri);
		assert.strictEqual(authRepos.length, 1);
		assert.strictEqual(authRepos[0].uri.toString(), authRepoUri.toString());

		const orderUserUri = vscode.Uri.parse('file:///workspace/order-service/src/main/java/com/example/order/User.java');
		const orderRepos = index.getRepositoriesForEntity('User', orderUserUri);
		assert.strictEqual(orderRepos.length, 1);
		assert.strictEqual(orderRepos[0].uri.toString(), orderRepoUri.toString());

		index.clear(false);
	});

	test('detectSqlDialect detects dialects from Spring profiles, r2dbc, and driver class names', () => {
		assert.strictEqual(detectSqlDialect(['spring:\n  datasource:\n    url: jdbc:postgresql://localhost:5432/mydb']), 'postgresql');
		assert.strictEqual(detectSqlDialect(['spring.r2dbc.url=r2dbc:mysql://localhost:3306/proddb']), 'mysql');
		assert.strictEqual(detectSqlDialect(['spring.datasource.driver-class-name: oracle.jdbc.OracleDriver']), 'oracle');
		assert.strictEqual(detectSqlDialect(['spring.jpa.database-platform=org.hibernate.dialect.SQLServer2012Dialect']), 'sqlserver');
		assert.strictEqual(isDialectConfigFile('auth-service/src/main/resources/application-dev.yml'), true);
		assert.strictEqual(isDialectConfigFile('order-service/src/main/resources/application.properties'), true);
		assert.strictEqual(isDialectConfigFile('service/src/main/resources/bootstrap.yml'), true);
		assert.strictEqual(isDialectConfigFile('service/src/main/java/com/example/User.java'), false);
	});

	test('resolveSqlDialect scopes SQL dialect detection per microservice', async () => {
		clearModuleCache();
		clearDialectCache();

		const authConfigUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/resources/application-dev.yml');
		const orderConfigUri = vscode.Uri.parse('file:///workspace/order-service/src/main/resources/application.properties');

		const originalFindFiles = vscode.workspace.findFiles;
		const originalOpenTextDocument = vscode.workspace.openTextDocument;

		(vscode.workspace as any).findFiles = async () => [authConfigUri, orderConfigUri];
		(vscode.workspace as any).openTextDocument = async (uri: any) => {
			const uriStr = uri?.toString?.() ?? '';
			if (uriStr.includes('auth-service')) {
				return { getText: () => 'spring.datasource.url=jdbc:postgresql://localhost:5432/auth' };
			}
			if (uriStr.includes('order-service')) {
				return { getText: () => 'spring.datasource.url=jdbc:mysql://localhost:3306/orders' };
			}
			return { getText: () => '' };
		};

		const authDoc = { uri: vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/UserRepository.java') } as any;
		const orderDoc = { uri: vscode.Uri.parse('file:///workspace/order-service/src/main/java/com/example/order/OrderRepository.java') } as any;

		const authDialect = await resolveSqlDialect(authDoc);
		assert.strictEqual(authDialect, 'postgresql', 'auth-service should detect postgresql from its local configuration');

		const orderDialect = await resolveSqlDialect(orderDoc);
		assert.strictEqual(orderDialect, 'mysql', 'order-service should detect mysql from its local configuration');

		clearModuleCache();
		clearDialectCache();
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.workspace as any).openTextDocument = originalOpenTextDocument;
	});

	test('normalizePath standardizes Windows drive letters, slashes, and decodes URI components (%3A)', () => {
		assert.strictEqual(normalizePath('D:\\Labo\\service\\User.java'), 'd:/Labo/service/User.java');
		assert.strictEqual(normalizePath('file:///d%3A/Labo/service/User.java'), 'd:/Labo/service/User.java');
		assert.strictEqual(normalizePath('file:///D:/Labo/service/User.java'), 'd:/Labo/service/User.java');
		assert.strictEqual(normalizePath('/d:/Labo/service/User.java'), 'd:/Labo/service/User.java');
		assert.strictEqual(normalizePath('/workspace/service/User.java'), '/workspace/service/User.java');
	});

	test('discoverEntities on-demand discovers and indexes missing entities in new microservices without IDE restart', async () => {
		clearModuleCache();
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);

		const paymentEntityUri = vscode.Uri.parse('file:///workspace/payment-service/src/main/java/com/example/payment/Payment.java');
		const paymentRepoUri = vscode.Uri.parse('file:///workspace/payment-service/src/main/java/com/example/payment/PaymentRepository.java');

		const originalFindFiles = vscode.workspace.findFiles;
		const originalOpenTextDocument = vscode.workspace.openTextDocument;

		(vscode.workspace as any).findFiles = async (pattern: any) => {
			const patStr = typeof pattern === 'string' ? pattern : pattern?.pattern ?? '';
			if (patStr.includes('Payment.java')) {
				return [paymentEntityUri];
			}
			return [];
		};
		(vscode.workspace as any).openTextDocument = async (uri: any) => {
			const uriStr = uri?.toString?.() ?? '';
			if (uriStr.includes('Payment.java')) {
				return {
					uri: paymentEntityUri,
					languageId: 'java',
					getText: () => 'package com.example.payment; @Entity public class Payment { @Id private Long id; private String status; }',
				};
			}
			return { getText: () => '' };
		};

		const repoDoc = {
			uri: paymentRepoUri,
			languageId: 'java',
			getText: () => 'package com.example.payment; public interface PaymentRepository extends JpaRepository<Payment, Long> {}',
		} as any;

		assert.strictEqual(index.getAllEntities().length, 0);

		const discovered = await discoverEntities(repoDoc);
		assert.ok(discovered.some((e) => e.name === 'Payment'), 'Payment should be automatically discovered on-demand');
		assert.strictEqual(index.getAllEntities().some((e) => e.name === 'Payment'), true, 'Payment entity should be indexed in memory');

		clearModuleCache();
		index.clear(false);
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.workspace as any).openTextDocument = originalOpenTextDocument;
	});

	test('scanFolder indexes all files in a newly created microservice folder', async () => {
		clearModuleCache();
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);

		const invoiceEntityUri = vscode.Uri.parse('file:///workspace/invoice-service/src/main/java/com/example/invoice/Invoice.java');
		const invoiceRepoUri = vscode.Uri.parse('file:///workspace/invoice-service/src/main/java/com/example/invoice/InvoiceRepository.java');

		const originalFindFiles = vscode.workspace.findFiles;
		const originalOpenTextDocument = vscode.workspace.openTextDocument;

		(vscode.workspace as any).findFiles = async () => [invoiceEntityUri, invoiceRepoUri];
		(vscode.workspace as any).openTextDocument = async (uri: any) => {
			const uriStr = uri?.toString?.() ?? '';
			if (uriStr.includes('Invoice.java')) {
				return {
					uri: invoiceEntityUri,
					languageId: 'java',
					getText: () => 'package com.example.invoice; @Entity public class Invoice { @Id private Long id; private Double total; }',
				};
			}
			if (uriStr.includes('InvoiceRepository.java')) {
				return {
					uri: invoiceRepoUri,
					languageId: 'java',
					getText: () => 'package com.example.invoice; public interface InvoiceRepository extends JpaRepository<Invoice, Long> {}',
				};
			}
			return { getText: () => '' };
		};

		await index.scanFolder('file:///workspace/invoice-service');

		const entities = index.getAllEntities();
		assert.strictEqual(entities.length, 1);
		assert.strictEqual(entities[0].name, 'Invoice');
		assert.strictEqual(index.getAllRepositories().length, 1);
		assert.strictEqual(index.getAllRepositories()[0].name, 'InvoiceRepository');

		clearModuleCache();
		index.clear(false);
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.workspace as any).openTextDocument = originalOpenTextDocument;
	});

	test('SpringJpaCodeLensProvider discovers missing entity and renders CodeLens even when index already has unrelated entities', async () => {
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);
		clearModuleCache();

		const otherEntityUri = vscode.Uri.parse('file:///workspace/other-service/src/main/java/com/example/other/Other.java');
		index.updateDocument({
			uri: otherEntityUri,
			languageId: 'java',
			getText: () => 'package com.example.other; @Entity public class Other { @Id private Long id; }',
		} as any);
		assert.strictEqual(index.getAllEntities().length, 1);

		const userEntityUri = vscode.Uri.parse('file:///workspace/user-service/src/main/java/com/example/user/User.java');
		const userRepoUri = vscode.Uri.parse('file:///workspace/user-service/src/main/java/com/example/user/UserRepository.java');

		const originalFindFiles = vscode.workspace.findFiles;
		const originalOpenTextDocument = vscode.workspace.openTextDocument;

		(vscode.workspace as any).findFiles = async (pattern: string) => {
			if (pattern.includes('User.java')) {
				return [userEntityUri];
			}
			return [];
		};
		(vscode.workspace as any).openTextDocument = async (uri: any) => {
			const uriStr = uri?.toString?.() ?? '';
			if (uriStr.includes('User.java')) {
				return {
					uri: userEntityUri,
					languageId: 'java',
					getText: () => 'package com.example.user; @Entity public class User { @Id private java.util.UUID id; private String username; private String email; }',
				};
			}
			return { getText: () => '' };
		};

		const userRepoDoc = {
			uri: userRepoUri,
			languageId: 'java',
			getText: () => 'package com.example.user; public interface UserRepository extends JpaRepository<User, UUID> {}',
			positionAt: (offset: number) => new vscode.Position(0, offset),
		} as any;

		const codeLensProvider = new SpringJpaCodeLensProvider();
		const lenses = await codeLensProvider.provideCodeLenses(userRepoDoc, {} as any);

		assert.strictEqual(lenses.length, 1, 'CodeLens must be provided for UserRepository');
		assert.ok(lenses[0].command?.title.includes("Managed Entity 'User' (3 properties)"), `CodeLens title was: ${lenses[0].command?.title}`);

		const resolvedEntities = index.getEntitiesForDocument(userRepoDoc);
		const properties = findEntityProperties(userRepoDoc.getText(), resolvedEntities, 'User', userRepoUri);
		assert.strictEqual(properties.length, 3, 'User entity should have 3 properties resolved');
		assert.deepStrictEqual(properties.map((p) => p.name).sort(), ['email', 'id', 'username']);

		clearModuleCache();
		index.clear(false);
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.workspace as any).openTextDocument = originalOpenTextDocument;
	});

	test('discoverMissingEntity recursively discovers related @ManyToOne entities in the same module', async () => {
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);
		clearModuleCache();

		const orderUri = vscode.Uri.parse('file:///workspace/billing-service/src/main/java/com/example/billing/Order.java');
		const customerUri = vscode.Uri.parse('file:///workspace/billing-service/src/main/java/com/example/billing/Customer.java');
		const repoUri = vscode.Uri.parse('file:///workspace/billing-service/src/main/java/com/example/billing/OrderRepository.java');

		const originalFindFiles = vscode.workspace.findFiles;
		const originalOpenTextDocument = vscode.workspace.openTextDocument;

		(vscode.workspace as any).findFiles = async (pattern: string) => {
			if (pattern.includes('Order.java')) {
				return [orderUri];
			}
			if (pattern.includes('Customer.java')) {
				return [customerUri];
			}
			return [];
		};
		(vscode.workspace as any).openTextDocument = async (uri: any) => {
			const uriStr = uri?.toString?.() ?? '';
			if (uriStr.includes('Order.java')) {
				return {
					uri: orderUri,
					languageId: 'java',
					getText: () => 'package com.example.billing; @Entity public class Order { @Id private Long id; @ManyToOne private Customer customer; }',
				};
			}
			if (uriStr.includes('Customer.java')) {
				return {
					uri: customerUri,
					languageId: 'java',
					getText: () => 'package com.example.billing; @Entity public class Customer { @Id private Long id; private String email; }',
				};
			}
			return { getText: () => '' };
		};

		const repoDoc = {
			uri: repoUri,
			languageId: 'java',
			getText: () => 'package com.example.billing; public interface OrderRepository extends JpaRepository<Order, Long> {}',
		} as any;

		const entities = await discoverEntities(repoDoc);
		const properties = findEntityProperties(repoDoc.getText(), entities, 'Order', repoUri);
		assert.ok(properties.some((p) => p.name === 'customerEmail'), 'Nested relation property customerEmail should be discovered immediately');

		clearModuleCache();
		index.clear(false);
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.workspace as any).openTextDocument = originalOpenTextDocument;
	});

	test('WorkspaceEntityIndex persists to storageUri file cache and prunes stale files on scan', async () => {
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);

		const storageDir = vscode.Uri.parse('file:///workspace/.vscode-storage');
		const activeUri = vscode.Uri.parse('file:///workspace/src/main/java/com/example/ActiveEntity.java');
		const staleUri = vscode.Uri.parse('file:///workspace/src/main/java/com/example/StaleEntity.java');

		const writtenFiles = new Map<string, Uint8Array>();
		const originalFs = vscode.workspace.fs;
		const originalFindFiles = vscode.workspace.findFiles;
		const originalJoinPath = vscode.Uri.joinPath;

		(vscode.Uri as any).joinPath = (base: vscode.Uri, ...segments: string[]) =>
			vscode.Uri.parse(`${base.toString().replace(/\/$/, '')}/${segments.join('/')}`);

		(vscode.workspace as any).fs = {
			...originalFs,
			createDirectory: async () => undefined,
			writeFile: async (uri: vscode.Uri, content: Uint8Array) => {
				writtenFiles.set(uri.toString(), content);
			},
			readFile: async (uri: vscode.Uri) => {
				const found = writtenFiles.get(uri.toString());
				if (found) {
					return found;
				}
				if (uri.toString() === activeUri.toString()) {
					return Buffer.from('package com.example; @Entity public class ActiveEntity { @Id private Long id; }', 'utf8');
				}
				throw new Error('File not found');
			},
			stat: async () => ({ mtime: 100, size: 75 }),
			delete: async (uri: vscode.Uri) => {
				writtenFiles.delete(uri.toString());
			},
		};

		index.setStorageUri(storageDir);
		index.updateDocument({
			uri: activeUri,
			languageId: 'java',
			getText: () => 'package com.example; @Entity public class ActiveEntity { @Id private Long id; }',
		} as any);
		index.updateDocument({
			uri: staleUri,
			languageId: 'java',
			getText: () => 'package com.example; @Entity public class StaleEntity { @Id private Long id; }',
		} as any);

		await index.persistCache();
		const cacheUriStr = `${storageDir.toString()}/entity-index-cache.json`;
		assert.ok(writtenFiles.has(cacheUriStr), 'Cache should be written to entity-index-cache.json under storageUri');

		index.clear(false);
		index.setStorageUri(storageDir);
		(vscode.workspace as any).findFiles = async () => [activeUri];
		await index.ensureInitialized();

		assert.ok(index.getEntity('ActiveEntity'), 'ActiveEntity should be rehydrated');
		assert.strictEqual(index.getEntity('StaleEntity'), undefined, 'StaleEntity missing from workspace should be pruned');

		index.setStorageUri(undefined);
		index.clear(false);
		(vscode.workspace as any).fs = originalFs;
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.Uri as any).joinPath = originalJoinPath;
	});

	test('hasJpaDiagnosticTargets recognizes @Document, @MappedSuperclass, @Embeddable, @Id, and MongoTemplate', () => {
		assert.strictEqual(hasJpaDiagnosticTargets('@Document("users") public class UserDoc {}'), true);
		assert.strictEqual(hasJpaDiagnosticTargets('@MappedSuperclass public class BaseEntity {}'), true);
		assert.strictEqual(hasJpaDiagnosticTargets('@Embeddable public class Address {}'), true);
		assert.strictEqual(hasJpaDiagnosticTargets('public class Book { @Id private Long id; }'), true);
		assert.strictEqual(hasJpaDiagnosticTargets('mongoTemplate.find(Query.query(Criteria.where("name").is("a")), User.class);'), true);
		assert.strictEqual(hasJpaDiagnosticTargets('public class PlainDto { private String name; }'), false);
	});

	test('validateJpql uses contextUri to resolve homonymous entities across microservices', () => {
		const serviceAUserUri = vscode.Uri.parse('file:///workspace/service-a/src/main/java/com/example/a/User.java');
		const serviceBUserUri = vscode.Uri.parse('file:///workspace/service-b/src/main/java/com/example/b/User.java');
		const serviceBRepoUri = vscode.Uri.parse('file:///workspace/service-b/src/main/java/com/example/b/UserRepository.java');

		const entities = [
			parseEntity('package com.example.a; @Entity public class User { @Id private Long id; private String serviceAOnly; }', serviceAUserUri)!,
			parseEntity('package com.example.b; @Entity public class User { @Id private Long id; private String serviceBOnly; }', serviceBUserUri)!,
		];
		const repoSource = [
			'package com.example.b;',
			'public interface UserRepository extends JpaRepository<User, Long> {',
			'  @Query("SELECT u.serviceBOnly FROM User u")',
			'  List<String> findServiceBValues();',
			'}',
		].join('\n');

		const queries = extractAllJpqlQueries(repoSource, entities, serviceBRepoUri);
		assert.strictEqual(queries.length, 1);
		const diagnostics = validateJpql(queries[0], entities);
		assert.strictEqual(diagnostics.length, 0, 'service-b UserRepository should resolve service-b User via contextUri');
	});
});
