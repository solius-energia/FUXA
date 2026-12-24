/**
 * Images of the cameras of a network video recorder, or of the cameras themselves, over HTTP. The browsers ask the server for
 * them and never get the address of the recorder nor its password.
 * - an image is shared by all the browsers that ask for it, there is one request at a time for each camera
 * - a camera that does not answer is asked again only after a while
 * - a refused password is not tried again: the recorders lock the user after a few attempts
 */

'use strict';

const crypto = require('crypto');

const IMAGE_AGE = 400;              // ms from its request, an image is used again
const RETRY = 15000;                // ms, for a camera that does not answer
const LOCK_RETRY = 30 * 60000;      // ms, after a refused password
const TIMEOUT = 8000;               // ms, for each request
const MAX_SIZE = 10 * 1024 * 1024;
const HASHES = { 'MD5': 'md5', 'SHA-256': 'sha256' };

class CameraError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;           // not_found, disabled, unauthorized, unavailable
    }
}

/**
 * Answer to the digest authentication (RFC 7616), the password is never sent
 */
function digestHeader(challenge, { method, uri, username, password, cnonce = crypto.randomBytes(8).toString('hex') }) {
    const fields = {};
    for (const [, name, quoted, plain] of challenge.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)) {
        fields[name.toLowerCase()] = quoted ?? plain;
    }
    const algorithm = (fields.algorithm || 'MD5').toUpperCase();
    if (!HASHES[algorithm] || !fields.nonce) {
        return null;
    }
    const hash = text => crypto.createHash(HASHES[algorithm]).update(text).digest('hex');
    const qop = (fields.qop || '').split(',').map(value => value.trim()).includes('auth') ? 'auth' : '';
    const nc = '00000001';
    const ha1 = hash(`${username}:${fields.realm || ''}:${password}`);
    const ha2 = hash(`${method}:${uri}`);
    const response = hash(qop ? [ha1, fields.nonce, nc, cnonce, qop, ha2].join(':') : [ha1, fields.nonce, ha2].join(':'));
    const quote = value => `"${String(value).replace(/(["\\])/g, '\\$1')}"`;
    return 'Digest ' + [
        `username=${quote(username)}`, `realm=${quote(fields.realm || '')}`, `nonce=${quote(fields.nonce)}`, `uri=${quote(uri)}`, `response="${response}"`, `algorithm=${algorithm}`,
        ...(fields.opaque !== undefined ? [`opaque=${quote(fields.opaque)}`] : []),
        ...(qop ? [`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`] : [])
    ].join(', ');
}

