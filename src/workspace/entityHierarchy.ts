import * as vscode from 'vscode';
import { EntityInfo, EntityProperty } from '../entityModel';
import { extractRepositoryEntityNames } from '../repositoryIndex';
import { isSameModule, isSameOrSharedModule } from './moduleResolver';

const PACKAGE_DECLARATION = /\bpackage\s+([\w.]+)\s*;/;

export const COMMON_NON_ENTITY_TYPES = new Set([
	'string', 'long', 'integer', 'int', 'boolean', 'double', 'float', 'byte', 'short', 'char', 'character',
	'bigdecimal', 'biginteger', 'uuid', 'date', 'localdate', 'localdatetime', 'localtime', 'instant',
	'zoneddatetime', 'offsetdatetime', 'duration', 'list', 'set', 'collection', 'iterable', 'map',
	'optional', 'page', 'slice', 'stream', 'void', 'object',
	'arraylist', 'hashset', 'treeset', 'linkedhashset', 'linkedlist', 'vector',
]);

export function createEntityLookup(
	entities: readonly EntityInfo[],
	preferredPackage?: string,
	sourceText?: string,
	contextUri?: vscode.Uri,
): Map<string, EntityInfo> {
	const lookup = new Map<string, EntityInfo>();
	const priorities = new Map<string, number>();
	const imports = new Map<string, string>();
	for (const match of sourceText?.matchAll(/\bimport\s+([\w.]+)\s*;/g) ?? []) {
		const qualifiedName = match[1];
		imports.set(qualifiedName.split('.').pop()!.toLowerCase(), qualifiedName);
	}
	for (const entity of entities) {
		const qualifiedName = entity.packageName ? `${entity.packageName}.${entity.name}` : entity.name;
		lookup.set(qualifiedName.toLowerCase(), entity);
		const isImported = imports.get(entity.name.toLowerCase())?.toLowerCase() === qualifiedName.toLowerCase();
		const sameMod = contextUri ? isSameModule(entity.uri, contextUri) : true;
		const sharedMod = contextUri ? isSameOrSharedModule(entity.uri, contextUri) : true;
		const priority = isImported
			? 5
			: preferredPackage && entity.packageName === preferredPackage && sameMod
				? 4
				: sameMod
					? 3
					: sharedMod
						? 2
						: 1;
		for (const name of new Set([entity.name, entity.entityName].filter((candidate): candidate is string => Boolean(candidate)))) {
			const key = name.toLowerCase();
			if ((priorities.get(key) ?? 0) < priority) {
				lookup.set(key, entity);
				priorities.set(key, priority);
			}
		}
	}
	return lookup;
}

/**
 * Returns all accessible properties for the repository's entity,
 * resolving inheritance (@MappedSuperclass, superclasses) and nested relations/embedded types.
 */
