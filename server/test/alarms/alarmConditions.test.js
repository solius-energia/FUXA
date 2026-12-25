'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const alarms = require('../../runtime/alarms');
const alarmstorage = require('../../runtime/alarms/alarmstorage');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const level = more => ({ enabled: true, text: 'Alarm', group: 'High', ackmode: 'float', min: 0, max: 0, timedelay: 0, checkdelay: 0.01, ...more });

describe('Alarms out of a range, with a deadband and with a condition', function () {
    this.timeout(20000);
    let dir, manager, values;
    const project = [
        { name: 'temperature', property: { variableId: 'temp' }, high: level({ min: 75, max: 9999, deadband: 2 }) },
        { name: 'voltage', property: { variableId: 'volts' }, high: level({ min: '90', max: '107', outside: true, deadband: 1 }) },
        { name: 'stopped', property: { variableId: 'power' }, high: level({ min: -9999, max: 1, conditionTag: 'other', conditionMin: 25 }) },
        { name: 'acknowledged', property: { variableId: 'level' }, high: level({ min: 10, max: 20, deadband: 5, ackmode: 'ackactive' }) }
    ];
    const active = () => manager.getAlarmsValues(null, -1).map(a => a.name.split('^~^')[0]).sort();
    // the manager checks once a second: the first check with the value in the range only starts the delay
    const settle = async (change, expected) => { Object.assign(values, change); await wait(3300); assert.deepEqual(active(), expected); };
    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuxa-alarms-'));
        values = { temp: 20, volts: 100, power: 0, other: 0, level: 0 };
        manager = alarms.create({
            events: new EventEmitter(), settings: { workDir: dir }, logger: { info() { }, warn() { }, error() { } },
            project: { getAlarms: async () => project },
            devices: { getDeviceIdFromTag: () => 'device', getDeviceValue: (device, id) => ({ id, value: values[id], ts: Date.now() }) },
            checkPermission: () => ({ show: true, enabled: true }),
            scriptsMgr: {}
        });
        await manager.start();
    });
    afterEach(async () => {
        await manager.stop();
        await wait(50);
        await alarmstorage.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('goes back to normal only beyond the deadband', async () => {
        await settle({ temp: 74.9, volts: 107 }, []);
        await settle({ temp: 75, volts: 107.1 }, ['temperature', 'voltage']);
        await settle({ temp: 73, volts: 106.5 }, ['temperature', 'voltage']);
        await settle({ temp: 72.9, volts: 106 }, []);
        await settle({ temp: 74, volts: 89 }, ['voltage']);
    });

    it('checks only while the condition is true and keeps the alarm otherwise', async () => {
        await settle({}, []);
        await settle({ other: 25 }, ['stopped']);
        await settle({ other: 24, power: 50 }, ['stopped']);
        await settle({ other: null }, ['stopped']);
        await settle({ other: 30 }, []);
    });

    it('keeps an acknowledged alarm in the deadband', async () => {
        await settle({}, []);
        await settle({ level: 10 }, ['acknowledged']);
        await manager.setAlarmAck('acknowledged^~^high', 'operator', -1);
        await settle({ level: 6 }, ['acknowledged']);
        assert.equal(manager.getAlarmsValues(null, -1)[0].status, 'NA');
        await settle({ level: 4 }, []);
    });
});
