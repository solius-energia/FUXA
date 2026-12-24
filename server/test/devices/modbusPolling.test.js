'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const net = require('node:net');
const ModbusRTU = require('modbus-serial');
const sinon = require('sinon');
const driver = require('../../runtime/devices/modbus');

describe('Modbus polling blocks', () => {
    const noop = () => { };
    let server, port, requests, writes, broken, sandbox, devices;

    const freePort = () => new Promise(resolve => {
        const probe = net.createServer().listen(0, '127.0.0.1', () => {
            const { port: free } = probe.address();
            probe.close(() => resolve(free));
        });
    });

    beforeEach(async () => {
        port = await freePort();        // ServerTCP replaces the port 0 with 502
        sandbox = sinon.createSandbox();
        sandbox.stub(console, 'error');
        requests = [];
        writes = [];
        broken = null;
        devices = [];
        const read = (start, size, unit) => {
            requests.push([start, size]);
            if (broken?.(start, unit)) {
                throw { modbusErrorCode: 11, msg: 'gateway' };
            }
            return Array.from({ length: size }, (_, index) => start + index);
        };
        server = new ModbusRTU.ServerTCP({
            getHoldingRegister: (start, unit) => read(start, 1, unit)[0],
            getMultipleHoldingRegisters: read,
            setRegister: (address, value) => { writes.push([address, value]); }
        }, { host: '127.0.0.1', port, unitID: 255 });
        server.on('socketError', noop);
        await new Promise(resolve => server.on('initialized', resolve));
    });

    afterEach(async () => {
        await Promise.all(devices.map(device => device.disconnect()));
        await new Promise(resolve => server.close(resolve));
        sandbox.restore();
    });

    const tag = (address, type = 'UInt16', more) => ({
        id: `t${address}`, name: `t${address}`, type, memaddress: '400000', address: String(address + 1), daq: { enabled: false }, ...more
    });

    async function open(tags, property = {}, runtime = { socketPool: new Map(), socketMutex: new Map() }) {
        const data = {
            id: 'device', name: 'device', tags: Object.fromEntries(tags.map(item => [item.id, item])),
            property: { address: `127.0.0.1:${port}`, slaveid: '1', options: true, delay: 1, timeout: 200, ...property }
        };
        const events = new EventEmitter();
        const device = driver.create(data, { info: noop, warn: noop, error: noop }, events, null, runtime);
        device.statuses = [];
        events.on('device-status:changed', event => device.statuses.push(event.status));
        device.init(driver.ModbusTypes.TCP);
        device.load(data);
        await device.connect();
        devices.push(device);
        return device;
    }
    const value = (device, address) => device.getValue(`t${address}`)?.value;

    it('reads every tag of a range that crosses a block limit', async () => {
        const addresses = Array.from({ length: 150 }, (_, index) => 195 + index);
        const device = await open(addresses.map(address => tag(address)));
        await device.polling();
        assert.deepEqual(addresses.filter(address => value(device, address) !== address), []);
        assert.ok(requests.every(([, size]) => size <= 125), JSON.stringify(requests));
    });

    it('reads a 32 bit tag on the block limit and the tag after it', async () => {
        const device = await open([tag(99, 'Int32'), tag(101)]);
        await device.polling();
        assert.equal(value(device, 99), 99 * 65536 + 100);
        assert.equal(value(device, 101), 101);
    });

    it('clears only the values of the block that keeps failing and recovers them', async () => {
        const device = await open([tag(10), tag(510, 'UInt16', { divisor: 10 })]);
        const saved = [];
        device.bindAddDaq(values => saved.push(...Object.keys(values)));
        await device.polling();
        assert.equal(value(device, 510), 51);
        broken = start => start === 510;
        await device.polling();
        assert.equal(value(device, 510), 51);
        await device.polling();
        assert.equal(value(device, 510), null);
        assert.equal(value(device, 10), 10);
        assert.equal(device.statuses.at(-1), 'connect-ok');
        assert.deepEqual(saved, []);
        broken = null;
        await device.polling();
        assert.equal(value(device, 510), 51);
    });

    it('reports the error when no block can be read, and the recovery', async () => {
        const device = await open([tag(10)]);
        await device.polling();
        const lastRead = device.lastReadTimestamp();
        broken = () => true;
        await device.polling();
        await device.polling();
        assert.equal(value(device, 10), null);
        assert.equal(device.statuses.at(-1), 'connect-error');
        assert.equal(device.lastReadTimestamp(), lastRead);
        assert.equal(device.isConnected(), true);
        broken = null;
        await device.polling();
        assert.equal(device.statuses.at(-1), 'connect-ok');
        assert.equal(value(device, 10), 10);
    });

    it('reads two units through one shared connection', async () => {
        const runtime = { socketPool: new Map(), socketMutex: new Map() };
        const property = { socketReuse: 'ReuseSerial' };
        const first = await open([tag(10)], { ...property, slaveid: '1' }, runtime);
        const second = await open([tag(20)], { ...property, slaveid: '2' }, runtime);
        broken = (start, unit) => unit === 2;
        for (let i = 0; i < 2; i++) {
            await Promise.all([first.polling(), second.polling()]);
        }
        assert.equal(server.socks.size, 1);
        assert.equal(value(first, 10), 10);
        assert.equal(value(second, 20), null);
        assert.equal(first.isConnected(), true);

        broken = null;
        server.socks.forEach((_, socket) => socket.destroy());
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal(first.isConnected() || second.isConnected(), false);
        await Promise.all([first.connect(), second.connect()]);
        await Promise.all([first.polling(), second.polling()]);
        assert.equal(server.socks.size, 1);
        assert.equal(value(first, 10), 10);
        assert.equal(value(second, 20), 20);
    });

    it('does not report a shared connection that cannot be opened', async () => {
        const address = `127.0.0.1:${await freePort()}`;
        await assert.rejects(open([tag(10)], { address, socketReuse: 'ReuseSerial' }), () => true);
    });

    it('stops waiting for a silent device and renews the connection', async () => {
        const sockets = new Set();
        const silent = net.createServer(socket => sockets.add(socket.on('error', noop).on('data', noop)));
        await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
        try {
            const device = await open([10, 110, 210, 310, 410, 510].map(address => tag(address)),
                { address: `127.0.0.1:${silent.address().port}`, timeout: 50 });
            const start = Date.now();
            await device.polling();
            assert.ok(Date.now() - start < 250);
            assert.equal(device.isConnected(), true);
            const now = Date.now();
            sandbox.stub(Date, 'now').returns(now + 16000);
            await device.polling();
            Date.now.restore();
            await new Promise(resolve => setTimeout(resolve, 50));
            assert.equal(device.isConnected(), false);
        } finally {
            sockets.forEach(socket => socket.destroy());
            await new Promise(resolve => silent.close(resolve));
        }
    });

    it('never writes to a read only device', async () => {
        const blocked = await open([tag(10)], { readOnly: true });
        const free = await open([tag(10)]);
        assert.equal(await blocked.setValue('t10', 7), false);
        assert.deepEqual(writes, []);
        await blocked.polling();
        assert.equal(value(blocked, 10), 10);
        await free.setValue('t10', 7);
        assert.deepEqual(writes, [[10, 7]]);
    });
});
