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
	RESOURCE_BATTERY: 'battery',
	ORDER_BUY: 'buy',
	ORDER_SELL: 'sell',
	PIXEL: 'pixel',
	INTERSHARD_RESOURCES: ['pixel'],
	STORAGE_CAPACITY: 1_000_000,
	REACTION_TIME: {OH: 20, UH: 10},
	LAB_REACTION_AMOUNT: 5,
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
	hivemind: {default: {log: () => ({debug() {}, info() {}, error() {}}), settings: {get: name => name !== 'allowBuyingPixels'}}},
	'process/process': {default: class {}},
	utilities: {default: {getReactionRecipes: () => ({OH: ['O', 'H'], UH: ['U', 'H']})}},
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
const LabManager = load('empire/lab-manager').default;
const containerEntries = {
	ResourceLevelManager: resourceLevelManager,
	FunnelManager: {isFunnelingTo: () => false},
	LabManager: new LabManager(),
	ResourceInformation: {isDepositResource: () => false, isCommodityResource: () => false},
};
stubs['utils/container'] = {default: {get: name => containerEntries[name]}};
stubs['utils/store'] = load('utils/store');
const TradeProcess = load('process/trade').default;

const days = price => [1, 2, 3, 4, 5].map(day => ({date: day, resourceType: '', volume: 10_000, avgPrice: price, stddevPrice: price / 10}));

// Hidden from key iteration, like the methods of a real store.
const withCapacity = store => Object.defineProperties({...store}, {
	getFreeCapacity: {value: () => 500_000},
	getCapacity: {value: () => 1_000_000},
});

