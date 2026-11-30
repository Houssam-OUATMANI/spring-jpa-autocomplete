# Change Log

All notable changes to the "Spring Data JPA Tools" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.


## [3.0.0] - 2026-11-30

### Added

- **Full Spring Boot Kotlin Support (`.kt`)**:
  - **Kotlin Model & Document Indexing**: Parses Kotlin `class` and `data class` declarations with `@Entity`, `@Table`, `@MappedSuperclass`, `@Embeddable`, `@Document`, `@Id`/`@EmbeddedId`, `@Column`, `@Field`, and JPA relationships from both primary constructor properties and class bodies.
  - **Kotlin Repositories & Coroutines**: Full support for `interface MyRepo : JpaRepository<User, UUID>` and `CoroutineCrudRepository<T, ID>`, including `suspend fun`, `Flow<T>`, nullable types (`User?`, `String?`), and repositories whose interface name does not end in `Repository`.
  - **Kotlin Diagnostics, Hover, Quick-Fixes & Code Generation**: Derived query and `@Query` validation for `fun method(param: Type): ReturnType` signatures, JPQL/MongoDB hover previews, Kotlin-formatted `MISSING_PARAMETER` quick-fixes, `Spring JPA: Generate Repository Method` in Kotlin syntax, and embedded JPQL/SQL/JSON syntax highlighting (`source.kotlin`).
- **Flyway & Liquibase Migration Schema Integration**:
  - Parses Flyway SQL scripts (`CREATE TABLE`, `ALTER TABLE ... ADD [COLUMN]`) and Liquibase XML changelogs (`<createTable>`, `<addColumn>`) under `db/migration` and `db/changelog`, with live file watchers.
  - Enriches Native SQL completion with migration-defined tables/columns and validates `alias.column` references against both `@Table`/`@Column` metadata and migration schemas (`UNKNOWN_SQL_COLUMN`).
- **Derived Query Hover Preview**:
  - Hovering over a derived query method (`findByEmailIgnoreCaseAndActiveIsTrue`, etc.) displays the equivalent JPQL query (or MongoDB `@Query` JSON filter).
- **Spring Data 3 / 4 & Reactive Support**:
  - Supports reactive return types (`Mono<T>`, `Flux<T>`), scroll pagination (`Window<T>`, `ScrollPosition`), and dynamic projections (`<T> List<T> findBy...(..., Class<T> type)`).
- **Advanced Derived Query & JPA Entity Diagnostics**:
  - `INVALID_OPERATOR_FOR_TYPE`: Flags `IgnoreCase` on non-`String` properties, text operators (`StartingWith`, `Containing`, `Like`, etc.) on incompatible scalar types, and `True`/`False` on non-boolean properties.
  - `LOMBOK_DATA_ON_ENTITY`: Warns when `@Data` or `@ToString` is used on `@Entity` classes with JPA relationships.
  - `MISSING_NO_ARG_CONSTRUCTOR`: Warns when an `@Entity` declares parameterized constructors without a no-argument constructor or `@NoArgsConstructor`.

### Performance & Architecture

- **Dedicated Disk Cache (`storageUri`)**: Moved entity index persistence out of `workspaceState` SQLite Memento into `entity-index-cache.json` under `context.storageUri` for faster startup and cleaner workspace state.
- **Recursive Relation Discovery**: On-demand discovery now resolves related `@ManyToOne` / `@OneToMany` / `@Embedded` entities alongside `@MappedSuperclass` hierarchies so nested derived queries (`findByCustomerEmail`) work immediately in new microservices.
- **Zero-Allocation JPQL String Masking & Modular Architecture**: Eliminated character-array spread allocations in `maskJpqlNonPropertyTokens`, propagated `contextUri` into JPQL validation for microservice isolation, and split `extension.ts` / `entityDiscovery.ts` into focused modules.


## [2.2.0] - 2026-11-16

### Fixed