export function findEntityProperties(
	repositoryText: string,
	entities: readonly EntityInfo[],
	repositoryEntityName?: string,
	contextUri?: vscode.Uri,
): readonly EntityProperty[] {
	const names = repositoryEntityName ? [repositoryEntityName] : extractRepositoryEntityNames(repositoryText);
	const repositoryPackage = repositoryText.match(PACKAGE_DECLARATION)?.[1];
	const namedEntities = names.length > 0
		? entities.filter((entity) => names.includes(entity.name))
		: entities;
	const samePackage = repositoryPackage
		? namedEntities.filter((entity) => entity.packageName === repositoryPackage)
		: [];
	const importedTypes = new Set([...repositoryText.matchAll(/\bimport\s+([\w.]+)\s*;/g)].map((match) => match[1].toLowerCase()));
	const explicitlyImported = namedEntities.filter((entity) =>
		importedTypes.has(`${entity.packageName ? `${entity.packageName}.` : ''}${entity.name}`.toLowerCase()),
	);
	const selected = explicitlyImported.length > 0
		? explicitlyImported
		: samePackage.length > 0
			? samePackage
			: namedEntities;

	const properties = new Map<string, EntityProperty>();
	const entitiesByName = createEntityLookup(entities, repositoryPackage, repositoryText, contextUri);

	for (const entity of selected) {
		const fullEntity = resolveEntityHierarchy(entity, entitiesByName);
		addEntityProperties(fullEntity, '', new Set(), properties, entitiesByName);
	}

	return [...properties.values()].sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Merges superclass properties (e.g. from @MappedSuperclass) into the entity.
 */
export function resolveEntityHierarchy(
	entity: EntityInfo,
	entitiesByName: ReadonlyMap<string, EntityInfo>,
	visited = new Set<string>(),
): EntityInfo {
	if (!entity.superclassName || visited.has(entity.name)) {
		return entity;
	}

	visited.add(entity.name);
	const superEntity = findEntityByName(entitiesByName, entity.superclassName);
	if (!superEntity) {
		return entity;
	}

	const resolvedSuper = resolveEntityHierarchy(superEntity, entitiesByName, visited);
	const combinedProps = new Map<string, EntityProperty>();

	for (const prop of resolvedSuper.properties) {
		combinedProps.set(prop.name, prop);
	}
	for (const prop of entity.properties) {
		combinedProps.set(prop.name, prop);
	}

	return {
		...entity,
		properties: [...combinedProps.values()].sort((a, b) => a.name.localeCompare(b.name)),
	};
}

function addEntityProperties(
	entity: EntityInfo,
	prefix: string,
	ancestors: ReadonlySet<string>,
	properties: Map<string, EntityProperty>,
	entitiesByName: ReadonlyMap<string, EntityInfo>,
	depth = 0,
): void {
	if (ancestors.has(entity.name) || depth > 2) {
		return;
	}

	const nextAncestors = new Set(ancestors).add(entity.name);
	for (const property of entity.properties) {
		const camelName = `${prefix}${prefix ? capitalize(property.name) : property.name}`;
		properties.set(camelName, {
			name: camelName,
			type: property.type,
			isId: property.isId,
			relation: property.relation,
			targetEntity: property.targetEntity,
			mongoFieldName: property.mongoFieldName,
			isCollection: property.isCollection,
			location: property.location,
		});

		if (prefix) {
			const underscoreName = `${prefix}_${property.name}`;
			properties.set(underscoreName, {
				name: underscoreName,
				type: property.type,
				isId: property.isId,
				relation: property.relation,
				targetEntity: property.targetEntity,
				mongoFieldName: property.mongoFieldName,
				isCollection: property.isCollection,
				location: property.location,
			});
		}

		const referencedNames = property.targetEntity ? [property.targetEntity] : referencedEntityNames(property.type);
		for (const referencedEntityName of referencedNames) {
			const referencedEntity = findEntityByName(entitiesByName, referencedEntityName);
			if (referencedEntity) {
				const resolvedReferenced = resolveEntityHierarchy(referencedEntity, entitiesByName);
				addEntityProperties(resolvedReferenced, camelName, nextAncestors, properties, entitiesByName, depth + 1);
			}
		}
	}
}

export function findEntityByName(entitiesByName: ReadonlyMap<string, EntityInfo>, name: string): EntityInfo | undefined {
	const key = name.toLowerCase();
	if (COMMON_NON_ENTITY_TYPES.has(key)) {
		return undefined;
	}
	const direct = entitiesByName.get(key);
	if (direct) {
		return direct;
	}
	return entitiesByName.get(name);
}

export function referencedEntityNames(type: string): string[] {
	return [...type.matchAll(/\b[A-Z]\w*\b/g)]
		.map((match) => match[0])
		.filter((name) => !COMMON_NON_ENTITY_TYPES.has(name.toLowerCase()));
}

export function resolveEntityPropertyPath(
	entity: EntityInfo,
	propertyPath: string,
	entitiesByName: ReadonlyMap<string, EntityInfo>,
): EntityProperty | undefined {
	return resolveEntityPropertyPathWithOwner(entity, propertyPath, entitiesByName)?.property;
}

export function resolveEntityPropertyPathWithOwner(
	entity: EntityInfo,
	propertyPath: string,
	entitiesByName: ReadonlyMap<string, EntityInfo>,
): { property: EntityProperty; owner: EntityInfo } | undefined {
	let currentEntity = entity;
	let resolved: EntityProperty | undefined;
	let owner: EntityInfo | undefined;

	for (const segment of propertyPath.split('.')) {
		const current = resolveEntityHierarchy(currentEntity, entitiesByName);
		resolved = current.properties.find((property) => property.name.toLowerCase() === segment.toLowerCase());
		if (!resolved) {
			return undefined;
		}
		owner = current;
		const nextEntityName = referencedEntityNames(resolved.type).find((name) => findEntityByName(entitiesByName, name));
		if (nextEntityName) {
			currentEntity = findEntityByName(entitiesByName, nextEntityName)!;
		}
	}

	return resolved && owner ? { property: resolved, owner } : undefined;
}

export function resolveDerivedPropertyPath(
	entityName: string,
	derivedPropertyName: string,
	entities: readonly EntityInfo[],
): string | undefined {
	const entityLookup = createEntityLookup(entities);
	const rootEntity = entityLookup.get(entityName.toLowerCase());
	if (!rootEntity) {
		return undefined;
	}

	if (derivedPropertyName.includes('_')) {
		const path: string[] = [];
		let currentEntity = rootEntity;
		const segments = derivedPropertyName.split('_');
		for (let index = 0; index < segments.length; index++) {
			const propertyName = uncapitalize(segments[index]);
			const current = resolveEntityHierarchy(currentEntity, entityLookup);
			const property = current.properties.find((candidate) => candidate.name.toLowerCase() === propertyName.toLowerCase());
			if (!property) {
				return undefined;
			}
			path.push(property.name);
			if (index < segments.length - 1) {
				const nextEntity = resolvePropertyEntity(property, entityLookup);
				if (!nextEntity) {
					return undefined;
				}
				currentEntity = nextEntity;
			}
		}
		return path.join('.');
	}

	const resolveCamelPath = (entity: EntityInfo, remaining: string, ancestors: ReadonlySet<string>): string | undefined => {
		const current = resolveEntityHierarchy(entity, entityLookup);
		const direct = current.properties.find((property) => capitalize(property.name) === remaining);
		if (direct) {
			return direct.name;
		}

		for (const property of current.properties) {
			const prefix = capitalize(property.name);
			if (!remaining.startsWith(prefix) || remaining.length === prefix.length) {
				continue;
			}
			const nextEntity = resolvePropertyEntity(property, entityLookup);
			if (!nextEntity) {
				continue;
			}
			const entityKey = `${nextEntity.uri.toString()}:${nextEntity.name}`;
			if (ancestors.has(entityKey)) {
				continue;
			}
			const nestedPath = resolveCamelPath(nextEntity, remaining.slice(prefix.length), new Set(ancestors).add(entityKey));
			if (nestedPath) {
				return `${property.name}.${nestedPath}`;
			}
		}
		return undefined;
	};

	const rootKey = `${rootEntity.uri.toString()}:${rootEntity.name}`;
	return resolveCamelPath(rootEntity, derivedPropertyName, new Set([rootKey]));
}

function resolvePropertyEntity(
	property: EntityProperty,
	entitiesByName: ReadonlyMap<string, EntityInfo>,
): EntityInfo | undefined {
	if (property.targetEntity) {
		const target = findEntityByName(entitiesByName, property.targetEntity);
		if (target) {
			return target;
		}
	}
	const referencedName = referencedEntityNames(property.type)
		.find((name) => findEntityByName(entitiesByName, name));
	return referencedName ? findEntityByName(entitiesByName, referencedName) : undefined;
}

function capitalize(value: string): string {
	return value[0].toUpperCase() + value.slice(1);
}

function uncapitalize(value: string): string {
	return value.length > 0 ? value[0].toLowerCase() + value.slice(1) : value;
}
