import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const values = object => Object.values(object ?? {});
const by = (list, key, better) => values(list).reduce((best, item) => (!best || better(item[key], best[key]) ? item : best), null);
Object.assign(globalThis, {
	RESOURCES_ALL: ['energy', 'H', 'O'],
	RESOURCE_ENERGY: 'energy',
	RESOURCE_POWER: 'power',
	RESOURCE_OPS: 'ops',
	ORDER_BUY: 'buy',
	ORDER_SELL: 'sell',
	PIXEL: 'pixel',
	INTERSHARD_RESOURCES: ['pixel'],
	STORAGE_CAPACITY: 1_000_000,
	REACTION_TIME: {},
	MARKET_FEE: 0.05,
	BOOSTS: {},
	STRUCTURE_POWER_SPAWN: 'powerSpawn',
	OK: 0,
	_: {
		each: (object, callback) => Object.entries(object ?? {}).forEach(([key, value]) => callback(value, key)),
		filter: (list, predicate) => values(list).filter(predicate ?? Boolean),
		some: (list, predicate) => values(list).some(predicate),
		size: list => values(list).length,
		keys: object => Object.keys(object ?? {}),
		sum: (list, iteratee) => values(list).reduce((total, item) => total + iteratee(item), 0),
		reduce: (list, callback, start) => values(list).reduce(callback, start),
		min: (list, key) => by(list, key, (a, b) => a < b),
		max: (list, key) => by(list, key, (a, b) => a > b),
	},
});

const stubs = {
	hivemind: {default: {log: () => ({debug() {}, info() {}, error() {}}), settings: {get: () => true}}},
	'process/process': {default: class {}},
	utilities: {default: {getReactionRecipes: () => ({})}},
	'room-defense': {ENEMY_STRENGTH_NORMAL: 2},
	'utils/cache': {default: {inHeap: (key, maxAge, callback) => callback()}},
	'utils/terminal-connection': {roomsHaveTerminalConnection: () => true},
};

function load(path) {
	const source = readFileSync(new URL(`../../src/${path}.ts`, import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}});
	const module = {exports: {}};
	new Function('require', 'module', 'exports', outputText)(name => stubs[name] ?? {}, module, module.exports);
	return module.exports;
}

const ResourceLevelManager = load('room/resource-level-manager').default;
const resourceLevelManager = new ResourceLevelManager({isDepositResource: () => false, isCommodityResource: () => false, isBoostResource: () => false});
const containerEntries = {ResourceLevelManager: resourceLevelManager, FunnelManager: {isFunnelingTo: () => false}};
stubs['utils/container'] = {default: {get: name => containerEntries[name]}};
stubs['utils/store'] = load('utils/store');
const TradeProcess = load('process/trade').default;

const days = price => [1, 2, 3, 4, 5].map(day => ({date: day, resourceType: '', volume: 10_000, avgPrice: price, stddevPrice: price / 10}));

function makeRoom(name, {terminal = {H: 40_000, energy: 20_000}, storage = {energy: 100_000}, enemies = 0, memory = {}} = {}) {
	const room = {
		name,
		memory,
		terminal: terminal && {store: terminal},
		storage: storage && {store: storage},
		controller: {level: 8},
		myStructuresByType: {},
		defense: {getEnemyStrength: () => enemies, isAnyRoomUnderAttack: () => false},
		prepared: [],
		stopped: 0,
		isEvacuating: () => false,
		isFullOn: () => false,
		getCurrentResourceAmount: type => (room.storage?.store[type] ?? 0) + (room.terminal?.store[type] ?? 0),
		prepareForTrading: (type, amount) => room.prepared.push([type, amount]),
		stopTradePreparation: () => room.stopped++,
		getResourceState() {
			const totalResources = {...room.storage?.store};
			for (const [type, amount] of Object.entries(room.terminal?.store ?? {})) totalResources[type] = (totalResources[type] ?? 0) + amount;
			return {totalResources, canTrade: Boolean(room.terminal), mineralTypes: [], isEvacuating: false};
		},
	};
	return room;
}

// Buyers and sellers are given relative to the average price of 1.
function setup({rooms = [makeRoom('W1N1')], credits = 0, buyers = [], sellers = [], price = 1, energyPrice = 0.01} = {}) {
	const deals = [];
	const created = [];
	const orders = [
		...buyers.map((factor, i) => ({id: `buy${i}`, type: 'buy', price: factor * price})),
		...sellers.map((factor, i) => ({id: `sell${i}`, type: 'sell', price: factor * price})),
	];
	globalThis.Game = {
		time: 1000,
		myRooms: rooms,
		rooms: Object.fromEntries(rooms.map(room => [room.name, room])),
		powerCreeps: {},
		market: {
			credits,
			orders: {},
			getHistory: type => days(type === 'energy' ? energyPrice : price).map(day => ({...day, resourceType: type})),
			getAllOrders: filter => orders.map(order => ({...order, resourceType: filter.resourceType, amount: 100_000, remainingAmount: 100_000, roomName: 'E1S1'})).filter(order => order.type === filter.type),
			calcTransactionCost: amount => Math.ceil(amount / 2),
			deal(id, amount) {
				deals.push(amount);
				return 0;
			},
			createOrder(order) {
				created.push(order);
				return 0;
			},
		},
	};

	const trade = new TradeProcess();
	trade.dealtRooms = new Set();
	trade.availableCredits = 0;
	const states = () => trade.getRoomResourceStates().rooms;

	return {
		trade,
		rooms,
		deals,
		created,
		sell: (keep = 20_000, type = 'H') => trade.instaSellResources(type, states(), keep),
		order: (keep = 20_000, type = 'H') => trade.trySellResources(type, states(), keep),
	};
}

