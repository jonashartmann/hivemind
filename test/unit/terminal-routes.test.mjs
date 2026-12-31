import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as terminalConnection from '../../src/utils/terminal-connection.ts';

let connectionChecks = 0;
let orders = [];
const makeRoom = name => ({
	name,
	memory: {},
	terminal: {store: {energy: 100_000, getFreeCapacity: () => 100_000, getCapacity: () => 300_000}},
	defense: {getEnemyStrength: () => 0},
	isEvacuating: () => false,
	isClearingTerminal: () => false,
	isClearingStorage: () => false,
});
const rooms = {W1N1: makeRoom('W1N1'), W2N1: makeRoom('W2N1'), W5N5: makeRoom('W5N5')};

Object.assign(globalThis, {
	RESOURCE_ENERGY: 'energy',
	RESOURCE_POWER: 'power',
	ORDER_BUY: 'buy',
	ORDER_SELL: 'sell',
	INTERSHARD_RESOURCES: ['pixel'],
	Memory: {},
	Game: {
		time: 100,
		rooms,
		shard: {name: 'shard3'},
		market: {
			calcTransactionCost: () => 100,
			getAllOrders: ({type, resourceType}) => orders.filter(order => order.type === type && order.resourceType === resourceType),
			getHistory: () => [],
		},
		map: {
			getRoomLinearDistance: () => 1,
			hasTerminalConnection(from, to) {
				connectionChecks++;
				return from !== 'W5N5' && to !== 'W5N5';
			},
		},
	},
	_: {
		each(list, iteratee) {
			for (const [key, value] of Object.entries(list)) iteratee(value, key);
		},
	},
});

function load(path) {
	const source = readFileSync(new URL(path, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	const stubs = {
		'utils/terminal-connection': terminalConnection,
		'utils/cache': {default: {inObject: (object, key, maxAge, generate) => generate(), inHeap: (key, maxAge, generate) => generate()}},
		'utils/store': {getResourcesIn: store => Object.keys(store)},
		utilities: {default: {getReactionRecipes: () => ({})}},
		'room-defense': {ENEMY_STRENGTH_NONE: 0},
	};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {default: class {}}, module, module.exports);
	return module.exports.default;
}

const TradeRouteManager = load('../../src/empire/trade-route-manager.ts');
const TradeProcess = load('../../src/process/trade.ts');

function getTargets(states) {
	Game.myRooms = Object.entries(states).map(([name, level]) => Object.assign(rooms[name], {
		getResourceState: () => ({canTrade: true, totalResources: {U: level === 'high' ? 50_000 : 100}, state: {U: level}}),
	}));
	return new TradeRouteManager({}).getAvailableTransportRoutes().map(route => route.target);
}

const order = (id, type, price, roomName, resourceType = 'U') => ({id, type, price, roomName, resourceType, amount: 1000});

// Without the constant (engine 4.3.4) every room counts as connected.
for (const terminalNodes of [false, true]) {
	const suffix = terminalNodes ? ' (terminal nodes)' : ' (engine 4.3.4)';
	const setup = () => {
		if (terminalNodes) globalThis.STRUCTURE_TERMINAL_NODE = 'terminalNode';
		else delete globalThis.STRUCTURE_TERMINAL_NODE;
		Memory.requests = {};
		connectionChecks = 0;
	};

	test('transport routes' + suffix, () => {
		setup();
		assert.deepEqual(getTargets({W1N1: 'high', W2N1: 'low', W5N5: 'low'}), terminalNodes ? ['W2N1'] : ['W2N1', 'W5N5']);
	});

	test('resource requests' + suffix, () => {
		setup();
		Memory.requests.trade = {U: {W5N5: {lastSeen: 100, priority: 1}}};
		assert.deepEqual(getTargets({W1N1: 'high'}), terminalNodes ? [] : ['W5N5']);
	});

	test('best orders' + suffix, () => {
		setup();
		const trade = new TradeProcess({});
		orders = [
			order('buy-near', 'buy', 1, 'W2N1'),
			order('buy-far', 'buy', 2, 'W5N5'),
			order('sell-near', 'sell', 2, 'W2N1'),
			order('sell-far', 'sell', 1, 'W5N5'),
		];
		assert.equal(trade.findBestBuyOrder('U', 'W1N1').id, terminalNodes ? 'buy-near' : 'buy-far');
		assert.equal(trade.findBestSellOrder('U', 'W1N1').id, terminalNodes ? 'sell-near' : 'sell-far');

		orders = [order('buy-far', 'buy', 2, 'W5N5'), order('sell-far', 'sell', 1, 'W5N5')];
		assert.equal(trade.findBestBuyOrder('U', 'W1N1')?.id, terminalNodes ? undefined : 'buy-far');
		assert.equal(trade.findBestSellOrder('U', 'W1N1')?.id, terminalNodes ? undefined : 'sell-far');
	});

	test('intershard orders need no connection' + suffix, () => {
		setup();
		const trade = new TradeProcess({});
		orders = [order('buy', 'buy', 1, undefined, 'pixel'), order('sell', 'sell', 1, undefined, 'pixel')];
		assert.equal(trade.findBestBuyOrder('pixel', null).id, 'buy');
		assert.equal(trade.findBestSellOrder('pixel', null).id, 'sell');
		assert.equal(connectionChecks, 0);
	});
}