- **Real-Time Entity Discovery for Microservices (no restart required)**:
  - **Root Cause Eliminated** — When the entity index already contained entities from other microservices or shared libraries (i.e. `entities.length > 0`), on-demand entity discovery was incorrectly skipped. This caused `UserRepository extends JpaRepository<User, UUID>` to show no CodeLens and no properties in `findBy` completion until a "Reload Window" forced a full re-index.
  - **CodeLens on first open** — `SpringJpaCodeLensProvider` now checks whether the specific repository entity (e.g. `User`) is present in the current module's index — not just whether the global index is non-empty — and triggers targeted discovery immediately if it is missing.
  - **Completion on first keystroke** — `provideCompletionItems` performs the same local-module check before resolving `findEntityProperties`. Entity properties (`id`, `username`, `email`, …) are now suggested on the first `findBy` keystroke without any restart.
  - **Definition / Hover / References** — `SpringJpaDefinitionProvider` and `SpringJpaHoverProvider` apply the same smart check and perform on-demand discovery before looking up entity properties or navigating to source.
  - **Superclass resolution** — `discoverMissingEntity` now resolves `@MappedSuperclass` hierarchies recursively when the discovered entity has a superclass that is also missing from the index.
  - **Fallback `fs.readFile` path** — On Windows, `openTextDocument` can fail transiently with a lock error while a file is being written by the build system. A direct `fs.readFile` fallback ensures indexing still completes in that scenario.
  - **Watcher recovery** — The file system watcher for `.java` files now retries `openTextDocument` once (with 100 ms delay) before logging an error, eliminating spurious "Could not index" warnings at project creation time.

### Improved

- **Module-scoped entity resolution priority** — All providers (`CodeLens`, `Definition`, `Hover`, `Reference`, `Rename`) prefer entities from the same module or shared libraries before falling back to entities from unrelated modules, ensuring each microservice sees its own model first.
- **Document language-ID tolerance** — Entity indexing now accepts `.java` files even when VS Code has not yet assigned them `languageId === 'java'` (e.g. files opened programmatically via `findFiles` before the language server activates). Prevents silent no-ops during background batch indexing.


## [2.1.0] - 2026-11-12

### Added

- **Multi-Module & Microservice Architecture Support**:
  - **Automatic Module & Project Detection**: Automatically discovers Maven reactor modules (`pom.xml` with `<modules>`), Gradle multi-project builds (`settings.gradle` / `settings.gradle.kts` with `include`), and standalone microservice subprojects.
  - **Microservice Bounded Context Isolation**: Completely scopes entities, DTOs, and repositories to their respective microservice. Homonymous entities across services (e.g. `auth-service`'s `User` vs `order-service`'s `User`) are strictly isolated, eliminating name clashes, false error diagnostics, and query validation failures.
  - **Shared Library & Common Module Inheritance**: Automatically identifies shared libraries and core modules (`common-lib`, `core-domain`, `*-shared`, `*-dto`), allowing microservice entities to seamlessly inherit from common `@MappedSuperclass` base entities without cross-contaminating other microservices.
  - **Scoped Projections & DTOs**: JPQL `SELECT NEW ...` constructor autocompletion is scoped to the active microservice and shared libraries, eliminating autocomplete clutter from unrelated service DTOs.
  - **Scoped Navigation & CodeLens**: CodeLens links, Go to Definition (`F12`), Find References (`Shift+F12`), and Rename (`F2`) are scoped to the active microservice, preventing links and refactorings from leaking into separate microservices.
- **Localized SQL Dialect Resolution & Spring Profile Support**:
  - **Per-Service SQL Dialect Resolution**: Detects database dialects independently for each microservice from its local `src/main/resources` configuration, preventing dialect cross-talk between microservices (e.g. PostgreSQL in Service A, MySQL in Service B).
  - **Spring Profiles & Modern Drivers**: Full support for `application-*.yml`, `application-*.yaml`, `application-*.properties`, `bootstrap.yml`, and `bootstrap-*.yml`. Automatically detects dialects from `spring.r2dbc.url` and driver class names (e.g. `oracle.jdbc.OracleDriver`).
