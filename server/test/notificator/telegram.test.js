'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const sinon = require('sinon');
const telegram = require('../../runtime/notificator/telegram');
const notificator = require('../../runtime/notificator');

const MINUTE = 60000;

describe('Telegram messages', () => {
    let clock, dir, server, requests, reply, settings, manager, logger;
    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuxa-telegram-'));
        clock = sinon.useFakeTimers({ now: Date.UTC(2026, 11, 24, 22, 30), toFake: ['Date'] });
        requests = [];
        reply = () => [200, { ok: true, result: { message_id: 1 } }];
        server = http.createServer((req, res) => {
            let body = '';
            req.on('data', data => { body += data; });
            req.on('end', () => {
                const request = { url: req.url, ...JSON.parse(body) };
                requests.push(request);
                const [status, data] = reply(request);
                res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
            });
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        settings = { workDir: dir, language: 'pt', telegram: { token: 'secret:token', chat: '-1', title: 'Plant <1>', timeZone: 'America/Sao_Paulo', url: `http://127.0.0.1:${server.address().port}` } };
        logger = { info: sinon.spy(), warn: sinon.spy(), error: sinon.spy() };
        manager = telegram.create(settings, logger);
        await manager.start();
    });
    afterEach(async () => {
        await manager.stop();
        await new Promise(resolve => server.close(resolve));
        clock.restore();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('sends the messages of the same burst as one', async () => {
        await manager.sendAlarm({ type: 'highhigh', group: 'Crítica', text: 'Trip <relay> & breaker', active: true, value: 20386.8765, time: Date.now() });
        assert.equal(await manager.check(), 0);             // more can come
        clock.tick(5000);
        await manager.sendAlarm({ type: 'high', text: 'Voltage', active: false, value: 5, time: Date.now() });
        clock.tick(5000);
        assert.equal(await manager.check(), 2);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, '/botsecret:token/sendMessage');
        assert.equal(requests[0].chat_id, '-1');
        assert.equal(requests[0].text, '<b>Plant &lt;1&gt;</b>\n\n🔴 <b>CRÍTICA</b> · Trip &lt;relay&gt; &amp; breaker\n<i>24/12 19:30:00</i> · 20386.88\n\n✅ <b>Normalizado</b> · Voltage\n<i>24/12 19:30:05</i>');
        clock.tick(MINUTE);
        assert.equal(await manager.check(), 0);
        assert.equal(requests.length, 1);
    });
    it('keeps the message over a lost connection and a restart, and tells the delay', async () => {
        reply = () => [502, {}];
        await manager.send('first');
        clock.tick(5000);
        assert.equal(await manager.check(), 0);
        assert.equal((await manager.getStatus()).pending, 1);
        assert.equal(await manager.check(), 0);             // not before the next attempt
        assert.equal(requests.length, 1);
        await manager.stop();
        manager = telegram.create(settings, logger);
        await manager.start();
        reply = () => [200, { ok: true }];
        clock.tick(10 * MINUTE);
        assert.equal(await manager.check(), 1);
        assert.match(requests[1].text, /first\n⏱ <i>enviado 24\/12 19:40:05 \(atraso de 10 min\)<\/i>$/);
        assert.equal((await manager.getStatus()).lastError, null);
    });
    it('gives up after one day', async () => {
        await manager.send('old');
        settings.telegram.enabled = false;
        clock.tick(25 * 60 * MINUTE);
        await manager.check();
        settings.telegram.enabled = true;
        assert.equal(await manager.check(), 0);
        assert.equal(requests.length, 0);
        assert.equal((await manager.getStatus()).pending, 0);
    });
    it('a message sent while the queue is opening waits for it, even with repeated starts', async () => {
        await manager.stop();
        const starts = [manager.start(), manager.start()];
        assert.equal(await manager.send('early'), true);
        await Promise.all(starts);
        assert.equal((await manager.getStatus()).pending, 1);
    });
    it('does not keep messages while it is off', async () => {
        settings.telegram.enabled = false;
        assert.equal(await manager.send('report', { key: 'day-1' }), false);
        settings.telegram.enabled = true;
        assert.equal((await manager.getStatus()).pending, 0);
        assert.equal(await manager.send('report', { key: 'day-1' }), true);
    });
    it('ignores a key already used, also after a restart', async () => {
        assert.equal(await manager.send('report', { key: 'day-1' }), true);
        assert.equal(await manager.send('report', { key: 'day-1' }), false);
        await manager.stop();
        manager = telegram.create(settings, logger);
        await manager.start();
        assert.equal(await manager.send('report', { key: 'day-1' }), false);
        assert.equal(await manager.send('report', { key: 'day-2' }), true);
    });
    it('sends as plain text what Telegram does not accept as HTML', async () => {
        reply = request => request.parse_mode ? [400, { ok: false, description: "Bad Request: can't parse entities" }] : [200, { ok: true }];
        await manager.send('5 < 6 <b>and');
        clock.tick(5000);
        assert.equal(await manager.check(), 1);
        assert.equal(requests[1].parse_mode, undefined);
        assert.match(requests[1].text, /^Plant <1>/);
    });
    it('divides many messages without losing any', async () => {
        for (let i = 0; i < 30; i++) {
            await manager.send(`<b>${i}</b> ` + 'x'.repeat(300));
        }
        clock.tick(5000);
        for (let i = 0; i < 5; i++) {
            await manager.check();
        }
        assert.ok(requests.length > 1 && requests.every(request => request.text.length <= 4096));
        assert.equal(requests.map(request => request.text.match(/<b>\d+<\/b>/g).length).reduce((a, b) => a + b), 30);
    });
    it('waits the time that Telegram asks, and never shows the token', async () => {
        reply = () => [429, { ok: false, description: 'Too Many Requests secret:token', parameters: { retry_after: 45 } }];
        await manager.send('text');
        clock.tick(5000);
        await manager.check();
        clock.tick(30000);
        await manager.check();
        assert.equal(requests.length, 1);
        clock.tick(20000);
        await manager.check();
        assert.equal(requests.length, 2);
        const status = JSON.stringify(await manager.getStatus());
        assert.match(status, /429/);
        assert.ok(!status.includes('secret:token') && !JSON.stringify(logger.error.args).includes('secret:token'));
        await assert.rejects(manager.test(settings.telegram, 'TEST'), err => /429/.test(err.message) && !err.message.includes('secret:token'));
    });
    it('sends only the alarms with the option', async () => {
        await manager.stop();
        const events = new EventEmitter();
        const all = notificator.create({ events, settings, logger });
        await all.start();
        events.emit('alarm:changed', { type: 'low', text: 'no', active: true, time: Date.now(), telegram: false });
        events.emit('alarm:changed', { type: 'low', text: 'yes', active: true, time: Date.now(), telegram: true });
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal((await all.getTelegramStatus()).pending, 1);
        await all.stop();
    });
});
