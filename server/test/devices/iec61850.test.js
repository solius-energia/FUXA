'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const { join } = require('node:path');
const driver = require('../../runtime/devices/iec61850');
const { MmsClient, _test: ber } = require('../../runtime/devices/iec61850/mms');
const { parseRecord, summarize } = require('../../runtime/devices/iec61850/comtrade');

const { tlv, berInteger, parse, encodeData, decodeData } = ber;
const { parseAddress, toAddress, parseReport, toTagValue } = driver._test;

const text = value => Buffer.from(value, 'latin1');
const bits = value => ({ type: 'bit-string', value: [...value].map(Number) });
const GOOD = bits('0000000000000');
const INVALID = bits('0100000000000');

const float = value => {
    const buffer = Buffer.alloc(5);
    buffer[0] = 8;
    buffer.writeFloatBE(value, 1);
    return { raw: tlv(0x87, buffer) };
};
const utcTime = (ms, quality = 0x0a) => {
    const buffer = Buffer.alloc(8);
    buffer.writeUInt32BE(Math.floor(ms / 1000), 0);
    buffer.writeUIntBE(Math.round((ms % 1000) / 1000 * 0x1000000), 4, 3);
    buffer[7] = quality;
    return { raw: tlv(0x91, buffer) };
};
const encode = data => Array.isArray(data) ? tlv(0xa2, ...data.map(encode)) : data.raw || encodeData(data);

const T = { bool: [0x83], bits: size => [0x84, berInteger(-size)], uint: [0x86, [32]], text: [0x8a, berInteger(-129)], octets: [0x89, [8]], time: [0x91],
    float: [0xa7, tlv(0x02, [32]), tlv(0x02, [8])] };
const typeOf = spec => Array.isArray(spec) ? tlv(...spec)
    : tlv(0xa2, tlv(0xa1, ...Object.entries(spec).map(([name, item]) => tlv(0x30, tlv(0x80, text(name)), tlv(0xa1, typeOf(item))))));

/** Record of 4 samples at 1 kHz, the trigger is at the third: voltage in secondary values, digital 17 on at the end */
function comtrade(format = 'BINARY') {
    const cfg = ['STATION,7,1999', '19,2A,17D', '1,Va,A,,V,0.5,0,0,-32767,32767,200,2,S', '2,Ia,A,,A,1,1,0,-32767,32767,20,1,P',
        ...Array.from({ length: 17 }, (_, index) => `${index + 1},D${index + 1} ,,,0`), '60', '1', '1000,4',
        '24/12/2026,10:00:00.000000', '24/12/2026,10:00:00.002000', format, '1', ''].join('\r\n');
    const samples = [[0, 0, 0], [100, 5, 0], [-200, 9, 0], [50, 0, 1]];
    if (format === 'ASCII') {
        return [Buffer.from(cfg), Buffer.from(samples.map(([va, ia, on], index) => [index + 1, index * 1000, va, ia, ...Array(16).fill(0), on].join()).join('\r\n'))];
    }
    const dat = Buffer.concat(samples.map(([va, ia, on], index) => {
        const sample = Buffer.alloc(16);
        sample.writeUInt32LE(index + 1, 0);
        sample.writeInt16LE(va, 8);
        sample.writeInt16LE(ia, 10);
        sample.writeUInt16LE(on, 14);
        return sample;
    }));
    return [Buffer.from(cfg), dat];
}

const BLOCK_TYPE = { RptID: T.text, RptEna: T.bool, DatSet: T.text, OptFlds: T.bits(10), EntryID: T.octets, ResvTms: T.uint, TrgOps: T.bits(6) };

/**
 * MMS server with a small protection relay model, it records what is written
 */
class FakeRelay {
    constructor() {
        this.sockets = new Set();
        this.requests = [];
        this.writes = [];
        this.maxItems = Infinity;
        this.silent = false;
        this.eventTime = Date.now();
        const eventTime = utcTime(this.eventTime);
        this.types = {
            'MMXU1$MX$TotW': { mag: { f: T.float }, q: T.bits(13), t: T.time },
            'XCBR1$ST$Pos': { stVal: T.bits(2), q: T.bits(13), t: T.time },
            'PDOP1$ST$Op': { general: T.bool, q: T.bits(13), t: T.time },
            'LLN0$BR$brcbEv01': BLOCK_TYPE, 'LLN0$BR$brcbEv02': BLOCK_TYPE, 'LLN0$BR$brcbFree01': BLOCK_TYPE, 'LLN0$BR$brcbFree02': BLOCK_TYPE
        };
        const block = (id, enabled, dataSet = 'IED1PROT/LLN0$dsEv') => ({ RptID: { type: 'visible-string', value: id }, RptEna: { type: 'boolean', value: enabled },
            DatSet: { type: 'visible-string', value: dataSet }, OptFlds: bits('0000000000'),
            EntryID: { type: 'octet-string', value: Buffer.alloc(8) }, ResvTms: { type: 'unsigned', value: 0 }, TrgOps: bits('000000') });
        this.values = {
            'MMXU1$MX$TotW': [[float(-123.4)], GOOD, eventTime],
            'XCBR1$ST$Pos': [bits('10'), GOOD, eventTime],
            'PDOP1$ST$Op': [{ type: 'boolean', value: false }, GOOD, eventTime]
        };
        this.blocks = { 'LLN0$BR$brcbEv01': block('ev01', true), 'LLN0$BR$brcbEv02': block('ev02', false),
            'LLN0$BR$brcbFree01': block('', false, ''), 'LLN0$BR$brcbFree02': block('', false, '') };
        this.dataSets = new Map([['LLN0$dsEv', ['PDOP1$ST$Op', 'XCBR1$ST$Pos']]]);
        this.refuseDataSets = false;
        this.files = new Map();
        this.listsRootOnly = false;
        this.opened = new Map();
        this.server = net.createServer(socket => this._onSocket(socket));
    }