- **Dynamic Multi-Root Workspace & Configuration Watchers**:
  - **Dynamic Workspace Folders (`onDidChangeWorkspaceFolders`)**: Automatically updates indices and cleans up diagnostics when adding or removing folders in VS Code multi-root workspaces (`.code-workspace`).
  - **Active Build & Config File Watchers**: Reacts dynamically to additions, edits, or removals of `pom.xml`, `build.gradle`, `settings.gradle`, and `application*.yml/properties`.

### Performance & Stability

- **Eliminated Cascading Diagnostic Ping-Pong** — Prevented recursive cross-tab diagnostic storms across open editor documents.
- **Ultra-Fast Source Masking** — Replaced character array allocations in `maskJavaSource` with optimized C++ regex replacements and single-turn identity memoization (4.5x faster, zero garbage collection churn).
- **Lightweight Typing Guards** — Keystroke analysis on non-JPA Java files exits in < 1 µs, and Memento disk cache persistence is deferred exclusively to real file saves (`onDidSaveTextDocument`).
- **Bounded Entity Graphs & Lookbacks** — Capped entity association graph recursion depth and CodeAction lookback windows to prevent stalls in large codebases.

## [2.0.0] - 2026-11-09

### Added

- **Spring Data MongoDB Support** — Full-featured MongoDB repository and query support:
  - **Document Indexing**: Indexes `@Document` classes independently from JPA entities, including `@Field("...")` mapping annotations, ID identification, and nested document models.
  - **Synchronous & Reactive Repositories**: Full support for both `MongoRepository<T, ID>` and `ReactiveMongoRepository<T, ID>`.
  - **Autocomplete in `@Query` and `@Aggregation`**: Context-aware completion inside Mongo JSON query strings for mapped field paths, nested dotted paths, logical operators (`$and`, `$or`, `$nor`), comparison and array operators (`$gt`, `$gte`, `$in`, `$elemMatch`, etc.), regex options (`$options`), and aggregation stages.
  - **Live Query Diagnostics & Validation**: Catches unknown document fields, misspelled operators with typo correction suggestions, unsupported regex flags, and unclosed quotes or braces (`UNKNOWN_MONGO_FIELD`, `UNKNOWN_MONGO_OPERATOR`, `INVALID_MONGO_QUERY`).
  - **`MongoTemplate` & `ReactiveMongoTemplate` Criteria Support**: Auto-completion and validation for document fields inside `Criteria.where(...)`, `.and(...)`, `.set(...)`, `.inc(...)`, `.push(...)`, etc., based on the template operation's target document class.
  - **Convert to @Query (MongoDB) Refactoring**: One-click Quick-Fix (`Alt+Enter`) that translates representable derived query methods into equivalent Mongo JSON queries with positional parameters (`?0`, `?1`), mapped `@Field` names, regex flags for substring matching, sorting, and count/exists/delete options. Supports nested embedded POJOs and collection elements (e.g. `findByTagsName` $\to$ `tags.name`).
  - **Navigation & Refactoring**: Go to Definition (`F12`), Find References (`Shift+F12`), and Rename (`F2`) support across MongoDB documents, repository methods, and `@Query` expressions.
  - **Independent Configuration**: Toggle or filter MongoDB query diagnostics via `springJpa.diagnostics.mongoQueries` (`all`, `errors`, `warnings`, `off`).

### Performance & Optimizations

- **Lazy Projection Type Property Evaluation** — Fast-path indexing for non-entity Java files (< 0.1 ms per file) with lazy on-demand property extraction, avoiding eager AST scans of arbitrary workspace classes.
- **Single-Pass Memoized Repository Scope Scanning** — Cached repository ranges eliminate redundant full-document masking during keystrokes and diagnostic refreshes.
- **ReDoS Prevention & Safe Token Scanning** — Non-backtracking method signature regexes and guarded loop bounds preventing extension host stalls on incomplete or unclosed syntax.
- **Zero-Allocation Query Offset Mapping** — Replaced full query-length array allocations with direct mathematical offset translation, drastically reducing garbage collector pressure during typing.

