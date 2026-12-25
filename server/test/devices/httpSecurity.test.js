'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const driver = require('../../runtime/devices/httprequest');
const devices = require('../../runtime/devices');

const TOKEN = 'APIToken=reader@test!fuxa=0000';

describe('WebAPI authorization and list items', function () {
    let server, port, seen, answer, client;
    beforeEach(async function () {
        seen = [];
        answer = { data: [{ id: 'lxc/1', cpu: 1 }, { id: 'lxc/2', cpu: 2 }] };
        server = http.createServer((req, res) => {
            seen.push(req.headers.authorization);
            if (req.url === '/moved') return res.writeHead(302, { Location: '/values' }).end();
            if (!answer) return res.writeHead(500).end();
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(answer));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;
    });
    afterEach(async function () {
        if (client) await client.disconnect();
        client = null;
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });

    async function create(addresses, security, url = '/values', polling = 1000) {
        const errors = [];
        const tags = Object.fromEntries(addresses.map((address, i) => ['t' + i, { id: 't' + i, name: 't' + i, address, type: 'number' }]));
        const data = { id: 'dev', name: 'Device', polling, property: { address: `http://127.0.0.1:${port}${url}` }, tags, certificatesDir: os.tmpdir() };
        client = driver.create(data, { info() {}, warn() {}, error(message) { errors.push(message); } }, new EventEmitter());
        client.bindGetProperty(async query => {
            assert.deepEqual(query, { query: 'security', name: 'dev' });
            return security && { name: 'dev', value: JSON.stringify(security) };
        });
        client.load(data);
        await client.connect().catch(() => {});
        return errors;
    }

    it('sends the stored token, and none without security', async function () {
        await create(['data:[0]:cpu'], { pwd: TOKEN });
        await client.polling();
        await create(['data:[0]:cpu']);
        await client.polling();
        assert.deepEqual(seen, [TOKEN, undefined]);
    });

    it('does not follow a redirect with the token', async function () {
        const errors = await create(['data:[0]:cpu'], { pwd: TOKEN }, '/moved');
        await client.polling();
        assert.equal(seen.length, 1);
        assert.equal(errors.length, 1);
        assert.ok(!errors[0].includes(TOKEN));
    });

    it('does not connect when the certificate of the authority is missing', async function () {
        await create(['data:[0]:cpu'], { pwd: TOKEN, caCert: 'missing-ca-file.pem' });
        assert.equal(client.isConnected(), false);
        assert.equal(client.getStatus(), 'connect-error');
    });

    it('reads a list item by its id when the order changes, and empties it when removed', async function () {
        await create(['data:[id=lxc/2]:cpu', 'data:[0]:cpu']);
        await client.polling();
        assert.equal(client.getValue('t0').value, 2);
        assert.equal(client.getValue('t1').value, 1);
        answer = { data: [{ id: 'lxc/3', cpu: 3 }, { id: 'lxc/2', cpu: 4 }, { id: 'lxc/1', cpu: 1 }] };
        await client.polling();
        assert.equal(client.getValue('t0').value, 4);
        assert.equal(client.getValue('t1').value, 3);
        answer = { data: [{ id: 'lxc/1', cpu: 5 }] };
        await client.polling();
        assert.equal(client.getValue('t0').value, null);
        assert.equal(client.getValue('t1').value, 5);
    });

    it('does not use an id that is repeated in the list', async function () {
        answer = { data: [{ id: '100', ok: 1 }, { id: '100', ok: 0 }, { id: '', ok: 1 }] };
        await create(['data:[id=100]:ok', 'data:[1]:ok']);
        await client.polling();
        assert.equal(client.getValue('t0'), null);
        assert.equal(client.getValue('t1').value, 0);
    });

    it('empties the values when the server stops answering', async function () {
        await create(['data:[0]:cpu'], null, '/values', 20);
        await client.polling();
        assert.equal(client.getValue('t0').value, 1);
        answer = null;
        await client.polling();
        assert.equal(client.getValue('t0').value, 1);
        await new Promise(resolve => setTimeout(resolve, 80));
        await client.polling();
        assert.equal(client.getValue('t0').value, null);
        assert.equal(client.getStatus(), 'connect-error');
    });

    it('uses the stored token for the editor only with the server of the device', async function () {
        const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuxa-webapi-'));
        const saved = { id: 'dev', property: { address: `http://127.0.0.1:${port}/values` } };
        devices.init({ settings: { appDir }, project: {
            getDevices: () => ({ any: saved }),
            getDeviceProperty: async () => ({ value: JSON.stringify({ pwd: TOKEN }) })
        } });
        try {
            const ask = (host, id) => devices.getRequestResult({ method: 'GET', address: `http://${host}:${port}/values` }, id);
            await ask('127.0.0.1', 'dev');
            await ask('localhost', 'dev').catch(() => {});
            await ask('127.0.0.1');
            assert.equal(seen[0], TOKEN);
            assert.ok(seen.slice(1).every(value => value === undefined));
        } finally {
            fs.rmSync(appDir, { recursive: true });
        }
    });
});
