'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const alarms = require('../../runtime/alarms');
const alarmstorage = require('../../runtime/alarms/alarmstorage');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const level = more => ({ enabled: true, text: 'Trip', group: 'Critical', ackmode: 'ackactive', min: 1, max: 1, timedelay: 0, checkdelay: 0.01, ...more });
const alarm = (name, tag, more) => ({ name, property: { variableId: tag, permission: 0 }, high: level(more) });

describe('Alarms when the project is saved or a device has no value', function () {
    this.timeout(20000);
    let dir, events, values, project, manager, changes;
    const active = () => manager.getAlarmsValues(null, -1);
    const until = async test => { for (let i = 0; i < 60; i++) { if (test()) return; await wait(100); } assert.fail('timeout: ' + test); };
    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuxa-alarms-'));
        events = new EventEmitter();
        changes = [];
        events.on('alarm:changed', change => changes.push([change.name, change.active, change.telegram, change.value]));
        values = { a: 1, b: 1, volts: 20386.88 };
        project = [alarm('one', 'a', { telegram: true, telegramTag: 'volts' }), alarm('two', 'b')];
        manager = alarms.create({
            events, settings: { workDir: dir }, logger: { info() { }, warn() { }, error() { } },
            project: { getAlarms: async () => project },
            devices: { getDeviceIdFromTag: () => 'device', getDeviceValue: (device, id) => ({ id, value: values[id], ts: Date.now() }) },
            checkPermission: () => ({ show: true, enabled: true }),
            scriptsMgr: {}
        });
        await manager.start();
        await until(() => active().length === 2);
    });
    afterEach(async () => {
        await manager.stop();
        await wait(50);
        await alarmstorage.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('keeps the active alarms, their start, acknowledge and value', async () => {
        await manager.setAlarmAck('one^~^high', 'operator', -1);
        await until(() => active().find(a => a.name === 'one^~^high').status === 'NA');
        const before = active();
        project = [...project, alarm('three', 'c')];
        manager.reset();
        await wait(2500);
        assert.deepEqual(active(), before);
        assert.equal((await manager.getAlarmsHistory({ start: 0 }, -1)).length, 2);
        values.a = 0;
        await until(() => active().length === 1);
        const row = (await manager.getAlarmsHistory({ start: 0 }, -1)).find(a => a.name === 'one');
        assert.ok(row.offtime);
        assert.equal(row.userack, 'operator');
        assert.equal(row.value, '1');
        assert.deepEqual(changes, [['one^~^high', true, true, 20386.88], ['two^~^high', true, false, undefined], ['one^~^high', false, true, 20386.88]]);
    });

    it('saves the changes that happen at the same time', async () => {
        const row = (name, ontime) => ({ getId: () => name, type: 'high', status: 'N', ontime, offtime: 0, acktime: 0, value: 1, subproperty: { text: name, group: '' } });
        const later = row('late', 9);
        const writes = [...Array(20)].map((_, i) => alarmstorage.setAlarms([row('x' + i, i + 1), row('y' + i, i + 1)]));
        writes.push(alarmstorage.setAlarms([later]));
        later.status = '';
        later.ontime = 0;
        await Promise.all(writes);
        const saved = await alarmstorage.getAlarmsHistory(1, 100);
        assert.equal(saved.length, 41);
        assert.ok(saved.every(a => a.status === 'N'));
    });

    it('forgets the alarms removed from the project', async () => {
        project = [project[0]];
        manager.reset();
        await until(() => active().length === 1);
        await wait(200);
        assert.deepEqual((await alarmstorage.getAlarms()).map(a => a.nametype), ['one^~^high']);
    });

    it('does not take a missing value as back to normal', async () => {
        for (const missing of [null, undefined, '']) {
            values.a = missing;
            await wait(1300);
        }
        assert.equal(active().length, 2);
        assert.equal(changes.length, 2);
        values.a = 0;
        await until(() => changes.length === 3);
    });
});