## [1.1.0] - 2026-11-05

### Improved

- **Derived query to JPQL conversion for nested properties** - The "Convert to @Query (JPQL)" refactoring now resolves camelCase paths such as `BooksDescription` to `books.description` using the indexed entity relationships. Explicit underscore paths continue to work, and nested `OrderBy` properties are also converted to JPQL paths.

## [1.0.7] - 2026-10-28

### Added

- **Persistent disk cache for workspace entity index** - On startup, the extension loads the previously built entity index from `workspaceState` storage (fingerprinted by file mtimes) in under 50 ms. The cache is automatically invalidated when any `.java` file changes and re-persisted after every full scan.
- **`@EntityGraph` attribute-path completion** - IntelliSense now offers property-path completions inside `@EntityGraph(attributePaths = {...})` annotations, including nested paths (e.g. `orders.totalAmount`). Relation properties are surfaced first.
- **`@EntityGraph` attribute-path validation** - Unknown attribute paths produce an error diagnostic (`UNKNOWN_ATTRIBUTE_PATH`) with a typo suggestion (*"Unknown attribute path 'emial'. Did you mean 'email'?"*). A **Quick-Fix** replaces the typo with the suggested path.
- **N+1 query detection (`POTENTIAL_N_PLUS_ONE`)** - The JPQL validator warns when a `OneToMany` / `ManyToMany` collection relation is joined with a plain `JOIN` instead of `JOIN FETCH` and no `@EntityGraph` is present. A **Quick-Fix** converts the `JOIN` to `JOIN FETCH` automatically.
- **CI/CD pipeline** - GitHub Actions workflow runs type-check, ESLint, and unit tests on Ubuntu and Windows for Node 20.x and 22.x on every push and pull-request.
- **esbuild bundling** - The extension is now bundled into a single `out/extension.js` with tree-shaking (production build ~325 kB, -40% vs. previous VSIX size).
- **Cross-file navigation** - F2 (Rename), Shift+F12 (Find References), and CodeLens entity→repository links now resolve symbols in **closed** files by scanning the workspace index, not just open tabs.

## [1.0.6] - 2026-10-20

### Added

- **JPQL unknown alias diagnostics (`UNKNOWN_ALIAS`)** — The JPQL query validator now verifies that identification variables / aliases used in `SELECT <alias>`, `JOIN [FETCH] <alias>.<property>`, and `WHERE <alias>.<property>` correspond to an entity alias declared in `FROM` or `JOIN`. When an alias mismatch occurs (e.g. `SELECT u FROM User u1 LEFT JOIN FETCH u.books WHERE u.id = :id`), each unknown alias occurrence receives an explicit error diagnostic with a suggestion for the closest declared alias (*"Unknown alias 'u'. Did you mean 'u1'?"*).
- **Quick-Fixes for JPQL alias mistakes**:
  - **"Change alias to '...'"** — A one-click Quick-Fix (`Alt+Enter`) replaces the unresolved alias with the declared alias.
  - **"Change all N occurrences of alias to '...'"** — A batch Quick-Fix that replaces all matching unresolved alias references across the query in a single action.
- **Quick-Fix support for JPQL `UNKNOWN_PROPERTY`** — The *"Rename property to '...' "* Quick-Fix is now available for misspelled entity properties in `@Query` JPQL queries.
- **Alias support for `UPDATE` queries** — JPQL queries starting with `UPDATE Entity [AS] alias` now properly resolve the root entity alias.

### Fixed

- **Accidental alias capture of JPQL clause keywords** — Clause keywords such as `WHERE`, `ORDER BY`, or `JOIN` immediately following an entity or path without an explicit alias are no longer incorrectly captured as entity aliases.
- **False-positive property checks on string literals and DTO constructor paths** — String literals containing dots and `NEW com.example.dto.Type(...)` constructor paths are now masked during property access extraction, preventing spurious diagnostics on DTO package names or text constants.

## [1.0.5] - 2026-10-19

### Fixed