function makeRoom(name, {terminal = {H: 40_000, energy: 20_000}, storage = {energy: 100_000}, enemies = 0, memory = {}, factory = false} = {}) {
	const room = {
		name,
		memory,
		terminal: terminal && {store: withCapacity(terminal)},
		storage: storage && {store: withCapacity(storage)},
		getStoredEnergy: () => room.getCurrentResourceAmount('energy'),
		factory: factory ? {isOperational: () => true} : undefined,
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
// `prices` and `offers` set the average price and the sell orders of single resources.
// An offer is a price, or a list of prices and rooms. `transfer` is the energy cost per unit.
function setup({rooms = [makeRoom('W1N1')], credits = 0, buyers = [], sellers = [], price = 1, energyPrice = 0.01, prices = {}, offers, marketOrders = {}, transactions, transfer = () => 0.5} = {}) {
	const deals = [];
	const dealt = [];
	const created = [];
	const cancelled = [];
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
			orders: marketOrders,
			outgoingTransactions: transactions,
			getHistory: type => days(prices[type] ?? (type === 'energy' ? energyPrice : price)).map(day => ({...day, resourceType: type})),
			getAllOrders(filter) {
				let list = orders;
				if (offers) {
					const offer = offers[filter.resourceType] ?? [];
					list = [offer].flat().map(entry => (typeof entry === 'number' ? {id: filter.resourceType, type: 'sell', price: entry} : {type: 'sell', ...entry}));
				}

				return list.map(order => ({roomName: 'E1S1', ...order, resourceType: filter.resourceType, amount: 100_000, remainingAmount: 100_000})).filter(order => order.type === filter.type);
			},
			cancelOrder: id => cancelled.push(id),
			calcTransactionCost: (amount, from, to) => Math.ceil(amount * transfer(to)),
			deal(id, amount) {
				deals.push(amount);
				dealt.push([id, amount]);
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
		dealt,
		created,
		cancelled,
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

// A trade run that only buys H once per room, at 2 credits per unit.
function buyRun(credits, rooms = [makeRoom('W1N1')], options = {}) {
	const world = setup({rooms, credits, price: 4, sellers: [0.5], ...options});
	world.trade.manageTradeOrders = () => {
		for (const [name, state] of Object.entries(world.trade.getRoomResourceStates().rooms)) {
			world.trade.instaBuyResources('H', {[name]: state});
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
	assert.deepEqual([lowEnergy.deals, lowEnergy.rooms[0].prepared], [[], [['energy', 250]]]);
});

test('nothing is prepared for a buy we cannot pay', () => {
	const world = buyRun(10_001, [makeRoom('W1N1', {terminal: {energy: 0}})]);
	assert.deepEqual([world.deals, world.rooms[0].prepared], [[], []]);
});

test('buys in one run share the credits', () => {
	assert.deepEqual(buyRun(40_000, [makeRoom('W1N1'), makeRoom('W2N1')]).deals, [10_000, 5000]);
});

test('open buy orders count as spent', () => {
	const marketOrders = {a: {id: 'a', type: 'buy', resourceType: 'O', price: 1, remainingAmount: 500, created: 1000}};
	assert.deepEqual(buyRun(11_000, undefined, {marketOrders}).deals, [250]);

	// An order that is about to be cancelled takes nothing.
	marketOrders.a.created = -100_000;
	assert.deepEqual(buyRun(11_000, undefined, {marketOrders}).deals, [500]);
});

// The credits a whole run leaves for normal purchases.
function budget(transactions) {
	const world = setup({credits: 100_000, energyPrice: 3, transactions});
	let available;
	world.trade.manageTradeOrders = () => {
		available = world.trade.availableCredits;
	};

	world.trade.run();
	return available;
}

test('the reserve follows income', () => {
	const sale = (amount, time = 0) => ({time, amount, order: {price: 2}});

	assert.equal(budget([]), 90_000);
	assert.equal(budget([sale(15_000)]), 85_000);
	assert.equal(budget([sale(15_000), sale(10_000)]), 75_000);
	// At most the price of 10_000 energy.
	assert.equal(budget([sale(1_000_000)]), 70_000);
	// Old sales and transfers without order are no income.
	assert.equal(budget([sale(25_000, -9001), {time: 0, amount: 100_000}]), 90_000);
});

function makeLabRoom(name, terminal = {O: 20_000}, reactors = 8) {
	return makeRoom(name, {
		terminal: {energy: 20_000, ...terminal},
		storage: {energy: 200_000},
		memory: {canPerformReactions: true, labs: {reactor: Array.from({length: reactors}, (_, i) => `lab${i}`)}},
	});
}

// A whole trade run. OH is worth 3 before fee and time, so H and O at 1 pay off. H is offered cheaply.
function runTrade(options) {
	const world = setup({rooms: [makeLabRoom('W1N1')], credits: 100_000, prices: {OH: 3, UH: 0.1}, offers: {H: 0.8}, ...options});
	world.trade.run();
	return world;
}

const nothing = world => assert.deepEqual([world.deals, world.created, world.rooms[0].prepared], [[], [], []]);
const buyOrder = (id, resourceType, price, remainingAmount = 20_000) => ({id, type: 'buy', resourceType, price, remainingAmount, roomName: 'W1N1'});

test('a useful mineral is bought at a fair price', () => {
	assert.deepEqual(runTrade({rooms: [makeLabRoom('W1N1', {H: 12_000, O: 20_000})]}).dealt, [['H', 8000]]);
});

test('nothing is bought without a lab room or a reaction that pays', () => {
	nothing(runTrade({rooms: [makeRoom('W1N1', {terminal: {O: 20_000, energy: 20_000}, storage: {energy: 200_000}})]}));
	nothing(runTrade({prices: {OH: 1.5, UH: 0.1}}));
});

test('transfer energy can make a reaction not pay', () => {
	assert.deepEqual(runTrade({energyPrice: 5}).deals, []);
});

test('offers above the price limit are left alone', () => {
	const world = runTrade({offers: {H: 1.2}});
	assert.deepEqual(world.deals, []);
	assert.equal(world.created.length, 1);
});

test('inputs are only bought up to what the labs can use', () => {
	nothing(runTrade({rooms: [makeLabRoom('W1N1', {H: 20_000, O: 20_000})]}));

	// One reactor lab uses 10_000 in 40_000 ticks.
	assert.deepEqual(runTrade({rooms: [makeLabRoom('W1N1', {H: 4000, O: 20_000}, 1)]}).deals, [6000]);

	const marketOrders = {a: buyOrder('a', 'H', 0.8, 8000)};
	nothing(runTrade({rooms: [makeLabRoom('W1N1', {H: 12_000, O: 20_000})], marketOrders}));
});

test('no buy order is created for a tiny amount', () => {
	nothing(runTrade({rooms: [makeLabRoom('W1N1', {H: 19_960, O: 20_000})], offers: {H: 1.2}}));
});

test('the better return gets the credits', () => {
	const rooms = [makeLabRoom('W1N1', {H: 20_000}), makeLabRoom('W2N1', {H: 20_000})];
	const world = runTrade({rooms, credits: 11_000, prices: {OH: 3, UH: 5}, offers: {O: 0.8, U: 0.8}});
	assert.deepEqual([world.dealt, world.created], [[['U', 1250]], []]);
});

test('credits are left to pay for the second input', () => {
	const rooms = [makeLabRoom('W1N1', {}), makeLabRoom('W2N1', {})];
	// 1600 credits to spend pay for 1000 of each input.
	const world = runTrade({rooms, credits: 11_600, offers: {H: 0.8, O: 0.8}});
	assert.deepEqual(world.dealt.map(([, amount]) => amount), [1000, 1000]);

	// Only H is on offer: no deal, but O may be ordered since we can get H for it.
	const single = runTrade({rooms: [makeLabRoom('W1N1', {})]});
	assert.deepEqual([single.deals, single.created.map(order => order.resourceType)], [[], ['O']]);
});

test('nothing is bought for a product the labs would not make', () => {
	nothing(runTrade({rooms: [makeLabRoom('W1N1', {O: 20_000, OH: 10_001})]}));
});

test('buy orders without a use are cancelled', () => {
	const marketOrders = {a: buyOrder('a', 'H', 0.8), b: buyOrder('b', 'O', 5), c: buyOrder('c', 'U', 0.8), d: buyOrder('d', 'energy', 5)};
	const world = runTrade({rooms: [makeLabRoom('W1N1', {H: 1000, O: 20_000})], marketOrders});
	assert.deepEqual(world.cancelled, ['b', 'c']);
	nothing(world);
});

const attackedRoom = (options = {}) => makeRoom('W9N1', {terminal: {energy: 20_000}, storage: {}, enemies: 2, ...options});

test('nothing but emergency energy is bought during an attack', () => {
	const lab = () => makeLabRoom('W1N1', {H: 12_000, O: 20_000});
	const safe = () => makeRoom('W9N1', {terminal: {energy: 20_000}});
	const attacked = () => attackedRoom({storage: {energy: 100_000}});

	for (const offers of [{H: 0.8}, {H: 1.2}]) {
		const peace = runTrade({rooms: [lab(), safe()], offers});
		assert.equal(peace.deals.length + peace.created.length, 1);
		nothing(runTrade({rooms: [lab(), attacked()], offers}));
	}

	// Without a terminal there is nothing we could send there.
	const noTerminal = attackedRoom({terminal: null});
	assert.deepEqual(runTrade({rooms: [lab(), noTerminal]}).dealt, [['H', 8000]]);
});

// A whole run with a room under attack, emergency energy being the only thing on offer.
function emergency(room = {}, options = {}) {
	return runTrade({rooms: [attackedRoom(room)], credits: 5000, prices: {energy: 0.01, battery: 0.1}, offers: {energy: 0.02}, ...options});
}

test('emergency energy uses the reserve, without the setting for cheap energy', () => {
	const {get} = stubs.hivemind.default.settings;
	stubs.hivemind.default.settings.get = name => name !== 'allowBuyingEnergy' && get(name);
	try {
		assert.deepEqual(emergency({terminal: {energy: 6000}}).dealt, [['energy', 10_000]]);
		assert.deepEqual(emergency({terminal: {energy: 3000}, storage: {energy: 25_000}}).dealt, [['energy', 2000]]);
	}
	finally {
		stubs.hivemind.default.settings.get = get;
	}
});

test('emergency offers have a price limit', () => {
	nothing(emergency({}, {offers: {energy: 0.04}}));

	// The cheapest offer after transfer is above the limit, so the next one is used.
	const offers = {energy: [{id: 'near', price: 0.031, roomName: 'E1S1'}, {id: 'far', price: 0.02, roomName: 'E9S9'}]};
	const world = emergency({}, {offers, transfer: to => (to === 'E1S1' ? 0 : 0.5)});
	assert.deepEqual(world.dealt, [['far', 10_000]]);
});

test('batteries replace energy that would be lost in transfer', () => {
	const offers = {energy: 0.02, battery: 0.1};
	const transfer = () => 0.6;
	nothing(emergency({}, {offers, transfer}));

	const world = emergency({factory: true}, {offers, transfer});
	assert.deepEqual(world.dealt, [['battery', 1000]]);

	nothing(emergency({factory: true, terminal: {energy: 1000}, storage: {battery: 2900}}, {offers}));
});

test('the terminal pays what it can of an emergency transfer', () => {
	const empty = emergency({terminal: {energy: 0}});
	assert.deepEqual([empty.deals, empty.rooms[0].prepared], [[], [['energy', 5000]]]);

	const low = emergency({terminal: {energy: 100}});
	assert.deepEqual([low.deals, low.rooms[0].prepared], [[200], [['energy', 5000]]]);
});
