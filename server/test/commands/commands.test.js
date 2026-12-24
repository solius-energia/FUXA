'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const express = require('express');
const commandApi = require('../../api/command');
const devices = require('../../runtime/devices');
const { create } = require('../../runtime/commands');

const LEDS = 'IED1CTRL/LLN0.LEDRs';
const BREAKER = 'IED1CTRL/Q0CSWI1.Pos';

describe('commands to the devices', () => {
    let operated, property, runtime, manager, answer;

    beforeEach(() => {
        operated = [];
        answer = async () => { };
        property = { commands: `${LEDS}, ${BREAKER}` };
        runtime = {
            settings: { workDir: fs.mkdtempSync(join(os.tmpdir(), 'fuxa-commands-')) },
            logger: { info: () => { }, warn: () => { }, error: () => { } },
            project: { getDevice: name => name === 'relay' ? { name, property } : undefined },
            devices: { operateDevice: (...args) => { operated.push(args); return answer(); } }
        };
        runtime.commandsMgr = manager = create(runtime);
    });

    const send = (command, user = 'ana', device = 'relay') => manager.send({ device, command, user });

    it('sends a command of the list and keeps who sent it', async () => {
        assert.equal((await send(LEDS)).ok, true);
        assert.deepEqual(operated, [['relay', LEDS, 'FUXA:ana']]);
        assert.deepEqual(manager.getCommands('relay').map(({ command, user, ok }) => [command, user, ok]), [[LEDS, 'ana', true]]);
        assert.deepEqual(manager.getCommands('other'), []);
    });

    it('refuses what is not in the list, and everything when it is empty', async () => {
        assert.match((await send('IED1CTRL/LLN0.Other')).error, /not allowed/);
        assert.match((await send(LEDS, 'ana', 'other')).error, /not found/);
        for (const commands of ['', undefined, null]) {
            property.commands = commands;
            assert.match((await send(LEDS)).error, /not allowed/);
        }
        assert.deepEqual(operated, []);
        assert.equal(manager.getCommands('relay').length, 4);
    });

    it('never operates a breaker or a switch, even in the list', async () => {
        for (const command of [BREAKER, 'IED1CTRL/Q0XCBR1.Pos', 'IED1CTRL/XSWI2.Pos', 'IED1PROT/RREC1.Mod']) {
            property.commands = command;
            assert.match((await send(command)).error, /never operated/);
        }
        assert.deepEqual(operated, []);
    });

    it('sends one at a time, tells the error of the device and does not repeat', async () => {
        answer = () => new Promise((resolve, reject) => setTimeout(() => reject(new Error('request timeout')), 20));
        const results = await Promise.all([send(LEDS), send(LEDS, 'rui')]);
        assert.deepEqual(results.map(({ error }) => error), ['request timeout', 'another command is being sent']);
        assert.equal(operated.length, 1);
        answer = async () => { };
        assert.equal((await send(LEDS)).ok, true);
    });

    it('keeps the requests after a line cut by a power failure', async () => {
        fs.writeFileSync(join(runtime.settings.workDir, 'commands.jsonl'), '{"device":"rel');
        await send(LEDS);
        assert.equal(manager.getCommands('relay').length, 1);
    });

    it('accepts only an administrator, with the user of the session', async () => {
        const session = {};
        commandApi.init(runtime, (req, res, next) => { req.userId = session.user; next(); }, () => session.groups);
        const app = express();
        app.use(express.json(), commandApi.app());
        const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        const post = async params => {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/devicecommand`,
                { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ params }) });
            return [response.status, await response.json()];
        };
        try {
            const params = { device: 'relay', command: LEDS, user: 'somebody else' };
            for (const [user, groups] of [['guest', ['guest']], ['ope', 1], [undefined, undefined], ['role', { groups: 0, info: { roles: ['admin'] } }]]) {
                Object.assign(session, { user, groups });
                assert.equal((await post(params))[0], 401);
            }
            assert.deepEqual(operated, []);
            Object.assign(session, { user: 'ana', groups: -1 });
            const [status, body] = await post(params);
            assert.deepEqual([status, body.ok, body.user], [200, true, 'ana']);
            assert.equal((await post({ device: { name: 'relay' }, command: LEDS }))[0], 400);
        } finally {
            server.close();
        }
    });

    it('gives the scripts a device without the operate of the driver', () => {
        const comm = { secret: 1, operate: () => 'sent', getEvents() { return this.secret; } };
        const view = devices._test.withoutOperate({ getComm: () => comm, isActive: () => true });
        assert.equal(view.getComm().operate, undefined);
        assert.equal('operate' in view.getComm(), false);
        assert.equal(view.getComm().getEvents(), 1);
        assert.equal(view.isActive(), true);
        const other = { getEvents: () => 2 };
        assert.equal(devices._test.withoutOperate(other), other);
    });
});