- **False positive `Unknown JPA entity` on `JOIN FETCH` and association paths** — `LEFT JOIN FETCH u.books` or `JOIN u.books b` in JPQL `@Query` was mistakenly matching the alias `u` as an entity name due to case-insensitivity and word boundaries around the dot. Path joins and fetch joins are now correctly recognized as association navigation rather than standalone entity references.
- **False positive derived query errors on methods with `@Query`** — Methods such as `Optional<User> findByIdWithBooks(...)` annotated with `@Query` or `@NativeQuery` were being validated as derived query methods and failing with *"Unknown entity property 'IdWithBooks'"*. The validator now skips derived query validation when `@Query`, `@NativeQuery`, or `@Procedure` is present on the method.
- **False positive `Target attribute does not exist in entity 'List'` on `@OneToMany` collections** — When resolving the target entity of collection fields such as `private List<Book> books = new ArrayList<>();`, common collection container types (`List`, `Set`, `Collection`, `Map`, etc.) are now filtered out, ensuring the generic entity argument (`Book`) is resolved as the relation target.

## [1.0.4] - 2026-10-16

### Added

- **JPQL conditional expressions** — `CASE`, `WHEN`, `THEN`, `ELSE`, `END` are now first-class citizens of the JPQL language support:
  - **Autocomplete**: typing `CA` suggests a ready-to-use `CASE … END` snippet with tabstops (`CASE WHEN ${condition} THEN ${result} ELSE ${default} END`).
  - **Syntax highlighting**: CASE-expression keywords receive the dedicated `keyword.control.conditional.jpql` TextMate scope so themes can colour them distinctly from structural clauses.
  - **Hover documentation**: hovering any keyword inside a CASE block (`CASE`, `WHEN`, `THEN`, `ELSE`, `END`) highlights the full expression and shows the documentation for the hovered keyword.
- **`COALESCE` and `NULLIF`** — two JPQL conditional functions added to completion (with `Function` icon and argument-tabstop snippets), hover docs, and syntax highlighting.
- **`NEW`** — constructor DTO projection keyword (`SELECT NEW com.example.Dto(…)`) is now highlighted as a clause and documented on hover.
- **DTO projection type completion** — after `SELECT NEW`, completion discovers workspace Java classes, records, and interfaces and inserts the fully qualified name, avoiding manual package entry.
- **`ESCAPE`** — LIKE escape-character clause added to completion and hover docs.
- **`DISTINCT`** — already in autocomplete; now also highlighted in the syntax grammar.
- **Rich keyword documentation in autocomplete** — all JPQL keywords, functions, and conditional keywords now display their syntax and a practical example directly in the completion popup, not just as a hover tooltip.

### Fixed

- **`@Param` quick-fix inserted at the wrong position** — the `Add '@Param("…")'` quick-fix previously inserted the annotation *after* the type (`String @Param("email") email`) instead of *before* it. It now correctly produces `@Param("email") String email`. Root cause: the diagnostic range used the parameter-name offset; it now uses the start of the full parameter text (`typeStartOffset`).
- **`@Param` quick-fix only fixed the first missing annotation** — a new **"Add all N missing '@Param' annotations"** action is offered whenever multiple parameters on the same method are missing `@Param`. All insertions are applied in a single edit (right-to-left to preserve offsets), resolving all warnings at once.

## [1.0.3] - 2026-10-15

### Added

- **Resilient entity indexing** — classes that declare JPA mapping annotations (`@Id`, `@Table`, `@ManyToOne`, `@OneToMany`, `@ManyToMany`, `@OneToOne`, `@JoinColumn`, `@Column`, `@GeneratedValue`, `@EmbeddedId`) are now indexed automatically even when the `@Entity` annotation is missing. Autocomplete, derived-query validation, CodeLens, and `@Query` JPQL validation all work immediately without requiring `@Entity` to be present.
- **`MISSING_ENTITY_ANNOTATION` diagnostic** — a new error-level diagnostic is emitted on any class that carries JPA mappings but lacks `@Entity`. The message clearly names the affected class.
- **Quick-Fix: Add `@Entity`** — a one-click Quick-Fix (`Alt+Enter`) inserts the missing `@Entity` annotation above the class declaration and adds the appropriate import (`jakarta.persistence.Entity` or `javax.persistence.Entity`) automatically, detecting which namespace the project already uses.
- **Wildcard import awareness** — the Quick-Fix import insertion now skips redundant imports when a wildcard (`import jakarta.persistence.*`) already covers the annotation.
- Support for `Repository` and `RevisionRepository` in CodeLens and entity discovery in addition to the existing Spring Data repository types.

