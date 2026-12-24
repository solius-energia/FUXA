'use strict';

const assert = require('assert/strict');
const http = require('http');
const express = require('express');
const { EventEmitter } = require('events');
const sinon = require('sinon');
const scripts = require('../../runtime/scripts');
const scriptsApi = require('../../api/scripts');
const commandApi = require('../../api/command');

// The manager loads the saved scripts a couple of seconds after a start or a
// project change. A browser that opens in that moment must get the same project,
// and the same answers, as one that opens later.
describe('Scripts requested while the manager is still loading them', () => {
    const VIEWER = { groups: null, info: { roles: ['role-viewer'] } };
    const GUEST = { groups: null, info: { roles: [] } };
    const open = { id: 'open-id', name: 'open_script', mode: 'SERVER', sync: true, parameters: [], code: 'return 8;' };
    const engineer = { id: 'engineer-id', name: 'engineer_script', mode: 'SERVER', sync: true, parameters: [],
        permissionRoles: { enabled: ['role-engineer'] }, code: 'return 99;' };
    let clock, saved, errors, runtime, manager, globals;

    beforeEach(() => {
        clock = sinon.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
        globals = new Map(Object.keys(global).filter(key => key.startsWith('$')).map(key => [key, global[key]]));
        saved = [open, engineer];
        errors = [];
        runtime = {
            settings: { secureEnabled: true, userRole: true },
            logger: { info() {}, warn() {}, error(error) { errors.push(error); } },
            events: new EventEmitter(),
            project: { getScripts: async () => saved },
            devices: { getTagValue: id => ({ id, value: 5 }) },
            alarmsMgr: {}
        };
        manager = runtime.scriptsMgr = scripts.create(runtime);
    });

    afterEach(async () => {
        await manager.stop();
        clock.restore();
        for (const key of Object.keys(global).filter(key => key.startsWith('$'))) {
            if (!globals.has(key)) delete global[key];
        }
        for (const [key, value] of globals) global[key] = value;
    });

    async function request(api, method, path, body, permission = VIEWER) {
        api.init(runtime, (req, res, next) => next(), () => permission);
        const app = express();
        app.use(express.json());
        app.use(api.app());
        const server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        let done = false;
        const answer = new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: server.address().port, path, method,
                headers: { 'Content-Type': 'application/json' }, agent: false }, res => {
                let text = '';
                res.on('data', chunk => { text += chunk; });
                res.on('end', () => server.close(() => resolve({ status: res.statusCode, body: JSON.parse(text) })));
            });
            req.on('error', reject);
            req.end(body ? JSON.stringify(body) : undefined);
        }).finally(() => { done = true; });
        return { answer, isDone: () => done };
    }
    const run = (id, permission, extra) => request(scriptsApi, 'POST', '/api/runscript', { params: { script: { id, parameters: [], ...extra } } }, permission);
    // real I/O, with the timers of the manager stopped
    const settle = async () => { for (let i = 0; i < 200; i++) await new Promise(resolve => setImmediate(resolve)); };

    it('decides on a saved script by its own roles, loaded or not', async () => {
        const check = () => [VIEWER, GUEST].map(user => saved.map(script => manager.isSavedScriptAuthorised(script, user)));
        const before = check();
        assert.deepEqual(before, [[true, false], [true, false]]);
        manager.start();
        await clock.tickAsync(2000);
        assert.deepEqual(check(), before);
        assert.deepEqual(errors, []);
    });

    it('never takes the permissions from a requested script', () => {
        assert.equal(manager.isAuthorised({ ...engineer, permissionRoles: { enabled: [] } }, VIEWER), false);
        assert.deepEqual(errors, []);
    });

    it('answers a script requested before the first load when it is loaded', async () => {
        manager.start();
        const asked = await run('open-id');
        await settle();
        assert.equal(asked.isDone(), false);
        await clock.tickAsync(2000);
        assert.deepEqual(await asked.answer, { status: 200, body: 8 });
    });

    it('still refuses a script of another role after the wait', async () => {
        manager.start();
        const asked = await run('engineer-id', VIEWER, { permissionRoles: { enabled: ['role-viewer'] } });
        await settle();
        await clock.tickAsync(2000);
        assert.equal((await asked.answer).status, 400);
    });

    it('runs a script added by a project change', async () => {
        manager.start();
        await clock.tickAsync(2000);
        await manager.stop();
        saved = [...saved, { ...open, id: 'new-id', name: 'new_script', code: 'return 10;' }];
        manager.start();
        const asked = await run('new-id');
        await settle();
        await clock.tickAsync(2000);
        assert.deepEqual(await asked.answer, { status: 200, body: 10 });
    });

    it('reads the values asked by a client script during the load', async () => {
        manager.start();
        const path = '/api/getTagValue?ids=' + encodeURIComponent('["t1"]') + '&sourceScriptName=';
        const asked = await request(commandApi, 'GET', path + 'open_script');
        const refused = await request(commandApi, 'GET', path + 'engineer_script');
        await settle();
        await clock.tickAsync(2000);
        assert.deepEqual(await asked.answer, { status: 200, body: [{ id: 't1', value: 5 }] });
        assert.equal((await refused.answer).status, 401);
    });

    it('does not wait when loaded, nor for ever when the load does not finish', async () => {
        manager.start();
        await clock.tickAsync(2000);
        await manager.whenLoaded();
        await manager.stop();
        await manager.whenLoaded();
        runtime.project.getScripts = () => new Promise(() => {});
        manager.start();
        let done = false;
        manager.whenLoaded().then(() => { done = true; });
        await clock.tickAsync(4900);
        assert.equal(done, false);
        await clock.tickAsync(200);
        assert.equal(done, true);
    });
});