test('needing credits lowers the price we accept', () => {
	const poor = setup({buyers: [0.65]});
	poor.sell();
	assert.deepEqual(poor.deals, [10_000]);

	const rich = setup({buyers: [0.65], credits: 100_000});
	rich.sell();
	assert.deepEqual(rich.deals, []);

	const goodPrice = setup({buyers: [1.06], credits: 100_000});
	goodPrice.sell();
	assert.deepEqual(goodPrice.deals, [10_000]);

	const lowball = setup({buyers: [0.3]});
	lowball.sell();
	assert.deepEqual(lowball.deals, []);
});

test('prices come from real trades only', () => {
	const {trade} = setup({sellers: [10, 10]});
	assert.equal(trade.getPriceData('H').average, 1);

	Game.market.getHistory = () => [];
	assert.equal(trade.getPriceData('H'), null);
});

test('transfer energy is part of the price', () => {
	const world = setup({buyers: [1.2], credits: 100_000, energyPrice: 1});
	world.sell();
	assert.deepEqual(world.deals, []);
});

test('rooms keep the energy they need', () => {
	for (const options of [{terminal: {H: 40_000, energy: 5000}, storage: {energy: 4000}}, {enemies: 2}]) {
		const world = setup({rooms: [makeRoom('W1N1', options)], buyers: [2]});
		world.sell();
		world.order();
		assert.deepEqual([world.deals, world.created, world.rooms[0].prepared], [[], [], []]);
	}

	const world = setup({rooms: [makeRoom('W1N1', {terminal: {H: 40_000, energy: 11_000}, storage: {}})], buyers: [2]});
	world.sell();
	assert.deepEqual(world.deals, [2000]);
});

test('energy preparation stops in rooms that are low', () => {
	const low = makeRoom('W1N1', {terminal: {energy: 5000}, storage: {}, memory: {fillTerminal: 'energy'}});
	const fine = makeRoom('W2N1', {memory: {fillTerminal: 'energy'}});
	const {trade} = setup({rooms: [low, fine]});
	trade.manageTradeOrders = () => {};
	trade.run();
	assert.deepEqual([low.stopped, fine.stopped], [1, 0]);
});

test('inputs of the running reaction stay in the room', () => {
	const room = makeRoom('W1N1', {terminal: {H: 12_000, energy: 20_000}, memory: {currentReaction: ['H', 'O']}});
	const world = setup({rooms: [room], buyers: [2]});
	world.sell(0);
	assert.deepEqual(world.deals, [2000]);
});

test('rooms without terminal do not count', () => {
	const options = {terminal: null, storage: {H: 30_000}};
	const {trade} = setup({rooms: [makeRoom('W1N1'), makeRoom('W2N1', options), makeRoom('W3N1', options)]});
	const {rooms, total} = trade.getRoomResourceStates();
	assert.deepEqual([total.rooms, total.resources.H, Object.keys(rooms).length], [1, 40_000, 3]);
});

test('what the terminal has ready is dealt right away', () => {
	const ready = setup({rooms: [makeRoom('W1N1', {terminal: {H: 3000, energy: 20_000}, storage: {H: 37_000, energy: 100_000}})], buyers: [2]});
	ready.sell();
	assert.deepEqual([ready.deals, ready.rooms[0].prepared], [[3000], []]);

	const notReady = setup({rooms: [makeRoom('W1N1', {terminal: {H: 200, energy: 20_000}, storage: {H: 39_800, energy: 100_000}})], buyers: [2]});
	notReady.sell();
	assert.deepEqual([notReady.deals, notReady.rooms[0].prepared], [[], [['H', 10_000]]]);
});

test('sell orders are sized by their fee', () => {
	const rooms = () => [makeRoom('W1N1', {terminal: {H: 40_000, O: 40_000, energy: 20_000}})];
	const world = setup({rooms: rooms(), credits: 10_000, price: 100, buyers: [0.65]});
	world.order();
	world.order(20_000, 'O');
	assert.equal(world.created.length, 1);
	const [{price, totalAmount}] = world.created;
	assert.ok(totalAmount >= 100 && price * totalAmount * 0.05 <= 1000);
	assert.deepEqual(world.deals, []);

	const broke = setup({rooms: rooms(), credits: 100, price: 100, buyers: [0.65]});
	broke.order();
	assert.deepEqual([broke.created, broke.deals.length], [[], 1]);
});

// A trade run that only does one forced buy per room, at 2 credits per unit.
function buyRun(credits, rooms = [makeRoom('W1N1')]) {
	const world = setup({rooms, credits, sellers: [2]});
	world.trade.manageTradeOrders = () => {
		for (const [name, state] of Object.entries(world.trade.getRoomResourceStates().rooms)) {
			world.trade.instaBuyResources('H', {[name]: state}, true);
		}
	};
	world.trade.run();
	return world;
}

test('buys are limited to the credits we can spend', () => {
	// 10_000 credits stay in reserve, so 1000 are left for 500 units.
	assert.deepEqual(buyRun(11_000).deals, [500]);
	assert.deepEqual(buyRun(1_000_000).deals, [10_000]);

	const lowEnergy = buyRun(11_000, [makeRoom('W1N1', {terminal: {energy: 100}})]);
	assert.deepEqual([lowEnergy.deals, lowEnergy.rooms[0].prepared], [[200], [['energy', 250]]]);
});

test('nothing is prepared for a buy we cannot pay', () => {
	const world = buyRun(10_001, [makeRoom('W1N1', {terminal: {energy: 0}})]);
	assert.deepEqual([world.deals, world.rooms[0].prepared], [[], []]);
});

test('buys in one run share the credits', () => {
	assert.deepEqual(buyRun(40_000, [makeRoom('W1N1'), makeRoom('W2N1')]).deals, [10_000, 5000]);
});