### Fixed

- `findByPrice` and other derived queries no longer report *"Unknown entity property"* on classes that are missing `@Entity` — they are now fully indexed from their JPA field annotations.
- `@Query("SELECT b FROM Book b WHERE b.price = :price")` no longer reports *"Unknown JPA entity 'Book'"* when `@Entity` is absent.
- CodeLens (*"N properties"*) is now shown correctly for entities indexed via JPA markers.

## [1.0.2] - 2026-10-07

### Improved

- Made entity discovery more reliable by skipping non-JPA classes, improving annotation detection, and handling repository interfaces and record classes.
- Consistently excluded irrelevant Java files and directories from entity indexing and diagnostics.
- Improved entity indexing and completion efficiency by reusing indexed entities and processing files in batches.

## [1.0.0] - 2026-10-04

### Added

- Added a one-time English welcome notification after installation, with a button to open and star the GitHub repository.
- Added native SQL dialect support across the main Spring/JPA database vendors, including PostgreSQL, MySQL, MariaDB, SQL Server, Oracle, and H2.
- Added automatic dialect detection from Spring/Hibernate configuration and JDBC URLs.
- Added a workspace-level and current-file override for SQL dialect selection in native queries.
- Added validation for derived-query return types that resolve to a different known JPA entity than the repository's entity.
- Added indexing for every supported top-level JPA entity, mapped superclass, embeddable, and projection declared in a Java source file.
- Added VS Code integration coverage for workspace scanning of multi-type files and derived-query return type diagnostics.

### Improved

- Kept the generic SQL fallback for unsupported providers while preserving better dialect-specific keyword suggestions when a dialect is known.
- Preserved DTO and projection return types when their type is not known as a different JPA entity.
- Made JPQL entity and named-parameter completions use the query context across text-block lines.
- Reduced unnecessary workspace-wide diagnostics work and deferred entity indexing until it is needed.

## [0.9.9] - 2026-10-02

### Added

- Added generic SQL syntax highlighting for `@NativeQuery` and `@Query(nativeQuery = true)`.
- Added mapped table and column completion for native queries using `@NativeQuery` and `@Query(nativeQuery = true)`.
- Added grammar-based Java syntax-tree parsing for entity models, while retaining the previous parser as a fallback for incomplete source during editing.
- Added extraction of explicit JPA entity, table, and column names, including JPQL validation against `@Entity(name = ...)`.
- Added Quick Fix support for adding all missing derived-query parameters in one action.

### Improved

- Reused unchanged Java source fingerprints to avoid reparsing entities and rebuilding the name index on every completion request.
- Restricted repository method completions to repository bodies and made typed prefixes replace cleanly.
- Kept native SQL highlighting separate from JPQL highlighting.

### Fixed

- Rebuilt the entity index when `springJpa.includeTestSources` changes.
- Resolved repository CodeLens entities by package and imports when simple class names collide.
- Recognized repository methods that declare checked exceptions.
- Fixed native query recognition across supported annotation forms.

## [0.9.0] - 2026-09-25

### Added

- Added configurable severity filters for derived-query and JPQL diagnostics.
- Added return-type choices when generating repository methods, including paginated signatures.
- Added JPQL positional parameter validation, completion, and navigation.
- Added DTO constructor projection validation and completion for `SELECT NEW`.

### Fixed

