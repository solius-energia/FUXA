'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const driver = require('../../runtime/devices/httprequest');

describe('WebAPI values that are not tags of the device', function () {
    it('are listed for the editor but not sent: the same id may be a tag of another device', async function () {
        const server = http.createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json');
            res.end('[{"id":"tag","value":17},{"id":"foreign","value":5}]');
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const events = new EventEmitter();
        const sent = [];
        events.on('device-value:changed', ({ values }) => sent.push(...Object.keys(values)));
        const data = { id: 'device', name: 'Device', polling: 1000, property: { getTags: `http://127.0.0.1:${server.address().port}/` },
            tags: { tag: { id: 'tag', name: 'Tag', type: 'number' } } };
        const client = driver.create(data, { info() {}, warn() {}, error() {} }, events);
        try {
            client.load(data);
            await client.connect();
            await client.polling();
            assert.deepEqual([...new Set(sent)], ['tag']);
            assert.deepEqual(Object.keys(client.getValues()), ['tag']);
            const { tags, newTagsCount } = await client.getTagsProperty();
            assert.deepEqual([tags.length, newTagsCount], [2, 1]);
        } finally {
            await client.disconnect();
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    });
});
