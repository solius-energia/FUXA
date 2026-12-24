/*
* Telegram: send messages through a bot, with a queue on disk.
* A message is saved before the first attempt, so it survives a lost internet connection and a restart.
* Messages that are waiting together are sent as one.
*/

'use strict';

const path = require('path');
const axios = require('axios');
const sqlite3 = require('sqlite3').verbose();

const CHECK_INTERVAL = 5000;
const GROUP_WAIT = 4000;                                    // wait for the messages of the same burst
const RETRY_WAIT = [10, 30, 60, 120, 300].map(s => s * 1000);
const MAX_AGE = 24 * 60 * 60 * 1000;                        // older messages are given up
const LATE_AFTER = 2 * 60 * 1000;                           // a late message tells when it was sent
const KEEP_SENT = 90 * 24 * 60 * 60 * 1000;                 // sent messages are kept to recognize their key
const MAX_TEXT = 3800;                                      // the limit of Telegram is 4096
const TIMEOUT = 20000;
const STOP_WAIT = 5000;
const API_URL = 'https://api.telegram.org';

const TEXTS = {
    en: { cleared: 'Back to normal', late: (at, min) => `sent ${at} (${min} min late)`, highhigh: 'HIGH HIGH', high: 'HIGH', low: 'LOW', info: 'MESSAGE' },
    pt: { cleared: 'Normalizado', late: (at, min) => `enviado ${at} (atraso de ${min} min)`, highhigh: 'CRÍTICA', high: 'ALTA', low: 'BAIXA', info: 'AVISO' }
};
const ICONS = { highhigh: '🔴', high: '🟠', low: '🟡', info: '⚪' };

const escapeHtml = text => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plainText = html => html.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