- Restricted entity properties to direct instance fields and excluded static fields, method locals, nested classes, comments, and false `@EntityGraph` matches.
- Preserved UTF-16 source offsets after supplementary Unicode characters.
- Refreshed open-document diagnostics after indexed entities change or are deleted.
- Resolved same-named entities using explicit imports and indexed workspace files in parallel batches.
- Validated JPQL collection element return types and recognized implicit ascending `OrderBy`.

## [0.8.0] - 2026-09-22

### Added

- Added a shared Java parameter parser supporting nested generic types, varargs, modifiers, and `@Param(value = "...")`.
- Added Java-aware `@Query` extraction that ignores comments and Java strings while locating annotations.
- Added source-offset mapping for concatenated query literals.
- Added package-aware JPQL entity resolution and repository-local property selection for files containing multiple repositories.
- Added regression tests for concatenated queries, `countQuery`, duplicate entities, generic parameters, comments, and native SQL.

### Fixed

- Fixed concatenated `@Query` values being joined with an artificial space.
- Fixed JPQL parameter parsing being split by commas inside generic types.
- Fixed `countQuery` literals being mixed with the main query.
- Fixed JPQL completion appearing inside native SQL queries.
- Fixed derived-query diagnostics being limited to interfaces whose name ends in `Repository`.

## [0.7.0] - 2026-09-19

### Added

- Added nested JPQL property completion after association paths such as `p.category.`.
- Added dedicated hover documentation for compound join clauses including `LEFT JOIN`, `LEFT OUTER JOIN`, `INNER JOIN`, `RIGHT JOIN`, `FULL JOIN`, and `CROSS JOIN`.
- Added regression tests for nested association completion and compound JPQL keyword documentation.

### Fixed

- Fixed nested JPQL property hovers so `p.category.id` reports `Category.id` instead of attributing the property to `Product`.

## [0.6.0] - 2026-09-16

### Added

- Added JPQL syntax highlighting inside Java `@Query` strings and text blocks.
- Added concise JPQL hover documentation with syntax and a practical example for common clauses, operators, and functions.
- JPQL hover documentation is currently provided in English; multilingual support is planned for a later release.
- Added distinct highlighting for JPQL clauses, operators, entities, aliases, properties, parameters, functions, literals, and numeric values.
- Added a standard JPQL vocabulary covering joins, grouping, ordering, aggregate functions, string functions, numeric functions, temporal functions, collection functions, `TREAT`, `TYPE`, and `FUNCTION`.
- Added parsing of nested JPQL function calls such as `LOWER(CONCAT(...))` without corrupting the repository method return type.
- Added JPQL regression tests for nested functions and entity return types.

### Fixed

- Fixed `@Query` extraction stopping at the first closing parenthesis inside a JPQL function call.
- Fixed false diagnostics such as `JPQL query selects 'Post', but method returns 'LIKE'`.
- Fixed Ctrl+Click navigation for nested JPQL properties so `p.category.id` opens the property in `Category.java`.
- Added JPQL parameter type diagnostics when a named parameter type does not match the referenced property, for example `Category.id` declared as `Long` but passed as `UUID`.

## [0.5.0] - 2026-09-14

### Added

- Added generation for `readBy`, `getBy`, `queryBy`, `searchBy`, `streamBy`, `countBy`, and `removeBy` methods.
- Added generation for `NotIn`, null, and boolean predicates.
- Added quick fixes for close matches to unknown derived-query properties.
- Added regression coverage for three-predicate queries such as `findByEmailOrFirstnameOrLastname`.

### Fixed

- Fixed missing-parameter quick fixes so they add the first missing parameter instead of the last one.
- Fixed connector parsing around property names containing `And` or `Or` text.
- Fixed parameter extraction for nested generic types containing commas.
- Renamed the displayed extension to **Spring Data JPA Tools**.

## [0.4.0] - 2026-09-13

### Added