    listen() {
        return new Promise(resolve => this.server.listen(0, '127.0.0.1', () => {
            this.port = this.server.address().port;
            resolve();
        }));
    }

    dropAll() {
        this.sockets.forEach(socket => socket.destroy());
    }

    close() {
        this.dropAll();
        return new Promise(resolve => this.server.close(resolve));
    }

    _onSocket(socket) {
        this.sockets.add(socket);
        let received = Buffer.alloc(0);
        let segments = [];
        socket.on('error', () => { });
        socket.on('close', () => this.sockets.delete(socket));
        socket.on('data', chunk => {
            received = Buffer.concat([received, chunk]);
            while (received.length >= 4 && received.length >= received.readUInt16BE(2)) {
                const size = received.readUInt16BE(2);
                const tpdu = received.subarray(4, size);
                received = received.subarray(size);
                if (tpdu[1] === 0xe0) {
                    this._sendTpkt(socket, Buffer.from([9, 0xd0, 0, 1, 0, 2, 0, 0xc0, 1, 0x07]));      // TPDU of 128 bytes
                } else {
                    segments.push(tpdu.subarray(3));
                    if (tpdu[2] & 0x80) {
                        const data = Buffer.concat(segments);
                        segments = [];
                        this._onSession(socket, data);
                    }
                }
            }
        });
    }

    _sendTpkt(socket, payload) {
        socket.write(Buffer.concat([Buffer.from([3, 0, (payload.length + 4) >> 8, (payload.length + 4) & 0xff]), payload]));
    }

    _sendData(socket, data) {
        for (let offset = 0; offset < data.length; offset += 125) {
            this._sendTpkt(socket, Buffer.concat([Buffer.from([2, 0xf0, offset + 125 >= data.length ? 0x80 : 0]), data.subarray(offset, offset + 125)]));
        }
    }

    _onSession(socket, data) {
        if (data[0] === 0x0d) {
            const initiate = tlv(0xa9, tlv(0x80, berInteger(8000)), tlv(0x81, [1]), tlv(0x82, [1]));
            const aare = tlv(0x61, tlv(0xa1, tlv(0x06, [0x28, 0xca, 0x22, 0x02, 0x03])), tlv(0xa2, tlv(0x02, [this.refuse ? 1 : 0])),
                tlv(0xa3, tlv(0xa1, tlv(0x02, [0]))), tlv(0xbe, tlv(0x28, tlv(0x06, [0x51, 0x01]), tlv(0x02, [3]), tlv(0xa0, initiate))));
            const user = tlv(0x31, tlv(0xa0, tlv(0x80, [1])), tlv(0xa2, tlv(0x61, tlv(0x30, tlv(0x02, [1]), tlv(0xa0, aare)))));
            return this._sendData(socket, Buffer.concat([Buffer.from([0x0e, user.length + 2, 0xc1, user.length]), user]));
        }
        const pdu = parse(parse(parse(parse(data.subarray(4))[0].content)[0].content)[1].content)[0];
        if (pdu.tag === 0x8b) {
            return this._sendMms(socket, tlv(0x8c));
        }
        if (this.silent) {
            return;
        }
        const [invoke, service] = parse(pdu.content);
        const response = this._service(service);
        this._sendMms(socket, response ? tlv(0xa1, tlv(0x02, invoke.content), response)
            : tlv(0xa2, tlv(0x80, invoke.content), tlv(0xa2, tlv(0xa0, tlv(0x87, [2])))));
    }

    _sendMms(socket, pdu) {
        this._sendData(socket, Buffer.concat([Buffer.from([1, 0, 1, 0]), tlv(0x61, tlv(0x30, tlv(0x02, [3]), tlv(0xa0, pdu)))]));
    }

    _names() {
        const names = new Set();
        const add = (path, spec) => {
            path.split('$').forEach((_, index, all) => names.add(all.slice(0, index + 1).join('$')));
            if (!Array.isArray(spec)) {
                Object.entries(spec).forEach(([name, item]) => add(`${path}$${name}`, item));
            }
        };
        Object.entries(this.types).forEach(([path, spec]) => add(path, spec));
        return [...names].sort();
    }