function Telegram(_settings, _logger) {
    const settings = _settings;
    const logger = _logger;
    let db = null;
    let opening = null;     // promise of the queue being opened, a message waits for it
    let timer = null;
    let sending = null;
    let lastSent = 0;
    let lastError = null;

    const _opened = async () => {
        await opening;
        if (!db) throw new Error('telegram queue is closed');
        return db;
    };
    const _run = async (sql, params = []) => _exec(await _opened(), sql, params);
    const _exec = (db, sql, params = []) => new Promise((resolve, reject) => {
        db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
    });
    const _all = async (sql, params = []) => {
        const db = await _opened();
        return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows)));
    };
    const _open = async () => {
        const file = path.join(settings.workDir, 'telegram.fuxap.db');
        const queue = await new Promise((resolve, reject) => {
            const opened = new sqlite3.Database(file, err => err ? reject(err) : resolve(opened));
        });
        await _exec(queue, 'CREATE TABLE if not exists messages (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE, created INTEGER, ontime INTEGER, text TEXT, attempts INTEGER DEFAULT 0, next INTEGER DEFAULT 0, sent INTEGER DEFAULT 0, expired INTEGER DEFAULT 0, error TEXT)');
        db = queue;
    };
    const _config = () => settings.telegram || {};
    const _texts = () => TEXTS[settings.language] || TEXTS.en;

    this.isConfigured = function (config = _config()) {
        return !!(config.enabled !== false && config.token && config.chat);
    }

    this.start = async function () {
        const current = opening ??= _open();
        try {
            await current;
        } catch (err) {
            if (opening === current) opening = null;    // the next start tries again
            throw err;
        }
        if (!timer && opening === current) {
            timer = setInterval(() => {
                this.check().catch(err => logger.error(`telegram.check.failed: ${err.message || err}`));
            }, CHECK_INTERVAL);
        }
    }

    this.stop = async function () {
        await opening?.catch(() => { });
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        // do not lose the result of a message on its way, but do not hold the server either
        await Promise.race([sending?.catch(() => { }), new Promise(resolve => setTimeout(resolve, STOP_WAIT).unref())]);
        if (db) {
            const closing = db;
            db = null;
            opening = null;
            await new Promise(resolve => closing.close(() => resolve()));
        }
    }

    /**
     * Put a message in the queue. While Telegram is off nothing is queued, so that turning it on does not send old messages
     * @param {*} text HTML accepted by Telegram
     * @param {*} options { key: a message with a key already used is ignored, ts: time of the event }
     * @returns false if the key was already used, or if Telegram is off
     */
    this.send = async function (text, options = {}) {
        if (!text || typeof text !== 'string') {
            throw new Error('telegram: the message has no text');
        }
        if (!this.isConfigured()) {
            return false;
        }
        const now = Date.now();
        const result = await _run('INSERT OR IGNORE INTO messages (key, created, ontime, text) VALUES (?, ?, ?, ?)',
            [options?.key ?? null, now, Number(options?.ts) || now, text]);
        return result.changes > 0;
    }

    /**
     * Put the change of an alarm in the queue
     * @param {*} alarm { type, group, text, value, time, active }
     */
    this.sendAlarm = function (alarm) {
        const texts = _texts();
        const title = alarm.active
            ? `${ICONS[alarm.type] || '⚪'} <b>${escapeHtml((alarm.group || texts[alarm.type] || '').toUpperCase())}</b>`
            : `✅ <b>${texts.cleared}</b>`;
        const measured = typeof alarm.value === 'number' ? Number(alarm.value.toFixed(2)) : alarm.value ?? '';
        const value = alarm.active && measured !== '' ? ` · ${escapeHtml(measured)}` : '';
        return this.send(`${title} · ${escapeHtml(alarm.text)}\n<i>${_time(alarm.time)}</i>${value}`, { ts: alarm.time });
    }

    this.getStatus = async function () {
        const rows = await _all('SELECT COUNT(*) AS pending FROM messages WHERE sent = 0 AND expired = 0');
        return { configured: this.isConfigured(), pending: rows[0].pending, lastSent: lastSent, lastError: lastError };
    }

    /**
     * Send a message now, without the queue, to test the settings
     */
    this.test = function (config, text) {
        if (!config?.token || !config?.chat) {
            return Promise.reject(new Error('Telegram data error!'));
        }
        return _post(config, _header(config) + text, true);
    }

    /**
     * Send the messages that are waiting. Only one check at a time
     */
    this.check = function () {
        if (!sending) {
            sending = _check().finally(() => { sending = null; });
        }
        return sending;
    }

    const _check = async () => {
        const now = Date.now();
        await _run('UPDATE messages SET expired = ? WHERE sent = 0 AND expired = 0 AND created < ?', [now, now - MAX_AGE]);
        await _run('DELETE FROM messages WHERE created < ?', [now - KEEP_SENT]);
        if (!this.isConfigured()) {
            return 0;
        }
        const rows = await _all('SELECT * FROM messages WHERE sent = 0 AND expired = 0 ORDER BY id LIMIT 50');
        // the oldest one leads: while it waits for the next attempt, the others wait with it
        if (!rows.length || rows[0].next > now || rows.some(row => now - row.created < GROUP_WAIT)) {
            return 0;
        }
        const config = _config();
        let text = _header(config);
        const group = [];
        for (const row of rows) {
            let block = row.text;
            if (now - row.ontime > LATE_AFTER) {
                block += `\n⏱ <i>${_texts().late(_time(now), Math.floor((now - row.ontime) / 60000))}</i>`;
            }
            if (group.length && text.length + block.length + 2 > MAX_TEXT) {
                break;                                      // the rest goes in the next message
            }
            text += (group.length ? '\n\n' : '') + block;
            group.push(row);
        }
        const ids = group.map(row => row.id);
        const marks = ids.map(() => '?').join(',');
        try {
            await _post(config, text, true);
        } catch (err) {
            const attempts = group[0].attempts;
            const wait = Math.max(err.retryAfter || 0, RETRY_WAIT[Math.min(attempts, RETRY_WAIT.length - 1)]);
            lastError = { time: now, message: err.message };
            await _run(`UPDATE messages SET attempts = attempts + 1, next = ?, error = ? WHERE id IN (${marks})`, [Date.now() + wait, err.message, ...ids]);
            if (!attempts) {
                logger.error(`telegram.send.failed: ${err.message}. The message stays in the queue`);
            }
            return 0;
        }
        lastSent = Date.now();
        lastError = null;
        await _run(`UPDATE messages SET sent = ?, error = NULL WHERE id IN (${marks})`, [lastSent, ...ids]);
        logger.info(`telegram.send.successful: ${ids.length}`);
        return ids.length;
    }

    const _header = config => config.title ? `<b>${escapeHtml(config.title)}</b>\n\n` : '';

    const _time = time => {
        const options = { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' };
        const locale = settings.language === 'pt' ? 'pt-BR' : settings.language || 'en';
        try {
            return new Intl.DateTimeFormat(locale, { ...options, timeZone: _config().timeZone || undefined }).format(new Date(time)).replace(',', '');
        } catch (err) {                                     // unknown language or time zone
            return new Intl.DateTimeFormat('en', options).format(new Date(time)).replace(',', '');
        }
    }

    const _post = async (config, text, html) => {
        const body = { chat_id: config.chat, text: html ? text : plainText(text).slice(0, MAX_TEXT), disable_web_page_preview: true };
        if (html) {
            body.parse_mode = 'HTML';
        }
        if (html && text.length > 4096) {
            return _post(config, text, false);              // cutting HTML could leave a tag open
        }
        try {
            // the token is part of the address: never let it reach a log or a reply
            const res = await axios.post(`${config.url || API_URL}/bot${config.token}/sendMessage`, body, { timeout: TIMEOUT });
            if (!res.data?.ok) {
                throw new Error(res.data?.description || 'reply without ok');
            }
        } catch (err) {
            const reply = err.response?.data;
            if (html && err.response?.status === 400 && /parse entities/i.test(reply?.description || '')) {
                return _post(config, text, false);          // text that is not valid HTML: better plain than never
            }
            const error = new Error((err.response ? `HTTP ${err.response.status}: ${reply?.description || ''}` : err.code || err.message || 'error').replaceAll(config.token, '***').trim());
            error.retryAfter = Number(reply?.parameters?.retry_after) * 1000 || 0;
            throw error;
        }
    }
}

module.exports = {
    create: function (settings, logger) {
        return new Telegram(settings, logger);
    }
}
