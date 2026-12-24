'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const sinon = require('sinon');
const cameras = require('../../runtime/cameras');
const camerasApi = require('../../api/cameras');
const apiIndex = require('../../api');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const NONCE = 'abc123';
const md5 = text => crypto.createHash('md5').update(text).digest('hex');

describe('Cameras', () => {
    let clock, recorder, requests, answers, challenge, settings, runtime, manager, api, session;

    const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const close = server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });

    beforeEach(async () => {
        clock = sinon.useFakeTimers({ now: 1000000, toFake: ['Date'] });
        requests = [];
        answers = {};
        challenge = [`Digest realm="NVR", domain="::", qop="auth", nonce="${NONCE}", opaque="", algorithm="MD5", stale="FALSE"`, 'Basic realm="NVR"'];
        recorder = http.createServer((req, res) => {
            requests.push({ url: req.url, authorization: req.headers.authorization });
            const fields = Object.fromEntries([...(req.headers.authorization || '').matchAll(/(\w+)="?([^",]*)"?/g)].map(([, name, value]) => [name, value]));
            const expected = md5([md5('viewer:NVR:right'), NONCE, fields.nc, fields.cnonce, 'auth', md5(`GET:${req.url}`)].join(':'));
            if (fields.response !== expected) {
                res.writeHead(401, { 'WWW-Authenticate': challenge }).end('no');
                return;
            }
            const [status, body] = answers[req.url] || [200, JPEG];
            res.writeHead(status).end(body);
        });
        await listen(recorder);
        settings = { secureEnabled: true, cameras: { url: `http://127.0.0.1:${recorder.address().port}`, username: 'viewer', password: 'right',
            list: [{ name: 'Dome', address: '101' }, { name: 'Gate', address: '/snapshot.jpg?ch=2' }] } };
        runtime = { settings, logger: { info: sinon.spy(), warn: sinon.spy(), error: sinon.spy() } };
        manager = runtime.camerasMgr = cameras.create(runtime);
        session = { userId: 'operator', userGroups: 1, isAuthenticated: true, permission: 1 };
        camerasApi.init(runtime, (req, res, next) => { Object.assign(req, session); next(); }, req => req.permission);
        const app = express();
        app.use(express.json());
        app.use(camerasApi.app());
        api = http.createServer(app);
        await listen(api);
    });
    afterEach(async () => {
        await close(api);
        await close(recorder);
        clock.restore();
    });
    const get = path => fetch(`http://127.0.0.1:${api.address().port}${path}`);

    it('gives the example answer of the digest authentication (RFC 7616)', () => {
        const values = { method: 'GET', uri: '/dir/index.html', username: 'Mufasa', password: 'Circle of Life', cnonce: 'f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ' };
        const text = 'Digest realm="http-auth@example.org", qop="auth, auth-int", nonce="7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v", opaque="FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS"';
        assert.match(cameras.digestHeader(text + ', algorithm=MD5', values), /response="8ca523f5e9506fed4657c9700eebdbec"/);
        assert.match(cameras.digestHeader(text + ', algorithm=SHA-256', values), /response="753927fa0e85d155564e2e272a28d1802ca10daf4496794697cf8db5856cb6c1"/);
        assert.equal(cameras.digestHeader(text + ', algorithm=OTHER', values), null);
    });
    it('gives the image and shares it, without sending the password', async () => {
        const images = await Promise.all([manager.getImage('1'), manager.getImage('1'), manager.getImage(1)]);
        images.forEach(image => assert.deepEqual([image.type, image.data], ['image/jpeg', JPEG]));
        assert.deepEqual(requests.map(item => item.url), Array(2).fill('/ISAPI/Streaming/channels/101/picture'));
        assert.equal(requests[0].authorization, undefined);
        assert.ok(requests.every(item => !/Basic|right/.test(item.authorization || '')));
        await manager.getImage('1');
        assert.equal(requests.length, 2);
        clock.tick(1000);
        await manager.getImage('1');
        assert.equal(requests.length, 4);
        await manager.getImage('2');
        assert.equal(requests.at(-1).url, '/snapshot.jpg?ch=2');
    });
    it('uses the second path of the models that need it, and remembers it', async () => {
        answers['/ISAPI/Streaming/channels/101/picture'] = [400, '<?xml version="1.0"?><ResponseStatus><statusCode>6</statusCode></ResponseStatus>'];
        await manager.getImage('1');
        clock.tick(1000);
        requests.length = 0;
        await manager.getImage('1');
        assert.deepEqual([...new Set(requests.map(item => item.url))], ['/ISAPI/ContentMgmt/StreamingProxy/channels/101/picture']);
    });
    it('asks a camera without image again only after a while', async () => {
        answers['/ISAPI/Streaming/channels/101/picture'] = [503, 'off'];
        await assert.rejects(manager.getImage('1'), { code: 'unavailable' });
        assert.deepEqual(manager.getCameras(), [{ id: '1', name: 'Dome', available: false }, { id: '2', name: 'Gate', available: true }]);
        const count = requests.length;
        clock.tick(5000);
        await assert.rejects(manager.getImage('1'), { code: 'unavailable' });
        assert.equal(requests.length, count);
        assert.equal(runtime.logger.warn.callCount, 1);
        delete answers['/ISAPI/Streaming/channels/101/picture'];
        clock.tick(11000);
        await manager.getImage('1');
        assert.equal(manager.getCameras()[0].available, true);
        answers['/snapshot.jpg?ch=2'] = [200, '<html>login</html>'];
        await assert.rejects(manager.getImage('2'), { code: 'unavailable', message: 'the answer is not an image' });
    });
    it('does not try a refused password again until the settings change', async () => {
        settings.cameras.password = 'wrong';
        await assert.rejects(manager.getImage('1'), { code: 'unauthorized' });
        const count = requests.length;
        clock.tick(20000);
        await assert.rejects(manager.getImage('1'), { code: 'unauthorized' });
        await assert.rejects(manager.getImage('2'), { code: 'unauthorized' });
        assert.equal(requests.length, count);
        assert.deepEqual(await manager.test(settings.cameras), [{ name: 'Dome', ok: false, error: 'user or password refused by the recorder' }, { name: 'Gate', ok: false, error: 'user or password refused by the recorder' }]);
        assert.equal(requests.length, count + 2);
        settings.cameras = { ...settings.cameras, password: 'right' };
        await manager.getImage('1');
    });
    it('never sends the password in clear nor leaves the recorder', async () => {
        challenge = ['Basic realm="NVR"'];
        await assert.rejects(manager.getImage('1'), { code: 'unauthorized' });
        assert.ok(requests.every(item => !item.authorization));
        for (const address of ['//other.example/a.jpg', 'http://other.example/a.jpg', 'file:///etc/passwd']) {
            settings.cameras = { ...settings.cameras, list: [{ name: 'x', address }] };
            await assert.rejects(manager.getImage('1'), { message: 'address not valid' });
        }
    });
    it('shows the cameras to the users, and to the guests only if allowed', async () => {
        let response = await get('/api/cameras');
        assert.deepEqual(await response.json(), [{ id: '1', name: 'Dome', available: true }, { id: '2', name: 'Gate', available: true }]);
        response = await get('/api/cameras/1/image');
        assert.deepEqual([response.status, response.headers.get('content-type'), response.headers.get('cache-control')], [200, 'image/jpeg', 'no-store']);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), JPEG);
        assert.equal((await get('/api/cameras/9/image')).status, 404);
        for (const guest of [{ userId: 'guest', userGroups: ['guest'], isAuthenticated: true, permission: ['guest'] }, { userId: 'guest', userGroups: ['guest'], isAuthenticated: false, permission: ['guest'] }, { userId: 'deleted', userGroups: 1, isAuthenticated: true, permission: null }]) {
            session = guest;
            assert.equal((await get('/api/cameras')).status, 403);
            assert.equal((await get('/api/cameras/1/image')).status, 403);
        }
        settings.cameras = { ...settings.cameras, public: true };
        assert.equal((await get('/api/cameras/1/image')).status, 200);
        settings.cameras = { ...settings.cameras, enabled: false };
        assert.deepEqual(await (await get('/api/cameras')).json(), []);
    });
    it('tests the settings only for an administrator, with the saved password if none is given', async () => {
        const post = () => fetch(`http://127.0.0.1:${api.address().port}/api/cameras/test`, { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ params: { ...settings.cameras, password: '' } }) });
        assert.equal((await post()).status, 403);
        session = { userId: 'admin', userGroups: -1, isAuthenticated: true, permission: -1 };
        assert.deepEqual(await (await post()).json(), [{ name: 'Dome', ok: true }, { name: 'Gate', ok: true }]);
    });
    it('does not give the password with the settings', () => {
        const admin = apiIndex._getSanitizedSettings(settings);
        assert.equal(admin.cameras.password, undefined);
        assert.equal(admin.cameras.username, 'viewer');
        assert.equal(apiIndex._getPublicSettings(settings).cameras, undefined);
    });
});