    _service({ tag, content }) {
        const item = specification => parse(specification.content)[1].content.toString('latin1');
        const list = variables => parse(variables.content).map(variable => item(parse(parse(variable.content)[0].content)[0]));
        const fields = tag > 0x9f00 && tag < 0xa000 ? [] : parse(content);
        if (tag === 0xa1) {
            const after = fields[2] ? fields[2].content.toString('latin1') : '';
            const all = parse(fields[0].content)[0].content[0] === 9 ? ['IED1PROT'] : this._names();
            const left = all.filter(name => name > after);
            const page = left.slice(0, 7);
            return tlv(0xa1, tlv(0xa0, ...page.map(name => tlv(0x1a, text(name)))), tlv(0x81, [left.length > page.length ? 0xff : 0]));
        }
        if (tag === 0xbf4d) {
            const [folder, after] = [0xa0, 0xa1].map(key => fields.find(field => field.tag === key)).map(field => field && parse(field.content)[0].content.toString());
            const inFolder = name => (this.listsRootOnly ? folder === '/' : name.startsWith(folder + '/'));
            const names = [...this.files.keys()].filter(name => inFolder(name) && (!after || name > after)).sort();
            const page = names.slice(0, 3);
            return names.length || after ? tlv(0xbf4d, tlv(0xa0, tlv(0x30, ...page.map(name =>
                tlv(0x30, tlv(0xa0, tlv(0x19, text(name))), tlv(0xa1, tlv(0x80, berInteger(this.files.get(name).length))))))),
            tlv(0x81, [names.length > page.length ? 0xff : 0])) : null;
        }
        if (tag === 0xbf48) {
            const content = this.files.get(parse(fields[0].content)[0].content.toString());
            this.opened.set(1, { content, position: 0 });
            return content && tlv(0xbf48, tlv(0x80, [1]), tlv(0xa1, tlv(0x80, berInteger(content.length))));
        }
        if (tag === 0x9f49) {
            const file = this.opened.get(content[0]);
            const part = file.content.subarray(file.position, file.position += 40);
            return tlv(0xbf49, tlv(0x80, part), ...(file.position < file.content.length ? [] : [tlv(0x81, [0])]));
        }
        if (tag === 0x9f4a) {
            this.opened.delete(content[0]);
            return tlv(0x9f4a);
        }
        if (tag === 0xac) {
            const members = this.dataSets.get(item(fields[0]));
            return members && tlv(0xac, tlv(0x80, [0]), tlv(0xa1, ...members.map(name =>
                tlv(0x30, tlv(0xa0, tlv(0xa1, tlv(0x1a, text('IED1PROT')), tlv(0x1a, text(name))))))));
        }
        if (tag === 0xab) {
            if (this.refuseDataSets) {
                return null;
            }
            this.dataSets.set(item(fields[0]), list(fields[1]));
            return tlv(0x8b);
        }
        if (tag === 0xad) {
            const found = this.dataSets.delete(item(parse(fields[1].content)[0]));
            return tlv(0xad, tlv(0x80, [found ? 1 : 0]), tlv(0x81, [found ? 1 : 0]));
        }
        if (tag === 0xa6) {
            const spec = this.types[item(parse(fields[0].content)[0])];
            return spec && tlv(0xa6, tlv(0x80, [0]), tlv(0xa2, typeOf(spec)));
        }
        if (tag === 0xa4) {
            const names = list(parse(fields[0].content)[0]);
            this.requests.push(names);
            return names.length <= this.maxItems && tlv(0xa4, tlv(0xa1, ...names.map(name => {
                const value = this.values[name] || (this.blocks[name] && Object.values(this.blocks[name]));
                return value ? encode(value) : tlv(0x80, [10]);
            })));
        }
        if (tag === 0xa5) {
            const [name] = list(fields[0]);
            const { type, value } = decodeData(parse(fields[1].content)[0]);
            this.writes.push([name, value]);
            const [, block, field] = /^(.*)\$([^$]+)$/.exec(name);
            if (field === 'Oper') {
                return this._operate(value);
            }
            this.blocks[block][field] = { type, value };
            return tlv(0xa5, tlv(0x81));
        }
        return null;
    }

    /** Answer to a command: accepted, refused with a reason or none */
    _operate(value) {
        if (!this.refuseCommand) {
            return tlv(0xa5, tlv(0x81));
        }
        const reason = [{ type: 'visible-string', value: 'IED1PROT/LLN0$CO$LEDRs$Oper' }, { type: 'integer', value: 0 }, value[1], value[2], { type: 'integer', value: 10 }];
        this.sockets.forEach(socket => this._sendMms(socket, tlv(0xa3, tlv(0xa0, tlv(0xa0, tlv(0x30, tlv(0xa0, tlv(0x80, text('LastApplError'))))), tlv(0xa0, encode(reason))))));
        return tlv(0xa5, tlv(0x80, [3]));
    }