function CamerasManager(_runtime) {
    const runtime = _runtime;
    const logger = _runtime.logger;
    let key = null;                 // the settings of the state below
    let states = new Map();
    let lockedUntil = 0;

    /**
     * Cameras in the order of the settings, without their address
     */
    this.getCameras = function () {
        return _cameras(_settings()).map(({ id, name }) => ({ id, name, available: !_state(id).error }));
    }

    /**
     * Can also who is not logged in see the cameras
     */
    this.isPublic = function () {
        return _settings().public === true;
    }

    /**
     * @returns { data: Buffer, type, time }
     */
    this.getImage = async function (id) {
        const settings = _settings();
        const camera = _cameras(settings).find(item => item.id === String(id));
        if (!camera) {
            throw new CameraError('not_found', 'camera not found');
        }
        const state = _state(camera.id);
        if (state.request) {
            return state.request;
        }
        const now = Date.now();
        if (state.image && now - state.asked < IMAGE_AGE) {
            return state.image;
        }
        if (Date.now() < lockedUntil) {
            throw new CameraError('unauthorized', 'user or password refused by the recorder');
        }
        if (state.error && Date.now() < state.retry) {
            throw state.error;
        }
        const current = key;
        state.asked = now;
        state.request = _fetchImage(settings, camera, state).then(image => {
            if (state.error) {
                logger.info(`camera '${camera.name}' available again`, true);
            }
            state.error = null;
            state.image = image;
            return image;
        }, err => {
            const error = err instanceof CameraError ? err : new CameraError('unavailable', _reason(err));
            if (!state.error) {
                logger.warn(`camera '${camera.name}' not available: ${error.message}`);
            }
            state.error = error;
            state.image = null;
            state.retry = Date.now() + RETRY;
            if (error.code === 'unauthorized' && current === key) {
                lockedUntil = Date.now() + LOCK_RETRY;
            }
            throw error;
        }).finally(() => {
            state.request = null;
        });
        return state.request;
    }

    /**
     * One image of each camera with settings not saved yet. After a refused password the other cameras are not asked
     * @returns [{ name, ok, error }]
     */
    this.test = async function (settings) {
        const result = [];
        let refused = null;
        for (const camera of _cameras({ ...settings, enabled: true })) {
            let error = refused;
            if (!refused) {
                try {
                    await _fetchImage(settings, camera, {});
                } catch (err) {
                    error = err instanceof CameraError ? err.message : _reason(err);
                    refused = err.code === 'unauthorized' ? error : null;
                }
            }
            result.push({ name: camera.name, ok: !error, ...(error ? { error } : {}) });
        }
        return result;
    }

    function _settings() {
        const settings = runtime.settings.cameras || {};
        const newKey = JSON.stringify(settings);
        if (newKey !== key) {       // new settings, also after a refused password
            key = newKey;
            states = new Map();
            lockedUntil = 0;
        }
        return settings;
    }

    function _state(id) {
        if (!states.has(id)) {
            states.set(id, { error: null, image: null, request: null, asked: 0, retry: 0 });
        }
        return states.get(id);
    }

    function _cameras(settings) {
        if (settings.enabled === false || !settings.url || !Array.isArray(settings.list)) {
            return [];
        }
        return settings.list.map((item, index) => ({ id: String(index + 1), name: String(item?.name || index + 1), address: String(item?.address ?? '').trim() })).filter(item => item.address);
    }

    /**
     * Address of the image: a path of the recorder, or the number of a channel of a Hikvision recorder, 101 for the main stream of the first camera
     */
    async function _fetchImage(settings, camera, state) {
        if (!/^\d+$/.test(camera.address)) {
            return _toImage(await _get(settings, camera.address));
        }
        const paths = [`/ISAPI/Streaming/channels/${camera.address}/picture`, `/ISAPI/ContentMgmt/StreamingProxy/channels/${camera.address}/picture`];
        const response = await _get(settings, paths[state.alternate ? 1 : 0]);
        if (!state.alternate && /<statusCode>\s*6\s*</.test(response.data.subarray(0, 2000).toString('latin1'))) {     // some models have the images only in the second path
            const image = _toImage(await _get(settings, paths[1]));
            state.alternate = true;
            return image;
        }
        return _toImage(response);
    }

    function _toImage({ status, data }) {
        const type = data[0] === 0xff && data[1] === 0xd8 ? 'image/jpeg' : data.subarray(0, 8).toString('latin1') === '\x89PNG\r\n\x1a\n' ? 'image/png' : null;
        if (status !== 200 || !type) {
            throw new CameraError('unavailable', status === 200 ? 'the answer is not an image' : `no image, HTTP status ${status}`);
        }
        return { data, type, time: Date.now() };
    }

    async function _get(settings, address) {
        const base = new URL(settings.url);
        const url = new URL(address, base);
        if (!['http:', 'https:'].includes(url.protocol) || url.origin !== base.origin) {
            throw new CameraError('unavailable', 'address not valid');
        }
        const request = async headers => {
            const response = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT) });
            const chunks = [];
            let size = 0;
            for await (const chunk of response.body || []) {
                size += chunk.length;
                if (size > MAX_SIZE) {
                    throw new CameraError('unavailable', 'the image is too large');
                }
                chunks.push(chunk);
            }
            return { status: response.status, data: Buffer.concat(chunks), challenge: response.headers.get('www-authenticate') || '' };
        };
        let response = await request({});
        if (response.status === 401 && settings.username) {
            // with more than one scheme in the same header, only the part of the digest
            const digest = response.challenge.split(/,\s*(?=(?:Digest|Basic|Bearer)\s)/i).filter(item => /^Digest\s/i.test(item.trim()))
                .map(item => digestHeader(item, { method: 'GET', uri: url.pathname + url.search, username: settings.username, password: settings.password || '' })).find(Boolean);
            if (!digest) {
                throw new CameraError('unauthorized', 'the recorder does not offer the digest authentication');
            }
            response = await request({ authorization: digest });
        }
        if (response.status === 401) {
            throw new CameraError('unauthorized', 'user or password refused by the recorder');
        }
        return response;
    }

    function _reason(err) {
        if (err.name === 'TimeoutError') {
            return 'no answer from the recorder';
        }
        return err.cause?.code || err.message || String(err);
    }
}

module.exports = {
    create: function (runtime) {
        return new CamerasManager(runtime);
    },
    digestHeader: digestHeader
}