- Added configurable repository CodeLens entries and JPA entity/property hover information.
- Added configurable repository method generation for common operators, including `Containing`, `In`, and `Between`.
- Added regression tests for relation extraction, JPQL return validation, and generated operators.
- Added basic JPQL return-type diagnostics for entity, collection, `Optional`, `Page`, and `Slice` results.
- Added JPA relation metadata for common relationship annotations and explicit `targetEntity` support.

## [0.3.0] - 2026-09-08

### Added

- Added package-aware entity resolution for repositories and entities that share the same simple class name.
- Added Spring Data projection interface discovery through `getX()`, `isX()`, and `hasX()` accessors.
- Added derived-query parameter type validation, including collection parameters for `In` and `NotIn`.
- Added close-property suggestions for unknown derived-query and JPQL properties.
- Added the `Spring JPA: Generate Repository Method` command for `findBy`, `existsBy`, and `deleteBy` methods.
- Added the `Spring JPA: Rebuild Entity Index` command.
- Added automatic imports for generated `Optional`, `@Param`, and `Pageable` declarations.
- Added VS Code settings for diagnostic debounce, performance logging, and test-source indexing.

### Improved

- Improved `@Query` extraction for JPQL expressions containing parentheses, such as `COALESCE` and `CONCAT`.
- Improved generated repository method signatures and entity-property selection.
- Added regression tests covering package collisions, projections, type validation, typo suggestions, and method generation.

## [0.2.0] - 2026-09-08

### Added

- Added diagnostics for extra parameters in derived query methods.
- Added validation of properties used by `OrderBy` clauses.
- Added inherited and nested property resolution for JPQL aliases.
- Added chained `JOIN` alias resolution for JPQL queries.
- Added completion ordering with properties before operators and keywords.
- Added regression coverage for duplicate entity names, inherited properties, nested JPQL paths, and completion ordering.

### Improved

- Made the workspace entity index URI-aware so entities with the same class name do not overwrite each other.
- Added a 150 ms debounce to Java diagnostics during editing.
- Updated `F12` navigation to use inherited and nested property resolution.
- Improved incremental index updates when documents change or are deleted.

## [0.1.0] - 2026-09-05

- **Entity Model & Lombok**:
  - Full support for `@MappedSuperclass` inheritance and property merging.
  - Automatic property detection for Lombok `@Data`, `@Getter`, `@Value`.
  - Exclusion of `@Transient` fields and `transient` keyword.
  - Support for Java Records as projection / entity models.
- **Derived Query Grammar & Diagnostics**:
  - Formal grammar parser for method subject, modifiers (`Distinct`, `First\d*`, `Top\d*`), predicates, and `OrderBy`.
  - Support for underscore navigation (`Address_City`).
  - Validation of return types (`existsBy` $\to$ `boolean`, `countBy` $\to$ numeric).
  - Validation of method parameters count and types with missing parameter diagnostics.
  - Warning on `Page<T>` return type without `Pageable`.
- **Advanced JPQL & Text Blocks**:
  - Full support for Java 15+ Text Blocks (`"""..."""`) and multi-line `@Query`.
  - Resolution of table aliases across `JOIN` clauses.
  - Precise token offset calculation for diagnostics (eliminated `indexOf` collisions).
  - Alias property validation and parameter completion.
- **IDE Navigation & Quick-Fixes**:
  - Added `DefinitionProvider` (`Ctrl+Click` / `F12`) on derived query properties and JPQL elements.
  - Added `CodeActionProvider` (`Alt+Enter`) offering Quick-Fixes for missing parameters, `@Param` annotations, and return types.
  - Incremental `WorkspaceEntityIndex` synchronized with `FileSystemWatcher`.

## [0.0.2] - 2026-09-05

- Added Spring Data JPA method keyword and entity property completion.
- Added nested property completion for related entities.
- Added diagnostics for unknown derived-query properties.
- Added JPQL `@Query` validation and alias property completion.
- Fixed completion replacement so a partial prefix is replaced instead of appended.
- Improved Java property extraction for annotations, package-private fields, collections, and modifiers.
- Added support for generic repository return types and `@Param` method parameters.

## [0.0.1] - 2026-09-05

- Initial Marketplace-ready release.
