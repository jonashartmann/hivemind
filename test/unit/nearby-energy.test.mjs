import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as energySourceWeight from '../../src/utils/energy-source-weight.ts';
import * as spawnEnergyReserve from '../../src/utils/spawn-energy-reserve.ts';

Object.assign(globalThis, {
	FIND_DROPPED_RESOURCES: 'drops',
	FIND_TOMBSTONES: 'tombstones',
	FIND_RUINS: 'ruins',
	RESOURCE_ENERGY: 'energy',
	RESOURCE_POWER: 'power',
	STRUCTURE_CONTAINER: 'container',
	PathFinder: {search: () => ({incomplete: false})},
	_: {filter: (list, predicate) => Object.values(list ?? {}).filter(predicate)},
});

function load(path) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	const stubs = {
		'utils/energy-source-weight': energySourceWeight,
		'utils/spawn-energy-reserve': spawnEnergyReserve,
		'utils/store': {getResourcesIn: store => Object.keys(store).filter(key => key === 'energy')},
	};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports.default;
}

const DropSource = load('../../src/dispatcher/resource-source/drop.ts');
const ContainerSource = load('../../src/dispatcher/resource-source/container.ts');
const GraveSource = load('../../src/dispatcher/resource-source/grave.ts');
const HarvesterRole = load('../../src/role/harvester.ts');
const utilities = load('../../src/utilities.ts');

// A position is just its distance from the creep.
function choose({drops = [], containers = [], graves = [], full = false, role = 'transporter', capacity = 200}) {
	const room = {
		energyAvailable: full ? 550 : 300,
		energyCapacityAvailable: 550,
		memory: {},
		creepsByRole: {},
		sources: [{getNearbyContainer: () => containers[0]}],
		bays: [],
		find: type => ({drops, tombstones: graves, ruins: []})[type],
		getStorageLocation: () => null,
		getCurrentResourceAmount: () => 0,
		getFreeStorage: () => 10_000,
		getCreepsWithOrder: () => [],
	};
	room.structuresByType = {container: containers};
	for (const container of containers) container.room = room;
	const creep = {
		room,
		memory: {role},
		pos: {getRangeTo: range => range},
		store: {getCapacity: () => capacity, getFreeCapacity: () => capacity, getUsedCapacity: () => 0},
	};
	const options = [DropSource, ContainerSource, GraveSource].flatMap(Provider => new Provider(room).getTasks({creep}));

	return utilities.getBestOption(options).target;
}

const pile = (id, amount, pos) => ({id, amount, pos, resourceType: 'energy'});
const container = (id, amount, pos) => ({id, pos, store: {energy: amount, getUsedCapacity: () => amount}});
const grave = (id, amount, pos) => ({id, pos, store: {energy: amount, getUsedCapacity: () => amount}});

test('transporter prefers a near pile that fills it over a bigger one further away', () => {
	assert.equal(choose({drops: [pile('near', 300, 7), pile('far', 500, 20)]}), 'near');
	assert.equal(choose({graves: [grave('near', 300, 7)], drops: [pile('far', 500, 20)]}), 'near');
});

test('a near pile that fills only a small part loses to a full load a few tiles further', () => {
	assert.equal(choose({capacity: 800, drops: [pile('part', 200, 5), pile('full', 2000, 8)]}), 'full');
});

test('container and pile of equal priority are compared the same way', () => {
	assert.equal(choose({containers: [container('container', 300, 7)], drops: [pile('pile', 500, 20)]}), 'container');
	assert.equal(choose({containers: [container('container', 500, 20)], drops: [pile('pile', 300, 7)]}), 'pile');
});

test('weighs by amount when extensions are full or for builders', () => {
	for (const context of [{full: true}, {role: 'builder'}]) {
		assert.equal(choose({...context, drops: [pile('near', 300, 7), pile('far', 500, 20)]}), 'far');
		assert.equal(choose({...context, containers: [container('container', 300, 7)], drops: [pile('pile', 500, 20)]}), 'pile');
		assert.equal(choose({...context, graves: [grave('near', 300, 7)], drops: [pile('far', 500, 20)]}), 'far');
	}
});

test('harvester drops its delivery order when it goes back to harvesting', () => {
	const creep = {memory: {harvesting: false, order: {type: 'bay', name: '10,10'}}};
	new HarvesterRole().setHarvesterState(creep, true);
	assert.equal(creep.memory.order, undefined);
});