    /** Report with time, reason, overflow and entry id: entries as [index, value] */
    sendReport(id, entries, { entry = 1, time = Date.now(), reason = '010000' } = {}) {
        const day = Math.floor((time - Date.UTC(1984, 0, 1)) / 86400000);
        const entryTime = Buffer.alloc(6);
        entryTime.writeUInt32BE(time % 86400000, 0);
        entryTime.writeUInt16BE(day, 4);
        const indexes = entries.map(([index]) => index);
        const results = [{ type: 'visible-string', value: id }, bits('0011001100'.replace(/^(..)1/, '$11')), { raw: tlv(0x8c, entryTime) },
            { type: 'boolean', value: false }, { type: 'octet-string', value: Buffer.from([0, 0, 0, 0, 0, 0, 0, entry]) },
            bits([0, 1].map(index => indexes.includes(index) ? '1' : '0').join('')), ...entries.map(([, value]) => value), ...entries.map(() => bits(reason))];
        this.sockets.forEach(socket => this._sendMms(socket, tlv(0xa3, tlv(0xa0, tlv(0xa1, tlv(0x80, text('RPT'))), tlv(0xa0, ...results.map(encode))))));
    }
}

describe('IEC 61850 driver', () => {
    let relay, devices, warnings, saved, workDir;

    const TAGS = {
        power: ['MMXU1.TotW.mag.f[MX]', 'Number'],
        quality: ['MMXU1.TotW.q[MX]', 'String'],
        position: ['XCBR1.Pos.stVal[ST]', 'Number'],
        trip: ['PDOP1.Op.general[ST]', 'Boolean']
    };

    beforeEach(async () => {
        devices = [];
        warnings = [];
        saved = [];
        workDir = fs.mkdtempSync(join(os.tmpdir(), 'fuxa-iec61850-'));
        relay = new FakeRelay();
        await relay.listen();
    });

    afterEach(async () => {
        relay.silent = false;
        await Promise.all(devices.map(device => device.disconnect()));
        await relay.close();
    });

    async function open(options = {}, tags = TAGS) {
        const data = {
            id: 'relay', name: 'relay', property: { address: `127.0.0.1:${relay.port}`, options: { timeout: 500, ...options } },
            tags: Object.fromEntries(Object.entries(tags).map(([id, [address, type]]) =>
                [id, { id, name: id, address: 'IED1PROT/' + address, type, daq: { enabled: true, changed: true, interval: 0 } }]))
        };
        const logger = { info: () => { }, warn: message => warnings.push(message), error: () => { } };
        const device = driver.create(data, logger, new EventEmitter(), null, { settings: { workDir } });
        device.load(data);
        device.bindAddDaq(values => Object.values(values).forEach(({ id, value, timestamp, exactTime }) => saved.push({ id, value, timestamp, exactTime })));
        devices.push(device);
        await device.connect();
        await until(() => device.getValue('trip') || !tags.trip);
        return device;
    }

    async function until(condition) {
        for (let attempt = 0; attempt < 200; attempt++) {
            if (condition()) {
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail('condition not reached');
    }

    const value = (device, id) => device.getValue(id)?.value;

    it('converts the tag address to the MMS name and back', () => {
        const address = 'IED1PROT/MMXU1.A.phsA.cVal.mag.f[MX]';
        const target = parseAddress(address);
        assert.deepEqual(target, { domain: 'IED1PROT', object: 'MMXU1$MX$A', path: 'MMXU1$MX$A$phsA$cVal$mag$f' });
        assert.equal(toAddress(target.domain, target.path), address);
        assert.equal(parseAddress('IED1PROT/MMXU1.A'), null);
    });

    it('encodes integers and decodes the data types', () => {
        for (const number of [0, 127, 128, -1, -128, -129, 65000, 2147483647]) {
            assert.equal(ber.readInteger(berInteger(number)), number);
        }
        assert.equal(toTagValue({ type: 'bit-string', value: [1, 0] }, 'XCBR1$ST$Pos$stVal', 'Number'), 2);
        assert.equal(toTagValue({ type: 'bit-string', value: [0, 1, 0] }, 'XCBR1$ST$Pos$q', 'String'), 'invalid');
        assert.equal(toTagValue({ type: 'float', value: NaN }, 'MMXU1$MX$TotW$mag$f', 'Number'), null);
        assert.throws(() => parse(Buffer.from([0x30, 5, 1])), /truncated/);
        assert.throws(() => parseReport([{ value: 'id' }]), /truncated/);
    });

    it('reads each data object once, with the values of all its tags', async () => {
        const device = await open();
        assert.equal(value(device, 'power'), -123.4);
        assert.equal(value(device, 'quality'), 'good');
        assert.equal(value(device, 'position'), 2);
        assert.equal(value(device, 'trip'), false);
        assert.deepEqual(relay.requests, [['MMXU1$MX$TotW', 'XCBR1$ST$Pos', 'PDOP1$ST$Op']]);
    });

    it('has no value while the quality is invalid, unless configured', async () => {
        relay.values['MMXU1$MX$TotW'][1] = INVALID;
        assert.equal(value(await open(), 'power'), null);
        assert.equal(value(await open({ keepInvalid: true }), 'power'), -123.4);
    });

    it('keeps the other tags when one does not exist on the device', async () => {
        const device = await open({}, { ...TAGS, missing: ['MMXU9.TotW.mag.f[MX]', 'Number'] });
        assert.equal(value(device, 'missing'), null);
        assert.equal(value(device, 'position'), 2);
        await device.polling();
        assert.equal(warnings.filter(message => message.includes('MMXU9')).length, 1);
    });

    it('reads less at a time when the device refuses the request', async () => {
        relay.maxItems = 1;
        const device = await open();
        await until(() => value(device, 'trip') === false);
        assert.equal(value(device, 'power'), -123.4);
    });

    it('never writes without reports and refuses to set a value', async () => {
        const device = await open();
        assert.equal(await device.setValue('position', 1), false);
        await device.disconnect();
        assert.deepEqual(relay.writes, []);
    });

    describe('commands', () => {
        const LEDS = 'IED1PROT/LLN0.LEDRs';
        const OPER = { Oper: { ctlVal: T.bool, origin: { orCat: [0x85, [8]], orIdent: T.octets }, ctlNum: T.uint, T: T.time, Test: T.bool, Check: T.bits(-2) } };

        beforeEach(() => {
            for (const name of ['LLN0$CO$LEDRs', 'LLN0$CO$SBO']) {
                relay.types[name] = OPER;
                relay.values[name.replace('$CO$', '$CF$') + '$ctlModel'] = { type: 'integer', value: name.endsWith('SBO') ? 2 : 1 };
            }
        });

        it('activates a control once, with its origin', async () => {
            const device = await open();
            await device.operate(LEDS, 'FUXA:ana');
            assert.equal(relay.writes.length, 1);
            const [name, [on, origin, , time, test, check]] = relay.writes[0];
            assert.equal(name, 'LLN0$CO$LEDRs$Oper');
            assert.deepEqual([on.value, origin.value[0].value, origin.value[1].value.toString(), test.value, check.value], [true, 3, 'FUXA:ana', false, [0, 0]]);
            assert.ok(Math.abs(time.value.time - Date.now()) < 2000);
        });

        it('writes nothing for a control with selection or that does not exist', async () => {
            const device = await open();
            await assert.rejects(device.operate('IED1PROT/LLN0.SBO'), /only a direct control/);
            await assert.rejects(device.operate('IED1PROT/LLN0.Other'));
            await assert.rejects(device.operate('IED1PROT/LLN0$CO$LEDRs'), /invalid command/);
            await assert.rejects(device.operate(null), /invalid command/);
            assert.deepEqual(relay.writes, []);
        });

        it('tells the reason when the device refuses and keeps reading', async () => {
            const device = await open();
            relay.refuseCommand = true;
            await assert.rejects(device.operate(LEDS), /object-access-denied \(AddCause 10\)/);
            assert.equal(value(device, 'trip'), false);
        });

        it('does not repeat a command without answer', async () => {
            const device = await open();
            await device.operate(LEDS);
            relay.silent = true;
            await assert.rejects(device.operate(LEDS));
            assert.equal(relay.writes.length, 1);
            relay.silent = false;
            await device.disconnect();
            await assert.rejects(device.operate(LEDS), /not connected/);
        });
    });

    it('takes a free report block, not the one in use by another client', async () => {
        const device = await open({ reports: '*' });
        assert.ok(relay.writes.length > 0);
        assert.ok(relay.writes.every(([name]) => name.startsWith('LLN0$BR$brcbEv02$')));
        assert.deepEqual(relay.writes.at(-1), ['LLN0$BR$brcbEv02$RptEna', true]);
        await device.disconnect();
        assert.deepEqual(relay.writes.at(-1), ['LLN0$BR$brcbEv02$RptEna', false]);
    });

    it('only polls when the configured block is in use', async () => {
        const device = await open({ reports: 'IED1PROT/LLN0.brcbEv01' });
        assert.deepEqual(relay.writes, []);
        assert.equal(value(device, 'position'), 2);
        assert.ok(warnings.some(message => message.includes('in use by another client')));
    });

    it('saves the events with the time of the device', async () => {
        const device = await open({ reports: '*' });
        saved.length = 0;
        const time = Date.now() - 2000;
        relay.sendReport('ev02', [[0, [{ type: 'boolean', value: true }, GOOD, utcTime(time)]]]);
        relay.sendReport('ev02', [[0, [{ type: 'boolean', value: false }, GOOD, utcTime(time + 15)]], [1, [bits('01'), GOOD, utcTime(time + 40)]]], { entry: 2 });
        await until(() => value(device, 'position') === 1);
        assert.deepEqual(saved, [
            { id: 'trip', value: true, timestamp: time, exactTime: true },
            { id: 'trip', value: false, timestamp: time + 15, exactTime: true },
            { id: 'position', value: 1, timestamp: time + 40, exactTime: true }
        ]);
    });

    it('saves the time of the event when a poll sees the change first', async () => {
        const device = await open({ reports: '*' });
        const time = Date.now() - 100;
        relay.values['PDOP1$ST$Op'] = [{ type: 'boolean', value: true }, GOOD, utcTime(time)];
        await device.polling();
        assert.equal(value(device, 'trip'), true);
        saved.length = 0;
        for (const entry of [2, 3]) {       // the same event again is not saved twice
            relay.sendReport('ev02', [[0, relay.values['PDOP1$ST$Op']]], { entry });
        }
        relay.sendReport('ev02', [[1, [bits('01'), GOOD, utcTime(time)]]], { entry: 4 });
        await until(() => value(device, 'position') === 1);
        assert.deepEqual(saved.filter(({ id }) => id === 'trip'), [{ id: 'trip', value: true, timestamp: time, exactTime: true }]);
    });

    it('does not trust the time of a device without synchronism', async () => {
        const device = await open({ reports: '*' });
        saved.length = 0;
        const start = Date.now();
        relay.sendReport('ev02', [[0, [{ type: 'boolean', value: true }, GOOD, utcTime(start - 5000, 0x2a)]]]);
        await until(() => value(device, 'trip') === true);
        assert.ok(saved[0].timestamp >= start);
    });

    it('keeps the time of the device when its clock is a little ahead', async () => {
        const device = await open({ reports: '*' });
        saved.length = 0;
        const time = Date.now() + 3000;
        relay.sendReport('ev02', [[0, [{ type: 'boolean', value: true }, GOOD, utcTime(time)]]]);
        await until(() => value(device, 'trip') === true);
        assert.deepEqual(saved, [{ id: 'trip', value: true, timestamp: time, exactTime: true }]);
        relay.sendReport('ev02', [[0, [{ type: 'boolean', value: false }, GOOD, utcTime(time + 3600000)]]], { entry: 2 });
        await until(() => value(device, 'trip') === false);
        assert.ok(saved[1].timestamp <= Date.now() && !saved[1].exactTime);
    });

    it('resumes the buffered events after a lost connection, only in the history', async () => {
        const device = await open({ reports: '*' });
        relay.sendReport('ev02', [[1, [bits('10'), GOOD, utcTime(Date.now())]]], { entry: 9 });
        await until(() => device.lastReadTimestamp() && relay.writes.length);
        await new Promise(resolve => setTimeout(resolve, 50));
        relay.dropAll();
        await until(() => !device.isConnected());
        await until(() => value(device, 'position') === null);
        relay.blocks['LLN0$BR$brcbEv02'].RptEna.value = false;
        relay.blocks['LLN0$BR$brcbEv02'].ResvTms.value = 30;        // still reserved for this client
        relay.writes.length = 0;
        await device.connect();
        await until(() => value(device, 'trip') === false);
        assert.deepEqual(relay.writes.find(([name]) => name.endsWith('EntryID'))[1], Buffer.from([0, 0, 0, 0, 0, 0, 0, 9]));
        saved.length = 0;
        const time = Date.now() - 600000;
        relay.sendReport('ev02', [[0, [{ type: 'boolean', value: true }, GOOD, utcTime(time)]]], { entry: 10 });
        await until(() => saved.length);
        assert.deepEqual(saved, [{ id: 'trip', value: true, timestamp: time, exactTime: true }]);
        assert.equal(value(device, 'trip'), false);
    });

    describe('events for the scripts', () => {
        const event = ({ id, time, value: state }) => ({ id, time, value: state });

        it('has each change once, also those between two polls', async () => {
            const device = await open({ reports: '*' });
            assert.deepEqual(device.getEvents(), []);
            const time = Date.now() - 3000;
            const on = [{ type: 'boolean', value: true }, GOOD, utcTime(time)];
            relay.values['PDOP1$ST$Op'] = on;
            await device.polling();
            relay.sendReport('ev02', [[0, on]]);
            relay.sendReport('ev02', [[0, [{ type: 'boolean', value: false }, GOOD, utcTime(time + 20)]]], { entry: 2 });
            relay.sendReport('ev02', [[1, [bits('01'), GOOD, utcTime(time + 5)]]], { entry: 3 });
            await until(() => value(device, 'position') === 1);
            const events = device.getEvents();
            assert.deepEqual(events.map(event), [{ id: 'trip', time, value: true }, { id: 'trip', time: time + 20, value: false }, { id: 'position', time: time + 5, value: 1 }]);
            assert.deepEqual(device.getEvents(events[1].sequence), [events[2]]);
        });

        it('keeps the events after a restart and finds the changes in between', async () => {
            const time = Date.now() - 3000;
            const first = await open({ reports: '*' });
            relay.sendReport('ev02', [[0, [{ type: 'boolean', value: true }, GOOD, utcTime(time)]]]);
            await until(() => first.getEvents().length);
            await first.disconnect();
            const [folder] = fs.readdirSync(join(workDir, 'devices'));
            const file = join(workDir, 'devices', folder, 'events.jsonl');
            fs.appendFileSync(file, '{"id":"tr');
            const second = await open();
            await until(() => second.getEvents().length === 2);
            const events = second.getEvents();
            assert.deepEqual(events.map(event), [{ id: 'trip', time, value: true }, { id: 'trip', time: relay.eventTime, value: false }]);
            assert.ok(events[0].sequence >= first.getEvents()[0].sequence);
            assert.equal(warnings.filter(message => message.includes('event ignored')).length, 1);
            assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)), { id: 'trip', time: relay.eventTime, value: false });
        });

        it('has the phases of a protection', async () => {
            relay.types['PDOP1$ST$Op'] = { general: T.bool, phsA: T.bool, phsB: T.bool, neut: T.bool, q: T.bits(13), t: T.time };
            const phases = (...states) => [...states.map(on => ({ type: 'boolean', value: on })), GOOD, utcTime(Date.now())];
            relay.values['PDOP1$ST$Op'] = phases(false, false, false, false);
            const device = await open();
            relay.values['PDOP1$ST$Op'] = phases(true, true, false, true);
            await device.polling();
            assert.deepEqual(device.getEvents().map(({ value: state, phases: list }) => [state, list]), [[true, 'AN']]);
            assert.deepEqual(device.getState().reports, []);
        });

        it('has the changes seen by polling, also those while offline', async () => {
            const device = await open();
            relay.dropAll();
            await until(() => value(device, 'trip') === null);
            const time = Date.now() - 1000;
            relay.values['PDOP1$ST$Op'] = [{ type: 'boolean', value: true }, GOOD, utcTime(time)];
            relay.values['MMXU1$MX$TotW'][0] = [float(7)];
            await device.connect();
            await until(() => value(device, 'trip') === true);
            assert.deepEqual(device.getEvents().map(event), [{ id: 'trip', time, value: true }]);
        });

        it('has an event buffered while offline with its own time, and not those of invalid quality', async () => {
            const device = await open({ reports: '*' });
            const time = Date.now() - 600000;
            relay.sendReport('ev02', [[0, [{ type: 'boolean', value: true }, GOOD, utcTime(time)]], [1, [bits('01'), INVALID, utcTime(time)]]]);
            await until(() => device.getEvents().length);
            assert.deepEqual(device.getEvents().map(event), [{ id: 'trip', time, value: true }]);
        });
    });

    describe('disturbance records', () => {
        const TIME = Date.UTC(2026, 11, 24, 10, 0, 0, 2);
        const put = (name, [cfg, dat]) => {
            relay.files.set(`/COMTRADE/${name}.cfg`, cfg);
            relay.files.set(`/COMTRADE/${name}.dat`, dat);
        };

        it('reads the samples in primary values, in each format', () => {
            for (const format of ['BINARY', 'ASCII']) {
                const record = parseRecord(...comtrade(format));
                assert.deepEqual(record.times, [-2, -1, 0, 1]);
                assert.deepEqual(record.analogs.map(({ name, values }) => [name, values]), [['Va', [0, 5000, -10000, 2500]], ['Ia', [1, 6, 10, 1]]]);
                assert.deepEqual(record.digitals[16], { name: 'D17', values: [0, 0, 0, 1] });
                assert.deepEqual(summarize(record), { station: 'STATION', time: TIME, duration: 4, rate: 1000,
                    peaks: [{ name: 'Va', unit: 'V', peak: 10000 }, { name: 'Ia', unit: 'A', peak: 10 }], active: ['D17'] });
            }
            const [cfg, dat] = comtrade();
            assert.equal(parseRecord(cfg, dat, { localTime: true }).trigger, new Date(2026, 11, 24, 10, 0, 0, 2).getTime());
            assert.throws(() => parseRecord(cfg, dat.subarray(16)), /incomplete/);
            assert.throws(() => parseRecord(Buffer.from('no'), dat), /invalid/);
        });

        it('copies the new records, only once', async () => {
            put('0001', comtrade());
            put('0002', comtrade('ASCII'));
            const device = await open({ recordsFolder: '/COMTRADE/' });
            await until(() => device.getRecords().length === 2);
            assert.deepEqual(device.getRecords().map(({ name, time }) => [name, time]).sort(), [['0001', TIME], ['0002', TIME]]);
            assert.equal(relay.opened.size, 0);
            assert.deepEqual(relay.writes, []);
            relay.files.clear();
            const other = await open({});           // from the copies on the server
            assert.equal(other.getRecords().length, 2);
            assert.equal(other.getRecord('0001').analogs[0].values[2], -10000);
            assert.equal(other.getRecord('0001', true).files.cfg, comtrade()[0].toString('base64'));
            assert.equal(other.getRecord('../0001'), null);
        });

        it('finds the records of a device that lists only the root', async () => {
            put('0001', comtrade());
            relay.listsRootOnly = true;
            const device = await open({ recordsFolder: '/COMTRADE' });
            await until(() => device.getRecords().length === 1);
            assert.deepEqual(warnings.filter(message => /not copied/.test(message)), []);
        });

        it('leaves an incomplete record for later and keeps reading the values', async () => {
            const [cfg, dat] = comtrade();
            put('0001', [cfg, dat.subarray(16)]);
            const device = await open({ recordsFolder: '/COMTRADE' });
            await until(() => warnings.some(message => /0001 not copied: incomplete/.test(message)));
            assert.deepEqual(device.getRecords(), []);
            await device.polling();
            assert.equal(value(device, 'position'), 2);
        });

        it('warns when the device has no such folder', async () => {
            const device = await open({ recordsFolder: '/OTHER' });
            await until(() => warnings.some(message => /records not copied/.test(message)));
            assert.ok(device.isConnected());
        });
    });

    describe('with its own data sets', () => {
        const FREE = 'LLN0$BR$brcbFree02';
        const own = () => [...relay.dataSets.keys()].filter(name => name.startsWith('LLN0$FUXA_'));
        const field = (name, block = FREE) => relay.blocks[block][name].value;

        it('configures only the last block without data set, for the status tags', async () => {
            const others = () => JSON.stringify(['Ev01', 'Ev02', 'Free01'].map(name => relay.blocks[`LLN0$BR$brcb${name}`]));
            const before = others();
            const device = await open({ createDataSets: true }, { ...TAGS, missing: ['XCBR9.Pos.stVal[ST]', 'Number'] });
            assert.equal(others(), before);
            assert.equal(own().length, 1);
            assert.deepEqual(relay.dataSets.get(own()[0]), ['PDOP1$ST$Op', 'XCBR1$ST$Pos']);
            assert.equal(field('DatSet'), 'IED1PROT/' + own()[0]);
            assert.match(field('RptID'), /^FUXA_/);
            assert.deepEqual(field('TrgOps'), [0, 1, 1, 0, 0, 0]);
            assert.equal(field('RptEna'), true);
            saved.length = 0;
            const time = Date.now() - 2000;
            relay.sendReport(field('RptID'), [[0, [{ type: 'boolean', value: true }, GOOD, utcTime(time)]]]);
            await until(() => value(device, 'trip') === true);
            assert.deepEqual(saved, [{ id: 'trip', value: true, timestamp: time, exactTime: true }]);
        });

        it('takes its block again, without changing the data set', async () => {
            await (await open({ createDataSets: true })).disconnect();
            relay.blocks[FREE].ResvTms.value = 60;
            relay.writes.length = 0;
            await open({ createDataSets: true });
            assert.deepEqual(relay.writes, [[FREE + '$RptEna', true]]);
        });

        it('replaces only its own data set when the tags change', async () => {
            await (await open({ createDataSets: true })).disconnect();
            const [first] = own();
            await open({ createDataSets: true }, { trip: TAGS.trip });
            assert.equal(own().length, 1);
            assert.notEqual(own()[0], first);
            assert.ok(relay.dataSets.has('LLN0$dsEv'));
            assert.equal(field('DatSet'), 'IED1PROT/' + own()[0]);
        });

        it('leaves out the tags of the configured blocks', async () => {
            await open({ createDataSets: true, reports: 'IED1PROT/LLN0.brcbEv02' });
            assert.deepEqual(own(), []);
            assert.equal(field('RptEna', 'LLN0$BR$brcbEv02'), true);
            assert.equal(field('RptEna'), false);
        });

        it('waits for its block while an old connection has it, without taking another', async () => {
            await open({ createDataSets: true });
            relay.writes.length = 0;
            const copy = await open({ createDataSets: true });
            assert.deepEqual(relay.writes, []);
            assert.ok(warnings.some(message => message.includes('in use by another client')));
            relay.blocks[FREE].RptEna.value = false;
            await until(() => value(copy, 'trip') === false);
            await new Promise(resolve => setTimeout(resolve, 20));
            await copy.polling();
            assert.deepEqual(relay.writes, []);         // not at every poll
            const now = Date.now;
            Date.now = () => now() + 61000;
            try {
                await copy.polling();
            } finally {
                Date.now = now;
            }
            assert.deepEqual(relay.writes.at(-1), [FREE + '$RptEna', true]);
        });

        it('only polls when the device refuses the data set', async () => {
            relay.refuseDataSets = true;
            const device = await open({ createDataSets: true });
            assert.equal(value(device, 'position'), 2);
            assert.equal(field('RptEna'), false);
            assert.equal(field('DatSet'), '');
            assert.ok(warnings.some(message => message.includes('not created')));
        });
    });

    it('closes the connection when the device stops answering', async () => {
        const device = await open();
        relay.silent = true;
        await device.polling();
        assert.equal(device.isConnected(), false);
        assert.equal(device.getStatus(), 'connect-error');
        await until(() => value(device, 'position') === null);
        relay.silent = false;
        await device.connect();
        await until(() => value(device, 'position') === 2);
    });

    it('reports a refused association', async () => {
        relay.refuse = true;
        const client = new MmsClient({ host: '127.0.0.1', port: relay.port, timeout: 500 });
        await assert.rejects(client.connect(), /refused/);
    });

    it('browses the model down to the tag address', async () => {
        const device = await open();
        const step = async (node, name) => (await device.browse(node)).find(item => item.name === name);
        let node = await step(null, 'IED1PROT');
        assert.deepEqual((await device.browse(node)).map(item => item.name), ['LLN0', 'MMXU1', 'PDOP1', 'XCBR1']);
        assert.deepEqual(await device.browse({ id: 'IED1PROT/LLN0' }), []);     // report control blocks are not data
        for (const name of ['MMXU1', 'MX', 'TotW', 'mag', 'f']) {
            node = await step(node, name);
        }
        assert.deepEqual(node, { id: 'IED1PROT/MMXU1.TotW.mag.f[MX]', name: 'f', class: 2, type: 'Number' });
    });
});
